import Foundation

// MARK: JSON helpers (the files are the engine's; read them tolerantly, never invent a value)

enum J {
    static func object(_ data: Data) -> [String: Any]? {
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    static func int64(_ v: Any?) -> Int64? {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        let d = n.doubleValue
        guard d.isFinite, abs(d) < 9e18 else { return nil }
        return n.int64Value
    }

    static func int(_ v: Any?) -> Int? {
        return int64(v).map { Int($0) }
    }

    static func double(_ v: Any?) -> Double? {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        return n.doubleValue
    }

    static func bool(_ v: Any?) -> Bool? {
        guard let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
        return n.boolValue
    }

    static func string(_ v: Any?) -> String? { return v as? String }
    static func date(_ v: Any?) -> Date? { return ISO.parse(v as? String) }
}

// MARK: kinds

/// What a run clears, in the engine's own words.
public enum Kind: String, CaseIterable, Sendable {
    case worktrees, records, rebuildables, caches, scratch, tests, chrome, vm, uv, playwright, temp

    /// The line label in the recap.
    public var label: String {
        switch self {
        case .worktrees: return "Finished worktrees"
        case .records: return "Stale worktree records"
        case .rebuildables: return "Rebuildable folders"
        case .caches: return "Package caches"
        case .scratch: return "Scratch folders"
        case .tests: return "Test folders"
        case .chrome: return "Chrome copies"
        case .vm: return "Claude VM images"
        case .uv: return "Unused uv downloads"
        case .playwright: return "Old Playwright builds"
        case .temp: return "Old temp entries"
        }
    }

    /// The label for exactly one item, lowercased, for the island ("1 finished worktree").
    var singularLower: String {
        switch self {
        case .worktrees: return "finished worktree"
        case .records: return "stale worktree record"
        case .rebuildables: return "rebuildable folder"
        case .caches: return "package cache"
        case .scratch: return "scratch folder"
        case .tests: return "test folder"
        case .chrome: return "chrome copy"
        case .vm: return "claude vm image"
        case .uv: return "unused uv download"
        case .playwright: return "old playwright build"
        case .temp: return "old temp entry"
        }
    }

    var pluralLower: String { return label.lowercased() }
}

public struct KindTotal: Equatable, Sendable {
    public var items: Int
    public var freedBytes: Int64
    public init(items: Int, freedBytes: Int64) {
        self.items = items
        self.freedBytes = freedBytes
    }
}

// MARK: one run (a history.jsonl line, or `last` in live.json)

public struct Run: Equatable, Sendable {
    public var by: String
    public var session: String?
    public var startedAt: Date?
    public var finishedAt: Date?
    public var preview: Bool
    public var removed: Int
    public var freedBytes: Int64
    public var critical: Bool
    public var freeBefore: Int64?
    public var freeAfter: Int64?
    /// Empty for a line from an older version.
    public var kinds: [Kind: KindTotal]

    public init(by: String, session: String? = nil, startedAt: Date? = nil, finishedAt: Date? = nil,
                preview: Bool = false, removed: Int = 0, freedBytes: Int64 = 0, critical: Bool = false,
                freeBefore: Int64? = nil, freeAfter: Int64? = nil, kinds: [Kind: KindTotal] = [:]) {
        self.by = by
        self.session = session
        self.startedAt = startedAt
        self.finishedAt = finishedAt
        self.preview = preview
        self.removed = removed
        self.freedBytes = freedBytes
        self.critical = critical
        self.freeBefore = freeBefore
        self.freeAfter = freeAfter
        self.kinds = kinds
    }

    /// nil when the object is not a run (no `by`).
    init?(json o: [String: Any]) {
        guard let by = J.string(o["by"]) else { return nil }
        var kinds: [Kind: KindTotal] = [:]
        if let k = o["kinds"] as? [String: Any] {
            for kind in Kind.allCases {
                if let e = k[kind.rawValue] as? [String: Any], let items = J.int(e["items"]) {
                    kinds[kind] = KindTotal(items: items, freedBytes: J.int64(e["freedBytes"]) ?? 0)
                }
            }
        }
        self.init(by: by, session: J.string(o["session"]).flatMap { $0.isEmpty ? nil : $0 },
                  startedAt: J.date(o["startedAt"]), finishedAt: J.date(o["finishedAt"]),
                  preview: J.bool(o["preview"]) ?? false, removed: J.int(o["removed"]) ?? 0,
                  freedBytes: J.int64(o["freedBytes"]) ?? 0, critical: J.bool(o["critical"]) ?? false,
                  freeBefore: J.int64(o["freeBefore"]), freeAfter: J.int64(o["freeAfter"]), kinds: kinds)
    }

