//! The macOS part, as src/platform/darwin.mjs: fixed binaries, folders and the
//! probes (open files, working folders, processes, sizes). A probe that fails
//! answers None ("could not verify"), and every caller keeps the item.

use crate::sys::{self, exec, strs, Exec};

pub const LSOF_BIN: &str = "/usr/sbin/lsof";
pub const PS_BIN: &str = "/bin/ps";
pub const TOP_BIN: &str = "/usr/bin/top";
const DU_BIN: &str = "/usr/bin/du";
const GETCONF_BIN: &str = "/usr/bin/getconf";
pub const DATA_VOLUME: &str = "/System/Volumes/Data";

pub const OPEN_FILES_FAILED: &str = "lsof failed";
pub const PROCESSES_FAILED: &str = "ps failed";

pub fn home() -> String {
    std::env::var("HOME").unwrap_or_else(|_| "/".into())
}

pub fn app_support_dir() -> String {
    sys::join(&home(), "Library/Application Support")
}
pub fn worktree_registry_path() -> String {
    sys::join(&home(), "Library/Application Support/Claude/git-worktrees.json")
}
pub fn app_sessions_dir() -> String {
    sys::join(&home(), "Library/Application Support/Claude/claude-code-sessions")
}
pub fn history_dir() -> String {
    sys::join(&home(), ".claude/projects")
}
pub fn headless_sessions_dir() -> String {
    sys::join(&home(), ".claude/sessions")
}
pub fn playwright_root() -> String {
    sys::join(&home(), "Library/Caches/ms-playwright")
}

pub fn go_mod_cache_dir() -> String {
    if let Ok(v) = std::env::var("GOMODCACHE") {
        if !v.is_empty() {
            return v;
        }
    }
    let gopath = std::env::var("GOPATH").unwrap_or_default();
    let first = gopath.split(':').next().unwrap_or("").to_string();
    let base = if first.is_empty() { sys::join(&home(), "go") } else { first };
    sys::join(&sys::join(&base, "pkg"), "mod")
}

pub fn dev_cache_dirs() -> Vec<String> {
    let h = home();
    let mut out: Vec<String> = [".npm/_cacache", ".npm/_npx", ".cache/pre-commit", ".cache/gh", "Library/Caches/go-build"].iter().map(|p| sys::join(&h, p)).collect();
    out.push(go_mod_cache_dir());
    out.extend(["Library/Caches/org.swift.swiftpm", "Library/Developer/Xcode/DerivedData"].iter().map(|p| sys::join(&h, p)));
    out
}

pub fn scratch_root() -> String {
    let base = std::env::var("CLAUDE_CODE_TMPDIR").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/private/tmp".into());
    format!("{base}/claude-{}", sys::uid())
}

pub fn shared_temp_dir() -> String {
    "/tmp".into()
}

pub fn find_uv() -> Option<String> {
    let h = home();
    [sys::join(&h, ".local/bin/uv"), sys::join(&h, ".cargo/bin/uv"), "/opt/homebrew/bin/uv".into(), "/usr/local/bin/uv".into()].into_iter().find(|p| sys::exists(p))
}

pub fn find_go() -> Option<String> {
    ["/opt/homebrew/bin/go", "/usr/local/go/bin/go", "/usr/local/bin/go"].iter().map(|s| s.to_string()).find(|p| sys::exists(p))
}

// ── the shapes a swept root may resolve to ──────────────────────────────────

/// `/private/var/folders/<2>/<x>/<rest>`: the rest, or None.
fn var_folders_rest(p: &str) -> Option<&str> {
    let r = p.strip_prefix("/private/var/folders/")?;
    let (two, r) = r.split_once('/')?;
    if two.chars().count() != 2 {
        return None;
    }
    let (x, rest) = r.split_once('/')?;
    if x.is_empty() {
        return None;
    }
    Some(rest)
}

pub fn chrome_root_ok(p: &str) -> bool {
    matches!(var_folders_rest(p), Some("X/com.google.Chrome.code_sign_clone") | Some("X/org.chromium.Chromium.code_sign_clone"))
}

