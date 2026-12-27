//! The finders, as src/claude-leftovers.mjs, src/rebuildables.mjs and
//! src/temp-entries.mjs run them in preview: every rule once, each item to the
//! judge, and what would go listed with its reason. Nothing is removed: there
//! is no delete call in this program.

use crate::judge::{self, git, Ctx, Look, Rebuild, Repo, ScratchItem, TempItem, TempLook, Verdict};
use crate::owners::{self, path_keys, OwnerCtx, Owners, Registry, SharedCache};
use crate::platform::{self, OPEN_FILES_FAILED, PROCESSES_FAILED};
use crate::settings::Settings;
use crate::sys;
use std::collections::{HashMap, HashSet};
use std::time::Instant;

#[derive(Clone, Debug)]
pub struct Found {
    pub path: String,
    pub bytes: Option<f64>,
    pub reason: String,
    pub reader: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Kept {
    pub path: String,
    pub reason: String,
    /// The path was gone when it was judged: another program (the Node engine) removed it first.
    pub gone: bool,
}

#[derive(Clone, Debug, Default)]
pub struct RuleOut {
    pub removed: Vec<Found>,
    pub kept: Vec<Kept>,
    pub skipped: Option<String>,
    /// Counted only (the temp passes): what would go.
    pub count: Option<usize>,
}

impl RuleOut {
    fn keep(&mut self, path: &str, reason: impl Into<String>) {
        self.kept.push(Kept { path: path.to_string(), reason: reason.into(), gone: std::fs::symlink_metadata(path).is_err() });
    }
    fn found(&mut self, path: &str, v: &Verdict, bytes: Option<f64>, reason: &str) {
        self.removed.push(Found { path: path.to_string(), bytes, reason: reason.to_string(), reader: v.reader.clone() });
    }
    fn skip(why: impl Into<String>) -> Self {
        RuleOut { skipped: Some(why.into()), ..RuleOut::default() }
    }
}

pub struct Env {
    pub home: String,
    pub registry_path: Option<String>,
    pub sessions_dir: String,
    pub headless_dir: String,
    pub history_dir: String,
    pub scratch_root: Option<String>,
    pub user_temp: Option<String>,
    pub shared_temp: Option<String>,
    pub app_support: String,
    pub playwright_root: Option<String>,
    pub volume: String,
}

impl Env {
    pub fn live() -> Env {
        let registry = platform::worktree_registry_path();
        Env {
            home: platform::home(),
            registry_path: Some(registry),
            sessions_dir: platform::app_sessions_dir(),
            headless_dir: platform::headless_sessions_dir(),
            history_dir: platform::history_dir(),
            scratch_root: Some(platform::scratch_root()),
            user_temp: platform::user_temp_dir(),
            shared_temp: Some(platform::shared_temp_dir()),
            app_support: platform::app_support_dir(),
            playwright_root: Some(platform::playwright_root()),
            volume: platform::DATA_VOLUME.into(),
        }
    }
}

pub struct RunOut {
    pub cache_hits: Vec<(String, u64)>,
    pub rules: Vec<(&'static str, &'static str, RuleOut)>,
    pub finders: Vec<(String, u64)>,
    pub free_pct: Option<f64>,
    pub low_space: bool,
    pub settings_problems: Vec<String>,
}

fn owner_ctx(env: &Env, s: &Settings, cache: &SharedCache) -> OwnerCtx {
    OwnerCtx { sessions_dir: env.sessions_dir.clone(), headless_dir: env.headless_dir.clone(), history_dir: env.history_dir.clone(), registry_path: env.registry_path.clone(), commands: s.owner_commands.clone(), cache: cache.clone() }
}

/// One fresh look: working folders, open files and processes (at once), the owner readers and free space.
pub fn look_around(env: &Env, s: &Settings, cache: &SharedCache, now: f64) -> Look {
    let cw = std::thread::spawn(platform::live_cwds);
    let op = std::thread::spawn(platform::open_file_paths);
    let ps = std::thread::spawn(move || platform::process_list(now));
    let (cwds, open, procs) = (cw.join().ok().flatten(), op.join().ok().flatten(), ps.join().ok().flatten());
    let disk = sys::disk_space(&env.volume);
    let owners = Owners::load(&owner_ctx(env, s, cache));
    Look::new(cwds, open, procs, owners, disk.free_pct.is_some_and(|p| p < s.low_mark_pct))
}

// ── Chrome copies ───────────────────────────────────────────────────────────

fn sweep_chrome(roots: &[String], look: &Look, uid: u32) -> RuleOut {
    let mut out = RuleOut::default();
    if look.open.is_none() || look.procs.is_none() {
        return RuleOut::skip(if look.open.is_some() { PROCESSES_FAILED } else { OPEN_FILES_FAILED });
    }
    for root in roots {
        if !sys::exists(root) {
            continue;
        }
        let real_root = match sys::realpath(root) {
            Ok(r) if !platform::chrome_root_ok(&r) => {
                out.keep(root, "root outside the Chrome-copy pattern");
                continue;
            }
            Ok(r) => r,
            Err(f) => {
                out.keep(root, f.msg);
                continue;
            }
        };
        match sys::stat(&real_root) {
            Ok(st) if st.uid != uid => {
                out.keep(root, "root not owned by this user");
                continue;
            }
            Err(f) => {
                out.keep(root, f.msg);
                continue;
            }
            _ => {}
        }
        let Ok(ents) = sys::readdir(&real_root) else { continue };
        for ent in ents.into_iter().filter(|e| e.name.starts_with("code_sign_clone.")) {
            let path = sys::join(&real_root, &ent.name);
            let v = judge::judge_chrome(&path, look);
            match &v.keep {
                Some(k) => out.keep(&path, k.clone()),
                None => out.found(&path, &v, Some(platform::du_bytes(&path)), "no process has a file open inside, and no Chrome started before it is running"),
            }
        }
    }
    out
}

// ── Claude VM images ────────────────────────────────────────────────────────

fn app_dir_name(n: &str) -> bool {
    n == "Claude" || n.strip_prefix("Claude-").is_some_and(|r| !r.is_empty())
}

fn sweep_vm(app_support: &str, look: &Look, uid: u32) -> RuleOut {
    let mut out = RuleOut::default();
    let roots: Vec<String> = sys::readdir_names(app_support).map(|ns| ns.into_iter().filter(|n| app_dir_name(n)).map(|n| sys::join(&sys::join(app_support, &n), "vm_bundles")).collect()).unwrap_or_default();
    for root in roots {
        let path = sys::join(&root, "claudevm.bundle");
        if !sys::exists(&path) {
            continue;
        }
        let owned = sys::realpath(&root).and_then(|r| sys::stat(&r));
        match owned {
            Ok(st) if st.uid != uid => {
                out.keep(&path, "root not owned by this user");
                continue;
            }
            Err(f) => {
                out.keep(&path, f.msg);
                continue;
            }
            _ => {}
        }
        let v = judge::judge_vm(&path, look);
        match &v.keep {
            Some(k) => out.keep(&path, k.clone()),
            None => out.found(&path, &v, Some(platform::du_bytes(&path)), "no process is inside, has a file open inside or names it; the app downloads it again"),
        }
    }
    out
}

// ── developer caches ────────────────────────────────────────────────────────

fn sweep_dev_caches(dirs: &[String], look: &Look, uid: u32) -> RuleOut {
    let mut out = RuleOut::default();
    let go_mod = platform::go_mod_cache_dir();
    let go_bin = platform::find_go();
    for path in dirs {
        if !sys::exists(path) {
            continue;
        }
        if let Err(f) = sys::realpath(&sys::dirname(path)) {
            out.keep(path, f.msg);
            continue;
        }
        match sys::lstat(path) {
            Ok(st) if st.uid != uid => {
                out.keep(path, "not owned by this user");
                continue;
            }
            Err(f) => {
                out.keep(path, f.msg);
                continue;
            }
            _ => {}
        }
        let v = judge::judge_dev_cache(path, look);
        if let Some(k) = &v.keep {
            out.keep(path, k.clone());
            continue;
        }
        if *path == go_mod && go_bin.is_none() {
            out.keep(path, "go not found");
            continue;
        }
        out.found(path, &v, Some(platform::du_bytes(path)), "space is low, no process is inside, has a file open inside or names it, and it is made again when needed");
    }
    out
}

// ── worktrees ───────────────────────────────────────────────────────────────

fn resolve_repo(base: &str, home: &str) -> Option<Repo> {
    let real_repo = sys::realpath(base).ok()?;
    if !sys::is_inside(&real_repo, &sys::realpath(home).ok()?) {
        return None;
    }
    let wt_root = sys::join(&real_repo, ".claude/worktrees");
    let real_wt_root = if sys::lstat(&wt_root).is_ok_and(|s| s.is_dir()) { sys::realpath(&wt_root).ok() } else { None };
    git(&["-C", &real_repo, "rev-parse", "--git-common-dir"], false).ok()?;
    let default_branch = git(&["-C", &real_repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], false).ok().map(|b| b.strip_prefix("origin/").map(String::from).unwrap_or(b));
    let records = judge::parse_worktrees(&git(&["-C", &real_repo, "worktree", "list", "--porcelain"], false).ok()?);
    let mut protected: HashSet<String> = ["main", "master"].iter().map(|s| s.to_string()).collect();
    if let Some(b) = default_branch.filter(|b| !b.is_empty()) {
        protected.insert(b);
    }
    Some(Repo { real_repo, real_wt_root, protected, records, top_names: Default::default() })
}

const NOT_A_SESSION_COPY: &str = "not a session copy";

fn sweep_repo(repo: &Repo, out: &mut RuleOut, anywhere: bool, ctx: &Ctx, look: &Look) {
    for rec in &repo.records {
        let real = match sys::realpath(&rec.path) {
            Ok(r) => r,
            Err(_) => {
                out.keep(&rec.path, "path unresolvable");
                continue;
            }
        };
        let outside = Some(sys::dirname(&real)) != repo.real_wt_root;
        let first = repo.records.first().map(|r| r.path.as_str());
        if real == repo.real_repo || (outside && (!anywhere || Some(rec.path.as_str()) == first)) {
            continue;
        }
        let v = judge::judge_worktree(rec, repo, ctx, look);
        match &v.keep {
            Some(k) => out.keep(&rec.path, k.clone()),
            None => out.found(&rec.path, &v, Some(platform::du_bytes(&rec.path)), &v.remove.clone()),
        }
    }
    let _ = NOT_A_SESSION_COPY;
}

struct RepoScan {
    out: RuleOut,
    repos: Vec<Repo>,
    listed: Vec<String>,
    registry_ok: bool,
}

fn sweep_repo_copies(env: &Env, s: &Settings, ctx: &Ctx, look: &Look) -> RepoScan {
    let entries = match owners::read_worktree_registry(env.registry_path.as_deref()) {
        Registry::Off { reason, .. } => return RepoScan { out: RuleOut::skip(reason), repos: vec![], listed: vec![], registry_ok: false },
        Registry::Ok(e) => e,
    };
    let listed: Vec<String> = entries.iter().filter_map(|e| e.s("path").map(String::from)).collect();
    let mut bases: Vec<String> = Vec::new();
    for b in entries.iter().filter_map(|e| e.s("baseRepo")) {
        if !bases.iter().any(|x| x == b) {
            bases.push(b.to_string());
        }
    }
    let mut out = RuleOut::default();
    let mut repos = Vec::new();
    for base in bases {
        let Some(repo) = resolve_repo(&base, &env.home) else { continue };
        sweep_repo(&repo, &mut out, s.worktrees_anywhere, ctx, look);
        repos.push(repo);
    }
    RepoScan { out, repos, listed, registry_ok: true }
}

fn find_code_repos(roots: &[String]) -> (Vec<String>, Vec<String>, Vec<String>) {
    let (mut found, mut plain, mut refused) = (vec![], vec![], vec![]);
    fn walk(dir: &str, depth: u32, in_checkout: bool, found: &mut Vec<String>, plain: &mut Vec<String>) {
        let Ok(ents) = sys::readdir(dir) else { return };
        for ent in ents {
            if !ent.is_dir || ent.name.starts_with('.') || ent.name == "node_modules" {
                continue;
            }
            let p = sys::join(dir, &ent.name);
            let dot_git = sys::lstat(&sys::join(&p, ".git")).ok();
            if dot_git.as_ref().is_some_and(|d| d.is_dir()) {
                found.push(p);
            } else {
                if dot_git.is_none() && !in_checkout {
                    plain.push(p.clone());
                }
                if depth < 2 {
                    walk(&p, depth + 1, in_checkout || dot_git.is_some(), found, plain);
                }
            }
        }
    }
    for root in roots {
        match sys::lstat(root) {
            Err(_) => refused.push(format!("{root} (missing)")),
            Ok(st) if st.is_symlink() => refused.push(format!("{root} (a link)")),
            Ok(st) if !st.is_dir() => refused.push(format!("{root} (not a folder)")),
            Ok(_) => walk(root, 1, false, &mut found, &mut plain),
        }
    }
    (found, plain, refused)
}

fn default_repo_roots(repos: &[Repo], home: &str) -> Vec<String> {
    let real_home = sys::realpath(home).unwrap_or_else(|_| home.to_string());
    let mut out: Vec<String> = Vec::new();
    for r in repos {
        let d = sys::dirname(&r.real_repo);
        if !out.contains(&d) {
            out.push(d);
        }
    }
    out.into_iter().filter(|d| *d != real_home && sys::is_inside(d, &real_home)).collect()
}

fn remote_top_names(repo: &Repo) -> Option<Vec<String>> {
    if let Some(t) = repo.top_names.borrow().as_ref() {
        return t.clone();
    }
    let ask = |args: &[&str]| {
        let mut a = vec!["-C", repo.real_repo.as_str()];
        a.extend_from_slice(args);
        git(&a, true).unwrap_or_default()
    };
    let mut r = ask(&["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
    if r.is_empty() {
        r = ask(&["for-each-ref", "--count=1", "--sort=-committerdate", "--format=%(refname)", "refs/remotes"]);
    }
    let names = if r.is_empty() { None } else { Some(ask(&["ls-tree", "--name-only", &r]).split('\n').filter(|s| !s.is_empty()).map(String::from).collect()) };
    *repo.top_names.borrow_mut() = Some(names.clone());
    names
}

fn copy_of<'a>(dir: &str, repos: &[&'a Repo]) -> Option<&'a Repo> {
    let names: HashSet<String> = sys::readdir_names(dir).ok()?.into_iter().collect();
    repos.iter().find(|r| remote_top_names(r).is_some_and(|t| !t.is_empty() && t.iter().all(|n| names.contains(n)))).copied()
}