    /// When the run is shown: its end, else its start.
    public var shownAt: Date? { return finishedAt ?? startedAt }
    public var isHand: Bool { return by == "hand" }
}

public enum History {
    /// Every readable line, oldest first. A broken line is skipped.
    public static func parse(_ text: String) -> [Run] {
        var out: [Run] = []
        for line in text.split(whereSeparator: { $0 == "\n" || $0 == "\r\n" }) {
            guard let data = line.data(using: .utf8), let o = J.object(data), let run = Run(json: o) else { continue }
            out.append(run)
        }
        return out
    }

    /// The history line of the run `live.last` names (same trigger, start and end), which carries the kinds and free space.
    public static func line(for last: Run, in runs: [Run]) -> Run? {
        return runs.last { $0.by == last.by && $0.startedAt == last.startedAt && $0.finishedAt == last.finishedAt }
    }

    /// `history.jsonl.1` (the older file) first, then `history.jsonl`.
    public static func load(dir: URL) -> [Run] {
        var runs: [Run] = []
        for name in ["history.jsonl.1", "history.jsonl"] {
            if let text = try? String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8) {
                runs += parse(text)
            }
        }
        return runs
    }
}

// MARK: live.json

public struct Disk: Equatable, Sendable {
    public var freeBytes: Int64
    public var totalBytes: Int64
    public init(freeBytes: Int64, totalBytes: Int64) {
        self.freeBytes = freeBytes
        self.totalBytes = totalBytes
    }

    public var freePct: Double { return totalBytes > 0 ? Double(freeBytes) / Double(totalBytes) * 100 : 0 }
}

public struct Running: Equatable, Sendable {
    public var by: String
    public var startedAt: Date?
    public var freedBytes: Int64
}

public struct Live: Equatable, Sendable {
    public var at: Date?
    public var preview: Bool
    public var running: Bool
    public var disk: Disk?
    public var lowPct: Double
    public var criticalPct: Double
    public var lowDiskOn: Bool
    public var scheduleOn: Bool
    public var sessionStartOn: Bool
    public var everySec: Int?
    public var run: Running?
    public var last: Run?
    public var nextRunAt: Date?
    /// Node path and command file; nil when trash-panda is not set up.
    public var command: [String]?

    public init(at: Date? = nil, preview: Bool = true, running: Bool = false, disk: Disk? = nil,
                lowPct: Double = 20, criticalPct: Double = 10, lowDiskOn: Bool = true, scheduleOn: Bool = true,
                sessionStartOn: Bool = true, everySec: Int? = 3600, run: Running? = nil, last: Run? = nil,
                nextRunAt: Date? = nil, command: [String]? = nil) {
        self.at = at
        self.preview = preview
        self.running = running
        self.disk = disk
        self.lowPct = lowPct
        self.criticalPct = criticalPct
        self.lowDiskOn = lowDiskOn
        self.scheduleOn = scheduleOn
        self.sessionStartOn = sessionStartOn
        self.everySec = everySec
        self.run = run
        self.last = last
        self.nextRunAt = nextRunAt
        self.command = command
    }

    /// The engine writes this file on every tick: older than three ticks, it has stopped, as on the watch screen.
    /// A copy that is not set up has its own message.
    public func stopped(now: Date, tickSec: Int) -> Bool {
        guard command != nil, let at else { return false }
        return now.timeIntervalSince(at) > Double(3 * tickSec)
    }

    /// nil when the data is not a live.json object.
    public static func parse(_ data: Data) -> Live? {
        guard let o = J.object(data) else { return nil }
        var disk: Disk?
        if let d = o["disk"] as? [String: Any], let free = J.int64(d["freeBytes"]), let total = J.int64(d["totalBytes"]), total > 0 {
            disk = Disk(freeBytes: free, totalBytes: total)
        }
        let marks = o["marks"] as? [String: Any] ?? [:]
        let triggers = o["triggers"] as? [String: Any] ?? [:]
        var run: Running?
        if let r = o["run"] as? [String: Any], let by = J.string(r["by"]) {
            run = Running(by: by, startedAt: J.date(r["startedAt"]), freedBytes: J.int64(r["freedBytes"]) ?? 0)
        }
        var command: [String]?
        if let c = o["command"] as? [String], !c.isEmpty { command = c }
        return Live(at: J.date(o["at"]), preview: J.bool(o["preview"]) ?? true,
                    running: J.string(o["state"]) == "running", disk: disk,
                    lowPct: J.double(marks["lowPct"]) ?? 20, criticalPct: J.double(marks["criticalPct"]) ?? 10,
                    lowDiskOn: J.bool(triggers["lowDisk"]) ?? true, scheduleOn: J.bool(triggers["schedule"]) ?? true,
                    sessionStartOn: J.bool(triggers["sessionStart"]) ?? true, everySec: J.int(o["everySec"]),
                    run: run, last: (o["last"] as? [String: Any]).flatMap { Run(json: $0) },
                    nextRunAt: J.date(o["nextRunAt"]), command: command)
    }

