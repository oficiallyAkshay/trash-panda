//! Who owns an item, as src/owners/: the desktop app's records, Claude's
//! per-process session files, and the commands in `ownerCommands`. Each reader
//! answers yes (its session is over), no (with why) or not mine. A reader that
//! cannot read its records makes the whole set None, which keeps every item.

use crate::cache::{Cache, Mention, Rec, Short};
use crate::json::{self, Json};
use crate::sys::{self, exec, Exec};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::rc::Rc;

pub type SharedCache = Rc<RefCell<Cache>>;

#[derive(Clone, Debug, Default)]
pub struct Item {
    pub path: String,
    pub id: Option<String>,
    pub short_scratch: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Answer {
    Yes,
    No(String),
    NotMine,
}

/// Paths compared by key: lower case, as spelled and as resolved.
pub fn path_keys(p: &str) -> Vec<String> {
    let trimmed = p.trim_end_matches('/');
    let mut keys = vec![sys::path_key(trimmed)];
    if let Ok(r) = sys::realpath(p) {
        keys.push(sys::path_key(&r));
    }
    keys
}

// ── transcripts ─────────────────────────────────────────────────────────────

const CHUNK: usize = 2 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct Transcript {
    pub file: String,
    pub mtime_ms: f64,
    pub size: f64,
}

/// The folder name Claude derives from a working directory.
pub fn claude_scratch_name(p: &str) -> String {
    p.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// Calls `on_text` with the whole lines of `file` from `from`, in pieces; the offset after the last whole line.
fn read_lines(file: &str, from: u64, mut on_text: impl FnMut(&str)) -> Option<u64> {
    let mut f = std::fs::File::open(file).ok()?;
    let size = f.metadata().ok()?.len();
    let mut at = from;
    let mut carry: Vec<u8> = Vec::new();
    f.seek(SeekFrom::Start(from)).ok()?;
    while at < size {
        let want = CHUNK.min((size - at) as usize);
        let mut buf = vec![0u8; want];
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        at += n as u64;
        carry.extend_from_slice(&buf[..n]);
        let Some(cut) = carry.iter().rposition(|b| *b == b'\n') else { continue };
        on_text(&String::from_utf8_lossy(&carry[..=cut]));
        carry.drain(..=cut);
    }
    Some(at - carry.len() as u64)
}

fn transcript_files(dir: &str, depth: u32, out: &mut Vec<Transcript>) {
    let Ok(ents) = sys::readdir(dir) else { return };
    for e in ents {
        let p = sys::join(dir, &e.name);
        if e.is_dir && depth > 0 {
            transcript_files(&p, depth - 1, out);
        } else if e.is_file && e.name.ends_with(".jsonl") {
            if let Ok(st) = sys::stat(&p) {
                out.push(Transcript { file: p, mtime_ms: st.mtime_ms, size: st.size as f64 });
            }
        }
    }
}

fn listing(history_dir: &str, cache: &SharedCache) -> Vec<Transcript> {
    let mut c = cache.borrow_mut();
    if c.listing.is_none() {
        let mut out = Vec::new();
        transcript_files(history_dir, 3, &mut out);
        c.listing = Some(out);
    }
    c.listing.clone().unwrap()
}

fn transcripts_of(history_dir: &str, cache: &SharedCache, id: &str, cwds: &[String]) -> Vec<String> {
    let mut direct: Vec<String> = Vec::new();
    for c in cwds.iter().filter(|c| !c.is_empty()) {
        let f = sys::join(&sys::join(history_dir, &claude_scratch_name(c)), &format!("{id}.jsonl"));
        if sys::exists(&f) && !direct.contains(&f) {
            direct.push(f);
        }
    }
    if !direct.is_empty() {
        return direct;
    }
    let want = format!("{id}.jsonl");
    listing(history_dir, cache).into_iter().filter(|t| sys::basename(&t.file) == want).map(|t| t.file).collect()
}

/// Every short scratch number a `"scratchpadDirectory":"...[/\]s[/\]+N[/\]+scratchpad"` names in `line`.
fn short_numbers(line: &str) -> Vec<String> {
    const KEY: &str = "\"scratchpadDirectory\":\"";
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(i) = line[from..].find(KEY) {
        let start = from + i + KEY.len();
        let end = line[start..].find('"').map(|e| start + e).unwrap_or(line.len());
        let v = &line.as_bytes()[start..end];
        let sep = |b: u8| b == b'/' || b == b'\\';
        let mut found = None;
        if end < line.len() {
            for i in 0..v.len() {
                if !(sep(v[i]) && v.get(i + 1) == Some(&b's')) {
                    continue;
                }
                let mut j = i + 2;
                let s0 = j;
                while j < v.len() && sep(v[j]) {
                    j += 1;
                }
                if j == s0 {
                    continue;
                }
                let d0 = j;
                while j < v.len() && v[j].is_ascii_digit() {
                    j += 1;
                }
                if j == d0 {
                    continue;
                }
                let digits = &v[d0..j];
                let s1 = j;
                while j < v.len() && sep(v[j]) {
                    j += 1;
                }
                if j == s1 || &v[j..] != b"scratchpad" {
                    continue;
                }
                found = Some(String::from_utf8_lossy(digits).into_owned());
                break;
            }
        }
        if let Some(d) = found {
            out.push(d);
            from = (end + 1).min(line.len());
        } else {
            from = start;
        }
    }
    out
}

/// The short scratch numbers session `id` names: its own last one, and all.
pub fn short_scratches_of(history_dir: &str, cache: &SharedCache, id: &str, cwds: &[String]) -> (Option<String>, Vec<String>) {
    let mut all: Vec<String> = Vec::new();
    let mut last_own: Option<String> = None;
    for file in transcripts_of(history_dir, cache, id, cwds) {
        let Ok(st) = sys::stat(&file) else { continue };
        let size = st.size as f64;
        let mut hit = cache.borrow().short.get(&file).cloned();
        if hit.as_ref().is_none_or(|h| h.at > size) {
            hit = Some(Short { at: 0.0, all: vec![], own: None });
        }
        let mut hit = hit.unwrap();
        if hit.at == size {
            cache.borrow_mut().hit("transcripts");
        }
        if hit.at < size {
            let mut found: Vec<String> = hit.all.clone();
            let mut last = hit.own.clone();
            let marker = format!("\"sessionId\":\"{id}\"");
            let at = read_lines(&file, hit.at as u64, |text| {
                let mut i = text.find("scratchpadDirectory");
                while let Some(p) = i {
                    let start = text[..p].rfind('\n').map(|x| x + 1).unwrap_or(0);
                    let end = text[p..].find('\n').map(|x| p + x);
                    let line = &text[start..end.unwrap_or(text.len())];
                    for m in short_numbers(line) {
                        if !found.contains(&m) {
                            found.push(m.clone());
                        }
                        if line.contains(&marker) {
                            last = Some(m);
                        }
                    }
                    let next = end.unwrap_or(text.len());
                    i = text[next..].find("scratchpadDirectory").map(|x| next + x);
                }
            });
            hit = Short { at: at.map(|a| a as f64).unwrap_or(0.0), all: found, own: last };
            if at.is_some() {
                cache.borrow_mut().short.set(&file, hit.clone());
            }
        }
        for n in &hit.all {
            if !all.contains(n) {
                all.push(n.clone());
            }
        }
        if hit.own.is_some() {
            last_own = hit.own.clone();
        }
    }
    (last_own, all)
}

fn short_root(root: &str) -> String {
    let r = if root.starts_with("/private/var/") || root.starts_with("/private/tmp/") { &root[8..] } else { root };
    r.trim_end_matches('/').to_string()
}

fn name_end(c: char) -> bool {
    c.is_whitespace() || "/\"'\\`:;,()<>|*?{}[]".contains(c)
}

/// The names (`depth` levels) the text names directly under `root`.
fn names_in(text: &str, root: &str, depth: usize, into: &mut HashSet<String>) {
    let prefix = format!("{root}/");
    let mut from = 0;
    while let Some(i) = text[from..].find(&prefix) {
        let i = from + i;
        let mut at = i + prefix.len();
        let mut parts: Vec<&str> = Vec::new();
        for _ in 0..depth {
            let end = text[at..].char_indices().find(|(_, c)| name_end(*c)).map(|(j, _)| at + j).unwrap_or(text.len());
            if end == at {
                break;
            }
            parts.push(&text[at..end]);
            if text.as_bytes().get(end) != Some(&b'/') {
                break;
            }
            at = end + 1;
        }
        if !parts.is_empty() {
            into.insert(parts.join("/"));
        }
        from = i + prefix.len();
    }
}

pub struct MentionIndex {
    history_dir: String,
    cache: SharedCache,
    roots: Vec<(String, usize)>,
    key: String,
    by_file: RefCell<HashMap<String, Option<HashSet<String>>>>,
    skip: Box<dyn Fn(&str) -> bool>,
}

impl MentionIndex {
    pub fn new(history_dir: &str, cache: &SharedCache, roots: Vec<(String, usize)>, skip: Box<dyn Fn(&str) -> bool>) -> Self {
        let key = roots.iter().map(|(d, n)| format!("{}:{}", short_root(d), n)).collect::<Vec<_>>().join("|");
        MentionIndex { history_dir: history_dir.into(), cache: cache.clone(), roots, key, by_file: RefCell::new(HashMap::new()), skip }
    }

    fn names(&self, t: &Transcript) -> Option<HashSet<String>> {
        if let Some(v) = self.by_file.borrow().get(&t.file) {
            return v.clone();
        }
        let mut hit = self.cache.borrow().mentions.get(&t.file).cloned();
        if hit.as_ref().is_none_or(|h| h.key != self.key || h.at > t.size) {
            hit = Some(Mention { key: self.key.clone(), at: 0.0, names: vec![] });
        }
        let mut hit = hit;
        if hit.as_ref().unwrap().at == t.size {
            self.cache.borrow_mut().hit("mentions");
        }
        if hit.as_ref().unwrap().at < t.size {
            let h = hit.take().unwrap();
            let mut found: HashSet<String> = h.names.iter().cloned().collect();
            let mut order: Vec<String> = h.names.clone();
            let roots: Vec<(String, usize)> = self.roots.iter().map(|(d, n)| (short_root(d), *n)).collect();
            let at = read_lines(&t.file, h.at as u64, |text| {
                for (r, depth) in &roots {
                    let mut add = HashSet::new();
                    names_in(text, r, *depth, &mut add);
                    for x in add {
                        if found.insert(x.clone()) {
                            order.push(x);
                        }
                    }
                }
            });
            hit = at.map(|a| Mention { key: self.key.clone(), at: a as f64, names: order });
            if let Some(h) = &hit {
                self.cache.borrow_mut().mentions.set(&t.file, h.clone());
            }
        }
        let set = hit.map(|h| h.names.into_iter().collect::<HashSet<_>>());
        self.by_file.borrow_mut().insert(t.file.clone(), set.clone());
        set
    }

    /// True when a transcript changed at or after `since` names `path` or a path inside it.
    pub fn named(&self, path: &str, since: f64) -> bool {
        for (dir, depth) in &self.roots {
            let root = short_root(dir);
            let p = short_root(path);
            let Some(rest) = p.strip_prefix(&format!("{root}/")) else { continue };
            let want = rest.split('/').take(*depth).map(|s| s.split(name_end).next().unwrap_or("").to_string()).collect::<Vec<_>>().join("/");
            for t in listing(&self.history_dir, &self.cache) {
                if t.mtime_ms < since || (self.skip)(&t.file) {
                    continue;
                }
                match self.names(&t) {
                    None => return true,
                    Some(h) if h.contains(&want) => return true,
                    _ => {}
                }
            }
            return false;
        }
        true
    }
}

// ── the desktop app ─────────────────────────────────────────────────────────

fn app_dir_name(n: &str) -> bool {
    n == "Claude" || n.strip_prefix("Claude-").is_some_and(|r| !r.is_empty())
}

/// `path`, and the same file in each sibling app folder when it sits in the one named `Claude`.
pub fn app_folder_copies(path: &str) -> Vec<String> {
    let parts: Vec<&str> = path.split('/').collect();
    let Some(at) = parts.iter().rposition(|p| *p == "Claude") else { return vec![path.to_string()] };
    if at < 1 || at >= parts.len() - 1 {
        return vec![path.to_string()];
    }
    let base = parts[..at].join("/");
    let rest = parts[at + 1..].join("/");
    match sys::readdir_names(&base) {
        Ok(names) => {
            let mut out = vec![path.to_string()];
            for n in names.into_iter().filter(|n| app_dir_name(n)) {
                let p = sys::join(&sys::join(&base, &n), &rest);
                if !out.contains(&p) {
                    out.push(p);
                }
            }
            out
        }
        Err(_) => vec![path.to_string()],
    }
}

pub enum Registry {
    Ok(Vec<Json>),
    Off { reason: String, missing: bool },
}

pub fn read_worktree_registry(path: Option<&str>) -> Registry {
    let Some(path) = path else { return Registry::Off { reason: "app not installed".into(), missing: false } };
    let mut entries = Vec::new();
    let mut readable = 0;
    let mut missing = true;
    for file in app_folder_copies(path) {
        let text = match std::fs::read(&file) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Registry::Off { reason: "no readable app worktree registry".into(), missing: false },
        };
        let Ok(parsed) = json::parse(&String::from_utf8_lossy(&text)) else {
            return Registry::Off { reason: "no readable app worktree registry".into(), missing: false };
        };
        missing = false;
        let wt = parsed.get("worktrees");
        let ok_shape = parsed.get("schemaVersion").and_then(|v| v.num()) == Some(2.0) && matches!(wt, Some(Json::Obj(_)) | Some(Json::Arr(_)));
        if !ok_shape {
            return Registry::Off { reason: "unknown app worktree registry schema".into(), missing: false };
        }
        readable += 1;
        let vals: Vec<Json> = match wt.unwrap() {
            Json::Obj(_) => wt.unwrap().entries().into_iter().map(|(_, v)| v.clone()).collect(),
            Json::Arr(a) => a.clone(),
            _ => vec![],
        };
        entries.extend(vals.into_iter().filter(|e| matches!(e, Json::Obj(_) | Json::Arr(_))));
    }
    if readable == 0 {
        return Registry::Off { reason: "no readable app worktree registry".into(), missing };
    }
    Registry::Ok(entries)
}

pub fn registry_listed(path: Option<&str>) -> Option<HashSet<String>> {
    match read_worktree_registry(path) {
        Registry::Ok(entries) => Some(entries.iter().filter_map(|e| e.s("path")).flat_map(path_keys).collect()),
        Registry::Off { .. } => None,
    }
}

fn nonempty(v: Option<&Json>) -> Option<String> {
    v.and_then(|x| x.str()).filter(|s| !s.is_empty()).map(String::from)
}

fn cut_record(file: &str) -> Result<Rec, String> {
    let text = std::fs::read(file).map_err(|e| e.to_string())?;
    let r = json::parse(&String::from_utf8_lossy(&text))?;
    let g = |k: &str| nonempty(r.get(k));
    let spawned = r.get("spawnedFrom");
    let flag = |k: &str| spawned.and_then(|s| s.get(k)).and_then(|v| v.bool()) == Some(true);
    Ok(Rec {
        key: String::new(),
        paths: [g("cwd"), g("worktreePath"), g("originCwd")].into_iter().flatten().collect(),
        ids: [g("sessionId"), g("cliSessionId")].into_iter().flatten().collect(),
        cli: g("cliSessionId"),
        cwds: [g("cwd"), g("originCwd")].into_iter().flatten().collect(),
        archived: r.get("isArchived").and_then(|v| v.bool()) == Some(true),
        side: flag("sideSession") || flag("btw") || r.get("btwLoweredFrom").is_some(),
    })
}

fn read_records(dirs: &[String], cache: &SharedCache) -> Result<Vec<Rec>, String> {
    let mut seen: Vec<String> = Vec::new();
    fn walk(d: &str, depth: u32, cache: &SharedCache, seen: &mut Vec<String>) -> Result<(), String> {
        for ent in sys::readdir(d).map_err(|e| e.msg)? {
            let p = sys::join(d, &ent.name);
            if ent.is_dir && depth > 0 {
                walk(&p, depth - 1, cache, seen)?;
            } else if ent.is_file && ent.name.ends_with(".json") {
                let st = sys::stat(&p).map_err(|e| e.msg)?;
                let key = format!("{}:{}", json::num_text(st.mtime_ms), st.size);
                let same = cache.borrow().records.get(&p).is_some_and(|r| r.key == key);
                if !same {
                    let mut rec = cut_record(&p)?;
                    rec.key = key;
                    cache.borrow_mut().records.set(&p, rec);
                } else {
                    cache.borrow_mut().hit("records");
                }
                seen.push(p);
            }
        }
        Ok(())
    }
    for dir in dirs {
        if sys::exists(dir) {
            walk(dir, 4, cache, &mut seen)?;
        }
    }
    let seen_set: HashSet<&String> = seen.iter().collect();
    let mut vanished = 0;
    let mut c = cache.borrow_mut();
    for file in c.records.keys() {
        if seen_set.contains(&file) || !dirs.iter().any(|d| file.starts_with(d.as_str())) {
            continue;
        }
        if !seen.is_empty() && sys::exists(&sys::dirname(&file)) {
            vanished += 1;
        }
        c.records.remove(&file);
    }
    if vanished > 1 {
        c.vanished = true;
    }
    if c.vanished {
        return Err("several session records vanished at once".into());
    }
    Ok(seen.iter().map(|p| c.records.get(p).cloned().unwrap_or_default()).collect())
}

fn with_parents(path: &str) -> Vec<String> {
    let mut out = vec![];
    let mut p = path.to_string();
    loop {
        out.push(p.clone());
        let d = sys::dirname(&p);
        if d == p {
            return out;
        }
        p = d;
    }
}

pub struct Desktop {
    all: Vec<Rec>,
    history_dir: String,
    cache: SharedCache,
    by_id: HashMap<String, bool>,
    by_path: HashMap<String, bool>,
    above: HashSet<String>,
    listed: HashSet<String>,
    short: RefCell<Option<HashMap<String, bool>>>,
}

fn note(map: &mut HashMap<String, bool>, key: &str, open: bool) {
    let was = map.get(key).copied() == Some(true);
    map.insert(key.to_string(), open || was);
}

impl Desktop {
    pub fn new(sessions_dir: &str, registry_path: Option<&str>, history_dir: &str, cache: &SharedCache) -> Result<Self, String> {
        let all = read_records(&app_folder_copies(sessions_dir), cache)?;
        if let Registry::Off { reason, missing } = read_worktree_registry(registry_path) {
            if registry_path.is_some() && !missing {
                return Err(reason);
            }
        }
        let listed = registry_listed(registry_path).unwrap_or_default();
        let (mut by_id, mut by_path, mut above) = (HashMap::new(), HashMap::new(), HashSet::new());
        for r in &all {
            if r.archived && r.side {
                continue;
            }
            for id in &r.ids {
                note(&mut by_id, id, !r.archived);
            }
            for path in &r.paths {
                for key in path_keys(path) {
                    note(&mut by_path, &key, !r.archived);
                    if !r.archived {
                        above.extend(with_parents(&key));
                    }
                }
            }
        }
        Ok(Desktop { all, history_dir: history_dir.into(), cache: cache.clone(), by_id, by_path, above, listed, short: RefCell::new(None) })
    }