fn sweep_code_folder(roots: &[String], registry_ok: bool, known: &[Repo], env: &Env, s: &Settings, ctx: &Ctx, look: &Look) -> (RuleOut, Vec<Repo>) {
    let mut out = RuleOut::default();
    if roots.is_empty() {
        return (out, vec![]);
    }
    if !registry_ok {
        return (RuleOut::skip("no readable app worktree registry"), vec![]);
    }
    let (found, plain, refused) = find_code_repos(roots);
    if !refused.is_empty() {
        out.skipped = Some(format!("refused {}", refused.join(", ")));
    }
    let mut seen: HashSet<String> = known.iter().map(|r| r.real_repo.clone()).collect();
    let mut repos = Vec::new();
    for p in found {
        let Some(repo) = resolve_repo(&p, &env.home) else { continue };
        if !seen.insert(repo.real_repo.clone()) {
            continue;
        }
        sweep_repo(&repo, &mut out, s.worktrees_anywhere, ctx, look);
        repos.push(repo);
    }
    // plain copies
    let all: Vec<&Repo> = known.iter().chain(repos.iter()).collect();
    let known_set: HashSet<&String> = all.iter().map(|r| &r.real_repo).collect();
    for dir in plain {
        let Ok(real) = sys::realpath(&dir) else { continue };
        if known_set.contains(&real) {
            continue;
        }
        let Some(repo) = copy_of(&real, &all) else { continue };
        let v = judge::judge_plain_copy(&real, &sys::basename(&real), repo, ctx, look);
        match &v.keep {
            Some(k) => out.keep(&real, k.clone()),
            None => out.found(&real, &v, Some(platform::du_bytes(&real)), &v.remove.clone()),
        }
    }
    (out, repos)
}

