//! The operating system, through the standard library and a few C calls:
//! file status, paths as Node's `path` module spells them, child processes
//! with a time limit, free space, the run's own resource use and the boot time.

use std::collections::HashSet;
use std::ffi::CString;
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

// ── file status ─────────────────────────────────────────────────────────────

#[derive(Clone, Debug)]
pub struct St {
    pub dev: u64,
    pub ino: u64,
    pub mode: u32,
    pub nlink: u64,
    pub uid: u32,
    pub size: u64,
    pub blocks: u64,
    pub mtime_ms: f64,
    pub ctime_ms: f64,
    pub birth_ms: f64,
}

const S_IFMT: u32 = 0o170000;
impl St {
    pub fn is_dir(&self) -> bool {
        self.mode & S_IFMT == 0o040000
    }
    pub fn is_file(&self) -> bool {
        self.mode & S_IFMT == 0o100000
    }
    pub fn is_symlink(&self) -> bool {
        self.mode & S_IFMT == 0o120000
    }
}

fn ms(sec: i64, nsec: i64) -> f64 {
    sec as f64 * 1e3 + nsec as f64 / 1e6
}

fn st_of(m: &std::fs::Metadata) -> St {
    #[cfg(target_os = "macos")]
    let birth = {
        use std::os::macos::fs::MetadataExt as Mac;
        ms(m.st_birthtime(), m.st_birthtime_nsec())
    };
    #[cfg(not(target_os = "macos"))]
    let birth = m.created().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs_f64() * 1e3).unwrap_or(0.0);
    St { dev: m.dev(), ino: m.ino(), mode: m.mode(), nlink: m.nlink(), uid: m.uid(), size: m.size(), blocks: m.blocks(), mtime_ms: ms(m.mtime(), m.mtime_nsec()), ctime_ms: ms(m.ctime(), m.ctime_nsec()), birth_ms: birth }
}

pub type IoRes<T> = Result<T, Fail>;

/// A failed call: its message, and the code Node would give (`ENOENT`, a git exit status, ...).
#[derive(Clone, Debug)]
pub struct Fail {
    pub msg: String,
    pub code: Option<String>,
}

impl Fail {
    pub fn new(msg: impl Into<String>) -> Self {
        Fail { msg: msg.into(), code: None }
    }
    pub fn io(e: std::io::Error, call: &str, path: &str) -> Self {
        let code = match e.raw_os_error() {
            Some(2) => "ENOENT",
            Some(13) => "EACCES",
            Some(20) => "ENOTDIR",
            Some(1) => "EPERM",
            Some(62) => "ELOOP",
            Some(_) => "EIO",
            None => "EUNKNOWN",
        };
        Fail { msg: format!("{code}: {}, {call} '{path}'", e.kind()), code: Some(code.to_string()) }
    }
    pub fn is_enoent(&self) -> bool {
        self.code.as_deref() == Some("ENOENT")
    }
}

pub fn lstat(p: &str) -> IoRes<St> {
    std::fs::symlink_metadata(p).map(|m| st_of(&m)).map_err(|e| Fail::io(e, "lstat", p))
}

pub fn stat(p: &str) -> IoRes<St> {
    std::fs::metadata(p).map(|m| st_of(&m)).map_err(|e| Fail::io(e, "stat", p))
}

pub fn exists(p: &str) -> bool {
    std::fs::metadata(p).is_ok()
}

pub struct Ent {
    pub name: String,
    pub is_dir: bool,
    pub is_file: bool,
    pub is_symlink: bool,
}

/// The entries of a folder, as `readdirSync(dir, { withFileTypes: true })`; names that are not UTF-8 are read lossily.
pub fn readdir(p: &str) -> IoRes<Vec<Ent>> {
    let rd = std::fs::read_dir(p).map_err(|e| Fail::io(e, "scandir", p))?;
    let mut out = Vec::new();
    for e in rd {
        let e = e.map_err(|e| Fail::io(e, "scandir", p))?;
        let ft = e.file_type().map_err(|e| Fail::io(e, "scandir", p))?;
        out.push(Ent { name: e.file_name().to_string_lossy().into_owned(), is_dir: ft.is_dir(), is_file: ft.is_file(), is_symlink: ft.is_symlink() });
    }
    // macOS lists in the directory's own order, as Node does; keep it.
    Ok(out)
}

pub fn readdir_names(p: &str) -> IoRes<Vec<String>> {
    Ok(readdir(p)?.into_iter().map(|e| e.name).collect())
}

pub fn read_text(p: &str) -> IoRes<String> {
    let b = std::fs::read(p).map_err(|e| Fail::io(e, "open", p))?;
    Ok(String::from_utf8_lossy(&b).into_owned())
}

