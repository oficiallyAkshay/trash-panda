import Foundation

// MARK: run list

public struct RunRow: Equatable, Identifiable, Sendable {
    public var id: String
    public var title: String
    public var subtext: String
    public var figure: String
    /// True for the upcoming run, drawn quieter.
    public var isNext: Bool
    /// True when the figure is a gain, drawn bold.
    public var hasGain: Bool
}

public enum Runs {
    /// "every hour", "every 15 min": the schedule's interval in words.
    public static func everyText(_ sec: Int) -> String {
        switch sec {
        case 86_400: return "every day"
        case 3600: return "every hour"
        default:
            if sec % 3600 == 0 { return "every \(sec / 3600) hours" }
            if sec % 60 == 0 { return "every \(sec / 60) min" }
            return "every \(sec) sec"
        }
    }

    public static func title(_ run: Run) -> String {
        switch run.by {
        case "sessionStart": return run.session.map(Format.label) ?? "Session start"
        case "hand": return "By hand"
        case "lowDisk": return "Low disk"
        case "schedule": return "Scheduled"
        default: return "Another tool"
        }
    }

    /// The run's main figure.
    public static func figure(_ run: Run) -> (text: String, gain: Bool) {
        if run.preview {
            return run.removed > 0 ? ("Preview \u{B7} \(run.removed) items", false) : ("Nothing to clear", false)
        }
        if run.freedBytes > 0 { return (Format.gained(run.freedBytes), true) }
        if run.removed > 0 { return ("\(run.removed) \(run.removed == 1 ? "item" : "items")", false) }
        return ("Nothing to clear", false)
    }

    /// "In 52 min", "In 2 h".
    public static func inText(_ seconds: TimeInterval) -> String {
        let minutes = max(1, Int((seconds / 60).rounded()))
        return minutes < 120 ? "In \(minutes) min" : "In \(Int((Double(minutes) / 60).rounded())) h"
    }

    /// The next run first (only when the schedule is on, has a time and the engine has not stopped), then runs newest first.
    public static func rows(live: Live?, history: [Run], now: Date, zone: TimeZone, limit: Int = 6, tickSec: Int = 300) -> [RunRow] {
        var rows: [RunRow] = []
        if let live, live.scheduleOn, !live.stopped(now: now, tickSec: tickSec), let next = live.nextRunAt {
            var sub = Format.clock(next, zone)
            if let every = live.everySec { sub += " \u{B7} " + everyText(every) }
            rows.append(RunRow(id: "next", title: "Next run", subtext: sub, figure: inText(next.timeIntervalSince(now)),
                               isNext: true, hasGain: false))
        }
        let sorted = history.enumerated()
            .sorted { a, b in
                let x = a.element.shownAt ?? .distantPast, y = b.element.shownAt ?? .distantPast
                return x != y ? x > y : a.offset > b.offset
            }
        for (i, item) in sorted.prefix(limit) {
            let run = item
            let f = figure(run)
            rows.append(RunRow(id: "run-\(i)", title: title(run), subtext: (run.startedAt ?? run.finishedAt).map { Format.clock($0, zone) } ?? "",
                               figure: f.text, isNext: false, hasGain: f.gain))
        }
        return rows
    }

    /// Sum of `freedBytes` of runs that finished today in the zone's calendar.
    public static func dayTotal(history: [Run], now: Date, zone: TimeZone) -> Int64 {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = zone
        return history.filter { run in
            guard let end = run.finishedAt else { return false }
            return cal.isDate(end, inSameDayAs: now)
        }.reduce(0) { $0 + $1.freedBytes }
    }
}

// MARK: the small graph

public struct GraphPoint: Equatable, Sendable {
    public var at: Date
    public var freeBytes: Int64
}

public struct Reclaim: Equatable, Sendable {
    public var at: Date
    /// Free bytes at that moment, where the mark sits on the line.
    public var freeBytes: Int64
    public var gainedBytes: Int64
}