    public static func load(dir: URL) -> Live? {
        guard let data = try? Data(contentsOf: dir.appendingPathComponent("live.json")) else { return nil }
        return parse(data)
    }
}

// MARK: settings.json

/// The switches the panel shows, and the tick interval the stopped rule needs. Defaults equal DEFAULTS in src/settings.mjs.
public struct Settings: Equatable, Sendable {
    public var preview = true
    public var tickSec = 300
    public var lowMarkPct = 20
    public var criticalMarkPct = 10
    public var lowDiskOn = true
    public var scheduleOn = true
    public var everySec = 3600
    public var sessionStartOn = true
    public var autoUpdate = false
    public var metrics = false

    public init() {}

    /// A file that cannot be read as one JSON object gives the defaults. A bad value keeps its default; any
    /// problem turns preview on, as the engine does.
    public static func parse(_ data: Data?) -> Settings {
        var s = Settings()
        guard let data, let o = J.object(data) else { return s }
        var problems = 0
        func pct(_ v: Any?) -> Int? {
            guard let d = J.double(v), d > 0, d < 100, d == d.rounded() else { return nil }
            return Int(d)
        }
        func take<T>(_ v: Any?, _ read: (Any?) -> T?, _ set: (T) -> Void) {
            guard v != nil else { return }
            if let x = read(v) { set(x) } else { problems += 1 }
        }
        let known: Set<String> = ["preview", "lowMarkPct", "criticalMarkPct", "triggers", "autoUpdate", "metrics", "tickSec"]
        take(o["preview"], J.bool) { s.preview = $0 }
        take(o["lowMarkPct"], pct) { s.lowMarkPct = $0 }
        take(o["criticalMarkPct"], pct) { s.criticalMarkPct = $0 }
        take(o["autoUpdate"], J.bool) { s.autoUpdate = $0 }
        take(o["metrics"], J.bool) { s.metrics = $0 }
        take(o["tickSec"], { (v: Any?) -> Int? in
            guard let n = J.int(v), (60...86_400).contains(n) else { return nil }
            return n
        }) { s.tickSec = $0 }
        if let t = o["triggers"] as? [String: Any] {
            take((t["lowDisk"] as? [String: Any])?["on"], J.bool) { s.lowDiskOn = $0 }
            take((t["schedule"] as? [String: Any])?["on"], J.bool) { s.scheduleOn = $0 }
            take((t["sessionStart"] as? [String: Any])?["on"], J.bool) { s.sessionStartOn = $0 }
            take((t["schedule"] as? [String: Any])?["everySec"], { (v: Any?) -> Int? in
                guard let n = J.int(v), (60...604_800).contains(n) else { return nil }
                return n
            }) { s.everySec = $0 }
        } else if o["triggers"] != nil {
            problems += 1
        }
        // Keys the engine knows and the panel does not show are not problems here; only a truly unknown one is.
        let engineOnly: Set<String> = ["onCritical", "onCriticalTimeoutSec", "repoRoots", "testDirs", "moduleCacheDirs",
                                       "tempPrefixes", "tempMinAgeDays", "tempBatchSize", "tempBatchPauseSec", "tempMaxBatches",
                                       "tempStopFseventsdMb"]
        problems += o.keys.filter { !known.contains($0) && !engineOnly.contains($0) }.count
        if s.criticalMarkPct >= s.lowMarkPct {
            problems += 1
            s.criticalMarkPct = 10 < s.lowMarkPct ? 10 : s.lowMarkPct / 2
        }
        if problems > 0 { s.preview = true }
        return s
    }

    public static func load(dir: URL) -> Settings {
        return parse(try? Data(contentsOf: dir.appendingPathComponent("settings.json")))
    }
}

// MARK: update.json

public struct UpdateInfo: Equatable, Sendable {
    public var current: String?
    public var latest: String?

    public init(current: String? = nil, latest: String? = nil) {
        self.current = current
        self.latest = latest
    }

    /// True when `latest` is a newer version than `current`.
    public var ready: Bool {
        guard let current, let latest, let a = Self.numbers(latest), let b = Self.numbers(current) else { return false }
        for i in 0..<3 where a[i] != b[i] { return a[i] > b[i] }
        return false
    }

    private static func numbers(_ v: String) -> [Int]? {
        let core = v.split(whereSeparator: { $0 == "-" || $0 == "+" }).first.map(String.init) ?? ""
        let parts = core.split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
        guard parts.count == 3, parts.allSatisfy({ $0 != nil }) else { return nil }
        return parts.map { $0! }
    }

    public static func parse(_ data: Data?) -> UpdateInfo {
        guard let data, let o = J.object(data) else { return UpdateInfo() }
        return UpdateInfo(current: J.string(o["current"]), latest: J.string(o["latest"]))
    }

    public static func load(dir: URL) -> UpdateInfo {
        return parse(try? Data(contentsOf: dir.appendingPathComponent("update.json")))
    }
}
