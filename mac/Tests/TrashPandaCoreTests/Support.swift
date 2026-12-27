import Foundation
@testable import TrashPandaCore

enum Fx {
    /// A scratch copy of mac/Tests/Fixtures (found from this file's own path), where history.txt becomes history.jsonl.
    static let dir: URL = {
        let src = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Fixtures")
        let out = FileManager.default.temporaryDirectory.appendingPathComponent("tp-fixtures-\(UUID().uuidString)")
        try! FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        for name in try! FileManager.default.contentsOfDirectory(atPath: src.path) {
            let to = name == "history.txt" ? "history.jsonl" : name
            try! FileManager.default.copyItem(at: src.appendingPathComponent(name), to: out.appendingPathComponent(to))
        }
        return out
    }()
    static let utc = TimeZone(identifier: "UTC")!
    /// The fixture day, 3:50 PM.
    static let now = ISO.parse("2026-12-02T15:50:00Z")!
    static var live: Live { return Live.load(dir: dir)! }
    static var history: [Run] { return History.load(dir: dir) }
    static var hand: Run { return history.first { $0.isHand }! }
}
