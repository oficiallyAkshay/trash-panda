//! The comparison report: each shadow run beside the Node run it watched,
//! its list against what Node removed, and both runs' time and memory.
//!
//! A shadow run starts when the Node engine takes its run lock, so both judge
//! the same disk. A path Node removed before the shadow judged it is a race,
//! not a difference: the shadow saw it gone. Temp entries are counted, never
//! listed, by both, so they compare by count.

use crate::json::{self, Json};
use crate::sys;
use std::collections::HashSet;

pub struct NodeRun {
    pub started: f64,
    pub finished: f64,
    pub preview: bool,
    pub only: bool,
    pub temp_items: f64,
    pub wall_ms: Option<f64>,
    pub cpu_ms: Option<f64>,
    pub rss: Option<f64>,
}

pub struct Removal {
    pub at: f64,
    pub path: String,
    pub kind: String,
}

pub struct ShadowRun {
    pub started: f64,
    pub node_started: Option<f64>,
    pub list: Vec<(String, String)>,
    pub gone: HashSet<String>,
    pub temp_count: f64,
    pub wall_ms: f64,
    pub cpu_ms: f64,
    pub rss: f64,
}

fn lines(path: &str) -> Vec<Json> {
    std::fs::read_to_string(path).map(|t| t.lines().filter_map(|l| json::parse(l).ok()).collect()).unwrap_or_default()
}

fn num(v: &Json, path: &[&str]) -> Option<f64> {
    let mut cur = v;
    for k in path {
        cur = cur.get(k)?;
    }
    cur.num()
}

pub fn read_node(dir: &str, since: f64) -> (Vec<NodeRun>, Vec<Removal>) {
    let mut runs = Vec::new();
    for f in ["history.jsonl.1", "history.jsonl"] {
        for l in lines(&sys::join(dir, f)) {
            let (Some(s), Some(e)) = (l.s("startedAt").and_then(sys::parse_iso), l.s("finishedAt").and_then(sys::parse_iso)) else { continue };
            if s < since {
                continue;
            }
            let cpu = num(&l, &["cost", "cpuUserMs"]).zip(num(&l, &["cost", "cpuSystemMs"])).map(|(a, b)| a + b);
            runs.push(NodeRun { started: s, finished: e, preview: l.get("preview").and_then(|p| p.bool()) != Some(false), only: !matches!(l.get("only"), None | Some(Json::Null)), temp_items: num(&l, &["kinds", "temp", "items"]).unwrap_or(0.0), wall_ms: num(&l, &["cost", "wallMs"]), cpu_ms: cpu, rss: num(&l, &["cost", "peakRssBytes"]) });
        }
    }
    let removals = lines(&sys::join(dir, "removals.jsonl"))
        .into_iter()
        .filter_map(|l| Some(Removal { at: l.s("at").and_then(sys::parse_iso)?, path: l.s("path")?.to_string(), kind: l.s("kind").unwrap_or("").to_string() }))
        .filter(|r| r.at >= since)
        .collect();
    (runs, removals)
}

pub fn read_shadow(dir: &str, since: f64) -> Vec<ShadowRun> {
    lines(&sys::join(dir, "runs.jsonl"))
        .into_iter()
        .filter_map(|l| {
            let started = l.s("startedAt").and_then(sys::parse_iso)?;
            if started < since {
                return None;
            }
            let list = l.get("list")?.arr()?.iter().filter_map(|x| Some((x.s("kind")?.to_string(), x.s("path")?.to_string()))).collect();
            let gone = l.get("gone").and_then(|g| g.arr()).map(|a| a.iter().filter_map(|x| x.str().map(String::from)).collect()).unwrap_or_default();
            let cpu = num(&l, &["cost", "cpuUserMs"]).unwrap_or(0.0) + num(&l, &["cost", "cpuSystemMs"]).unwrap_or(0.0);
            Some(ShadowRun { started, node_started: l.s("nodeStartedAt").and_then(sys::parse_iso), list, gone, temp_count: num(&l, &["tempCount"]).unwrap_or(0.0), wall_ms: num(&l, &["cost", "wallMs"]).unwrap_or(0.0), cpu_ms: cpu, rss: num(&l, &["cost", "peakRssBytes"]).unwrap_or(0.0) })
        })
        .collect()
}

#[derive(Default)]
pub struct Pair {
    pub at: f64,
    pub node_only: Vec<(String, String)>,
    pub shadow_only: Vec<(String, String)>,
    pub raced: usize,
    pub temp: (f64, f64),
    pub node_cost: (Option<f64>, Option<f64>, Option<f64>),
    pub shadow_cost: (f64, f64, f64),
}

impl Pair {
    pub fn differences(&self) -> usize {
        self.node_only.len() + self.shadow_only.len() + usize::from(self.temp.0 != self.temp.1)
    }
}

