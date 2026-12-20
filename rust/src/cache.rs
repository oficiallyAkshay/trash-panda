//! What one run may reuse from the last, as src/cache.mjs: the shadow keeps its
//! own `cache.json` in its own folder. With none yet, it starts from a copy of
//! the Node engine's (read only), so the sessions Node saw end are known to it too.

use crate::json::{self, n, s, Json};
use crate::sys;
use std::collections::HashMap;

const FORMAT: f64 = 3.0;
const REMEMBERED: usize = 5000;
pub const VERDICT_MAX_AGE_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

/// A map that keeps the order keys were first set in, as a JavaScript object does.
#[derive(Clone, Debug)]
pub struct OrdMap<V> {
    items: Vec<Option<(String, V)>>,
    at: HashMap<String, usize>,
}

impl<V> Default for OrdMap<V> {
    fn default() -> Self {
        OrdMap { items: Vec::new(), at: HashMap::new() }
    }
}

impl<V> OrdMap<V> {
    pub fn get(&self, k: &str) -> Option<&V> {
        self.at.get(k).and_then(|i| self.items[*i].as_ref()).map(|(_, v)| v)
    }
    pub fn set(&mut self, k: &str, v: V) {
        if let Some(i) = self.at.get(k) {
            self.items[*i] = Some((k.to_string(), v));
        } else {
            self.at.insert(k.to_string(), self.items.len());
            self.items.push(Some((k.to_string(), v)));
        }
    }
    pub fn remove(&mut self, k: &str) {
        if let Some(i) = self.at.remove(k) {
            self.items[i] = None;
        }
    }
    pub fn iter(&self) -> impl Iterator<Item = (&String, &V)> {
        self.items.iter().flatten().map(|(k, v)| (k, v))
    }
    pub fn keys(&self) -> Vec<String> {
        self.iter().map(|(k, _)| k.clone()).collect()
    }
    pub fn len(&self) -> usize {
        self.at.len()
    }
    /// Keep only what `keep` says yes to, in order.
    pub fn retain(&mut self, mut keep: impl FnMut(&str, &V) -> bool) {
        let old = std::mem::take(&mut self.items);
        self.at.clear();
        for (k, v) in old.into_iter().flatten() {
            if keep(&k, &v) {
                self.at.insert(k.clone(), self.items.len());
                self.items.push(Some((k, v)));
            }
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Rec {
    pub key: String,
    pub paths: Vec<String>,
    pub ids: Vec<String>,
    pub cli: Option<String>,
    pub cwds: Vec<String>,
    pub archived: bool,
    pub side: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Short {
    pub at: f64,
    pub all: Vec<String>,
    pub own: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct Mention {
    pub key: String,
    pub at: f64,
    pub names: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Verdict {
    pub print: String,
    pub keep: String,
    pub at: f64,
}

#[derive(Default)]
pub struct Cache {
    pub file: String,
    pub records: OrdMap<Rec>,
    pub seen: OrdMap<Option<String>>,
    pub short: OrdMap<Short>,
    pub mentions: OrdMap<Mention>,
    pub verdicts: OrdMap<Verdict>,
    pub vanished: bool,
    pub hits: OrdMap<u64>,
    text: String,
    /// The transcript listing of this run (one per run, as src/owners/transcripts.mjs).
    pub listing: Option<Vec<crate::owners::Transcript>>,
}

fn strs_of(v: Option<&Json>) -> Vec<String> {
    v.and_then(|x| x.arr()).map(|a| a.iter().filter_map(|x| x.str().map(String::from)).collect()).unwrap_or_default()
}

impl Cache {
    pub fn hit(&mut self, part: &str) {
        let n = self.hits.get(part).copied().unwrap_or(0);
        self.hits.set(part, n + 1);
    }

    /// The cache in `dir`, else a copy of `seed`'s, else an empty one.
    pub fn open(dir: &str, seed: Option<&str>) -> Cache {
        let file = sys::join(dir, "cache.json");
        let own = std::fs::read_to_string(&file).ok();
        let (text, from_seed) = match own {
            Some(t) => (t, false),
            None => (seed.and_then(|d| std::fs::read_to_string(sys::join(d, "cache.json")).ok()).unwrap_or_default(), true),
        };
        let mut c = Cache { file, ..Cache::default() };
        let Ok(v) = json::parse(&text) else { return c };
        if v.get("format").and_then(|f| f.num()) != Some(FORMAT) {
            return c;
        }
        if let Some(o) = v.get("records") {
            for (k, r) in o.entries() {
                c.records.set(
                    k,
                    Rec {
                        key: r.s("key").unwrap_or("").to_string(),
                        paths: strs_of(r.get("paths")),
                        ids: strs_of(r.get("ids")),
                        cli: r.s("cli").map(String::from),
                        cwds: strs_of(r.get("cwds")),
                        archived: r.get("archived").and_then(|x| x.bool()) == Some(true),
                        side: r.get("side").and_then(|x| x.bool()) == Some(true),
                    },
                );
            }
        }
        if let Some(o) = v.get("seen") {
            for (k, r) in o.entries() {
                c.seen.set(k, r.s("cwd").map(String::from));
            }
        }
        if let Some(o) = v.get("short") {
            for (k, r) in o.entries() {
                c.short.set(k, Short { at: r.get("at").and_then(|x| x.num()).unwrap_or(0.0), all: strs_of(r.get("all")), own: r.s("own").map(String::from) });
            }
        }
        if let Some(o) = v.get("mentions") {
            for (k, r) in o.entries() {
                c.mentions.set(k, Mention { key: r.s("key").unwrap_or("").to_string(), at: r.get("at").and_then(|x| x.num()).unwrap_or(0.0), names: strs_of(r.get("names")) });
            }
        }
        if let Some(o) = v.get("verdicts") {
            for (k, r) in o.entries() {
                if let (Some(p), Some(kp), Some(at)) = (r.s("print"), r.s("keep"), r.get("at").and_then(|x| x.num())) {
                    c.verdicts.set(k, Verdict { print: p.into(), keep: kp.into(), at });
                }
            }
        }
        // Node's verdicts hold Node's fingerprints; ours are written by our own runs.
        if from_seed {
            c.verdicts = OrdMap::default();
        } else {
            c.text = text;
        }
        c
    }

    fn to_json(&self) -> Json {
        let records = Json::Obj(
            self.records
                .iter()
                .map(|(k, r)| {
                    let mut o = vec![("key".to_string(), s(&r.key)), ("paths".into(), Json::Arr(r.paths.iter().map(|x| s(x)).collect())), ("ids".into(), Json::Arr(r.ids.iter().map(|x| s(x)).collect()))];
                    o.push(("cli".into(), json::opt_s(&r.cli)));
                    o.push(("cwds".into(), Json::Arr(r.cwds.iter().map(|x| s(x)).collect())));
                    o.push(("archived".into(), Json::Bool(r.archived)));
                    o.push(("side".into(), Json::Bool(r.side)));
                    (k.clone(), Json::Obj(o))
                })
                .collect(),
        );
        let seen = Json::Obj(self.seen.iter().map(|(k, cwd)| (k.clone(), Json::Obj(vec![("cwd".into(), json::opt_s(cwd))]))).collect());
        let short = Json::Obj(self.short.iter().map(|(k, h)| (k.clone(), Json::Obj(vec![("at".into(), n(h.at)), ("all".into(), Json::Arr(h.all.iter().map(|x| s(x)).collect())), ("own".into(), json::opt_s(&h.own))]))).collect());
        let mentions = Json::Obj(self.mentions.iter().map(|(k, h)| (k.clone(), Json::Obj(vec![("key".into(), s(&h.key)), ("at".into(), n(h.at)), ("names".into(), Json::Arr(h.names.iter().map(|x| s(x)).collect()))]))).collect());
        let verdicts = Json::Obj(self.verdicts.iter().map(|(k, v)| (k.clone(), Json::Obj(vec![("print".into(), s(&v.print)), ("keep".into(), s(&v.keep)), ("at".into(), n(v.at))]))).collect());
        Json::Obj(vec![("format".into(), n(FORMAT)), ("records".into(), records), ("seen".into(), seen), ("short".into(), short), ("mentions".into(), mentions), ("verdicts".into(), verdicts)])
    }

    pub fn save(&mut self, now: f64) {
        let len = self.seen.len();
        if len > REMEMBERED {
            let mut i = 0;
            self.seen.retain(|_, _| {
                i += 1;
                i > len - REMEMBERED
            });
        }
        self.short.retain(|f, _| sys::exists(f));
        self.mentions.retain(|f, _| sys::exists(f));
        self.verdicts.retain(|_, v| now - v.at < VERDICT_MAX_AGE_MS);
        let next = json::to_string(&self.to_json());
        if next == self.text {
            return;
        }
        let dir = sys::dirname(&self.file);
        let _ = std::fs::create_dir_all(&dir);
        let tmp = format!("{}.tmp-{}", self.file, std::process::id());
        if std::fs::write(&tmp, &next).is_ok() && std::fs::rename(&tmp, &self.file).is_ok() {
            self.text = next;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordmap_keeps_first_order() {
        let mut m: OrdMap<i32> = OrdMap::default();
        m.set("b", 1);
        m.set("a", 2);
        m.set("b", 3);
        assert_eq!(m.keys(), vec!["b", "a"]);
        m.remove("b");
        m.set("b", 4);
        assert_eq!(m.keys(), vec!["a", "b"]);
    }

    #[test]
    fn saves_and_opens_again() {
        let dir = std::env::temp_dir().join(format!("tprs-cache-{}", std::process::id()));
        let d = dir.to_str().unwrap();
        let mut c = Cache::open(d, None);
        c.seen.set("s1", Some("/w".into()));
        c.verdicts.set("/p", Verdict { print: "x".into(), keep: "dirty".into(), at: 10.0 });
        c.save(20.0);
        let again = Cache::open(d, None);
        assert_eq!(again.seen.get("s1"), Some(&Some("/w".to_string())));
        assert_eq!(again.verdicts.get("/p").map(|v| v.keep.clone()), Some("dirty".into()));
        // A seed's verdicts are not ours.
        let seeded = Cache::open(&format!("{d}-none"), Some(d));
        assert!(seeded.verdicts.get("/p").is_none());
        assert!(seeded.seen.get("s1").is_some());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