public struct Graph: Equatable, Sendable {
    public var points: [GraphPoint]
    public var reclaims: [Reclaim]
    public var lowBytes: Int64
    public var criticalBytes: Int64
    public var totalBytes: Int64
    /// The time axis: whole hours around the points, at least one hour.
    public var start: Date
    public var end: Date

    public var isEmpty: Bool { return points.isEmpty }

    /// Today's free space from each run's start (`freeBefore`) and finish (`freeAfter`), plus the live reading.
    public static func today(history: [Run], live: Live?, now: Date, zone: TimeZone) -> Graph {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = zone
        var points: [GraphPoint] = []
        var reclaims: [Reclaim] = []
        for run in history {
            if let at = run.startedAt, let free = run.freeBefore, cal.isDate(at, inSameDayAs: now) {
                points.append(GraphPoint(at: at, freeBytes: free))
            }
            if let at = run.finishedAt, let free = run.freeAfter, cal.isDate(at, inSameDayAs: now) {
                points.append(GraphPoint(at: at, freeBytes: free))
            }
            if let at = run.finishedAt, run.freedBytes > 0, cal.isDate(at, inSameDayAs: now) {
                reclaims.append(Reclaim(at: at, freeBytes: run.freeAfter ?? 0, gainedBytes: run.freedBytes))
            }
        }
        if let live, let disk = live.disk, let at = live.at, cal.isDate(at, inSameDayAs: now) {
            points.append(GraphPoint(at: at, freeBytes: disk.freeBytes))
        }
        points.sort { $0.at < $1.at }
        reclaims.sort { $0.at < $1.at }
        // A reclaim without a free reading sits on the line at its time.
        reclaims = reclaims.map { r in
            guard r.freeBytes == 0, let p = points.last(where: { $0.at <= r.at }) else { return r }
            return Reclaim(at: r.at, freeBytes: p.freeBytes, gainedBytes: r.gainedBytes)
        }
        let total = live?.disk?.totalBytes ?? 0
        let first = points.first?.at ?? now
        let last = max(points.last?.at ?? now, now)
        let startHour = cal.dateInterval(of: .hour, for: first)?.start ?? first
        var endHour = cal.dateInterval(of: .hour, for: last).map { $0.start.addingTimeInterval(3600) } ?? last
        if endHour <= startHour.addingTimeInterval(3600) { endHour = startHour.addingTimeInterval(3600) }
        return Graph(points: points, reclaims: reclaims,
                     lowBytes: Int64(Double(total) * (live?.lowPct ?? 20) / 100),
                     criticalBytes: Int64(Double(total) * (live?.criticalPct ?? 10) / 100),
                     totalBytes: total, start: startHour, end: endHour)
    }
}

// MARK: the hand-run recap

public enum Pose: String, CaseIterable, Sendable {
    case hide, peek, munch, happy, look, worry
}

public struct RecapLine: Equatable, Identifiable, Sendable {
    public var id: String { return kind.rawValue }
    public var kind: Kind
    public var label: String
    public var items: Int
    public var bytes: Int64
    public var sizeText: String
}

public struct DiskBar: Equatable, Sendable {
    /// Used share of the disk after the run, 0...1.
    public var usedFraction: Double
    /// The share the run freed, 0...1 (the light end that grew).
    public var freedFraction: Double
    public var caption: String
    public var critical: Bool
}

public struct Recap: Equatable, Sendable {
    public var freedBytes: Int64
    /// "28.3 GB", or "Nothing to clear".
    public var headline: String
    public var lines: [RecapLine]
    public var disk: DiskBar?
    public var endPose: Pose
    /// How many items the raccoon eats on the way: one per item, at most 5.
    public var drops: Int
    /// One line of advice, only when the disk is still under the critical mark.
    public var note: String?

