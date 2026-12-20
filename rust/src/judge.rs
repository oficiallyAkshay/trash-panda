//! The one judge, as src/judge.mjs: each kind's checks in the same order, with
//! the same keep reasons. A check that fails or cannot run keeps the item. The
//! judge removes nothing, and nothing in this program removes anything.

use crate::cache::Verdict as CachedVerdict;
use crate::owners::{Answer, Item, Owners, SharedCache};
use crate::platform::{Proc, OPEN_FILES_FAILED, PROCESSES_FAILED};
use crate::sha;
use crate::sys::{self, Exec, Fail, St};
use std::cell::OnceCell;
use std::collections::HashSet;

// ── git ─────────────────────────────────────────────────────────────────────

const GIT_SAFE: [&str; 7] = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never"];
const GIT_POINTERS: [&str; 7] = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE", "GIT_CONFIG_PARAMETERS"];

/// `git(args)`: its output, trimmed; `guarded` is `guardedGit` (no hook, no prompt, no pointer variable).
pub fn git(args: &[&str], guarded: bool) -> Result<String, Fail> {
    let mut all: Vec<String> = Vec::new();
    if guarded {
        all.extend(GIT_SAFE.iter().map(|s| s.to_string()));
    }
    all.extend(args.iter().map(|s| s.to_string()));
    let o = if guarded { Exec { env_add: &[("GIT_TERMINAL_PROMPT", "0")], env_remove: &GIT_POINTERS, timeout_ms: 60_000 } } else { Exec::default() };
    match sys::exec("git", &all, &o) {
        Ok(out) => Ok(out.stdout.trim().to_string()),
        Err(e) => Err(Fail { msg: e.msg, code: e.code.map(|c| c.to_string()) }),
    }
}

#[derive(Clone, Debug, Default)]
pub struct WtRec {
    pub path: String,
    pub head_sha: Option<String>,
    pub branch: Option<String>,
    pub detached: bool,
    pub prunable: bool,
    pub locked: bool,
}

/// `git worktree list --porcelain`, as src/worktree-git.mjs parses it.
pub fn parse_worktrees(text: &str) -> Vec<WtRec> {
    let mut out = Vec::new();
    let mut cur: Option<WtRec> = None;
    for raw in text.split('\n') {
        let line = raw.trim_end();
        if let Some(p) = line.strip_prefix("worktree ") {
            if let Some(c) = cur.take() {
                out.push(c);
            }
            cur = Some(WtRec { path: p.to_string(), ..WtRec::default() });
        } else if let Some(c) = cur.as_mut() {
            if let Some(h) = line.strip_prefix("HEAD ") {
                c.head_sha = Some(h.to_string());
            } else if line.starts_with("branch ") {
                c.branch = Some(line.get("branch refs/heads/".len()..).unwrap_or("").to_string());
            } else if line == "detached" {
                c.detached = true;
            } else if line.starts_with("prunable") {
                c.prunable = true;
            } else if line == "locked" || line.starts_with("locked ") {
                c.locked = true;
            }
        }
    }
    if let Some(c) = cur {
        out.push(c);
    }
    out
}

