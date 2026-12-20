//! trash-panda-rs: the Rust shadow of the trash-panda engine.
//!
//!   trash-panda-rs run                 judge every rule once, in preview, and record the list
//!   trash-panda-rs shadow              what the job runs: a run while the Node engine holds its run lock
//!   trash-panda-rs compare [--since 2d] [--json] [--out file]   the comparison report
//!   trash-panda-rs setup | remove      install or take out the job that starts `shadow` with each Node run
//!   trash-panda-rs --version
//!
//! It never deletes: no code here removes a file the engine judges. It reads
//! the Node engine's settings, lock, history and removal log, and writes only
//! in its own folder (`~/.trash-panda-rs`, or TRASH_PANDA_RS_DIR).

mod cache;
mod compare;
mod judge;
mod json;
mod owners;
mod platform;
mod rules;
mod settings;
mod sha;
mod sys;

use json::{n, s, Json};
use std::cell::RefCell;
use std::rc::Rc;
use std::time::Instant;

const LABEL: &str = "io.github.trash-panda-rs.shadow";
const USAGE: &str = "Usage: trash-panda-rs [run | shadow | compare [--since 2d] [--json] [--out file] | setup | remove | --version]";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(cli(&args));
}

fn cli(args: &[String]) -> i32 {
    let a: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    match a.as_slice() {
        ["--version"] => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            0
        }
        ["run"] => run("hand", None),
        ["shadow"] => match node_lock_started() {
            // The job fires when the lock comes and when it goes: only a held lock starts a run.
            Some(at) => run("node-run", Some(at)),
            None => 0,
        },
        ["compare", rest @ ..] => compare_cmd(rest),
        ["setup"] => setup(),
        ["remove"] => remove(),
        _ => {
            eprintln!("{USAGE}");
            1
        }
    }
}

/// When the Node engine took the run lock it holds now, from its owner file.
fn node_lock_started() -> Option<f64> {
    let text = std::fs::read_to_string(sys::join(&settings::node_dir(), "lock/owner.json")).ok()?;
    json::parse(&text).ok()?.s("startedAt").and_then(sys::parse_iso)
}

/// One shadow run at a time: a lock folder holding our pid, taken over when that pid is gone.
fn take_lock(dir: &str) -> bool {
    let lock = sys::join(dir, "lock");
    for _ in 0..2 {
        if std::fs::create_dir(&lock).is_ok() {
            let _ = std::fs::write(sys::join(&lock, "pid"), std::process::id().to_string());
            return true;
        }
        let pid: i64 = std::fs::read_to_string(sys::join(&lock, "pid")).ok().and_then(|t| t.trim().parse().ok()).unwrap_or(0);
        if pid > 0 && sys::is_alive(pid) {
            return false;
        }
        let _ = std::fs::remove_dir_all(&lock);
    }
    false
}

fn run(by: &str, node_started: Option<f64>) -> i32 {
    let started = Instant::now();
    let dir = settings::own_dir();
    if std::fs::create_dir_all(&dir).is_err() || !take_lock(&dir) {
        return 3;
    }
    let now = sys::now_ms();
    let (s, problems) = settings::read(&sys::join(&settings::node_dir(), "settings.json"));
    let cache = Rc::new(RefCell::new(cache::Cache::open(&dir, Some(&settings::node_dir()))));
    let env = rules::Env::live();
    let out = rules::run_preview(&env, &s, problems, &cache, now);
    let wall = started.elapsed().as_millis() as f64;
    let me = sys::rusage(false);
    let kids = sys::rusage(true);
    let line = record(by, node_started, now, wall, me, kids, &out);
    let text = json::to_string(&line);
    let _ = append(&sys::join(&dir, "runs.jsonl"), &text);
    let _ = std::fs::remove_dir_all(sys::join(&dir, "lock"));
    let listed: usize = out.rules.iter().filter(|r| r.0 != "temp").map(|r| r.2.removed.len()).sum();
    let temp = out.rules.iter().find(|r| r.0 == "temp").and_then(|r| r.2.count).unwrap_or(0);
    println!("trash-panda-rs {}: would remove {listed} items and {temp} temp entries; nothing was deleted; {:.1} s, {:.1} s CPU, {:.0} MB peak.", sys::iso(now), wall / 1000.0, (me.user_ms + me.system_ms) / 1000.0, me.max_rss as f64 / 1e6);
    0
}