pub fn readlink(p: &str) -> IoRes<String> {
    std::fs::read_link(p).map(|t| t.to_string_lossy().into_owned()).map_err(|e| Fail::io(e, "readlink", p))
}

/// `realpathSync` as Node's JavaScript version does it: each link followed, every
/// name kept as spelled (never the case the disk stores).
pub fn realpath(p: &str) -> IoRes<String> {
    let start = resolve(&cwd(), p);
    let mut todo: Vec<String> = start.split('/').filter(|s| !s.is_empty()).map(|s| s.to_string()).rev().collect();
    let mut cur = String::new();
    let mut hops = 0;
    while let Some(part) = todo.pop() {
        let next = format!("{cur}/{part}");
        let st = lstat(&next).map_err(|e| Fail { msg: e.msg.replace("lstat", "realpath"), code: e.code })?;
        if st.is_symlink() {
            hops += 1;
            if hops > 64 {
                return Err(Fail { msg: format!("ELOOP: too many links, realpath '{p}'"), code: Some("ELOOP".into()) });
            }
            let target = readlink(&next)?;
            let full = if target.starts_with('/') { normalize(&target) } else { resolve(if cur.is_empty() { "/" } else { &cur }, &target) };
            for s in full.split('/').filter(|s| !s.is_empty()).rev() {
                todo.push(s.to_string());
            }
            cur = String::new();
        } else {
            cur = next;
        }
    }
    Ok(if cur.is_empty() { "/".into() } else { cur })
}

pub fn cwd() -> String {
    std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".into())
}

// ── paths, as node:path/posix spells them ────────────────────────────────────

pub fn normalize(p: &str) -> String {
    let abs = p.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for s in p.split('/') {
        match s {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|l| *l != "..") {
                    parts.pop();
                } else if !abs {
                    parts.push("..");
                }
            }
            s => parts.push(s),
        }
    }
    let body = parts.join("/");
    if abs {
        format!("/{body}")
    } else if body.is_empty() {
        ".".into()
    } else {
        body
    }
}

pub fn join(a: &str, b: &str) -> String {
    if a.is_empty() {
        return normalize(b);
    }
    normalize(&format!("{a}/{b}"))
}

pub fn resolve(base: &str, p: &str) -> String {
    if p.starts_with('/') {
        normalize(p)
    } else {
        normalize(&format!("{base}/{p}"))
    }
}

pub fn dirname(p: &str) -> String {
    let t = p.trim_end_matches('/');
    if t.is_empty() {
        return if p.starts_with('/') { "/".into() } else { ".".into() };
    }
    match t.rfind('/') {
        None => ".".into(),
        Some(0) => "/".into(),
        Some(i) => t[..i].trim_end_matches('/').to_string().max_or_root(),
    }
}

trait RootOr {
    fn max_or_root(self) -> String;
}
impl RootOr for String {
    fn max_or_root(self) -> String {
        if self.is_empty() {
            "/".into()
        } else {
            self
        }
    }
}

pub fn basename(p: &str) -> String {
    let t = p.trim_end_matches('/');
    match t.rfind('/') {
        None => t.to_string(),
        Some(i) => t[i + 1..].to_string(),
    }
}

/// True when `child` is strictly inside `root`.
pub fn is_inside(child: &str, root: &str) -> bool {
    child.len() > root.len() + 1 && child.starts_with(root) && child.as_bytes()[root.len()] == b'/'
}

/// True when `p` is `root` or inside it.
pub fn within(p: &str, root: &str) -> bool {
    p == root || is_inside(p, root)
}

/// Each path of `paths` and every folder above it: `holdsAny` at one lookup.
pub fn inside_index(paths: &[String]) -> HashSet<String> {
    let mut index: HashSet<String> = HashSet::new();
    for path in paths {
        let mut p: &str = path;
        while !index.contains(p) {
            index.insert(p.to_string());
            match p.rfind('/') {
                Some(i) if i >= 1 => p = &p[..i],
                _ => break,
            }
        }
    }
    index
}

/// APFS compares names case-insensitively.
pub fn path_key(p: &str) -> String {
    p.to_lowercase()
}

// ── child processes ─────────────────────────────────────────────────────────

pub static CHILDREN: AtomicU64 = AtomicU64::new(0);
pub static CHILD_WALL_US: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone)]
pub struct Out {
    pub stdout: String,
    pub stderr: String,
}

/// A failed child: its exit status (or why it did not start) and what it wrote.
#[derive(Debug, Clone)]
pub struct ExecFail {
    pub code: Option<i32>,
    pub msg: String,
    pub stdout: String,
}

pub struct Exec<'a> {
    pub env_add: &'a [(&'a str, &'a str)],
    pub env_remove: &'a [&'a str],
    pub timeout_ms: u64,
}