fn is_sha(s: &str) -> bool {
    (40..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() + 0 && i + 2 <= b.len() - 1 {
            if let Ok(v) = u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("zz"), 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// True when a remote of the copy at `path` is a folder on this disk at or under `dir`.
fn remote_is_under(path: &str, remote: &str, dir: &str, guarded: bool) -> Result<bool, Fail> {
    let url = git(&["-C", path, "remote", "get-url", remote], guarded)?;
    let url = url.trim();
    let host_like = url.find(':').is_some_and(|i| i > 0 && !url[..i].contains('/'));
    let drive = url.len() >= 3 && url.as_bytes()[0].is_ascii_alphabetic() && url.as_bytes()[1] == b':' && matches!(url.as_bytes()[2], b'/' | b'\\');
    if !url.starts_with("file://") && host_like && !drive {
        return Ok(false);
    }
    let p = if let Some(rest) = url.strip_prefix("file://") { percent_decode(rest.strip_prefix("localhost").unwrap_or(rest)) } else { sys::resolve(path, url) };
    let real = sys::realpath(&p)?;
    Ok(sys::within(&real, dir))
}

/// Commits on `revs` no branch of any live remote holds (`git ls-remote`); None when a remote could not be read.
pub fn commits_missing_from_live_remote(path: &str, guarded: bool, revs: &[&str], doomed: Option<&str>, any_only: bool) -> Option<i64> {
    let inner = || -> Result<Option<i64>, Fail> {
        let remotes = git(&["-C", path, "remote"], guarded)?;
        let mut shas: Vec<String> = Vec::new();
        for r in remotes.split('\n').filter(|s| !s.is_empty()) {
            if let Some(d) = doomed {
                if remote_is_under(path, r, d, guarded)? {
                    continue;
                }
            }
            for line in git(&["-C", path, "ls-remote", "--heads", r], guarded)?.split('\n') {
                let sha = line.split(char::is_whitespace).next().unwrap_or("");
                if is_sha(sha) {
                    shas.push(sha.to_string());
                }
            }
        }
        let mut args: Vec<&str> = vec!["-C", path, "rev-list", "--ignore-missing", "--count"];
        if any_only {
            args.push("--max-count=1");
        }
        args.extend_from_slice(revs);
        args.push("--not");
        args.extend(shas.iter().map(|s| s.as_str()));
        let out = git(&args, guarded)?;
        let digits: String = out.trim_start().chars().take_while(|c| c.is_ascii_digit()).collect();
        Ok(digits.parse::<i64>().ok())
    };
    inner().ok().flatten()
}

// ── one look at the machine ─────────────────────────────────────────────────

pub struct Look {
    pub cwds: Option<Vec<String>>,
    pub open: Option<Vec<String>>,
    pub procs: Option<Vec<Proc>>,
    pub owners: Option<Owners>,
    pub low_space: bool,
    open_index: OnceCell<HashSet<String>>,
    procs_text: OnceCell<String>,
}

impl Look {
    pub fn new(cwds: Option<Vec<String>>, open: Option<Vec<String>>, procs: Option<Vec<Proc>>, owners: Option<Owners>, low_space: bool) -> Self {
        Look { cwds, open, procs, owners, low_space, open_index: OnceCell::new(), procs_text: OnceCell::new() }
    }
    /// `holdsAny(openPaths, root)`; false when the list is unknown (callers check that first).
    pub fn holds_any(&self, root: &str) -> bool {
        let Some(open) = &self.open else { return false };
        self.open_index.get_or_init(|| sys::inside_index(open)).contains(root)
    }
    pub fn named_by_process(&self, roots: &[String]) -> bool {
        let Some(procs) = &self.procs else { return false };
        let text = self.procs_text.get_or_init(|| procs.iter().map(|p| p.args.as_str()).collect::<Vec<_>>().join("\n"));
        roots.iter().any(|r| text.contains(r.as_str()))
    }
}

/// `dirHasLiveCwd`: Some(true) when a working folder is in `dir`, None when unknown.
pub fn dir_has_live_cwd(cwds: &Option<Vec<String>>, dir: &str) -> Option<bool> {
    let cwds = cwds.as_ref()?;
    let mut roots = vec![dir.trim_end_matches('/').to_string()];
    if let Ok(r) = sys::realpath(dir) {
        let r = r.trim_end_matches('/').to_string();
        if !roots.contains(&r) {
            roots.push(r);
        }
    }
    Some(cwds.iter().any(|c| roots.iter().any(|r| sys::within(c, r))))
}

/// What keeps a path in use, or None.
fn in_use(path: &str, look: &Look) -> Result<Option<String>, Fail> {
    if dir_has_live_cwd(&look.cwds, path) != Some(false) {
        return Ok(Some("a process is inside, or that could not be checked".into()));
    }
    if look.open.is_none() {
        return Ok(Some("open files could not be checked".into()));
    }
    let roots = vec![path.to_string(), sys::realpath(path)?];
    if roots.iter().any(|r| look.holds_any(r)) {
        return Ok(Some("a process has a file open inside".into()));
    }
    if look.procs.is_none() {
        return Ok(Some("processes could not be checked".into()));
    }
    if look.named_by_process(&roots) {
        return Ok(Some("a live process names it".into()));
    }
    Ok(None)
}

fn plain_dir(path: &str) -> Result<Option<String>, Fail> {
    let st = sys::lstat(path)?;
    Ok((st.is_symlink() || !st.is_dir()).then(|| "not a plain directory".into()))
}

// ── the verdict ─────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Default)]
pub struct Verdict {
    /// Why it stays; None when it goes.
    pub keep: Option<String>,
    /// The keep came from a check that failed, with its code.
    pub error: Option<Fail>,
    pub remove: String,
    pub reader: Option<String>,
    pub bytes: Option<f64>,
    pub idle: bool,
}

impl Verdict {
    fn keep(why: impl Into<String>) -> Self {
        Verdict { keep: Some(why.into()), ..Verdict::default() }
    }
    fn fail(f: Fail) -> Self {
        Verdict { keep: Some(f.msg.clone()), error: Some(f), ..Verdict::default() }
    }
    pub fn goes(&self) -> bool {
        self.keep.is_none()
    }
}

macro_rules! check {
    ($e:expr) => {
        match $e {
            Ok(None) => {}
            Ok(Some(k)) => return Verdict::keep(k),
            Err(f) => return Verdict::fail(f),
        }
    };
}

/// What every kind shares: the run's time, idle rule, boot time and cache.
pub struct Ctx {
    pub now: f64,
    pub idle_days: f64,
    pub boot_ms: f64,
    pub scratch_root: Option<String>,
    pub uid: u32,
    pub cache: SharedCache,
}

const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

impl Ctx {
    pub fn backstop(&self) -> f64 {
        self.boot_ms.max(self.now - self.idle_days * DAY_MS)
    }
}

// ── owners ──────────────────────────────────────────────────────────────────

fn sessions_readable(look: &Look) -> Option<String> {
    look.owners.is_none().then(|| "session records unreadable".into())
}

fn scratch_session_of(path: &str, scratch_root: Option<&str>) -> Option<Item> {
    let root = sys::realpath(scratch_root?).ok()?;
    let real = sys::realpath(path).ok()?;
    if !sys::is_inside(&real, &root) {
        return None;
    }
    let mut parts = real[root.len() + 1..].split('/');
    let group = parts.next()?;
    let name = parts.next()?;
    if name.is_empty() {
        return None;
    }
    Some(Item { path: sys::join(&sys::join(&root, group), name), id: Some(name.to_string()), short_scratch: (group == "s").then(|| name.to_string()) })
}

/// Keeps an item whose session is not over; Some(reader) in `over` when a reader knew it to be over.
fn session_over(own: &Item, ctx: &Ctx, look: &Look, over: &mut Option<Option<String>>) -> Result<Option<String>, Fail> {
    let owners = look.owners.as_ref().expect("sessions_readable ran first");
    let around = scratch_session_of(&own.path, ctx.scratch_root.as_deref());
    for (item, proves) in [(Some(own.clone()), true), (around, false)] {
        let Some(item) = item else { continue };
        let (answer, reader) = owners.ask(&item).map_err(Fail::new)?;
        if let Answer::No(why) = answer {
            return Ok(Some(why));
        }
        if proves && answer == Answer::Yes {
            *over = Some(reader);
        }
    }
    Ok(None)
}

// ── unsaved work ────────────────────────────────────────────────────────────

pub const DIRTY_REASON: &str = "uncommitted or untracked files";
const IGNORED_REASON: &str = "ignored files outside caches";
const CACHE_SEGMENTS: [&str; 6] = ["node_modules", "coverage", ".nyc_output", "graphify-out", "__pycache__", ".pytest_cache"];

fn read_status(path: &str, guarded: bool) -> Result<Vec<String>, Fail> {
    let out = git(&["--no-optional-locks", "-C", path, "status", "--porcelain", "-z", "--ignored=matching", "--untracked-files=all"], guarded)?;
    Ok(out.split('\0').filter(|s| !s.is_empty()).map(String::from).collect())
}

fn files_that_keep(lines: Option<&[String]>) -> Option<&'static str> {
    let Some(lines) = lines else { return Some(DIRTY_REASON) };
    if lines.iter().any(|l| !l.starts_with("!! ")) {
        return Some(DIRTY_REASON);
    }
    if lines.iter().any(|l| !CACHE_SEGMENTS.contains(&sys::basename(&l[3..]).as_str())) {
        return Some(IGNORED_REASON);
    }
    None
}

/// A `.git` below the top (a nested repository) or a link resolving outside; never follows a link.
fn nested_repo_or_link_out(dir: &str) -> Option<String> {
    let run = || -> Result<Option<String>, Fail> {
        let real_dir = sys::realpath(dir)?;
        let mut stack = vec![dir.to_string()];
        while let Some(cur) = stack.pop() {
            for ent in sys::readdir(&cur)? {
                let p = sys::join(&cur, &ent.name);
                if ent.name == ".git" && cur != dir {
                    return Ok(Some("a nested repository".into()));
                }
                if ent.is_symlink {
                    match sys::realpath(&p) {
                        Err(_) => return Ok(Some("a link out".into())),
                        Ok(t) if !sys::within(&t, &real_dir) => return Ok(Some("a link out".into())),
                        _ => {}
                    }
                } else if ent.is_dir && !(ent.name == ".git" && cur == dir) {
                    stack.push(p);
                }
            }
        }
        Ok(None)
    };
    run().unwrap_or_else(|_| Some("files unreadable".into()))
}

// ── idle ────────────────────────────────────────────────────────────────────

/// True when `path` or anything inside but `skip` changed after `since`, or could not be read.
fn changed_since(path: &str, since: f64, skip: Option<&str>) -> bool {
    let mut stack = vec![path.to_string()];
    while let Some(cur) = stack.pop() {
        let Ok(st) = sys::lstat(&cur) else { return true };
        if st.mtime_ms.max(st.ctime_ms) > since {
            return true;
        }
        if st.is_dir() {
            let Ok(names) = sys::readdir_names(&cur) else { return true };
            for n in names {
                let c = sys::join(&cur, &n);
                if Some(c.as_str()) != skip {
                    stack.push(c);
                }
            }
        }
    }
    false
}

fn idle_long_enough(path: &str, since: f64, skip: Option<&str>) -> bool {
    if changed_since(path, since, skip) {
        return false;
    }
    match git(&["-C", path, "rev-parse", "--absolute-git-dir"], false) {
        Ok(admin) => ["HEAD", "logs/HEAD"].iter().map(|f| sys::join(&admin, f)).all(|f| !sys::exists(&f) || !changed_since(&f, since, None)),
        Err(_) => false,
    }
}

// ── Chrome copies ───────────────────────────────────────────────────────────

fn is_chrome(args: &str) -> bool {
    let exe = args.split(" -").next().unwrap_or("").trim_end();
    ["Google Chrome", "Chromium"].iter().any(|n| exe == *n || exe.ends_with(&format!("/{n}")))
}

pub fn judge_chrome(path: &str, look: &Look) -> Verdict {
    if look.open.is_none() {
        return Verdict::keep(OPEN_FILES_FAILED);
    }
    if look.procs.is_none() {
        return Verdict::keep(PROCESSES_FAILED);
    }
    check!(plain_dir(path));
    if look.holds_any(path) {
        return Verdict::keep("a process has a file open inside");
    }
    let st = match sys::lstat(path) {
        Ok(s) => s,
        Err(f) => return Verdict::fail(f),
    };
    let made = st.birth_ms.max(st.ctime_ms);
    if look.procs.as_ref().unwrap().iter().any(|p| is_chrome(&p.args) && p.start_ms <= made + 5000.0) {
        return Verdict::keep("a Chrome started before it is running");
    }
    Verdict::default()
}

pub fn judge_vm(path: &str, look: &Look) -> Verdict {
    check!(in_use(path, look));
    Verdict::default()
}

pub fn judge_dev_cache(path: &str, look: &Look) -> Verdict {
    if !look.low_space {
        return Verdict::keep("space is not low");
    }
    check!(plain_dir(path));
    check!(in_use(path, look));
    Verdict::default()
}

const UV_ENTRY_IDLE_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

pub fn judge_uv_entry(path: &str, look: &Look, links: &[String], now: f64) -> Verdict {
    if !look.low_space {
        return Verdict::keep("space is not low");
    }
    check!(plain_dir(path));
    check!(in_use(path, look));
    if links.iter().any(|l| look.holds_any(l) || look.named_by_process(std::slice::from_ref(l))) {
        return Verdict::keep("a live process names an environment linked to it");
    }
    match sys::lstat(path) {
        Ok(st) if now - st.mtime_ms < UV_ENTRY_IDLE_MS => Verdict::keep("changed in the last day"),
        Ok(_) => Verdict::default(),
        Err(f) => Verdict::fail(f),
    }
}

// ── replaceable: caches ─────────────────────────────────────────────────────

pub const LOCKFILES: [&str; 6] = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"];

pub fn judge_module_cache(name: &str, orig: &str, path: &str, repo_paths: &[String], look: &Look) -> Verdict {
    if look.cwds.is_none() || look.open.is_none() {
        return Verdict::keep(OPEN_FILES_FAILED);
    }
    for p in repo_paths {
        let link = sys::join(p, "node_modules");
        if let Ok(st) = sys::lstat(&link) {
            if st.is_symlink() {
                if let Ok(t) = sys::readlink(&link) {
                    if sys::within(&sys::resolve(&sys::dirname(&link), &t), orig) {
                        return Verdict::keep("a repository links to it");
                    }
                }
            }
        }
    }
    for p in repo_paths {
        for f in LOCKFILES {
            if let Ok(bytes) = std::fs::read(sys::join(p, f)) {
                let mut h = sha::new("sha256");
                h.update(&bytes);
                if sha::hex(&h.digest()).starts_with(&name.to_lowercase()) {
                    return Verdict::keep("a repository's lockfile hash needs it");
                }
            }
        }
    }
    if dir_has_live_cwd(&look.cwds, path) != Some(false) || look.holds_any(path) {
        return Verdict::keep("in use, or an install runs in it");
    }
    Verdict::default()
}

pub fn judge_playwright(path: &str, name: &str, needed: &HashSet<String>, look: &Look) -> Verdict {
    if look.open.is_none() {
        return Verdict::keep(OPEN_FILES_FAILED);
    }
    if needed.contains(name) {
        return Verdict::keep("needed by an installed playwright");
    }
    if look.holds_any(path) {
        return Verdict::keep("in use");
    }
    Verdict::default()
}

// ── worktrees ───────────────────────────────────────────────────────────────

pub struct Repo {
    pub real_repo: String,
    pub real_wt_root: Option<String>,
    pub protected: HashSet<String>,
    pub records: Vec<WtRec>,
    pub top_names: std::cell::RefCell<Option<Option<Vec<String>>>>,
}

const HALF_DONE: [&str; 6] = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"];

fn head_held(dir: &str, guarded: bool) -> Result<bool, Fail> {
    Ok(!git(&["-C", dir, "for-each-ref", "--count=1", "--contains", "HEAD", "refs/heads", "refs/tags", "refs/remotes"], guarded)?.is_empty())
}

/// What of a linked worktree's git state changes with a commit, checkout or staging, and its top folder.
fn fingerprint(path: &str) -> Option<String> {
    let dotgit = std::fs::read_to_string(sys::join(path, ".git")).ok()?;
    let line = dotgit.lines().find_map(|l| l.strip_prefix("gitdir: ").filter(|r| !r.is_empty()))?;
    let git_dir = sys::resolve(path, line.trim());
    let stamp = |p: &str| -> Option<String> {
        let st = sys::stat(p).ok()?;
        Some(format!("{}:{}", crate::json::num_text(st.mtime_ms), st.size))
    };
    let log = sys::join(&git_dir, "logs/HEAD");
    let head = std::fs::read_to_string(sys::join(&git_dir, "HEAD")).ok()?;
    let parts = [head.trim().to_string(), stamp(&sys::join(&git_dir, "HEAD"))?, stamp(&sys::join(&git_dir, "index"))?, if sys::exists(&log) { stamp(&log)? } else { String::new() }, crate::json::num_text(sys::stat(path).ok()?.mtime_ms)];
    Some(parts.join("|"))
}

fn cached_keep(path: &str, ctx: &Ctx, print: &Option<String>) -> Option<String> {
    let print = print.as_ref()?;
    let hit = ctx.cache.borrow().verdicts.get(path).cloned()?;
    if &hit.print != print || ctx.now - hit.at >= crate::cache::VERDICT_MAX_AGE_MS {
        return None;
    }
    ctx.cache.borrow_mut().hit("verdicts");
    Some(hit.keep)
}

fn clean_copy(path: &str, ctx: &Ctx) -> Option<String> {
    let before = fingerprint(path);
    if let Some(k) = cached_keep(path, ctx, &before) {
        return Some(k);
    }
    let lines = read_status(path, false).ok();
    let why = files_that_keep(lines.as_deref()).map(String::from).or_else(|| nested_repo_or_link_out(path));
    let mut c = ctx.cache.borrow_mut();
    c.verdicts.remove(path);
    if let (Some(w), Some(_), Some(b)) = (&why, &lines, &before) {
        if fingerprint(path).as_ref() == Some(b) {
            c.verdicts.set(path, CachedVerdict { print: b.clone(), keep: w.clone(), at: ctx.now });
        }
    }
    why
}

pub fn judge_worktree(rec: &WtRec, repo: &Repo, ctx: &Ctx, look: &Look) -> Verdict {
    let path = rec.path.as_str();
    if let Some(k) = sessions_readable(look) {
        return Verdict::keep(k);
    }
    match sys::lstat(&sys::join(path, ".git")) {
        Ok(st) if st.is_file() => {}
        _ => return Verdict::keep("not a linked worktree"),
    }
    if rec.locked {
        return Verdict::keep("locked");
    }
    if rec.prunable {
        return Verdict::keep("registration only");
    }
    let mut over = None;
    check!(session_over(&Item { path: path.into(), ..Item::default() }, ctx, look, &mut over));
    if !rec.detached && rec.branch.as_ref().is_some_and(|b| repo.protected.contains(b)) {
        return Verdict::keep("default branch");
    }
    check!(in_use(path, look));
    let git_dir = match git(&["-C", path, "rev-parse", "--absolute-git-dir"], false) {
        Ok(d) => d,
        Err(f) => return Verdict::fail(f),
    };
    if HALF_DONE.iter().any(|n| sys::exists(&sys::join(&git_dir, n))) {
        return Verdict::keep("a git operation is half done");
    }
    if rec.detached {
        match head_held(path, false) {
            Ok(false) => return Verdict::keep("detached HEAD that no ref holds"),
            Err(f) => return Verdict::fail(f),
            _ => {}
        }
    }
    if let Some(k) = cached_keep(path, ctx, &fingerprint(path)) {
        return Verdict::keep(k);
    }
    if over.is_none() && !idle_long_enough(path, ctx.backstop(), None) {
        return Verdict::keep("no session owns it, and it changed since the last restart and within the idle days, or that could not be checked");
    }
    if let Some(k) = clean_copy(path, ctx) {
        return Verdict::keep(k);
    }
    let reader = over.clone().flatten();
    let first = if over.is_some() { "its session is over" } else { "no session owns it and it was unchanged since the last restart or for the idle days" };
    Verdict { remove: format!("{first}, it is clean, and the repository keeps its commits"), reader, ..Verdict::default() }
}

// ── rebuildable folders ─────────────────────────────────────────────────────

pub struct Rebuild<'a> {
    pub wt: &'a str,
    pub name: &'a str,
    pub rec: &'a WtRec,
    pub owned: bool,
}

pub fn judge_rebuildable(it: &Rebuild, ctx: &Ctx, look: &Look) -> Verdict {
    if look.cwds.is_none() || look.open.is_none() {
        return Verdict::keep(OPEN_FILES_FAILED);
    }
    let folder = sys::join(it.wt, it.name);
    let st = match sys::lstat(&folder) {
        Ok(s) => s,
        Err(f) => return Verdict::fail(f),
    };
    if st.is_symlink() {
        return Verdict::keep("a link");
    }
    if !st.is_dir() {
        return Verdict::keep("not a directory");
    }
    if it.rec.locked {
        return Verdict::keep("locked");
    }
    if it.rec.prunable {
        return Verdict::keep("registration only");
    }
    if dir_has_live_cwd(&look.cwds, it.wt) != Some(false) || look.holds_any(it.wt) {
        return Verdict::keep("in use");
    }
    let files: Vec<String> = if it.name == "node_modules" {
        vec!["package.json".into(), LOCKFILES.iter().find(|f| sys::exists(&sys::join(it.wt, f))).map(|s| s.to_string()).unwrap_or_else(|| "no-lockfile".into())]
    } else {
        vec!["Package.swift".into(), "Package.resolved".into()]
    };
    let mut idle = false;
    if idle_long_enough(it.wt, ctx.backstop(), Some(&folder)) {
        if !files.iter().all(|f| sys::exists(&sys::join(it.wt, f))) {
            return Verdict::keep("package file or lockfile missing");
        }
        idle = true;
    } else if !look.low_space && !it.owned {
        return Verdict::keep("no owner and space is not low");
    } else {
        match git(&["--no-optional-locks", "-C", it.wt, "status", "--porcelain", "--untracked-files=all"], false) {
            Ok(s) if s.is_empty() => {}
            _ => return Verdict::keep("unfinished: local changes"),
        }
    }
    if git(&["-C", it.wt, "check-ignore", "-q", it.name], false).is_err() {
        return Verdict::keep("not ignored by git");
    }
    match git(&["-C", it.wt, "ls-files", "--", it.name], false) {
        Ok(s) if s.is_empty() => {}
        _ => return Verdict::keep("git tracks files in it"),
    }
    if !idle {
        for f in &files {
            let ok = git(&["-C", it.wt, "ls-files", "--error-unmatch", "--", f], false).is_ok() && git(&["--no-optional-locks", "-C", it.wt, "status", "--porcelain", "--", f], false).is_ok_and(|s| s.is_empty());
            if !ok {
                return Verdict::keep("package file or lockfile not committed and unchanged");
            }
        }
    }
    Verdict { idle, ..Verdict::default() }
}

// ── test folders ────────────────────────────────────────────────────────────

pub fn judge_test_folder(path: &str, pid: i64, look: &Look) -> Verdict {
    if look.open.is_none() {
        return Verdict::keep(OPEN_FILES_FAILED);
    }
    if sys::is_alive(pid) {
        return Verdict::keep(format!("process {pid} is running"));
    }
    if look.holds_any(path) {
        return Verdict::keep("a process has a file open inside");
    }
    Verdict::default()
}

// ── the walk of a folder that may go ────────────────────────────────────────

pub const HELD_OPEN: &str = "a process has it open or works inside";
pub const LIVE_CHILD: &str = "holds the folder of a running process";
const TOO_YOUNG: &str = "changed too recently";
const OTHER_USERS_FILE: &str = "holds a file of another user";
const BARE_PARTS: [&str; 3] = ["head", "objects", "refs"];
const NO_REMOVE_FLAGS: &str = "+uchg,schg,uappnd,sappnd,sunlnk";

/// For many entries, one find each 500: which carry a file flag that forbids rm.
pub fn system_protected_many(paths: &[String]) -> std::collections::HashMap<String, bool> {
    let mut answers = std::collections::HashMap::new();
    for part in paths.chunks(500) {
        let mut args: Vec<String> = part.to_vec();
        args.extend(["-flags", NO_REMOVE_FLAGS, "-print0", "-prune"].iter().map(|s| s.to_string()));
        let Ok(out) = sys::exec("/usr/bin/find", &args, &Exec { timeout_ms: 600_000, ..Exec::default() }) else { continue };
        let tops: HashSet<&String> = part.iter().collect();
        for p in part {
            answers.insert(p.clone(), false);
        }
        for hit in out.stdout.split('\0').filter(|s| !s.is_empty()) {
            let mut h = hit.to_string();
            while !tops.contains(&h) && sys::dirname(&h) != h {
                h = sys::dirname(&h);
            }
            if tops.contains(&h) {
                answers.insert(h, true);
            }
        }
    }
    answers
}

pub struct Seen {
    pub is_dir: bool,
    pub checkouts: Vec<String>,
    pub bares: Vec<String>,
    pub bytes: f64,
}

/// One walk: Err(keep reason) or what it saw. A folder that cannot be read fails the check.
pub fn inspect(path: &str, cutoff: f64, uid: u32, flags: Option<&std::collections::HashMap<String, bool>>) -> Result<Result<Seen, String>, Fail> {
    let top = sys::lstat(path)?;
    if !top.is_dir() && !top.is_file() {
        return Ok(Err("a link, socket or pipe".into()));
    }
    if top.uid != uid {
        return Ok(Err("owned by another user".into()));
    }
    let mut checkouts = Vec::new();
    let mut bares = Vec::new();
    let mut stack: Vec<(String, St, bool)> = vec![(path.to_string(), top.clone(), false)];
    let mut linked: HashSet<u64> = HashSet::new();
    let mut bytes = 0.0;
    while let Some((at, st, in_git)) = stack.pop() {
        if st.birth_ms.max(st.ctime_ms).max(st.mtime_ms) >= cutoff {
            return Ok(Err(TOO_YOUNG.into()));
        }
        if st.dev != top.dev {
            return Ok(Err("holds another volume".into()));
        }
        if st.uid != uid {
            return Ok(Err(OTHER_USERS_FILE.into()));
        }
        if st.nlink < 2 || st.is_dir() || !linked.contains(&st.ino) {
            bytes += st.blocks as f64 * 512.0;
        }
        if st.nlink > 1 {
            linked.insert(st.ino);
        }
        if !st.is_dir() {
            continue;
        }
        let names = sys::readdir_names(&at)?;
        let lower: HashSet<String> = names.iter().map(|n| n.to_lowercase()).collect();
        if !in_git && sys::basename(&at).to_lowercase() != ".git" && BARE_PARTS.iter().all(|n| lower.contains(*n)) {
            bares.push(at.clone());
        }
        for n in &names {
            let child = sys::join(&at, n);
            let is_git = n.to_lowercase() == ".git";
            if is_git {
                checkouts.push(at.clone());
            }
            let cst = sys::lstat(&child)?;
            stack.push((child, cst, in_git || is_git));
        }
    }
    let protected = match flags.and_then(|f| f.get(path)) {
        Some(v) => *v,
        None => system_protected_many(&[path.to_string()]).get(path) == Some(&true),
    };
    if protected {
        return Ok(Err("the system protects it from removal".into()));
    }
    Ok(Ok(Seen { is_dir: top.is_dir(), checkouts, bares, bytes }))
}

// ── git checkouts inside a folder that may go ───────────────────────────────

const UNCHECKED: &str = "a git checkout that could not be checked";
const NO_REMOTE: &str = "a git checkout with no remote";

fn names_no_remote(git_dir: &str) -> bool {
    match std::fs::read_to_string(sys::join(git_dir, "config")) {
        Ok(t) => !t.lines().any(|l| {
            let l = l.trim_start().to_lowercase();
            l.starts_with("[remote") || l.starts_with("[include")
        }),
        Err(_) => false,
    }
}

fn unsafe_key(key: &str) -> bool {
    if ["filter.", "include", "url.", "credential.", "protocol."].iter().any(|p| key.starts_with(p)) {
        return true;
    }
    if ["core.sshcommand", "core.gitproxy", "core.alternaterefscommand", "core.worktree"].contains(&key) {
        return true;
    }
    if let Some(rest) = key.strip_prefix("remote.") {
        return [".uploadpack", ".receivepack", ".vcs", ".proxy"].iter().any(|s| rest.ends_with(s));
    }
    false
}

fn worktree_outside(dir: &str, entry: &str) -> Result<bool, Fail> {
    let trees = parse_worktrees(&git(&["-C", dir, "worktree", "list", "--porcelain"], true)?);
    Ok(trees.iter().skip(1).any(|t| !t.prunable && !sys::within(&t.path, entry)))
}

/// The unsaved work of every git checkout and bare repository inside `entry`.
fn checkouts_saved(entry: &str, real_root: &str, seen: &Seen, worktrees_out: &mut Vec<(String, String)>) -> Result<Option<String>, Fail> {
    if seen.checkouts.iter().any(|d| names_no_remote(&sys::join(d, ".git"))) || seen.bares.iter().any(|d| names_no_remote(d)) {
        return Ok(Some(NO_REMOTE.into()));
    }
    for dir in seen.checkouts.iter().chain(seen.bares.iter()) {
        if !seen.bares.contains(dir) {
            let dg = sys::lstat(&sys::join(dir, ".git"))?;
            if !dg.is_dir() && !dg.is_file() {
                return Ok(Some(UNCHECKED.into()));
            }
        }
        let keys = git(&["-C", dir, "config", "--list", "--show-scope", "--name-only"], true)?;
        let unsafe_found = keys.split('\n').any(|line| {
            let mut it = line.splitn(2, '\t');
            let scope = it.next().unwrap_or("");
            let key = it.next().unwrap_or("");
            (scope == "local" || scope == "worktree") && unsafe_key(key)
        });
        if unsafe_found {
            return Ok(Some("git settings that run a command or point elsewhere".into()));
        }
    }
    let mut worktrees: Vec<(String, String)> = Vec::new();
    let mut remote: Vec<(String, Vec<&str>)> = Vec::new();
    let real_entry = sys::realpath(entry)?;
    for dir in &seen.checkouts {
        let out = git(&["-C", dir, "rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], true)?;
        let mut lines = out.split('\n');
        let top = lines.next().unwrap_or("");
        let gd = lines.next().unwrap_or("");
        let cd = lines.next().unwrap_or("");
        if sys::realpath(top)? != sys::realpath(dir)? {
            return Ok(Some(UNCHECKED.into()));
        }
        let status = read_status(dir, true)?;
        if let Some(files) = files_that_keep(Some(&status)) {
            return Ok(Some(if files == DIRTY_REASON { "a git checkout with local changes".into() } else { format!("a git checkout with {files}") }));
        }
        let git_dir = sys::realpath(&sys::resolve(dir, gd))?;
        let common_dir = sys::realpath(&sys::resolve(dir, cd))?;
        let linked = git_dir != common_dir && sys::lstat(&sys::join(dir, ".git"))?.is_file();
        if linked {
            if sys::exists(&sys::join(&git_dir, "locked")) {
                return Ok(Some("a locked git worktree".into()));
            }
            if HALF_DONE.iter().any(|n| sys::exists(&sys::join(&git_dir, n))) {
                return Ok(Some("a git checkout with a half-done operation".into()));
            }
            worktrees.push((dir.clone(), common_dir.clone()));
            if !sys::within(&common_dir, &real_entry) {
                let on_branch = git(&["-C", dir, "symbolic-ref", "-q", "HEAD"], true).unwrap_or_default();
                if on_branch.is_empty() && !head_held(dir, true)? {
                    return Ok(Some("a git checkout with a detached HEAD that no ref holds".into()));
                }
                continue;
            }
        } else if worktree_outside(dir, entry)? {
            return Ok(Some("a git checkout with a worktree outside it".into()));
        }
        remote.push((dir.clone(), if linked { vec!["HEAD"] } else { vec!["--all", "HEAD"] }));
    }
    for dir in &seen.bares {
        if sys::realpath(&git(&["-C", dir, "rev-parse", "--absolute-git-dir"], true)?)? != sys::realpath(dir)? {
            return Ok(Some(UNCHECKED.into()));
        }
        if worktree_outside(dir, entry)? {
            return Ok(Some("a git checkout with a worktree outside it".into()));
        }
        remote.push((dir.clone(), vec!["--all", "HEAD"]));
    }
    for (dir, _) in &remote {
        if git(&["-C", dir, "remote"], true)?.is_empty() {
            return Ok(Some(NO_REMOTE.into()));
        }
    }
    for (dir, revs) in &remote {
        if commits_missing_from_live_remote(dir, true, revs, Some(real_root), true) != Some(0) {
            return Ok(Some("a git checkout with commits its live remote lacks, or an unread remote".into()));
        }
    }
    worktrees.sort_by(|a, b| b.0.len().cmp(&a.0.len()));
    *worktrees_out = worktrees;
    Ok(None)
}

// ── scratch ─────────────────────────────────────────────────────────────────

pub struct ScratchItem<'a> {
    pub path: &'a str,
    pub id: &'a str,
    pub short_scratch: Option<&'a str>,
    pub real_root: &'a str,
}

pub fn judge_scratch(it: &ScratchItem, ctx: &Ctx, look: &Look) -> Verdict {
    check!(plain_dir(it.path));
    if let Some(k) = sessions_readable(look) {
        return Verdict::keep(k);
    }
    let mut over = None;
    let own = Item { path: it.path.into(), id: Some(it.id.into()), short_scratch: it.short_scratch.map(String::from) };
    check!(session_over(&own, ctx, look, &mut over));
    let seen = match inspect(it.path, if over.is_some() { f64::INFINITY } else { ctx.backstop() }, ctx.uid, None) {
        Ok(Ok(s)) => s,
        Ok(Err(k)) => return Verdict::keep(k),
        Err(f) => return Verdict::fail(f),
    };
    check!(in_use(it.path, look));
    let mut worktrees = Vec::new();
    check!(checkouts_saved(it.path, it.real_root, &seen, &mut worktrees));
    let first = if over.is_some() { "its session is over" } else { "nothing in it changed since the last restart or for the idle days" };
    Verdict { remove: format!("{first}, nothing uses it, and no git copy inside holds unsaved work"), reader: over.flatten(), bytes: Some(seen.bytes), ..Verdict::default() }
}

// ── temp entries ────────────────────────────────────────────────────────────

const APP_NAME_STARTS: [&str; 8] = [".", "com.", "org.", "net.", "io.", "notion.", "group.", "claude"];

pub fn is_app_name(name: &str) -> bool {
    let n = name.to_lowercase();
    n == "homed" || n == "temporaryitems" || APP_NAME_STARTS.iter().any(|s| n.starts_with(s))
}

/// What one temp pass's look holds.
pub struct TempLook {
    pub used: HashSet<String>,
    pub procs: Option<Vec<Proc>>,
    pub owners: Option<Owners>,
    pub flags: std::collections::HashMap<String, bool>,
    procs_text: OnceCell<String>,
}

impl TempLook {
    pub fn new(used: HashSet<String>, procs: Option<Vec<Proc>>, owners: Option<Owners>, flags: std::collections::HashMap<String, bool>) -> Self {
        TempLook { used, procs, owners, flags, procs_text: OnceCell::new() }
    }
    fn named_by_process(&self, roots: &[String]) -> bool {
        let Some(procs) = &self.procs else { return false };
        let text = self.procs_text.get_or_init(|| procs.iter().map(|p| p.args.as_str()).collect::<Vec<_>>().join("\n"));
        roots.iter().any(|r| text.contains(r.as_str()))
    }
}

pub struct TempItem<'a> {
    pub path: &'a str,
    pub name: &'a str,
    pub listed: bool,
    pub root_forms: &'a [String],
    pub real_root: &'a str,
}

fn holds_live_child(path: &str) -> Result<bool, Fail> {
    Ok(sys::readdir_names(path)?.iter().any(|n| {
        let digits: String = n.chars().take_while(|c| c.is_ascii_digit()).collect();
        !digits.is_empty() && n[digits.len()..].starts_with('-') && n.len() > digits.len() + 1 && digits.parse::<i64>().map(sys::is_alive).unwrap_or(false)
    }))
}

fn loose_and_free(it: &TempItem, cutoff: f64, ctx: &Ctx, l: &TempLook) -> Result<Result<Seen, String>, Fail> {
    let seen = match inspect(it.path, cutoff, ctx.uid, Some(&l.flags))? {
        Ok(s) => s,
        Err(k) => return Ok(Err(k)),
    };
    if l.used.contains(it.name) {
        return Ok(Err(HELD_OPEN.into()));
    }
    if l.procs.is_none() {
        return Ok(Err("processes could not be checked".into()));
    }
    if l.named_by_process(&it.root_forms.iter().map(|r| sys::join(r, it.name)).collect::<Vec<_>>()) {
        return Ok(Err("a live process names it".into()));
    }
    if seen.is_dir && holds_live_child(it.path)? {
        return Ok(Err(LIVE_CHILD.into()));
    }
    Ok(Ok(seen))
}

pub fn judge_temp(it: &TempItem, ctx: &Ctx, l: &TempLook) -> Verdict {
    if !it.listed && is_app_name(it.name) {
        return Verdict::keep("an app's own name");
    }
    let backstop = ctx.backstop();
    let Some(owners) = &l.owners else { return Verdict::keep("session records unreadable") };
    let over = match owners.ask(&Item { path: it.path.into(), ..Item::default() }) {
        Ok((Answer::No(why), _)) => return Verdict::keep(why),
        Ok((a, _)) => a == Answer::Yes,
        Err(e) => return Verdict::fail(Fail::new(e)),
    };
    let cutoff = if over { f64::INFINITY } else { backstop };
    let seen = match loose_and_free(it, cutoff, ctx, l) {
        Ok(Ok(s)) => s,
        Ok(Err(k)) => return Verdict::keep(k),
        Err(f) => return Verdict::fail(f),
    };
    let mut worktrees = Vec::new();
    check!(checkouts_saved(it.path, it.real_root, &seen, &mut worktrees));
    if !seen.checkouts.is_empty() || !seen.bares.is_empty() {
        match loose_and_free(it, cutoff, ctx, l) {
            Ok(Ok(_)) => {}
            Ok(Err(k)) => return Verdict::keep(k),
            Err(f) => return Verdict::fail(f),
        }
    }
    let _ = worktrees;
    Verdict::default()
}

// ── plain copies ────────────────────────────────────────────────────────────

fn blob_hash(path: &str, size: u64, algo: &str) -> Result<Vec<u8>, Fail> {
    use std::io::Read;
    let mut h = sha::new(algo);
    h.update(format!("blob {size}\0").as_bytes());
    let mut f = std::fs::File::open(path).map_err(|e| Fail::io(e, "open", path))?;
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).map_err(|e| Fail::io(e, "read", path))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.digest())
}

