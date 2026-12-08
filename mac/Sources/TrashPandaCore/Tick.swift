import Foundation

/// The app reads live.json every few seconds, but every text it shows moves by the minute. The shown time is
/// published only when its minute changes or live.json changed, so a quiet tick redraws nothing.
public enum Tick {
    public static func publishes(shown: Date, at now: Date, liveChanged: Bool) -> Bool {
        return liveChanged || minute(shown) != minute(now)
    }

    private static func minute(_ date: Date) -> Int64 {
        return Int64((date.timeIntervalSince1970 / 60).rounded(.down))
    }
}