// ── scratch ─────────────────────────────────────────────────────────────────

fn scratch_group(n: &str) -> bool {
    let b = n.as_bytes();
    n.starts_with('-') || n == "s" || (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b'-' && b[2] == b'-')
}

fn sweep_scratch(root: Option<&str>, ctx: &Ctx, look: &Look) -> RuleOut {
    let mut out = RuleOut::default();
    let Some(real_root) = root.and_then(|r| sys::realpath(r).ok()) else { return RuleOut::skip("no scratch folder") };
    let Ok(tops) = sys::readdir(&real_root) else { return out };
    for top in tops.into_iter().filter(|t| t.is_dir && scratch_group(&t.name)) {
        let parent = sys::join(&real_root, &top.name);
        let Ok(names) = sys::readdir(&parent) else { continue };
        for e in names.into_iter().filter(|e| e.is_dir || e.is_symlink) {
            let path = sys::join(&parent, &e.name);
            let item = ScratchItem { path: &path, id: &e.name, short_scratch: (top.name == "s").then_some(e.name.as_str()), real_root: &real_root };
            let v = judge::judge_scratch(&item, ctx, look);
            match &v.keep {
                Some(k) => out.keep(&path, k.clone()),
                None => out.found(&path, &v, v.bytes, &v.remove.clone()),
            }
        }
    }
    out
}