/// The git tree id of `dir` as git would store it, cache folders left out and empty folders dropped.
pub fn folder_tree_id(dir: &str, algo: &str) -> Result<Option<String>, Fail> {
    struct E {
        key: Vec<u8>,
        head: Vec<u8>,
        id: Vec<u8>,
    }
    let mut entries: Vec<E> = Vec::new();
    for ent in sys::readdir(dir)? {
        if CACHE_SEGMENTS.contains(&ent.name.as_str()) {
            continue;
        }
        let p = sys::join(dir, &ent.name);
        let st = sys::lstat(&p)?;
        let (mode, id): (&str, Vec<u8>) = if st.is_symlink() {
            let target = std::fs::read_link(&p).map_err(|e| Fail::io(e, "readlink", &p))?;
            let t = target.as_os_str().as_encoded_bytes().to_vec();
            let mut h = sha::new(algo);
            h.update(format!("blob {}\0", t.len()).as_bytes());
            h.update(&t);
            ("120000", h.digest())
        } else if st.is_dir() {
            let Some(sub) = folder_tree_id(&p, algo)? else { continue };
            ("40000", (0..sub.len() / 2).map(|i| u8::from_str_radix(&sub[2 * i..2 * i + 2], 16).unwrap()).collect())
        } else if st.is_file() {
            (if st.mode & 0o100 != 0 { "100755" } else { "100644" }, blob_hash(&p, st.size, algo)?)
        } else {
            return Err(Fail::new("a file git cannot store"));
        };
        let key = if mode == "40000" { format!("{}/", ent.name) } else { ent.name.clone() };
        entries.push(E { key: key.into_bytes(), head: format!("{mode} {}\0", ent.name).into_bytes(), id });
    }
    if entries.is_empty() {
        return Ok(None);
    }
    entries.sort_by(|a, b| a.key.cmp(&b.key));
    let body: Vec<u8> = entries.iter().flat_map(|e| e.head.iter().chain(e.id.iter()).copied()).collect();
    let mut h = sha::new(algo);
    h.update(format!("tree {}\0", body.len()).as_bytes());
    h.update(&body);
    Ok(Some(sha::hex(&h.digest())))
}