fn record(by: &str, node_started: Option<f64>, now: f64, wall: f64, me: sys::Usage, kids: sys::Usage, out: &rules::RunOut) -> Json {
    let mut list = Vec::new();
    let mut gone = Vec::new();
    let mut judged = Vec::new();
    let mut skipped = Vec::new();
    for (key, kind, r) in &out.rules {
        if *key != "temp" {
            for f in &r.removed {
                let mut o = vec![("kind".to_string(), s(kind)), ("path".into(), s(&f.path)), ("reason".into(), s(&f.reason))];
                if let Some(rd) = &f.reader {
                    o.push(("reader".into(), s(rd)));
                }
                if let Some(b) = f.bytes {
                    o.push(("bytes".into(), n(b)));
                }
                list.push(Json::Obj(o));
            }
            for k in r.kept.iter().filter(|k| k.gone) {
                gone.push(s(&k.path));
            }
        }
        let removed = r.count.unwrap_or(r.removed.len());
        let kept = if *key == "temp" { 0 } else { r.kept.len() };
        let mut by_reason: Vec<(String, f64)> = Vec::new();
        if *key != "temp" {
            for k in &r.kept {
                match by_reason.iter_mut().find(|(why, _)| *why == k.reason) {
                    Some(x) => x.1 += 1.0,
                    None => by_reason.push((k.reason.clone(), 1.0)),
                }
            }
        }
        judged.push((key.to_string(), json::obj([("removed", n(removed as f64)), ("kept", n(kept as f64)), ("keptBy", Json::Obj(by_reason.into_iter().map(|(k, v)| (k, n(v))).collect()))])));
        if let Some(why) = &r.skipped {
            skipped.push((key.to_string(), s(why)));
        }
    }
    let temp = out.rules.iter().find(|r| r.0 == "temp").and_then(|r| r.2.count).unwrap_or(0);
    let mut o = vec![
        ("by".to_string(), s(by)),
        ("startedAt".into(), s(&sys::iso(now))),
        ("finishedAt".into(), s(&sys::iso(now + wall))),
        ("version".into(), s(env!("CARGO_PKG_VERSION"))),
        ("preview".into(), Json::Bool(true)),
    ];
    if let Some(ns) = node_started {
        o.push(("nodeStartedAt".into(), s(&sys::iso(ns))));
    }
    o.extend([
        ("list".to_string(), Json::Arr(list)),
        ("tempCount".into(), n(temp as f64)),
        ("gone".into(), Json::Arr(gone)),
        ("judged".into(), Json::Obj(judged)),
        ("skipped".into(), Json::Obj(skipped)),
        ("freePct".into(), out.free_pct.map(Json::Num).unwrap_or(Json::Null)),
        ("lowSpace".into(), Json::Bool(out.low_space)),
        ("cacheHits".into(), Json::Obj(out.cache_hits.iter().map(|(k, v)| (k.clone(), n(*v as f64))).collect())),
        ("finders".into(), Json::Obj(out.finders.iter().map(|(k, v)| (k.clone(), n(*v as f64))).collect())),
        ("settingsProblems".into(), Json::Arr(out.settings_problems.iter().map(|p| s(p)).collect())),
        (
            "cost".into(),
            json::obj([
                ("wallMs", n(wall.round())),
                ("cpuUserMs", n(me.user_ms.round())),
                ("cpuSystemMs", n(me.system_ms.round())),
                ("peakRssBytes", n(me.max_rss as f64)),
                ("children", n(sys::CHILDREN.load(std::sync::atomic::Ordering::Relaxed) as f64)),
                ("childWallMs", n((sys::CHILD_WALL_US.load(std::sync::atomic::Ordering::Relaxed) as f64 / 1000.0).round())),
                ("childCpuMs", n((kids.user_ms + kids.system_ms).round())),
            ]),
        ),
    ]);
    Json::Obj(o)
}

fn append(path: &str, line: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
    writeln!(f, "{line}")
}

/// `2d`, `12h` or `30m` in ms.
fn parse_since(t: &str) -> Option<f64> {
    let (num, unit) = t.split_at(t.len().checked_sub(1)?);
    let v: f64 = num.parse().ok().filter(|v: &f64| *v > 0.0)?;
    Some(v * match unit {
        "d" => 86_400_000.0,
        "h" => 3_600_000.0,
        "m" => 60_000.0,
        _ => return None,
    })
}

fn compare_cmd(rest: &[&str]) -> i32 {
    let (mut since, mut as_json, mut out) = (2.0 * 86_400_000.0, false, None);
    let mut i = 0;
    while i < rest.len() {
        match (rest[i], rest.get(i + 1)) {
            ("--since", Some(v)) => match parse_since(v) {
                Some(x) => {
                    since = x;
                    i += 1;
                }
                None => {
                    eprintln!("{USAGE}");
                    return 1;
                }
            },
            ("--json", _) => as_json = true,
            ("--out", Some(v)) => {
                out = Some(v.to_string());
                i += 1;
            }
            _ => {
                eprintln!("{USAGE}");
                return 1;
            }
        }
        i += 1;
    }
    let now = sys::now_ms();
    let from = now - since;
    let (node, removals) = compare::read_node(&settings::node_dir(), from);
    let shadow = compare::read_shadow(&settings::own_dir(), from);
    let report = compare::compare(&node, &removals, &shadow);
    let host = sys::exec("/bin/hostname", &[], &sys::Exec::default()).map(|o| o.stdout.trim().to_string()).unwrap_or_else(|_| "this Mac".into());
    let text = if as_json { json::to_string(&compare::to_json(&report)) } else { compare::markdown(&report, from, now, &host) };
    match out {
        Some(p) => match std::fs::write(&p, text) {
            Ok(_) => 0,
            Err(e) => {
                eprintln!("{p}: {e}");
                1
            }
        },
        None => {
            println!("{text}");
            0
        }
    }
}