    fn by_short(&self, n: &str) -> Option<bool> {
        if self.short.borrow().is_none() {
            let mut short = HashMap::new();
            for r in &self.all {
                let Some(cli) = &r.cli else { continue };
                if r.archived && r.side {
                    continue;
                }
                let (own, every) = short_scratches_of(&self.history_dir, &self.cache, cli, &r.cwds);
                if !r.archived {
                    for number in every {
                        note(&mut short, &number, true);
                    }
                } else if let Some(o) = own {
                    note(&mut short, &o, false);
                }
            }
            *self.short.borrow_mut() = Some(short);
        }
        self.short.borrow().as_ref().unwrap().get(n).copied()
    }

    pub fn ask(&self, item: &Item) -> Answer {
        let keys = path_keys(&item.path);
        let mut found: Vec<Option<bool>> = vec![item.id.as_ref().and_then(|i| self.by_id.get(i).copied())];
        found.extend(keys.iter().map(|k| self.by_path.get(k).copied()));
        if let Some(s) = &item.short_scratch {
            found.push(self.by_short(s));
        }
        if found.contains(&Some(true)) || keys.iter().any(|k| self.above.contains(k)) {
            return Answer::No("an unarchived app session names it".into());
        }
        if found.contains(&Some(false)) {
            return Answer::Yes;
        }
        if keys.iter().any(|k| self.listed.contains(k)) {
            Answer::No("the app's registry names it".into())
        } else {
            Answer::NotMine
        }
    }
}

// ── headless sessions ───────────────────────────────────────────────────────

struct Session {
    id: String,
    cwd: Option<String>,
}

pub struct Headless {
    history_dir: String,
    cache: SharedCache,
    running: Vec<Session>,
    paths: Vec<String>,
    ids: HashSet<String>,
    short: RefCell<Option<HashSet<String>>>,
    over_ids: Rc<Vec<String>>,
    over_cwds: HashSet<String>,
    over_raw: Vec<String>,
    named: RefCell<Option<MentionIndex>>,
}

impl Headless {
    pub fn new(headless_dir: &str, history_dir: &str, cache: &SharedCache) -> Result<Self, String> {
        let mut running = Vec::new();
        let mut over: Vec<Session> = Vec::new();
        let files: Vec<String> = if sys::exists(headless_dir) { sys::readdir_names(headless_dir).map_err(|e| e.msg)?.into_iter().filter(|n| n.ends_with(".json")).collect() } else { vec![] };
        let mut present = HashSet::new();
        let set_over = |over: &mut Vec<Session>, s: Session| {
            if let Some(x) = over.iter_mut().find(|x| x.id == s.id) {
                *x = s;
            } else {
                over.push(s);
            }
        };
        for name in files {
            let p = sys::join(headless_dir, &name);
            let text = match std::fs::read(&p) {
                Ok(t) => t,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.to_string()),
            };
            let r = json::parse(&String::from_utf8_lossy(&text))?;
            let pid = r.get("pid").and_then(|v| v.num()).filter(|n| *n == n.trunc());
            let (Some(pid), Some(id)) = (pid, r.s("sessionId")) else { continue };
            let s = Session { id: id.to_string(), cwd: r.s("cwd").map(String::from) };
            present.insert(s.id.clone());
            let headless = r.s("entrypoint").is_some_and(|e| e.starts_with("sdk"));
            if headless {
                cache.borrow_mut().seen.set(&s.id, s.cwd.clone());
            }
            if sys::is_alive(pid as i64) {
                running.push(s);
            } else if headless {
                set_over(&mut over, s);
            }
        }
        let seen: Vec<(String, Option<String>)> = cache.borrow().seen.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        for (id, cwd) in seen {
            if !present.contains(&id) {
                set_over(&mut over, Session { id, cwd });
            }
        }
        let paths = running.iter().flat_map(|s| s.cwd.as_deref().map(path_keys).unwrap_or_default()).collect();
        let ids = running.iter().map(|s| s.id.clone()).collect();
        let over_ids: Rc<Vec<String>> = Rc::new(over.iter().map(|s| s.id.clone()).collect());
        let over_cwds = over.iter().flat_map(|s| s.cwd.as_deref().map(path_keys).unwrap_or_default()).collect();
        let over_raw = over.iter().filter_map(|s| s.cwd.clone()).collect();
        Ok(Headless { history_dir: history_dir.into(), cache: cache.clone(), running, paths, ids, short: RefCell::new(None), over_ids, over_cwds, over_raw, named: RefCell::new(None) })
    }