pub const UNMATCHED_COPY: &str = "its files match no commit on the remote";

pub fn judge_plain_copy(path: &str, id: &str, repo: &Repo, ctx: &Ctx, look: &Look) -> Verdict {
    check!(plain_dir(path));
    if sys::exists(&sys::join(path, ".git")) {
        return Verdict::keep("it has a git link");
    }
    if let Some(k) = sessions_readable(look) {
        return Verdict::keep(k);
    }
    let mut over = None;
    check!(session_over(&Item { path: path.into(), id: Some(id.into()), short_scratch: None }, ctx, look, &mut over));
    check!(in_use(path, look));
    if changed_since(path, ctx.backstop(), None) {
        return Verdict::keep("something in it changed since the last restart and within the idle days, or that could not be checked");
    }
    if let Some(k) = nested_repo_or_link_out(path) {
        return Verdict::keep(k);
    }
    let algo = git(&["-C", &repo.real_repo, "rev-parse", "--show-object-format"], true).unwrap_or_else(|_| "sha1".into());
    let algo = if algo.is_empty() { "sha1".to_string() } else { algo };
    let tree = match folder_tree_id(path, &algo) {
        Ok(Some(t)) => t,
        Ok(None) => return Verdict::keep("an empty folder"),
        Err(f) => return Verdict::fail(f),
    };
    let lines = match git(&["-C", &repo.real_repo, "log", "--remotes", "--format=%T %H"], true) {
        Ok(l) => l,
        Err(f) => return Verdict::fail(f),
    };
    let want = format!("{tree} ");
    let Some(commit) = lines.split('\n').find(|l| l.starts_with(&want)).map(|l| l[want.len()..].to_string()) else { return Verdict::keep(UNMATCHED_COPY) };
    if commits_missing_from_live_remote(&repo.real_repo, true, &[commit.as_str()], None, true) != Some(0) {
        return Verdict::keep("the commit it matches is not on its live remote, or the remote could not be read");
    }
    let short: String = commit.chars().take(12).collect();
    Verdict { remove: format!("a plain copy whose files all match commit {short} on the remote, unchanged since the last restart or for the idle days, and nothing uses it"), reader: over.flatten(), ..Verdict::default() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worktree_porcelain() {
        let t = "worktree /a\nHEAD 1\nbranch refs/heads/main\n\nworktree /b\nHEAD 2\ndetached\nlocked why\n\nworktree /c\nprunable gitdir file points to non-existent location\n";
        let r = parse_worktrees(t);
        assert_eq!(r.len(), 3);
        assert_eq!(r[0].branch.as_deref(), Some("main"));
        assert!(r[1].detached && r[1].locked);
        assert!(r[2].prunable);
    }

    #[test]
    fn status_lines_keep_or_pass() {
        assert_eq!(files_that_keep(None), Some(DIRTY_REASON));
        assert_eq!(files_that_keep(Some(&["?? x".into()])), Some(DIRTY_REASON));
        assert_eq!(files_that_keep(Some(&["!! node_modules/".into()])), None);
        assert_eq!(files_that_keep(Some(&["!! .env".into()])), Some(IGNORED_REASON));
    }

    #[test]
    fn chrome_and_app_names() {
        assert!(is_chrome("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=x"));
        assert!(!is_chrome("/Applications/Slack.app/Contents/MacOS/Slack --chromium"));
        assert!(is_app_name("com.apple.x") && is_app_name("Claude-1") && is_app_name("TemporaryItems") && !is_app_name("oss-test-1"));
    }

    #[test]
    fn unsafe_git_keys() {
        assert!(unsafe_key("filter.lfs.clean") && unsafe_key("core.sshcommand") && unsafe_key("remote.origin.uploadpack") && unsafe_key("includeif.gitdir:/x.path"));
        assert!(!unsafe_key("core.bare") && !unsafe_key("remote.origin.url"));
    }

    #[test]
    fn tree_id_matches_git() {
        let dir = std::env::temp_dir().join(format!("tprs-tree-{}", std::process::id()));
        let d = dir.to_str().unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules")).unwrap();
        std::fs::create_dir_all(dir.join("empty")).unwrap();
        std::fs::write(dir.join("a.txt"), "hello\n").unwrap();
        std::fs::write(dir.join("sub/b"), "x").unwrap();
        std::fs::write(dir.join("node_modules/c"), "y").unwrap();
        let ours = folder_tree_id(d, "sha1").unwrap().unwrap();
        // git's own answer for the same files, node_modules and the empty folder left out
        let g = |args: &[&str]| sys::exec("git", &sys::strs(args), &Exec::default()).unwrap().stdout.trim().to_string();
        g(&["-C", d, "init", "-q"]);
        g(&["-C", d, "add", "a.txt", "sub/b"]);
        assert_eq!(ours, g(&["-C", d, "write-tree"]));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