// ── rebuildable folders, test folders, module caches ────────────────────────

fn sweep_rebuildables(repos: &[&Repo], listed: &[String], ctx: &Ctx, look: &Look) -> RuleOut {
    let mut out = RuleOut::default();
    if look.cwds.is_none() || look.open.is_none() {
        return RuleOut::skip(OPEN_FILES_FAILED);
    }
    let owned: HashSet<String> = listed.iter().flat_map(|p| path_keys(p)).collect();
    for repo in repos {
        for rec in &repo.records {
            let Ok(wt) = sys::realpath(&rec.path) else { continue };
            if wt == repo.real_repo {
                continue;
            }
            for name in ["node_modules", ".build"] {
                let path = sys::join(&wt, name);
                if sys::lstat(&path).is_err() {
                    continue;
                }
                let is_owned = path_keys(&wt).iter().any(|k| owned.contains(k));
                let v = judge::judge_rebuildable(&Rebuild { wt: &wt, name, rec, owned: is_owned }, ctx, look);
                if let Some(k) = &v.keep {
                    out.keep(&path, k.clone());
                    continue;
                }
                let reason = if v.idle {
                    "can be rebuilt from its package file and lockfile, and its checkout was unchanged since the last restart or for the idle days".to_string()
                } else {
                    format!("can be rebuilt from its committed lockfile, and {}", if is_owned { "the app owns its worktree" } else { "space is low" })
                };
                out.found(&path, &v, Some(platform::du_bytes(&path)), &reason);
            }
        }
    }
    out
}

fn refuse_listed(dir: &str) -> Option<&'static str> {
    if !dir.starts_with('/') {
        return Some("not an absolute path");
    }
    match sys::lstat(dir) {
        Err(_) => Some("missing"),
        Ok(st) if st.is_symlink() => Some("a link"),
        Ok(st) if !st.is_dir() => Some("not a directory"),
        _ => None,
    }
}

fn pid_prefix(n: &str) -> Option<i64> {
    let digits: String = n.chars().take_while(|c| c.is_ascii_digit()).collect();
    (!digits.is_empty() && n[digits.len()..].starts_with('-') && n.len() > digits.len() + 1).then(|| digits.parse().ok()).flatten()
}

fn sweep_test_folders(dirs: &[String], look: &Look) -> RuleOut {
    let mut out = RuleOut::default();
    if dirs.is_empty() {
        return out;
    }
    if look.open.is_none() {
        return RuleOut::skip(OPEN_FILES_FAILED);
    }
    for dir in dirs {
        if let Some(r) = refuse_listed(dir) {
            out.keep(dir, r);
            continue;
        }
        let Ok(real) = sys::realpath(dir) else { continue };
        let Ok(ents) = sys::readdir(&real) else { continue };
        for ent in ents {
            let Some(pid) = pid_prefix(&ent.name) else { continue };
            let path = sys::join(&real, &ent.name);
            let refused = if ent.is_symlink { Some("a link") } else if ent.is_dir { None } else { Some("not a directory") };
            if let Some(r) = refused {
                out.keep(&path, r);
                continue;
            }
            let v = judge::judge_test_folder(&path, pid, look);
            match &v.keep {
                Some(k) => out.keep(&path, k.clone()),
                None => out.found(&path, &v, Some(platform::du_bytes(&path)), &format!("process {pid} is gone, and no process has a file open inside")),
            }
        }
    }
    out
}