impl Default for Exec<'_> {
    fn default() -> Self {
        Exec { env_add: &[], env_remove: &[], timeout_ms: 60_000 }
    }
}

extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
    fn getuid() -> u32;
}

/// `execFile`: runs `cmd` with `args`, fails on a non-zero exit or the time limit.
pub fn exec(cmd: &str, args: &[String], o: &Exec) -> Result<Out, ExecFail> {
    CHILDREN.fetch_add(1, Ordering::Relaxed);
    let started = Instant::now();
    let r = exec_inner(cmd, args, o);
    CHILD_WALL_US.fetch_add(started.elapsed().as_micros() as u64, Ordering::Relaxed);
    r
}

fn exec_inner(cmd: &str, args: &[String], o: &Exec) -> Result<Out, ExecFail> {
    let mut c = Command::new(cmd);
    c.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for k in o.env_remove {
        c.env_remove(k);
    }
    for (k, v) in o.env_add {
        c.env(k, v);
    }
    let mut child = c.spawn().map_err(|e| ExecFail { code: None, msg: format!("spawn {cmd} {}", e.kind()), stdout: String::new() })?;
    let pid = child.id() as i32;
    let mut so = child.stdout.take().unwrap();
    let mut se = child.stderr.take().unwrap();
    let t1 = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = so.read_to_end(&mut b);
        b
    });
    let t2 = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = se.read_to_end(&mut b);
        b
    });
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait());
    });
    let status = match rx.recv_timeout(Duration::from_millis(o.timeout_ms)) {
        Ok(s) => s.ok(),
        Err(_) => {
            unsafe { kill(pid, 15) };
            let _ = rx.recv_timeout(Duration::from_secs(5));
            let stdout = String::from_utf8_lossy(&t1.join().unwrap_or_default()).into_owned();
            return Err(ExecFail { code: None, msg: format!("{cmd} timed out"), stdout });
        }
    };
    let stdout = String::from_utf8_lossy(&t1.join().unwrap_or_default()).into_owned();
    let stderr = String::from_utf8_lossy(&t2.join().unwrap_or_default()).into_owned();
    match status {
        Some(s) if s.success() => Ok(Out { stdout, stderr }),
        Some(s) => Err(ExecFail { code: s.code(), msg: format!("Command failed: {cmd} {}", args.join(" ")), stdout }),
        None => Err(ExecFail { code: None, msg: format!("Command failed: {cmd}"), stdout }),
    }
}

pub fn strs(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}

// ── processes, user, time ───────────────────────────────────────────────────

/// True while `pid` is a running process (a process we may not signal still counts).
pub fn is_alive(pid: i64) -> bool {
    if pid <= 0 || pid > i32::MAX as i64 {
        // Node's process.kill(0 or a negative) signals a group; no such item exists here.
        return pid == 0;
    }
    let r = unsafe { kill(pid as i32, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(1)
}

pub fn uid() -> u32 {
    unsafe { getuid() }
}

pub fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

/// An ISO time as `Date.prototype.toISOString` writes it.
pub fn iso(ms: f64) -> String {
    let total = ms.floor() as i64;
    let (secs, milli) = (total.div_euclid(1000), total.rem_euclid(1000));
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // days since 1970-01-01 to a civil date (Howard Hinnant's algorithm)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", y, m, d, rem / 3600, rem % 3600 / 60, rem % 60, milli)
}

/// `Date.parse` of an ISO time this tool or Node wrote; None when it is not one.
pub fn parse_iso(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || !s.ends_with('Z') {
        return None;
    }
    let num = |a: usize, z: usize| s.get(a..z)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (num(0, 4)?, num(5, 7)?, num(8, 10)?, num(11, 13)?, num(14, 16)?, num(17, 19)?);
    let frac = if b[19] == b'.' { s.get(20..s.len() - 1)?.get(..3).and_then(|f| f.parse::<i64>().ok()).unwrap_or(0) } else { 0 };
    let (y2, m2) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * m2 + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 86_400 + h * 3600 + mi * 60 + se) * 1000 + frac) as f64)
}

#[repr(C)]
#[derive(Default)]
struct Timeval {
    sec: i64,
    usec: i32,
    _pad: i32,
}

extern "C" {
    fn sysctlbyname(name: *const i8, oldp: *mut u8, oldlenp: *mut usize, newp: *mut u8, newlen: usize) -> i32;
    fn getrusage(who: i32, usage: *mut u8) -> i32;
    #[cfg_attr(all(target_os = "macos", target_arch = "x86_64"), link_name = "statfs$INODE64")]
    fn statfs(path: *const i8, buf: *mut u8) -> i32;
}

