//! The Node engine's settings file, read only: the shadow judges with the
//! person's own settings. A bad value keeps its default, as src/settings.mjs does.

use crate::json::{self, Json};
use crate::sys;

#[derive(Clone, Debug)]
pub struct Settings {
    pub low_mark_pct: f64,
    pub critical_mark_pct: f64,
    pub repo_roots: Option<Vec<String>>,
    pub worktrees_anywhere: bool,
    pub idle_days: f64,
    pub dev_caches: bool,
    pub test_dirs: Vec<String>,
    pub module_cache_dirs: Vec<String>,
    pub temp_prefixes: Vec<String>,
    pub temp_unlisted: bool,
    pub temp_batch_size: usize,
    pub temp_max_batches: usize,
    pub temp_stop_fseventsd_mb: f64,
    pub owner_commands: Vec<Vec<String>>,
    pub preview: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            low_mark_pct: 20.0,
            critical_mark_pct: 10.0,
            repo_roots: None,
            worktrees_anywhere: true,
            idle_days: 7.0,
            dev_caches: true,
            test_dirs: vec![],
            module_cache_dirs: vec![],
            temp_prefixes: vec![],
            temp_unlisted: true,
            temp_batch_size: 2000,
            temp_max_batches: 20,
            temp_stop_fseventsd_mb: 300.0,
            owner_commands: vec![],
            preview: true,
        }
    }
}

fn str_list(v: &Json) -> Option<Vec<String>> {
    v.arr()?.iter().map(|x| x.str().map(|s| s.to_string())).collect()
}

fn int_in(v: &Json, lo: f64, hi: f64) -> Option<f64> {
    let n = v.num()?;
    (n == n.trunc() && n >= lo && n <= hi).then_some(n)
}

fn command(v: &Json) -> Option<Vec<String>> {
    let l = str_list(v)?;
    (!l.is_empty() && l.iter().all(|s| !s.is_empty()) && l[0].starts_with('/')).then_some(l)
}

/// The settings at `path` and the problems found; any problem keeps preview on.
pub fn read(path: &str) -> (Settings, Vec<String>) {
    let mut s = Settings::default();
    let mut problems = Vec::new();
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (s, problems),
        Err(_) => {
            problems.push("settings file unreadable".to_string());
            return (s, problems);
        }
    };
    let Ok(v) = json::parse(&text) else {
        problems.push("settings file is not valid JSON".into());
        return (s, problems);
    };
    if !v.is_obj() {
        problems.push("settings file must hold one JSON object".into());
        return (s, problems);
    }
    let mut bad_keys: Vec<String> = Vec::new();
    let mut bad = |name: &str| bad_keys.push(format!("{name}: bad value"));
    for (k, val) in v.entries() {
        match k {
            "preview" => match val.bool() {
                Some(b) => s.preview = b,
                None => bad(k),
            },
            "lowMarkPct" | "criticalMarkPct" => match val.num().filter(|n| *n > 0.0 && *n < 100.0) {
                Some(n) if k == "lowMarkPct" => s.low_mark_pct = n,
                Some(n) => s.critical_mark_pct = n,
                None => bad(k),
            },
            "repoRoots" => match val {
                Json::Null => s.repo_roots = None,
                _ => match str_list(val).filter(|l| l.iter().all(|p| p.starts_with('/'))) {
                    Some(l) => s.repo_roots = Some(l),
                    None => bad(k),
                },
            },
            "worktreesAnywhere" | "devCaches" | "tempUnlisted" => match val.bool() {
                Some(b) if k == "worktreesAnywhere" => s.worktrees_anywhere = b,
                Some(b) if k == "devCaches" => s.dev_caches = b,
                Some(b) => s.temp_unlisted = b,
                None => bad(k),
            },
            "idleDays" => match int_in(val, 1.0, 3650.0) {
                Some(n) => s.idle_days = n,
                None => bad(k),
            },
            "testDirs" | "moduleCacheDirs" => match str_list(val) {
                Some(l) if k == "testDirs" => s.test_dirs = l,
                Some(l) => s.module_cache_dirs = l,
                None => bad(k),
            },
            "tempPrefixes" => match str_list(val).filter(|l| l.iter().all(|p| !p.is_empty() && !p.contains('/'))) {
                Some(l) => s.temp_prefixes = l,
                None => bad(k),
            },
            "tempBatchSize" => match int_in(val, 1.0, 100000.0) {
                Some(n) => s.temp_batch_size = n as usize,
                None => bad(k),
            },
            "tempMaxBatches" => match int_in(val, 1.0, 1000.0) {
                Some(n) => s.temp_max_batches = n as usize,
                None => bad(k),
            },
            "tempStopFseventsdMb" => match int_in(val, 1.0, 100000.0) {
                Some(n) => s.temp_stop_fseventsd_mb = n,
                None => bad(k),
            },
            "ownerCommands" => match val.arr().and_then(|a| a.iter().map(command).collect::<Option<Vec<_>>>()) {
                Some(l) => s.owner_commands = l,
                None => bad(k),
            },
            // Keys that change no judgement here; src/settings.mjs checks them.
            "triggers" | "tickSec" | "onCritical" | "onCriticalTimeoutSec" | "tempBatchPauseSec" | "autoUpdate" | "metrics" | "notify" | "spotlightCheck" | "tempMinAgeHours" | "tempUnlistedAgeHours" => {}
            other => bad(&format!("{other}: unknown key").replace(": bad value", "")),
        }
    }
    problems.extend(bad_keys);
    if s.critical_mark_pct >= s.low_mark_pct {
        s.critical_mark_pct = if 10.0 < s.low_mark_pct { 10.0 } else { s.low_mark_pct / 2.0 };
    }
    (s, problems)
}

pub fn node_dir() -> String {
    sys::join(&crate::platform::home(), ".trash-panda")
}

pub fn own_dir() -> String {
    std::env::var("TRASH_PANDA_RS_DIR").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| sys::join(&crate::platform::home(), ".trash-panda-rs"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bad_values_keep_defaults() {
        let dir = std::env::temp_dir().join(format!("tprs-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("settings.json");
        std::fs::write(&p, r#"{"idleDays":3,"tempPrefixes":["a-",""],"repoRoots":["/x"],"tempUnlisted":false,"nope":1}"#).unwrap();
        let (s, problems) = read(p.to_str().unwrap());
        assert_eq!(s.idle_days, 3.0);
        assert!(s.temp_prefixes.is_empty());
        assert_eq!(s.repo_roots, Some(vec!["/x".to_string()]));
        assert!(!s.temp_unlisted);
        assert_eq!(problems.len(), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