fn is_hash(n: &str) -> bool {
    n.len() >= 8 && n.bytes().all(|b| b.is_ascii_hexdigit())
}

fn sweep_module_caches(dirs: &[String], repos: &[&Repo], look: &Look) -> RuleOut {
    let mut out = RuleOut::default();
    if dirs.is_empty() {
        return out;
    }
    if repos.is_empty() {
        return RuleOut::skip("no repositories visited, so any cache could still be in use");
    }
    if look.cwds.is_none() || look.open.is_none() {
        return RuleOut::skip(OPEN_FILES_FAILED);
    }
    let mut paths: Vec<String> = Vec::new();
    for r in repos {
        for x in &r.records {
            if !paths.contains(&x.path) {
                paths.push(x.path.clone());
            }
        }
    }
    const ASIDE: &str = ".trash-panda-aside-";
    let reason = "no repository links to it, no lockfile hash needs it, and nothing uses it";
    for dir in dirs {
        if let Some(r) = refuse_listed(dir) {
            out.keep(dir, r);
            continue;
        }
        let Ok(real) = sys::realpath(dir) else { continue };
        let Ok(ents) = sys::readdir(&real) else { continue };
        for ent in &ents {
            let Some(hash) = ent.name.strip_prefix(ASIDE).filter(|h| is_hash(h)) else { continue };
            let aside = sys::join(&real, &ent.name);
            let orig = sys::join(&real, hash);
            if ent.is_symlink || !ent.is_dir {
                out.keep(&aside, if ent.is_symlink { "a link" } else { "not a directory" });
            } else if judge::judge_module_cache(hash, &orig, &aside, &paths, look).goes() {
                out.found(&aside, &Verdict::default(), Some(platform::du_bytes(&aside)), reason);
            } else if sys::exists(&orig) {
                out.keep(&aside, "a stopped run left it aside; its name is taken");
            } else {
                out.keep(&orig, "a stopped run left it aside; would be put back");
            }
        }
        for ent in &ents {
            if !is_hash(&ent.name) {
                continue;
            }
            let orig = sys::join(&real, &ent.name);
            if ent.is_symlink || !ent.is_dir {
                out.keep(&orig, if ent.is_symlink { "a link" } else { "not a directory" });
                continue;
            }
            if !sys::lstat(&sys::join(&orig, "node_modules")).is_ok_and(|s| s.is_dir()) {
                continue;
            }
            let v = judge::judge_module_cache(&ent.name, &orig, &orig, &paths, look);
            match &v.keep {
                Some(k) => out.keep(&orig, k.clone()),
                None => out.found(&orig, &v, Some(platform::du_bytes(&orig)), reason),
            }
        }
    }
    out
}

// ── uv cache ────────────────────────────────────────────────────────────────

fn sweep_uv(look: &Look, now: f64) -> RuleOut {
    let Some(uv) = platform::find_uv() else { return RuleOut::skip("uv not found") };
    let cache_dir = match sys::exec(&uv, &sys::strs(&["cache", "dir"]), &sys::Exec::default()) {
        Ok(o) if !o.stdout.trim().is_empty() => o.stdout.trim().to_string(),
        _ => return RuleOut::skip("uv cache dir failed"),
    };
    let holders = platform::file_holders(&sys::join(&cache_dir, ".lock"));
    if !holders.is_empty() {
        if look.low_space {
            return sweep_uv_entries(&cache_dir, look, now);
        }
        let who: Vec<String> = holders.iter().map(|(p, c)| format!("{p} {c}")).collect();
        return RuleOut::skip(format!("cache lock held by {}; a long-running server installed with uv tool install holds no cache lock", who.join(", ")));
    }
    let mut out = RuleOut::default();
    out.removed.push(Found { path: cache_dir, bytes: None, reason: "unused downloads are pruned, and no process holds the cache lock".into(), reader: None });
    out
}

type UvRead = (String, Vec<String>, HashMap<String, Vec<String>>);

fn sweep_uv_entries(cache_dir: &str, look: &Look, now: f64) -> RuleOut {
    let mut out = RuleOut::default();
    let read = || -> Result<UvRead, sys::Fail> {
        let archive = sys::realpath(&sys::join(cache_dir, "archive-v0"))?;
        let names = sys::readdir_names(&archive)?;
        let mut links: HashMap<String, Vec<String>> = HashMap::new();
        for bucket in sys::readdir_names(cache_dir)?.into_iter().filter(|n| n.strip_prefix("environments-v").is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()))) {
            let bdir = sys::join(cache_dir, &bucket);
            for name in sys::readdir_names(&bdir)? {
                let link = sys::join(&bdir, &name);
                if let Ok(t) = sys::realpath(&link) {
                    links.entry(t).or_default().push(link);
                }
            }
        }
        Ok((archive, names, links))
    };
    let Ok((archive, names, links)) = read() else { return RuleOut::skip("uv cache could not be read") };
    for name in names {
        let path = sys::join(&archive, &name);
        let v = judge::judge_uv_entry(&path, look, links.get(&path).map(|v| v.as_slice()).unwrap_or(&[]), now);
        match &v.keep {
            Some(k) => out.keep(&path, k.clone()),
            None => out.found(&path, &v, Some(platform::du_bytes(&path)), "space is low, and no process is inside, has a file open inside or names it; uv downloads it again"),
        }
    }
    out
}