    public static func make(run: Run, live: Live?) -> Recap {
        let lines = Kind.allCases.enumerated().compactMap { (order, kind) -> (Int, RecapLine)? in
            guard let k = run.kinds[kind], k.items > 0 else { return nil }
            return (order, RecapLine(kind: kind, label: kind.label, items: k.items, bytes: k.freedBytes, sizeText: Format.gb(k.freedBytes)))
        }.sorted { a, b in
            a.1.bytes != b.1.bytes ? a.1.bytes > b.1.bytes : a.0 < b.0
        }.map { $0.1 }

        let total = live?.disk?.totalBytes ?? 0
        let criticalPct = live?.criticalPct ?? 10
        var bar: DiskBar?
        var worry = false
        if let after = run.freeAfter, run.freeBefore != nil, total > 0 {
            let freePct = Double(after) / Double(total) * 100
            worry = freePct < criticalPct
            bar = DiskBar(usedFraction: Double(total - after) / Double(total),
                          freedFraction: Double(run.freedBytes) / Double(total),
                          caption: "\(Format.gb(after)) free \u{B7} " + String(format: "%.1f%%", freePct),
                          critical: worry)
        }
        let nothing = run.removed == 0 && run.freedBytes == 0 && lines.isEmpty
        let pose: Pose = nothing ? .look : (worry ? .worry : .happy)
        let items = lines.reduce(0) { $0 + $1.items }
        return Recap(freedBytes: run.freedBytes, headline: nothing ? "Nothing to clear" : Format.gb(run.freedBytes),
                     lines: lines, disk: bar, endPose: pose, drops: min(5, items),
                     note: worry ? "Finish or merge open work to free more." : nil)
    }
}

// MARK: the automatic-run island

public struct IslandText: Equatable, Sendable {
    /// "+28.3 GB"
    public var figure: String
    /// "46 rebuildable folders"; nil when the run has no sizes by kind.
    public var what: String?

    /// nil when the run freed nothing: it shows nothing.
    public static func make(run: Run) -> IslandText? {
        guard run.freedBytes > 0 else { return nil }
        let main = Kind.allCases.enumerated()
            .compactMap { (order, kind) -> (Int, Kind, KindTotal)? in
                guard let k = run.kinds[kind], k.items > 0 else { return nil }
                return (order, kind, k)
            }
            .min { a, b in a.2.freedBytes != b.2.freedBytes ? a.2.freedBytes > b.2.freedBytes : a.0 < b.0 }
        let what = main.map { "\($0.2.items) " + ($0.2.items == 1 ? $0.1.singularLower : $0.1.pluralLower) }
        return IslandText(figure: Format.gained(run.freedBytes), what: what)
    }
}

// MARK: the menu bar icon

public enum MenuBarIcon {
    /// The Virama app shows one icon for both apps, so this one stands down while it runs.
    public static func shown(isRunning: (_ bundleID: String) -> Bool) -> Bool {
        return !isRunning("io.github.virama.app")
    }
}

public enum MenuBarState: Equatable, Sendable {
    case normal
    case low(percent: Int)
    case critical(percent: Int)
    case running(freed: String)
    case updateReady
    case stopped

    /// Text beside the raccoon, nil for the raccoon alone.
    public var text: String? {
        switch self {
        case .normal: return nil
        case .low(let p), .critical(let p): return "\(p)%"
        case .running(let freed): return freed
        case .updateReady: return "Update"
        case .stopped: return "Stopped"
        }
    }

    /// Priority: stopped, running, critical, low, update ready, normal.
    public static func make(live: Live?, update: UpdateInfo, now: Date = Date(), tickSec: Int = 300) -> MenuBarState {
        if let live, live.stopped(now: now, tickSec: tickSec) { return .stopped }
        if let live, live.running {
            return .running(freed: Format.gained(live.run?.freedBytes ?? 0))
        }
        if let live, let disk = live.disk {
            let pct = Int(disk.freePct.rounded(.down))
            if disk.freePct < live.criticalPct { return .critical(percent: pct) }
            if disk.freePct < live.lowPct { return .low(percent: pct) }
        }
        return update.ready ? .updateReady : .normal
    }
}

