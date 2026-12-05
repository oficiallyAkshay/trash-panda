import Foundation
@testable import TrashPandaCore

enum Fx {
    /// mac/Tests/Fixtures, found from this file's own path.
    static let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Fixtures")
    static let utc = TimeZone(identifier: "UTC")!
    /// The fixture day, 3:50 PM.
    static let now = ISO.parse("2026-12-02T15:50:00Z")!
    static var live: Live { return Live.load(dir: dir)! }
    static var history: [Run] { return History.load(dir: dir) }
    static var hand: Run { return history.first { $0.isHand }! }
}