// ── Playwright, stale worktree records ──────────────────────────────────────

fn sweep_playwright(root: Option<&str>, repos: &[&Repo], look: &Look) -> RuleOut {
    let mut out = RuleOut::default();
    let Some(root) = root.filter(|r| sys::exists(r)) else { return out };
    let Ok(real_root) = sys::realpath(root) else { return out };
    let mut needed = HashSet::new();
    let mut named = HashSet::new();
    let mut found = 0;
    let mut links: Vec<String> = vec![];
    if let Ok(files) = sys::readdir_names(&sys::join(&real_root, ".links")) {
        let all: Result<Vec<String>, _> = files.iter().map(|f| sys::read_text(&sys::join(&sys::join(&real_root, ".links"), f)).map(|t| t.trim().to_string())).collect();
        links = all.unwrap_or_default();
    }
    let mut folders: Vec<String> = links.into_iter().filter(|p| sys::exists(p)).collect();
    for r in repos {
        folders.extend(r.records.iter().map(|x| sys::join(&x.path, "node_modules/playwright-core")));
    }
    for folder in folders {
        let file = sys::join(&folder, "browsers.json");
        if !sys::exists(&file) {
            continue;
        }
        let parsed = sys::read_text(&file).ok().and_then(|t| crate::json::parse(&t).ok());
        let Some(browsers) = parsed.as_ref().and_then(|p| p.get("browsers")).and_then(|b| b.arr()) else {
            return RuleOut::skip("an installed playwright could not be read");
        };
        for b in browsers {
            let name = match b.get("name") {
                Some(crate::json::Json::Str(s)) => s.clone(),
                Some(v) => crate::json::to_string(v),
                None => "undefined".into(),
            };
            let rev = match b.get("revision") {
                Some(crate::json::Json::Str(s)) => s.clone(),
                Some(v) => crate::json::to_string(v),
                None => "undefined".into(),
            };
            let prefix = name.replace('-', "_");
            named.insert(prefix.clone());
            needed.insert(format!("{prefix}-{rev}"));
        }
        found += 1;
    }
    if found == 0 {
        return RuleOut::skip("no installed playwright found");
    }
    if look.open.is_none() {
        return RuleOut::skip(OPEN_FILES_FAILED);
    }
    let Ok(ents) = sys::readdir(&real_root) else { return out };
    for ent in ents {
        if ent.name.starts_with('.') || !ent.is_dir {
            continue;
        }
        let Some((pre, rev)) = ent.name.rsplit_once('-') else { continue };
        if pre.is_empty() || !pre.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') || rev.is_empty() || !rev.bytes().all(|b| b.is_ascii_digit()) || !named.contains(pre) {
            continue;
        }
        let path = sys::join(&real_root, &ent.name);
        let v = judge::judge_playwright(&path, &ent.name, &needed, look);
        match &v.keep {
            Some(k) => out.keep(&path, k.clone()),
            None => out.found(&path, &v, Some(platform::du_bytes(&path)), "no installed Playwright needs it, and no process has a file open inside"),
        }
    }
    out
}

fn session_copy_record(real_repo: &str, real_wt_root: Option<&str>, name: &str) -> bool {
    let Ok(text) = sys::read_text(&sys::join(real_repo, &format!(".git/worktrees/{name}/gitdir"))) else { return false };
    let parent = sys::dirname(&sys::dirname(text.trim()));
    let real = sys::realpath(&parent).unwrap_or(parent);
    real_wt_root.is_some_and(|w| sys::path_key(&real) == sys::path_key(w))
}

fn sweep_records(repos: &[&Repo]) -> RuleOut {
    let mut out = RuleOut::default();
    for repo in repos {
        let args = sys::strs(&["-C", &repo.real_repo, "worktree", "prune", "--dry-run", "--verbose"]);
        let Ok(o) = sys::exec("git", &args, &sys::Exec::default()) else {
            out.keep(&repo.real_repo, "git worktree prune failed");
            continue;
        };
        let text = format!("{}\n{}", o.stdout, o.stderr);
        let found: Vec<(String, String)> = text
            .lines()
            .filter_map(|l| l.strip_prefix("Removing worktrees/"))
            .filter_map(|r| {
                let (name, why) = r.split_once(':')?;
                (!name.is_empty()).then(|| (name.to_string(), why.trim_start_matches(' ').to_string()))
            })
            .collect();
        if let Some((name, _)) = found.iter().find(|(n, _)| !session_copy_record(&repo.real_repo, repo.real_wt_root.as_deref(), n)) {
            out.keep(&sys::join(&repo.real_repo, &format!(".git/worktrees/{name}")), "a dead record outside .claude/worktrees/ keeps this repository unpruned");
            continue;
        }
        for (name, why) in found {
            out.removed.push(Found { path: sys::join(&repo.real_repo, &format!(".git/worktrees/{name}")), bytes: None, reason: why, reader: None });
        }
    }
    out
}