    fn running_names(&self, item: &Item, keys: &[String]) -> bool {
        if item.id.as_ref().is_some_and(|i| self.ids.contains(i)) || self.paths.iter().any(|p| keys.iter().any(|k| sys::within(p, k))) {
            return true;
        }
        let Some(s) = &item.short_scratch else { return false };
        if self.short.borrow().is_none() {
            let mut set = HashSet::new();
            for r in &self.running {
                if let Some(cwd) = &r.cwd {
                    set.extend(short_scratches_of(&self.history_dir, &self.cache, &r.id, std::slice::from_ref(cwd)).1);
                }
            }
            *self.short.borrow_mut() = Some(set);
        }
        self.short.borrow().as_ref().unwrap().contains(s)
    }

    fn named_by_other(&self, item: &Item) -> bool {
        if self.named.borrow().is_none() {
            let mut dirs: Vec<String> = Vec::new();
            for p in self.over_raw.iter().filter(|p| sys::exists(p)) {
                let d = sys::dirname(p);
                if !dirs.contains(&d) {
                    dirs.push(d);
                }
            }
            let ids = self.over_ids.clone();
            let own: RefCell<HashMap<String, bool>> = RefCell::new(HashMap::new());
            let id_set: HashSet<String> = ids.iter().cloned().collect();
            let skip = Box::new(move |file: &str| {
                if let Some(v) = own.borrow().get(file) {
                    return *v;
                }
                let base = sys::basename(file);
                let stem = base.strip_suffix(".jsonl").unwrap_or(&base);
                let v = id_set.contains(stem) || ids.iter().any(|id| file.contains(&format!("/{id}/")));
                own.borrow_mut().insert(file.to_string(), v);
                v
            });
            *self.named.borrow_mut() = Some(MentionIndex::new(&self.history_dir, &self.cache, dirs.into_iter().map(|d| (d, 1)).collect(), skip));
        }
        match sys::lstat(&item.path) {
            Ok(st) => self.named.borrow().as_ref().unwrap().named(&item.path, st.birth_ms),
            Err(_) => true,
        }
    }