// MARK: the panel's head and foot

public struct PanelSummary: Equatable, Sendable {
    public enum Level: Equatable, Sendable { case normal, low, critical }

    /// False when live.json is missing or its `command` is null: nothing can be run.
    public var setUp: Bool
    public var running: Bool
    /// "56.7 GB"; nil when the disk is not known.
    public var freeText: String?
    /// "Free of 494 GB"
    public var ofText: String?
    public var level: Level
    public var usedFraction: Double
    /// "28.9 GB cleared today"
    public var clearedText: String
    /// "Up to date", or "0.5.0 is ready".
    public var updateText: String
    public var updateReady: Bool
    /// "Version 0.4.2"
    public var versionText: String?
    /// Set when the engine has stopped: when it last looked, and the command that fixes it.
    public var stoppedText: String?

    public static let notSetUpText = "Trash Panda is not set up yet. Run trash-panda setup in a terminal."

    public static func make(live: Live?, history: [Run], update: UpdateInfo, now: Date, zone: TimeZone, tickSec: Int = 300) -> PanelSummary {
        let disk = live?.disk
        var level = Level.normal
        if let live, let disk {
            if disk.freePct < live.criticalPct { level = .critical } else if disk.freePct < live.lowPct { level = .low }
        }
        // A stopped engine's "running" is left over, so Clean now stays usable.
        let stopped = live?.stopped(now: now, tickSec: tickSec) ?? false
        return PanelSummary(
            setUp: live?.command != nil, running: !stopped && (live?.running ?? false),
            freeText: disk.map { Format.gb($0.freeBytes) },
            ofText: disk.map { "Free of " + Format.totalGB($0.totalBytes) },
            level: level,
            usedFraction: disk.map { 1 - Double($0.freeBytes) / Double($0.totalBytes) } ?? 0,
            clearedText: Format.gb(Runs.dayTotal(history: history, now: now, zone: zone)) + " cleared today",
            updateText: update.ready ? "\(update.latest ?? "") is ready" : "Up to date",
            updateReady: update.ready,
            versionText: update.current.map { "Version " + $0 },
            stoppedText: stopped ? live?.at.map {
                "Cleanup has stopped. It last looked \(Format.dayClock($0, zone)). Run trash-panda setup in a terminal to fix it."
            } : nil)
    }
}

// MARK: island or pill

public struct ScreenShape: Equatable, Sendable {
    public var x: Double, y: Double, width: Double, height: Double
    /// The top safe-area inset: above zero on a screen with a notch.
    public var safeAreaTop: Double
    /// Widths of the usable strips left and right of the notch (`auxiliaryTopLeftArea`, `auxiliaryTopRightArea`).
    public var auxLeftWidth: Double?
    public var auxRightWidth: Double?

    public init(x: Double = 0, y: Double = 0, width: Double, height: Double, safeAreaTop: Double = 0,
                auxLeftWidth: Double? = nil, auxRightWidth: Double? = nil) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
        self.safeAreaTop = safeAreaTop
        self.auxLeftWidth = auxLeftWidth
        self.auxRightWidth = auxRightWidth
    }
}

public enum Placement: Equatable, Sendable {
    /// Centred in the notch: x of its centre, the notch's width, the notch's height.
    case island(centerX: Double, notchWidth: Double, notchHeight: Double)
    /// A pill under the icon.
    case pill

    public static func make(screen: ScreenShape) -> Placement {
        guard screen.safeAreaTop > 0, let left = screen.auxLeftWidth, let right = screen.auxRightWidth else { return .pill }
        let notch = screen.width - left - right
        guard notch > 0 else { return .pill }
        return .island(centerX: screen.x + left + notch / 2, notchWidth: notch, notchHeight: screen.safeAreaTop)
    }
}