// ── temp entries ────────────────────────────────────────────────────────────

fn sweep_temp(root: Option<&str>, shared: bool, skip: &[Option<String>], s: &Settings, env: &Env, ctx: &Ctx) -> RuleOut {
    let mut out = RuleOut::default();
    let prefixes = &s.temp_prefixes;
    if prefixes.is_empty() && !s.temp_unlisted {
        return out;
    }
    let Some(root) = root else {
        return if prefixes.is_empty() { out } else { RuleOut::skip("no user temp folder") };
    };
    let real_root = match sys::realpath(root) {
        Ok(r) => r,
        Err(f) => return RuleOut::skip(format!("the temp folder is unreadable: {}", f.code.unwrap_or_default())),
    };
    let shape_ok = if shared { platform::shared_temp_ok(&real_root) } else { platform::temp_root_ok(&real_root) };
    if !shape_ok {
        return RuleOut::skip("not the user temp folder");
    }
    if !shared && sys::lstat(&real_root).map(|s| s.uid != ctx.uid).unwrap_or(true) {
        return RuleOut::skip("the temp folder is not owned by this user");
    }
    let Ok(names) = sys::readdir_names(&real_root) else { return RuleOut::skip("the temp folder is unreadable") };
    let scratch: Vec<String> = skip.iter().flatten().map(|p| if sys::exists(p) { sys::realpath(p).unwrap_or_else(|_| p.clone()) } else { sys::resolve(&sys::cwd(), p) }).collect();
    let mut listed: Vec<(String, String, bool)> = Vec::new();
    let mut others: Vec<(String, String, bool)> = Vec::new();
    for name in names {
        let path = sys::join(&real_root, &name);
        if scratch.iter().any(|p| sys::within(p, &path)) {
            continue;
        }
        if prefixes.iter().any(|p| name.starts_with(p.as_str())) {
            listed.push((path, name, true));
        } else if s.temp_unlisted && judge::is_app_name(&name) {
            out.kept.push(Kept { path, reason: "an app's own name".into(), gone: false });
        } else if s.temp_unlisted {
            others.push((path, name, false));
        }
    }
    listed.extend(others);
    // Batches as the Node engine makes them: in delete mode a fresh look for each batch, and a stop when
    // fseventsd uses too much memory; in preview one look for what one run could take. No pause: the shadow
    // removes nothing, and Node pauses only after a batch that removed entries.
    let apply = !s.preview;
    let (size, batches) = if apply { (s.temp_batch_size, s.temp_max_batches) } else { (s.temp_batch_size * s.temp_max_batches, 1) };
    let short = if real_root.starts_with("/private/var/") || real_root.starts_with("/private/tmp/") || real_root == "/private/tmp" || real_root == "/private/var" { real_root[8..].to_string() } else { real_root.clone() };
    let mut root_forms: Vec<String> = vec![real_root.clone()];
    for f in [short, root.to_string()] {
        if !root_forms.contains(&f) {
            root_forms.push(f);
        }
    }
    let backstop = ctx.backstop();
    let mut count = 0;
    for batch in listed.chunks(size.max(1)).take(batches) {
        let mb = platform::fseventsd_mb();
        if apply && mb.is_none_or(|m| m > s.temp_stop_fseventsd_mb) {
            out.skipped = Some(match mb {
                None => "stopped: the memory of fseventsd could not be read".into(),
                Some(m) => format!("stopped: fseventsd uses {m} MB, above {} MB", s.temp_stop_fseventsd_mb),
            });
            break;
        }
        let Some(open) = platform::open_file_paths() else {
            out.skipped = Some("stopped: open files could not be checked".into());
            break;
        };
        let mut used = HashSet::new();
        for p in &open {
            if sys::is_inside(p, &real_root) {
                used.insert(p[real_root.len() + 1..].split('/').next().unwrap_or("").to_string());
            }
        }
        drop(open);
        let procs = platform::process_list(ctx.now);
        let owners = Owners::load(&owner_ctx(env, s, &ctx.cache));
        let old: Vec<String> = batch.iter().map(|(p, _, _)| p.clone()).filter(|p| sys::lstat(p).is_ok_and(|st| st.birth_ms.max(st.ctime_ms).max(st.mtime_ms) < backstop)).collect();
        let flags = judge::system_protected_many(&old);
        let look = TempLook::new(used, procs, owners, flags);
        for (path, name, is_listed) in batch {
            let v = judge::judge_temp(&TempItem { path, name, listed: *is_listed, root_forms: &root_forms, real_root: &real_root }, ctx, &look);
            if v.error.as_ref().is_some_and(|e| e.is_enoent()) {
                continue;
            }
            match &v.keep {
                Some(k) => out.keep(path, k.clone()),
                None => {
                    count += 1;
                    out.removed.push(Found { path: path.clone(), bytes: None, reason: "temp".into(), reader: None });
                }
            }
        }
    }
    out.count = Some(count);
    out
}