pub struct Report {
    pub pairs: Vec<Pair>,
    pub unmatched: usize,
    pub node_preview: usize,
}

/// Each shadow run beside the Node run whose lock started it.
pub fn compare(node: &[NodeRun], removals: &[Removal], shadow: &[ShadowRun]) -> Report {
    let mut pairs = Vec::new();
    let (mut unmatched, mut node_preview) = (0, 0);
    for r in shadow {
        let Some(ns) = r.node_started else {
            unmatched += 1;
            continue;
        };
        let Some(n) = node.iter().filter(|n| !n.only && (n.started - ns).abs() <= 30_000.0).min_by(|a, b| (a.started - ns).abs().total_cmp(&(b.started - ns).abs())) else {
            unmatched += 1;
            continue;
        };
        if n.preview {
            node_preview += 1;
            continue;
        }
        let removed: Vec<&Removal> = removals.iter().filter(|x| x.at >= n.started && x.at <= n.finished + 10_000.0).collect();
        let node_paths: HashSet<&str> = removed.iter().map(|x| x.path.as_str()).collect();
        let shadow_paths: HashSet<&str> = r.list.iter().map(|(_, p)| p.as_str()).collect();
        let mut pair = Pair { at: r.started, temp: (n.temp_items, r.temp_count), node_cost: (n.wall_ms, n.cpu_ms, n.rss), shadow_cost: (r.wall_ms, r.cpu_ms, r.rss), ..Pair::default() };
        for x in &removed {
            if shadow_paths.contains(x.path.as_str()) {
                continue;
            }
            if r.gone.contains(&x.path) {
                pair.raced += 1;
            } else {
                pair.node_only.push((x.kind.clone(), x.path.clone()));
            }
        }
        for (k, p) in &r.list {
            if !node_paths.contains(p.as_str()) {
                pair.shadow_only.push((k.clone(), p.clone()));
            }
        }
        pairs.push(pair);
    }
    Report { pairs, unmatched, node_preview }
}

fn median(mut v: Vec<f64>) -> Option<f64> {
    if v.is_empty() {
        return None;
    }
    v.sort_by(|a, b| a.total_cmp(b));
    let n = v.len();
    Some(if n % 2 == 1 { v[n / 2] } else { (v[n / 2 - 1] + v[n / 2]) / 2.0 })
}

fn fmt(v: Option<f64>, unit: &str) -> String {
    match v {
        None => "not measured".into(),
        Some(x) if unit == "MB" => format!("{:.0} MB", x / 1e6),
        Some(x) => format!("{:.1} s", x / 1000.0),
    }
}

fn pct(node: Option<f64>, shadow: Option<f64>) -> String {
    match (node, shadow) {
        (Some(n), Some(s)) if n > 0.0 => format!("{:+.0}%", (s - n) / n * 100.0),
        _ => "-".into(),
    }
}

pub struct Totals {
    pub runs: usize,
    pub differences: usize,
    pub clean_runs: usize,
    pub raced: usize,
    pub node: [Option<f64>; 3],
    pub shadow: [Option<f64>; 3],
}

pub fn totals(r: &Report) -> Totals {
    let p = &r.pairs;
    Totals {
        runs: p.len(),
        differences: p.iter().map(|x| x.differences()).sum(),
        clean_runs: p.iter().filter(|x| x.differences() == 0).count(),
        raced: p.iter().map(|x| x.raced).sum(),
        node: [median(p.iter().filter_map(|x| x.node_cost.0).collect()), median(p.iter().filter_map(|x| x.node_cost.1).collect()), median(p.iter().filter_map(|x| x.node_cost.2).collect())],
        shadow: [median(p.iter().map(|x| x.shadow_cost.0).collect()), median(p.iter().map(|x| x.shadow_cost.1).collect()), median(p.iter().map(|x| x.shadow_cost.2).collect())],
    }
}

