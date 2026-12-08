import Foundation

/// Size and time text. Sizes are decimal (1 GB = 1,000,000,000 bytes), as the disk's own total is.
public enum Format {
    /// The one sentence-case step: no label is all in lower case or all in capitals. A first word that has its own
    /// capital ("iOS") stays, and so do the units GB, AM and PM.
    public static func label(_ text: String) -> String {
        var s = text
        let letters = s.split(separator: " ").filter { !["GB", "AM", "PM"].contains(String($0)) }.joined().filter(\.isLetter)
        if letters.count > 1, letters.allSatisfy(\.isUppercase) { s = s.lowercased() }
        guard let first = s.first, first.isLowercase, !s.prefix(while: { $0 != " " }).contains(where: \.isUppercase) else { return s }
        return first.uppercased() + s.dropFirst()
    }

    /// Bytes as gigabytes: the one bytes-to-GB conversion in the app.
    public static func gbValue(_ bytes: Int64) -> Double {
        return Double(bytes) / 1e9
    }

    /// "28.3 GB" with one decimal; "0 GB" for nothing.
    public static func gb(_ bytes: Int64) -> String {
        if bytes <= 0 { return "0 GB" }
        return String(format: "%.1f GB", gbValue(bytes))
    }

    /// "494 GB": a disk's total, no decimal.
    public static func totalGB(_ bytes: Int64) -> String {
        return String(format: "%.0f GB", gbValue(bytes))
    }

    /// "+0.6 GB"
    public static func gained(_ bytes: Int64) -> String {
        return "+" + gb(bytes)
    }

    /// "3:42 PM" in the given zone, always English digits.
    public static func clock(_ date: Date, _ zone: TimeZone) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = zone
        f.dateFormat = "h:mm a"
        return f.string(from: date)
    }

    /// "Dec 2, 3:50 PM": a time that may be days old.
    public static func dayClock(_ date: Date, _ zone: TimeZone) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = zone
        f.dateFormat = "MMM d, h:mm a"
        return f.string(from: date)
    }

    /// "3 PM": an hour on the graph's time axis.
    public static func hour(_ date: Date, _ zone: TimeZone) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = zone
        f.dateFormat = "h a"
        return f.string(from: date)
    }
}