/// The last restart, as Node gives it: now less `os.uptime()` (whole seconds).
pub fn boot_ms(now: f64) -> f64 {
    let mut tv = Timeval::default();
    let mut len = std::mem::size_of::<Timeval>();
    let name = CString::new("kern.boottime").unwrap();
    let r = unsafe { sysctlbyname(name.as_ptr(), &mut tv as *mut Timeval as *mut u8, &mut len, std::ptr::null_mut(), 0) };
    if r != 0 {
        return now;
    }
    let up = (now / 1000.0).floor() as i64 - tv.sec;
    now - (up as f64) * 1000.0
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Usage {
    pub user_ms: f64,
    pub system_ms: f64,
    /// Bytes on macOS.
    pub max_rss: i64,
}

/// This process's (`children` false) or its ended children's resource use.
pub fn rusage(children: bool) -> Usage {
    let mut buf = [0u8; 256];
    let r = unsafe { getrusage(if children { -1 } else { 0 }, buf.as_mut_ptr()) };
    if r != 0 {
        return Usage::default();
    }
    let i64_at = |o: usize| i64::from_ne_bytes(buf[o..o + 8].try_into().unwrap());
    let i32_at = |o: usize| i32::from_ne_bytes(buf[o..o + 4].try_into().unwrap());
    let user_ms = i64_at(0) as f64 * 1e3 + i32_at(8) as f64 / 1e3;
    let system_ms = i64_at(16) as f64 * 1e3 + i32_at(24) as f64 / 1e3;
    Usage { user_ms, system_ms, max_rss: i64_at(32) }
}

#[derive(Clone, Copy, Debug)]
pub struct Disk {
    pub free_pct: Option<f64>,
}

/// Free bytes, total bytes and free percent (one decimal) of `volume`.
pub fn disk_space(volume: &str) -> Disk {
    let none = Disk { free_pct: None };
    let Ok(path) = CString::new(volume) else { return none };
    let mut buf = [0u8; 4096];
    if unsafe { statfs(path.as_ptr(), buf.as_mut_ptr()) } != 0 {
        return none;
    }
    let bsize = u32::from_ne_bytes(buf[0..4].try_into().unwrap()) as f64;
    let blocks = u64::from_ne_bytes(buf[8..16].try_into().unwrap()) as f64;
    let bavail = u64::from_ne_bytes(buf[24..32].try_into().unwrap()) as f64;
    let (free, total) = (bavail * bsize, blocks * bsize);
    if total <= 0.0 {
        return none;
    }
    Disk { free_pct: Some((free / total * 1000.0).round() / 10.0) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_as_node_spells_them() {
        assert_eq!(dirname("/a/b"), "/a");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname("/a/b/"), "/a");
        assert_eq!(basename("/a/b/"), "b");
        assert_eq!(join("/a/b", "../c"), "/a/c");
        assert_eq!(join("/a//b/", "./c"), "/a/b/c");
        assert_eq!(resolve("/x", "/y/../z"), "/z");
        assert!(is_inside("/a/b", "/a"));
        assert!(!is_inside("/ab", "/a"));
        assert!(within("/a", "/a"));
    }

    #[test]
    fn iso_round_trip() {
        let t = 1_797_789_880_591.0;
        assert_eq!(iso(t), "2026-12-20T18:04:40.591Z");
        assert_eq!(parse_iso(&iso(t)), Some(t));
        assert_eq!(parse_iso("2026-03-01T00:00:00Z"), Some(1_772_323_200_000.0));
    }

    #[test]
    fn index_holds_every_parent() {
        let idx = inside_index(&["/a/b/c".to_string()]);
        assert!(idx.contains("/a") && idx.contains("/a/b") && idx.contains("/a/b/c"));
        assert!(!idx.contains("/"));
    }

    #[test]
    fn realpath_follows_links_and_keeps_case() {
        let r = realpath("/tmp").unwrap();
        assert_eq!(r, "/private/tmp");
    }

    #[test]
    fn exec_reports_status_and_timeout() {
        assert_eq!(exec("/bin/echo", &strs(&["hi"]), &Exec::default()).unwrap().stdout, "hi\n");
        assert_eq!(exec("/usr/bin/false", &[], &Exec::default()).unwrap_err().code, Some(1));
        let slow = exec("/bin/sleep", &strs(&["5"]), &Exec { timeout_ms: 100, ..Exec::default() });
        assert!(slow.unwrap_err().msg.contains("timed out"));
    }

    #[test]
    fn own_use_is_read() {
        let u = rusage(false);
        assert!(u.max_rss > 0);
        assert!(disk_space("/").free_pct.is_some());
        assert!(boot_ms(now_ms()) < now_ms());
    }
}