pub fn temp_root_ok(p: &str) -> bool {
    var_folders_rest(p) == Some("T")
}

pub fn shared_temp_ok(p: &str) -> bool {
    p == "/private/tmp"
}

// ── probes ──────────────────────────────────────────────────────────────────

fn unescape_bytes(path: &str) -> String {
    // runs of \xHH, read back as UTF-8
    if !path.contains("\\x") && !path.contains("\\X") {
        return path.to_string();
    }
    let b = path.as_bytes();
    let mut out: Vec<u8> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if i + 3 < b.len() && b[i] == b'\\' && (b[i + 1] == b'x' || b[i + 1] == b'X') && b[i + 2].is_ascii_hexdigit() && b[i + 3].is_ascii_hexdigit() {
            let mut run: Vec<u8> = Vec::new();
            while i + 3 < b.len() && b[i] == b'\\' && (b[i + 1] == b'x' || b[i + 1] == b'X') && b[i + 2].is_ascii_hexdigit() && b[i + 3].is_ascii_hexdigit() {
                run.push(u8::from_str_radix(std::str::from_utf8(&b[i + 2..i + 4]).unwrap(), 16).unwrap());
                i += 4;
            }
            out.extend_from_slice(String::from_utf8_lossy(&run).as_bytes());
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The paths in lsof `-F` output; an escaped one both as printed and as read back.
pub fn parse_lsof(stdout: &str) -> Vec<String> {
    let mut out = Vec::new();
    for l in stdout.split('\n') {
        if l.len() > 1 && l.starts_with('n') {
            let printed = &l[1..];
            let read = unescape_bytes(printed);
            if read != printed {
                out.push(printed.to_string());
            }
            out.push(read);
        }
    }
    out
}

pub fn live_cwds() -> Option<Vec<String>> {
    exec(LSOF_BIN, &strs(&["-n", "-P", "-w", "-d", "cwd", "-F", "pn"]), &Exec { timeout_ms: 30_000, ..Exec::default() }).ok().map(|o| parse_lsof(&o.stdout))
}

pub fn open_file_paths() -> Option<Vec<String>> {
    exec(LSOF_BIN, &strs(&["-n", "-P", "-w", "-F", "n"]), &Exec { timeout_ms: 120_000, ..Exec::default() }).ok().map(|o| parse_lsof(&o.stdout))
}

/// The processes (pid, command) that hold `file` open; empty when none or unreadable.
pub fn file_holders(file: &str) -> Vec<(String, String)> {
    let stdout = match exec(LSOF_BIN, &strs(&["-n", "-P", "-w", "-F", "pc", file]), &Exec { timeout_ms: 30_000, ..Exec::default() }) {
        Ok(o) => o.stdout,
        Err(e) => e.stdout,
    };
    let mut holders: Vec<(String, String)> = Vec::new();
    for line in stdout.split('\n') {
        if let Some(p) = line.strip_prefix('p') {
            holders.push((p.to_string(), String::new()));
        } else if let Some(c) = line.strip_prefix('c') {
            if let Some(h) = holders.last_mut() {
                h.1 = c.to_string();
            }
        }
    }
    holders
}

#[derive(Clone, Debug)]
pub struct Proc {
    pub start_ms: f64,
    pub args: String,
}

/// ps `etime` (`[[dd-]hh:]mm:ss`) in ms.
fn etime_ms(s: &str) -> Option<f64> {
    let (d, rest) = match s.split_once('-') {
        Some((d, r)) => (d.parse::<f64>().ok()?, r),
        None => (0.0, s),
    };
    let parts: Vec<&str> = rest.split(':').collect();
    let nums: Option<Vec<f64>> = parts.iter().map(|p| if !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()) { p.parse().ok() } else { None }).collect();
    let nums = nums?;
    let (h, m, sec) = match nums.len() {
        2 => (0.0, nums[0], nums[1]),
        3 => (nums[0], nums[1], nums[2]),
        _ => return None,
    };
    if s.contains('-') && nums.len() != 3 && nums.len() != 2 {
        return None;
    }
    Some((((d * 24.0 + h) * 60.0 + m) * 60.0 + sec) * 1000.0)
}

pub fn process_list(now: f64) -> Option<Vec<Proc>> {
    let o = exec(PS_BIN, &strs(&["-axww", "-o", "etime=", "-o", "args="]), &Exec { timeout_ms: 30_000, ..Exec::default() }).ok()?;
    let mut procs = Vec::new();
    for line in o.stdout.split('\n') {
        let t = line.trim_start();
        let Some(sp) = t.find(char::is_whitespace) else { continue };
        let (first, rest) = (&t[..sp], t[sp..].trim_start_matches([' ', '\t']));
        if first.is_empty() {
            continue;
        }
        let ms = etime_ms(first)?;
        procs.push(Proc { start_ms: now - ms, args: rest.to_string() });
    }
    Some(procs)
}

/// The listed size of `path` in bytes; 0 when it cannot be read.
pub fn du_bytes(path: &str) -> f64 {
    match exec(DU_BIN, &strs(&["-sk", path]), &Exec { timeout_ms: 120_000, ..Exec::default() }) {
        Ok(o) => o.stdout.split_whitespace().next().and_then(|k| k.parse::<f64>().ok()).map(|k| k * 1024.0).unwrap_or(0.0),
        Err(_) => 0.0,
    }
}

pub fn user_temp_dir() -> Option<String> {
    let o = exec(GETCONF_BIN, &strs(&["DARWIN_USER_TEMP_DIR"]), &Exec::default()).ok()?;
    let t = o.stdout.trim().trim_end_matches('/').to_string();
    (!t.is_empty()).then_some(t)
}

pub fn chrome_copy_roots(user_temp: Option<&str>) -> Vec<String> {
    match user_temp {
        Some(t) => ["com.google.Chrome.code_sign_clone", "org.chromium.Chromium.code_sign_clone"].iter().map(|n| sys::join(&sys::join(&sys::dirname(t), "X"), n)).collect(),
        None => vec![],
    }
}

/// fseventsd's memory in MB, from top; None when it cannot be read.
pub fn fseventsd_mb() -> Option<f64> {
    let o = exec(TOP_BIN, &strs(&["-l", "1", "-stats", "command,mem"]), &Exec { timeout_ms: 60_000, ..Exec::default() }).ok()?;
    for line in o.stdout.lines() {
        let Some(rest) = line.strip_prefix("fseventsd") else { continue };
        let v = rest.trim();
        let v = v.trim_end_matches(['+', '-']);
        let (num, unit) = v.split_at(v.len().saturating_sub(1));
        let n: f64 = num.parse().ok()?;
        let mult = match unit {
            "B" => 1.0 / (1024.0 * 1024.0),
            "K" => 1.0 / 1024.0,
            "M" => 1.0,
            "G" => 1024.0,
            _ => continue,
        };
        return Some((n * mult).round());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roots_have_their_shape() {
        assert!(chrome_root_ok("/private/var/folders/8n/abc/X/com.google.Chrome.code_sign_clone"));
        assert!(!chrome_root_ok("/private/var/folders/8nn/abc/X/com.google.Chrome.code_sign_clone"));
        assert!(temp_root_ok("/private/var/folders/8n/abc/T"));
        assert!(!temp_root_ok("/private/var/folders/8n/abc/T/x"));
    }

    #[test]
    fn lsof_paths_read_back() {
        assert_eq!(parse_lsof("p1\nfcwd\nn/a b\nn/caf\\xc3\\xa9\n"), vec!["/a b", "/caf\\xc3\\xa9", "/café"]);
    }

    #[test]
    fn etime_forms() {
        assert_eq!(etime_ms("01:02"), Some(62_000.0));
        assert_eq!(etime_ms("1:00:00"), Some(3_600_000.0));
        assert_eq!(etime_ms("2-00:00:01"), Some(172_801_000.0));
        assert_eq!(etime_ms("x"), None);
    }
}