    pub fn ask(&self, item: &Item) -> Answer {
        let keys = path_keys(&item.path);
        if self.running_names(item, &keys) {
            return Answer::No("its session's process is running".into());
        }
        if item.id.as_ref().is_some_and(|i| self.over_ids.contains(i)) {
            return Answer::Yes;
        }
        if keys.iter().any(|k| self.over_cwds.contains(k)) && !self.named_by_other(item) {
            Answer::Yes
        } else {
            Answer::NotMine
        }
    }
}

// ── the set of readers ──────────────────────────────────────────────────────

pub struct OwnerCtx {
    pub sessions_dir: String,
    pub headless_dir: String,
    pub history_dir: String,
    pub registry_path: Option<String>,
    pub commands: Vec<Vec<String>>,
    pub cache: SharedCache,
}

pub enum Reader {
    Desktop(Desktop),
    Headless(Headless),
    Command(Vec<String>),
}

pub struct Owners {
    pub readers: Vec<(String, Reader)>,
}

/// One answer from each reader; Err when a reader could not answer (a check that failed).
fn ask_one(r: &Reader, item: &Item) -> Result<Answer, String> {
    match r {
        Reader::Desktop(d) => Ok(d.ask(item)),
        Reader::Headless(h) => Ok(h.ask(item)),
        Reader::Command(cmd) => {
            let id = item.id.clone().unwrap_or_default();
            let mut args: Vec<String> = cmd[1..].to_vec();
            args.push(item.path.clone());
            let out = exec(&cmd[0], &args, &Exec { env_add: &[("TRASH_PANDA_SESSION_ID", &id)], timeout_ms: 10_000, ..Exec::default() }).map_err(|e| e.msg)?;
            match out.stdout.trim() {
                "yes" => Ok(Answer::Yes),
                "no" => Ok(Answer::No("an owner command says its session is not over".into())),
                "not mine" => Ok(Answer::NotMine),
                _ => Err("an owner command gave no answer".into()),
            }
        }
    }
}

