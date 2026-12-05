import Foundation

/// A switch or number the panel changes, always through `trash-panda config`, never by writing settings.json.
public enum ConfigKey: String, CaseIterable, Sendable {
    case lowDiskOn = "triggers.lowDisk.on"
    case scheduleOn = "triggers.schedule.on"
    case scheduleEverySec = "triggers.schedule.everySec"
    case sessionStartOn = "triggers.sessionStart.on"
    case preview
    case lowMarkPct
    case criticalMarkPct
    case autoUpdate
}

public enum EngineAction: Equatable, Sendable {
    case cleanNow
    case update
    case on(ConfigKey, Bool)
    case number(ConfigKey, Int)
    /// "Share anonymous metrics"
    case metrics(Bool)
    /// "Open at login"
    case appLogin(Bool)
    /// Read one setting back: prints `<key> <json value>`.
    case read(ConfigKey)
}

public enum Engine {
    /// The program and its arguments for an action: live.json's `command` plus the engine's arguments.
    /// nil when `command` is null (trash-panda is not set up): nothing runs.
    public static func argv(_ action: EngineAction, command: [String]?) -> [String]? {
        guard let command, !command.isEmpty else { return nil }
        func onOff(_ v: Bool) -> String { return v ? "on" : "off" }
        switch action {
        case .cleanNow: return command + ["run"]
        case .update: return command + ["update"]
        case .on(let key, let v): return command + ["config", key.rawValue, onOff(v)]
        case .number(let key, let n): return command + ["config", key.rawValue, String(n)]
        case .metrics(let v): return command + ["config", "metrics", onOff(v)]
        case .appLogin(let v): return command + ["app", onOff(v)]
        case .read(let key): return command + ["config", key.rawValue]
        }
    }

    /// Parses `<key> <json value>` as `config` prints it: the key and the value (true, false or a number).
    public static func parseConfigLine(_ line: String) -> (key: String, value: Value)? {
        let parts = line.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: " ", maxSplits: 1).map(String.init)
        guard parts.count == 2 else { return nil }
        switch parts[1] {
        case "true": return (parts[0], .bool(true))
        case "false": return (parts[0], .bool(false))
        default:
            if let n = Double(parts[1]) { return (parts[0], .number(n)) }
            return nil
        }
    }

    public enum Value: Equatable, Sendable {
        case bool(Bool)
        case number(Double)
    }

    /// Where the engine puts the Mac app's login item; the file's presence is the switch's state.
    public static func loginItemURL(home: URL) -> URL {
        return home.appendingPathComponent("Library/LaunchAgents/io.github.trash-panda.app.plist")
    }
}

public extension Settings {
    /// The settings after reading one value back from `trash-panda config <key>`.
    func applying(_ key: ConfigKey, _ value: Engine.Value) -> Settings {
        var s = self
        switch (key, value) {
        case (.lowDiskOn, .bool(let v)): s.lowDiskOn = v
        case (.scheduleOn, .bool(let v)): s.scheduleOn = v
        case (.sessionStartOn, .bool(let v)): s.sessionStartOn = v
        case (.preview, .bool(let v)): s.preview = v
        case (.autoUpdate, .bool(let v)): s.autoUpdate = v
        case (.scheduleEverySec, .number(let n)): s.everySec = Int(n)
        case (.lowMarkPct, .number(let n)): s.lowMarkPct = Int(n.rounded())
        case (.criticalMarkPct, .number(let n)): s.criticalMarkPct = Int(n.rounded())
        default: break
        }
        return s
    }
}

// MARK: the settings view model

public struct IntervalChoice: Equatable, Identifiable, Sendable {
    public var id: Int { return seconds }
    public var seconds: Int
    public var label: String
}

public struct SettingsModel: Equatable, Sendable {
    public static let intervals: [IntervalChoice] = [
        IntervalChoice(seconds: 900, label: "15 min"),
        IntervalChoice(seconds: 1800, label: "30 min"),
        IntervalChoice(seconds: 3600, label: "1 hour"),
        IntervalChoice(seconds: 7200, label: "2 hours"),
        IntervalChoice(seconds: 21_600, label: "6 hours"),
        IntervalChoice(seconds: 86_400, label: "1 day"),
    ]
    public static let lowRange = 5...40
    public static let criticalRange = 2...30

    public var settings: Settings
    public var totalBytes: Int64
    public var openAtLogin: Bool

    public init(settings: Settings, totalBytes: Int64, openAtLogin: Bool = false) {
        self.settings = settings
        self.totalBytes = totalBytes
        self.openAtLogin = openAtLogin
    }

    /// The interval shown: the saved one, kept in the list even when it is not one of the six.
    public var intervalChoices: [IntervalChoice] {
        if Self.intervals.contains(where: { $0.seconds == settings.everySec }) { return Self.intervals }
        let extra = IntervalChoice(seconds: settings.everySec, label: String(Runs.everyText(settings.everySec).dropFirst(6)))
        return (Self.intervals + [extra]).sorted { $0.seconds < $1.seconds }
    }

    /// The critical mark's largest value for a low mark: always under it.
    public static func criticalMax(low: Int) -> Int { return min(criticalRange.upperBound, low - 1) }

    /// "20%" and "98.9 GB" beside a mark's slider.
    public func markText(pct: Int) -> (percent: String, size: String) {
        return ("\(pct)%", Format.gb(Int64(Double(totalBytes) * Double(pct) / 100)))
    }

    /// Moving the low slider: the low mark, and the critical mark when it would no longer be under it.
    public static func lowChange(to value: Int, critical: Int) -> [EngineAction] {
        let low = min(max(value, lowRange.lowerBound), lowRange.upperBound)
        var out: [EngineAction] = []
        // Lower the critical mark first so the engine never sees critical at or over low.
        if critical >= low { out.append(.number(.criticalMarkPct, criticalMax(low: low))) }
        out.append(.number(.lowMarkPct, low))
        return out
    }

    public static func criticalChange(to value: Int, low: Int) -> [EngineAction] {
        let v = min(max(value, criticalRange.lowerBound), criticalMax(low: low))
        return [.number(.criticalMarkPct, v)]
    }

    public static func interval(_ seconds: Int) -> EngineAction { return .number(.scheduleEverySec, seconds) }
}