// ── the job ─────────────────────────────────────────────────────────────────

fn plist_path() -> String {
    sys::join(&platform::home(), &format!("Library/LaunchAgents/{LABEL}.plist"))
}

fn xml(t: &str) -> String {
    t.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// The job: `shadow` each time the Node engine's run lock comes or goes, with launchd's own PATH.
pub fn plist(bin: &str, lock: &str, log: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n\t<key>Label</key>\n\t<string>{LABEL}</string>\n\t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>{}</string>\n\t\t<string>shadow</string>\n\t</array>\n\t<key>WatchPaths</key>\n\t<array>\n\t\t<string>{}</string>\n\t</array>\n\t<key>ThrottleInterval</key>\n\t<integer>1</integer>\n\t<key>EnvironmentVariables</key>\n\t<dict>\n\t\t<key>PATH</key>\n\t\t<string>/usr/bin:/bin:/usr/sbin:/sbin</string>\n\t</dict>\n\t<key>ProcessType</key>\n\t<string>Background</string>\n\t<key>StandardOutPath</key>\n\t<string>{}</string>\n\t<key>StandardErrorPath</key>\n\t<string>{}</string>\n</dict>\n</plist>\n",
        xml(bin),
        xml(lock),
        xml(log),
        xml(log)
    )
}

fn launchctl(args: &[String]) -> bool {
    sys::exec("/bin/launchctl", args, &sys::Exec::default()).is_ok()
}

fn setup() -> i32 {
    let dir = settings::own_dir();
    let bin_dir = sys::join(&dir, "bin");
    let bin = sys::join(&bin_dir, "trash-panda-rs");
    let Ok(me) = std::env::current_exe() else {
        eprintln!("setup: cannot find this program's own file");
        return 1;
    };
    // A copy in its own folder, so the job outlives the checkout it was built in.
    if std::fs::create_dir_all(&bin_dir).is_err() || std::fs::copy(&me, format!("{bin}.tmp")).is_err() || std::fs::rename(format!("{bin}.tmp"), &bin).is_err() {
        eprintln!("setup: cannot copy the program to {bin}");
        return 1;
    }
    let file = plist_path();
    let _ = std::fs::create_dir_all(sys::dirname(&file));
    if std::fs::write(&file, plist(&bin, &sys::join(&settings::node_dir(), "lock"), &sys::join(&dir, "shadow.log"))).is_err() {
        eprintln!("setup: cannot write {file}");
        return 1;
    }
    let target = format!("gui/{}", sys::uid());
    let _ = launchctl(&[String::from("bootout"), format!("{target}/{LABEL}")]);
    if !launchctl(&[String::from("bootstrap"), target, file.clone()]) {
        eprintln!("setup: launchctl could not load {file}");
        return 1;
    }
    println!("The shadow runs beside each Node run, in preview. Report: trash-panda-rs compare");
    0
}

fn remove() -> i32 {
    let _ = launchctl(&[String::from("bootout"), format!("gui/{}/{LABEL}", sys::uid())]);
    let _ = std::fs::remove_file(plist_path());
    println!("The shadow job is out. Its records stay in {}.", settings::own_dir());
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn since_forms() {
        assert_eq!(parse_since("2d"), Some(172_800_000.0));
        assert_eq!(parse_since("30m"), Some(1_800_000.0));
        assert_eq!(parse_since("0d"), None);
        assert_eq!(parse_since("2w"), None);
        assert_eq!(parse_since(""), None);
    }

    #[test]
    fn job_watches_the_node_lock() {
        let p = plist("/x/trash-panda-rs", "/h/.trash-panda/lock", "/h/log & more");
        assert!(p.contains("<string>shadow</string>"));
        assert!(p.contains("<key>WatchPaths</key>\n\t<array>\n\t\t<string>/h/.trash-panda/lock</string>"));
        assert!(p.contains("/h/log &amp; more"));
    }

    #[test]
    fn bad_commands_print_usage() {
        assert_eq!(cli(&["nope".to_string()]), 1);
        assert_eq!(cli(&["compare".to_string(), "--since".to_string(), "x".to_string()]), 1);
    }
}