impl Owners {
    /// Every reader once for one look, or None when one cannot read its records.
    pub fn load(ctx: &OwnerCtx) -> Option<Owners> {
        let desktop = Desktop::new(&ctx.sessions_dir, ctx.registry_path.as_deref(), &ctx.history_dir, &ctx.cache).ok()?;
        let headless = Headless::new(&ctx.headless_dir, &ctx.history_dir, &ctx.cache).ok()?;
        let mut readers = vec![("desktop".to_string(), Reader::Desktop(desktop)), ("headless".to_string(), Reader::Headless(headless))];
        for (i, c) in ctx.commands.iter().enumerate() {
            readers.push((format!("command {}", i + 1), Reader::Command(c.clone())));
        }
        Some(Owners { readers })
    }

    /// yes, no with its reason, or not mine, over every reader: one no is enough.
    pub fn ask(&self, item: &Item) -> Result<(Answer, Option<String>), String> {
        let mut answer = Answer::NotMine;
        let mut reader = None;
        for (name, r) in &self.readers {
            match ask_one(r, item)? {
                Answer::Yes => {
                    answer = Answer::Yes;
                    if reader.is_none() {
                        reader = Some(name.clone());
                    }
                }
                Answer::NotMine => {}
                Answer::No(why) => return Ok((Answer::No(why), None)),
            }
        }
        Ok((answer, reader))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_numbers_from_a_line() {
        let l = r#"{"sessionId":"a","scratchpadDirectory":"/private/tmp/claude-501/s/123/scratchpad","x":1}"#;
        assert_eq!(short_numbers(l), vec!["123"]);
        assert!(short_numbers(r#""scratchpadDirectory":"/tmp/claude-501/-Users-x/abc/scratchpad""#).is_empty());
        assert_eq!(short_numbers(r#""scratchpadDirectory":"/a/s//7//scratchpad" "scratchpadDirectory":"/b/s/8/scratchpad""#), vec!["7", "8"]);
    }

    #[test]
    fn names_under_a_root() {
        let mut s = HashSet::new();
        names_in("cd /tmp/x/abc/def and \"/tmp/x/q\" /tmp/xy/no", "/tmp/x", 1, &mut s);
        assert_eq!(s, ["abc", "q"].iter().map(|x| x.to_string()).collect());
        let mut s2 = HashSet::new();
        names_in("/r/a/b/c", "/r", 2, &mut s2);
        assert!(s2.contains("a/b"));
    }

    #[test]
    fn scratch_name_and_roots() {
        assert_eq!(claude_scratch_name("/Users/a.b/c"), "-Users-a-b-c");
        assert_eq!(short_root("/private/tmp/x/"), "/tmp/x");
        assert_eq!(short_root("/private/etc"), "/private/etc");
        assert!(app_dir_name("Claude") && app_dir_name("Claude-2") && !app_dir_name("Claude-") && !app_dir_name("Claudex"));
    }

    #[test]
    fn read_lines_hands_whole_lines() {
        let dir = std::env::temp_dir().join(format!("tprs-lines-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("t.jsonl");
        std::fs::write(&f, "a\nbb\ncc").unwrap();
        let mut got = String::new();
        let at = read_lines(f.to_str().unwrap(), 0, |t| got.push_str(t));
        assert_eq!(got, "a\nbb\n");
        assert_eq!(at, Some(5));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