pub fn markdown(r: &Report, since: f64, now: f64, host: &str) -> String {
    let t = totals(r);
    let mut o = String::new();
    o.push_str(&format!("# Rust shadow beside the Node engine on {host}\n\n"));
    o.push_str(&format!("From {} to {}. Each shadow run started when the Node engine took its run lock, judged the same disk in preview, and removed nothing.\n\n", sys::iso(since), sys::iso(now)));
    o.push_str("| Figure | Value |\n|---|---|\n");
    o.push_str(&format!("| Runs compared | {} |\n| Runs with 0 differences | {} |\n| Differences | {} |\n| Paths Node removed before the shadow judged them (races, not differences) | {} |\n| Shadow runs with no Node run to compare | {} |\n| Node runs in preview (nothing removed to compare) | {} |\n\n", t.runs, t.clean_runs, t.differences, t.raced, r.unmatched, r.node_preview));
    o.push_str("## Time and memory (median per run)\n\n| Measure | Node | Rust | Change |\n|---|---|---|---|\n");
    let names = [("Wall time", "s"), ("CPU time of the engine process (user + system)", "s"), ("Peak memory of the engine process", "MB")];
    for (i, (name, unit)) in names.iter().enumerate() {
        o.push_str(&format!("| {name} | {} | {} | {} |\n", fmt(t.node[i], unit), fmt(t.shadow[i], unit), pct(t.node[i], t.shadow[i])));
    }
    o.push_str("\nCPU and memory are the engine process's own, as both engines record them; the git, lsof and ps children they start are the same for both.\n\n");
    o.push_str("## Differences\n\n");
    let mut shown = 0;
    for p in &r.pairs {
        for (side, list) in [("Node removed, Rust kept", &p.node_only), ("Rust listed, Node kept", &p.shadow_only)] {
            for (kind, path) in list {
                if shown < 100 {
                    o.push_str(&format!("- {} {side}: {kind} {path}\n", sys::iso(p.at)));
                }
                shown += 1;
            }
        }
        if p.temp.0 != p.temp.1 {
            if shown < 100 {
                o.push_str(&format!("- {} temp entries: Node removed {}, Rust listed {}\n", sys::iso(p.at), p.temp.0, p.temp.1));
            }
            shown += 1;
        }
    }
    if shown == 0 {
        o.push_str("None.\n");
    } else if shown > 100 {
        o.push_str(&format!("- and {} more\n", shown - 100));
    }
    o
}

pub fn to_json(r: &Report) -> Json {
    let t = totals(r);
    let opt = |v: Option<f64>| v.map(Json::Num).unwrap_or(Json::Null);
    json::obj([
        ("runs", json::n(t.runs as f64)),
        ("cleanRuns", json::n(t.clean_runs as f64)),
        ("differences", json::n(t.differences as f64)),
        ("raced", json::n(t.raced as f64)),
        ("unmatched", json::n(r.unmatched as f64)),
        ("nodePreview", json::n(r.node_preview as f64)),
        ("node", json::obj([("wallMs", opt(t.node[0])), ("cpuMs", opt(t.node[1])), ("peakRssBytes", opt(t.node[2]))])),
        ("rust", json::obj([("wallMs", opt(t.shadow[0])), ("cpuMs", opt(t.shadow[1])), ("peakRssBytes", opt(t.shadow[2]))])),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(started: f64) -> NodeRun {
        NodeRun { started, finished: started + 40_000.0, preview: false, only: false, temp_items: 2.0, wall_ms: Some(40_000.0), cpu_ms: Some(14_000.0), rss: Some(140e6) }
    }

    #[test]
    fn same_lists_make_no_difference() {
        let n = [node(1000.0)];
        let rm = [Removal { at: 41_000.0, path: "/a".into(), kind: "scratch".into() }, Removal { at: 41_000.0, path: "/b".into(), kind: "scratch".into() }];
        let s = [ShadowRun { started: 1500.0, node_started: Some(1000.0), list: vec![("scratch".into(), "/a".into())], gone: ["/b".to_string()].into(), temp_count: 2.0, wall_ms: 5000.0, cpu_ms: 1000.0, rss: 20e6 }];
        let r = compare(&n, &rm, &s);
        assert_eq!(r.pairs.len(), 1);
        assert_eq!(r.pairs[0].differences(), 0);
        assert_eq!(r.pairs[0].raced, 1);
        let md = markdown(&r, 0.0, 2000.0, "test");
        assert!(md.contains("| Differences | 0 |"));
        assert!(md.contains("-86%"));
    }

    #[test]
    fn each_side_and_temp_count_differ() {
        let n = [node(1000.0)];
        let rm = [Removal { at: 41_000.0, path: "/a".into(), kind: "scratch".into() }];
        let s = [ShadowRun { started: 1500.0, node_started: Some(1000.0), list: vec![("worktrees".into(), "/w".into())], gone: HashSet::new(), temp_count: 3.0, wall_ms: 5000.0, cpu_ms: 1000.0, rss: 20e6 }];
        let r = compare(&n, &rm, &s);
        assert_eq!(r.pairs[0].differences(), 3);
        assert!(markdown(&r, 0.0, 2000.0, "t").contains("Node removed, Rust kept: scratch /a"));
    }

    #[test]
    fn unmatched_and_preview_runs_are_not_compared() {
        let mut p = node(1000.0);
        p.preview = true;
        let s = |ns: f64| ShadowRun { started: ns, node_started: Some(ns), list: vec![], gone: HashSet::new(), temp_count: 0.0, wall_ms: 0.0, cpu_ms: 0.0, rss: 0.0 };
        let r = compare(&[p], &[], &[s(1000.0), s(900_000.0)]);
        assert_eq!((r.pairs.len(), r.unmatched, r.node_preview), (0, 1, 1));
    }
}