fn merge_temp(mut a: RuleOut, b: RuleOut) -> RuleOut {
    a.count = Some(a.count.unwrap_or(0) + b.count.unwrap_or(0));
    a.removed.extend(b.removed);
    a.kept.extend(b.kept);
    a.skipped = match (a.skipped, b.skipped) {
        (None, None) => None,
        (x, y) => Some([x, y].into_iter().flatten().collect::<Vec<_>>().join("; ")),
    };
    a
}

// ── one run ─────────────────────────────────────────────────────────────────

pub fn run_preview(env: &Env, s: &Settings, problems: Vec<String>, cache: &SharedCache, now: f64) -> RunOut {
    let mut finders: Vec<(String, u64)> = Vec::new();
    let mut timed = |key: &str, start: Instant| finders.push((key.to_string(), start.elapsed().as_millis() as u64));
    let ctx = Ctx { now, idle_days: s.idle_days, boot_ms: sys::boot_ms(now), scratch_root: env.scratch_root.clone(), uid: sys::uid(), cache: cache.clone() };
    let t = Instant::now();
    let look = look_around(env, s, cache, now);
    timed("look", t);
    let free_pct = sys::disk_space(&env.volume).free_pct;
    let t = Instant::now();
    let chrome = sweep_chrome(&platform::chrome_copy_roots(env.user_temp.as_deref()), &look, ctx.uid);
    timed("chrome", t);
    let t = Instant::now();
    let scan = sweep_repo_copies(env, s, &ctx, &look);
    timed("repos", t);
    let roots = s.repo_roots.clone().unwrap_or_else(|| default_repo_roots(&scan.repos, &env.home));
    let t = Instant::now();
    let (code, code_repos) = sweep_code_folder(&roots, scan.registry_ok, &scan.repos, env, s, &ctx, &look);
    timed("codeFolder", t);
    let t = Instant::now();
    let scratch = sweep_scratch(ctx.scratch_root.as_deref(), &ctx, &look);
    timed("scratch", t);
    let mut visited: Vec<&Repo> = Vec::new();
    for r in scan.repos.iter().chain(code_repos.iter()) {
        if let Some(i) = visited.iter().position(|v| v.real_repo == r.real_repo) {
            visited[i] = r;
        } else {
            visited.push(r);
        }
    }
    let t = Instant::now();
    let records = sweep_records(&visited);
    timed("records", t);
    let t = Instant::now();
    let playwright = sweep_playwright(env.playwright_root.as_deref(), &visited, &look);
    timed("playwright", t);
    let t = Instant::now();
    let rebuild = sweep_rebuildables(&visited, &scan.listed, &ctx, &look);
    timed("rebuild", t);
    let t = Instant::now();
    let tests = sweep_test_folders(&s.test_dirs, &look);
    timed("tests", t);
    let t = Instant::now();
    let caches = sweep_module_caches(&s.module_cache_dirs, &visited, &look);
    timed("caches", t);
    let t = Instant::now();
    let uv = sweep_uv(&look, now);
    timed("uv", t);
    let t = Instant::now();
    let vm = sweep_vm(&env.app_support, &look, ctx.uid);
    timed("vm", t);
    let t = Instant::now();
    let dev = sweep_dev_caches(&if s.dev_caches { platform::dev_cache_dirs() } else { vec![] }, &look, ctx.uid);
    timed("devCaches", t);
    let temp_on = !s.temp_prefixes.is_empty() || s.temp_unlisted;
    let t = Instant::now();
    let user_temp = if temp_on { env.user_temp.clone() } else { None };
    let mut temp = sweep_temp(user_temp.as_deref(), false, &[], s, env, &ctx);
    timed("temp", t);
    if temp_on {
        if let Some(shared) = &env.shared_temp {
            let t = Instant::now();
            temp = merge_temp(temp, sweep_temp(Some(shared), true, &[ctx.scratch_root.clone(), user_temp.clone()], s, env, &ctx));
            timed("sharedTemp", t);
        }
    }
    let low_space = look.low_space;
    drop(look);
    let cache_hits = cache.borrow().hits.iter().map(|(k, v)| (k.clone(), *v)).collect();
    cache.borrow_mut().save(now);
    let rules = vec![
        ("chrome", "chrome", chrome),
        ("repos", "worktrees", scan.out),
        ("codeFolder", "worktrees", code),
        ("scratch", "scratch", scratch),
        ("rebuild", "rebuildables", rebuild),
        ("tests", "tests", tests),
        ("caches", "caches", caches),
        ("uv", "uv", uv),
        ("playwright", "playwright", playwright),
        ("records", "records", records),
        ("devCaches", "devcaches", dev),
        ("temp", "temp", temp),
        ("vm", "vm", vm),
    ];
    RunOut { cache_hits, rules, finders, free_pct, low_space, settings_problems: problems }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scratch_groups_and_pids() {
        assert!(scratch_group("-Users-x") && scratch_group("s") && scratch_group("C--x") && !scratch_group("sx") && !scratch_group("abc"));
        assert_eq!(pid_prefix("123-a"), Some(123));
        assert_eq!(pid_prefix("123-"), None);
        assert_eq!(pid_prefix("x-1"), None);
        assert!(is_hash("0123abcd") && !is_hash("0123abc") && !is_hash("0123abcg"));
    }
}
