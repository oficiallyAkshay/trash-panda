import Foundation
import Testing
@testable import TrashPandaCore

@Suite struct RecordsTests {
    @Test func liveFixtureDecodes() {
        let live = Fx.live
        #expect(live.disk == Disk(freeBytes: 56_700_000_000, totalBytes: 494_384_795_648))
        #expect(live.lowPct == 20 && live.criticalPct == 10)
        #expect(live.everySec == 3600 && live.scheduleOn)
        #expect(live.running == false && live.run == nil)
        #expect(live.last?.by == "sessionStart")
        #expect(live.command?.count == 2)
    }

    @Test func nullCommandIsNil() {
        let data = #"{"format":1,"command":null,"disk":null}"#.data(using: .utf8)!
        #expect(Live.parse(data)?.command == nil)
    }

    @Test func notJSONIsNoLive() {
        #expect(Live.parse(Data("nope".utf8)) == nil)
    }

    @Test func runningLiveCarriesFreedSoFar() {
        let data = #"{"state":"running","run":{"by":"hand","startedAt":"2026-12-02T15:00:00Z","freedBytes":4100000000}}"#.data(using: .utf8)!
        let live = Live.parse(data)!
        #expect(live.running)
        #expect(live.run?.freedBytes == 4_100_000_000)
    }

    @Test func historySkipsBrokenLinesAndKeepsOldOnes() {
        let runs = Fx.history
        #expect(runs.count == 7)
        let old = runs[0]
        #expect(old.by == "schedule")
        #expect(old.freeBefore == nil && old.freeAfter == nil && old.kinds.isEmpty && old.session == nil)
        #expect(old.freedBytes == 1_200_000_000)
    }

    @Test func historyKeepsKindsAndSession() {
        let hand = Fx.hand
        #expect(hand.kinds[.rebuildables] == KindTotal(items: 46, freedBytes: 26_400_000_000))
        #expect(hand.kinds[.records]?.items == 3)
        #expect(hand.freeBefore == 35_200_000_000 && hand.freeAfter == 63_500_000_000)
        let session = Fx.history.first { $0.session == "Mac menu bar app bundler" }
        #expect(session?.by == "sessionStart")
    }

    @Test func theLastRunFindsItsHistoryLine() {
        let last = Run(by: "hand", startedAt: ISO.parse("2026-12-02T15:04:00Z"), finishedAt: ISO.parse("2026-12-02T15:07:00Z"))
        #expect(History.line(for: last, in: Fx.history)?.kinds[.rebuildables]?.items == 46)
        #expect(History.line(for: Run(by: "hand", startedAt: nil, finishedAt: nil), in: Fx.history) == nil)
    }

    @Test func historyReadsTheOlderFileFirst() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("tp-core-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try #"{"by":"schedule","freedBytes":1}"#.write(to: dir.appendingPathComponent("history.jsonl.1"), atomically: true, encoding: .utf8)
        try #"{"by":"hand","freedBytes":2}"#.write(to: dir.appendingPathComponent("history.jsonl"), atomically: true, encoding: .utf8)
        #expect(History.load(dir: dir).map(\.by) == ["schedule", "hand"])
    }

    @Test func settingsDefaultsEqualTheEngine() {
        let s = Settings()
        #expect(s.preview == true && s.lowMarkPct == 20 && s.criticalMarkPct == 10)
        #expect(s.lowDiskOn && s.scheduleOn && s.sessionStartOn && s.everySec == 3600)
        #expect(s.autoUpdate == false && s.metrics == false)
    }

    @Test func settingsComeFromTheLiveRecord() {
        let s = Settings(live: Fx.live)
        #expect(s.preview == false && s.autoUpdate == true && s.metrics == false && s.tickSec == 300)
        #expect(s.lowMarkPct == 20 && s.criticalMarkPct == 10 && s.everySec == 3600)
        #expect(Settings(live: nil) == Settings())
    }

    @Test func aDecimalMarkKeepsPreviewOff() {
        // The engine accepts a mark of 12.5 and removes files for real; the panel must say preview is off.
        let data = Data(#"{"preview":false,"marks":{"lowPct":12.5,"criticalPct":10},"tickSec":900,"autoUpdate":true,"metrics":true}"#.utf8)
        let s = Settings(live: Live.parse(data))
        #expect(s.preview == false && s.lowMarkPct == 12.5 && s.tickSec == 900 && s.autoUpdate && s.metrics)
        #expect(Settings(live: Live.parse(Data(#"{"preview":false,"marks":{"lowPct":15.5}}"#.utf8))).preview == false)
    }

    @Test func updateReadyWhenLatestIsNewer() {
        #expect(UpdateInfo(current: "0.4.2", latest: "0.5.0").ready)
        #expect(UpdateInfo(current: "0.4.2", latest: "0.4.10").ready)
        #expect(!UpdateInfo(current: "0.4.2", latest: "0.4.2").ready)
        #expect(!UpdateInfo(current: "0.5.0", latest: "0.4.9").ready)
        #expect(!UpdateInfo(current: nil, latest: "0.5.0").ready)
        #expect(!UpdateInfo(current: "0.4.2", latest: "soon").ready)
    }

    @Test func updateFixtureIsNotReady() {
        #expect(UpdateInfo.load(dir: Fx.dir).ready == false)
        #expect(UpdateInfo.parse(Data(#"{"current":"0.4.2","latest":"0.5.0"}"#.utf8)).ready)
        #expect(UpdateInfo.parse(nil).ready == false)
    }
}
