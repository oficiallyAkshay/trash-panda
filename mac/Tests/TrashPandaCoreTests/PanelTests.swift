import Foundation
import Testing
@testable import TrashPandaCore

@Suite struct PanelTests {
    // MARK: run list

    @Test func titlesFollowWhoStartedTheRun() {
        #expect(Runs.title(Run(by: "sessionStart", session: "Notes importer")) == "Notes importer")
        #expect(Runs.title(Run(by: "sessionStart")) == "Session start")
        #expect(Runs.title(Run(by: "hand")) == "By hand")
        #expect(Runs.title(Run(by: "lowDisk")) == "Low disk")
        #expect(Runs.title(Run(by: "schedule")) == "Scheduled")
        #expect(Runs.title(Run(by: "some-tool")) == "Another tool")
    }

    @Test func figures() {
        #expect(Runs.figure(Run(by: "hand", removed: 4, freedBytes: 600_000_000)).text == "+0.6 GB")
        #expect(Runs.figure(Run(by: "hand")).text == "Nothing to clear")
        #expect(Runs.figure(Run(by: "schedule", preview: true, removed: 46)).text == "Preview \u{B7} 46 items")
        #expect(Runs.figure(Run(by: "schedule", preview: true, removed: 0)).text == "Nothing to clear")
    }

    @Test func rowsStartWithNextRunThenNewestFirst() {
        let rows = Runs.rows(live: Fx.live, history: Fx.history, now: Fx.now, zone: Fx.utc)
        #expect(rows.count == 7)
        #expect(rows[0].title == "Next run")
        #expect(rows[0].subtext == "4:42 PM \u{B7} every hour")
        #expect(rows[0].figure == "In 52 min")
        #expect(rows[1].title == "Garden planner" && rows[1].subtext == "3:48 PM" && rows[1].figure == "Nothing to clear")
        #expect(rows[2].title == "Mac menu bar app bundler" && rows[2].subtext == "3:42 PM" && rows[2].figure == "+0.6 GB")
        #expect(rows[2].hasGain)
        #expect(rows[6].title == "By hand" && rows[6].subtext == "3:04 PM" && rows[6].figure == "+28.3 GB")
    }

    @Test func noNextRunWhenTheScheduleIsOff() {
        var live = Fx.live
        live.scheduleOn = false
        #expect(Runs.rows(live: live, history: Fx.history, now: Fx.now, zone: Fx.utc).first?.title != "Next run")
        live.scheduleOn = true
        live.nextRunAt = nil
        #expect(Runs.rows(live: live, history: [], now: Fx.now, zone: Fx.utc).isEmpty)
    }

    @Test func intervalWords() {
        #expect(Runs.everyText(900) == "every 15 min")
        #expect(Runs.everyText(3600) == "every hour")
        #expect(Runs.everyText(7200) == "every 2 hours")
        #expect(Runs.everyText(86_400) == "every day")
    }

    // MARK: the day

    @Test func dayTotalCountsRunsFinishedToday() {
        #expect(Runs.dayTotal(history: Fx.history, now: Fx.now, zone: Fx.utc) == 28_900_000_000)
    }

    @Test func dayTotalUsesTheLocalCalendar() {
        // 5:00 AM UTC on Dec 3 is 9:00 PM on Dec 2 in Los Angeles: the runs are today there, not in UTC.
        let late = ISO.parse("2026-12-03T05:00:00Z")!
        let la = TimeZone(identifier: "America/Los_Angeles")!
        #expect(Runs.dayTotal(history: Fx.history, now: late, zone: la) == 28_900_000_000)
        #expect(Runs.dayTotal(history: Fx.history, now: late, zone: Fx.utc) == 0)
    }

    // MARK: the graph

    @Test func graphPointsAndReclaims() {
        let g = Graph.today(history: Fx.history, live: Fx.live, now: Fx.now, zone: Fx.utc)
        #expect(g.points.first == GraphPoint(at: ISO.parse("2026-12-02T15:04:00Z")!, freeBytes: 35_200_000_000))
        #expect(g.points.last == GraphPoint(at: ISO.parse("2026-12-02T15:50:00Z")!, freeBytes: 56_700_000_000))
        #expect(g.reclaims.map(\.gainedBytes) == [28_300_000_000, 600_000_000])
        #expect(g.reclaims[0].freeBytes == 63_500_000_000)
        #expect(g.lowBytes == 98_876_959_129 && g.criticalBytes == 49_438_479_564)
        #expect(Format.hour(g.start, Fx.utc) == "3 PM" && Format.hour(g.end, Fx.utc) == "4 PM")
    }

    @Test func graphLeavesOutOlderDaysAndRunsWithoutReadings() {
        let g = Graph.today(history: Fx.history, live: nil, now: Fx.now, zone: Fx.utc)
        #expect(g.points.allSatisfy { $0.at >= ISO.parse("2026-12-02T00:00:00Z")! })
        #expect(g.points.count == 12)
    }

    // MARK: recap

    @Test func recapOfTheBigHandRun() {
        let r = Recap.make(run: Fx.hand, live: Fx.live)
        #expect(r.headline == "28.3 GB")
        #expect(r.lines.map(\.label) == ["Rebuildable folders", "Stale worktree records"])
        #expect(r.lines.map(\.items) == [46, 3])
        #expect(r.lines.map(\.sizeText) == ["26.4 GB", "0 GB"])
        #expect(r.endPose == .happy)
        #expect(r.drops == 5)
        let bar = r.disk!
        #expect(abs(bar.usedFraction - (1 - 63_500_000_000.0 / 494_384_795_648)) < 1e-9)
        #expect(abs(bar.freedFraction - 28_300_000_000.0 / 494_384_795_648) < 1e-9)
        #expect(bar.caption == "63.5 GB free \u{B7} 12.8%")
    }

    @Test func recapLinesAreSortedBySize() {
        let run = Run(by: "hand", removed: 6, freedBytes: 1_400_000_000, freeBefore: 1, freeAfter: 2,
                      kinds: [.scratch: KindTotal(items: 4, freedBytes: 900_000_000),
                              .chrome: KindTotal(items: 2, freedBytes: 500_000_000),
                              .temp: KindTotal(items: 0, freedBytes: 0)])
        let r = Recap.make(run: run, live: Fx.live)
        #expect(r.lines.map(\.label) == ["Scratch folders", "Chrome copies"])
    }

    @Test func nothingRemovedLooks() {
        let run = Run(by: "hand", freeBefore: 56_700_000_000, freeAfter: 56_700_000_000)
        let r = Recap.make(run: run, live: Fx.live)
        #expect(r.endPose == .look && r.headline == "Nothing to clear" && r.lines.isEmpty && r.drops == 0)
    }

    @Test func underTheCriticalMarkWorries() {
        let run = Run(by: "hand", removed: 6, freedBytes: 1_400_000_000, freeBefore: 37_700_000_000, freeAfter: 39_100_000_000,
                      kinds: [.scratch: KindTotal(items: 6, freedBytes: 1_400_000_000)])
        let r = Recap.make(run: run, live: Fx.live)
        #expect(r.endPose == .worry)
        #expect(r.disk?.critical == true)
        #expect(r.note == "Finish or merge open work to free more.")
        #expect(Recap.make(run: Fx.hand, live: Fx.live).note == nil)
    }

    @Test func anOlderRunHasNoDiskBar() {
        let run = Run(by: "hand", removed: 2, freedBytes: 1_200_000_000)
        let r = Recap.make(run: run, live: Fx.live)
        #expect(r.disk == nil && r.lines.isEmpty && r.endPose == .happy && r.headline == "1.2 GB")
    }

    // MARK: island

    @Test func islandTextForTheBigRun() {
        let t = IslandText.make(run: Fx.hand)
        #expect(t == IslandText(figure: "+28.3 GB", what: "46 rebuildable folders"))
    }

    @Test func islandTextSingularForOne() {
        let run = Fx.history.first { $0.session == "Mac menu bar app bundler" }!
        #expect(IslandText.make(run: run) == IslandText(figure: "+0.6 GB", what: "1 finished worktree"))
    }

    @Test func islandIsSilentWhenNothingWasCleared() {
        #expect(IslandText.make(run: Run(by: "schedule", removed: 3)) == nil)
    }

    @Test func islandWithoutKindsShowsTheFigureOnly() {
        #expect(IslandText.make(run: Run(by: "schedule", freedBytes: 1_200_000_000)) == IslandText(figure: "+1.2 GB", what: nil))
    }

    // MARK: menu bar icon

    @Test func iconHidesOnlyWhileViramaRuns() {
        #expect(!MenuBarIcon.shown { $0 == "io.github.virama.app" })
        #expect(MenuBarIcon.shown { _ in false })
        #expect(MenuBarIcon.shown { $0 == "com.example.other" })
    }

    private func live(freePct: Double, running: Bool = false, freed: Int64 = 0) -> Live {
        let total: Int64 = 1_000_000_000_000
        return Live(running: running, disk: Disk(freeBytes: Int64(freePct * 1e10), totalBytes: total),
                    run: running ? Running(by: "hand", startedAt: nil, freedBytes: freed) : nil)
    }

    @Test func iconStates() {
        let none = UpdateInfo()
        #expect(MenuBarState.make(live: live(freePct: 40), update: none) == .normal)
        #expect(MenuBarState.make(live: live(freePct: 11.5), update: none) == .low(percent: 11))
        #expect(MenuBarState.make(live: live(freePct: 8), update: none) == .critical(percent: 8))
        #expect(MenuBarState.make(live: live(freePct: 40, running: true, freed: 4_100_000_000), update: none) == .running(freed: "+4.1 GB"))
        #expect(MenuBarState.make(live: live(freePct: 40), update: UpdateInfo(current: "0.4.2", latest: "0.5.0")) == .updateReady)
        #expect(MenuBarState.make(live: nil, update: none) == .normal)
    }

    @Test func iconTextTellsTheStatesApart() {
        #expect(MenuBarState.normal.text == nil)
        #expect(MenuBarState.low(percent: 11).text == "11%")
        #expect(MenuBarState.critical(percent: 8).text == "8%")
        #expect(MenuBarState.running(freed: "+4.1 GB").text == "+4.1 GB")
        #expect(MenuBarState.updateReady.text == "Update")
    }

    @Test func iconPriority() {
        let up = UpdateInfo(current: "0.4.2", latest: "0.5.0")
        #expect(MenuBarState.make(live: live(freePct: 5, running: true, freed: 100_000_000), update: up) == .running(freed: "+0.1 GB"))
        #expect(MenuBarState.make(live: live(freePct: 5), update: up) == .critical(percent: 5))
        #expect(MenuBarState.make(live: live(freePct: 15), update: up) == .low(percent: 15))
    }

    // MARK: panel head

    @Test func panelSummaryForTheFixtureDay() {
        let s = PanelSummary.make(live: Fx.live, history: Fx.history, update: UpdateInfo.load(dir: Fx.dir), now: Fx.now, zone: Fx.utc)
        #expect(s.setUp && !s.running)
        #expect(s.freeText == "56.7 GB" && s.ofText == "Free of 494 GB")
        #expect(s.level == .low)
        #expect(s.clearedText == "28.9 GB cleared today")
        #expect(s.updateText == "Up to date" && s.versionText == "Version 0.4.2" && !s.updateReady)
    }

    @Test func panelSummaryWithoutLiveIsNotSetUp() {
        let s = PanelSummary.make(live: nil, history: [], update: UpdateInfo(), now: Fx.now, zone: Fx.utc)
        #expect(!s.setUp && s.freeText == nil && s.level == .normal)
        var live = Fx.live
        live.command = nil
        #expect(!PanelSummary.make(live: live, history: [], update: UpdateInfo(), now: Fx.now, zone: Fx.utc).setUp)
    }

    @Test func panelSummaryNamesTheNewVersion() {
        let s = PanelSummary.make(live: Fx.live, history: [], update: UpdateInfo(current: "0.4.2", latest: "0.5.0"), now: Fx.now, zone: Fx.utc)
        #expect(s.updateText == "0.5.0 is ready" && s.updateReady)
    }

    // MARK: the stopped engine

    @Test func aLiveRecordOlderThanThreeTicksShowsTheEngineStopped() {
        // The fixture's live.json was written at Fx.now; its next run is at 4:42 PM.
        var live = Fx.live
        live.running = true
        let edge = Fx.now.addingTimeInterval(900), late = Fx.now.addingTimeInterval(901)
        func summary(_ now: Date, _ tick: Int = 300) -> PanelSummary {
            return PanelSummary.make(live: live, history: [], update: UpdateInfo(), now: now, zone: Fx.utc, tickSec: tick)
        }
        #expect(summary(edge).stoppedText == nil && summary(edge).running)
        #expect(summary(late, 600).stoppedText == nil)
        #expect(summary(late).stoppedText == "Cleanup has stopped. It last looked Dec 2, 3:50 PM. Run trash-panda setup in a terminal to fix it.")
        #expect(!summary(late).running)
        #expect(Runs.rows(live: live, history: [], now: edge, zone: Fx.utc).first?.title == "Next run")
        #expect(Runs.rows(live: live, history: [], now: late, zone: Fx.utc).isEmpty)
        #expect(MenuBarState.make(live: live, update: UpdateInfo(), now: edge) != .stopped)
        #expect(MenuBarState.make(live: live, update: UpdateInfo(), now: late) == .stopped)
        #expect(MenuBarState.make(live: live, update: UpdateInfo(), now: late, tickSec: 600) != .stopped)
        #expect(MenuBarState.stopped.text == "Stopped")
        // Not set up is its own message, never "stopped".
        live.command = nil
        #expect(summary(late).stoppedText == nil)
    }

    @Test func theTickIntervalComesFromTheSettings() {
        #expect(Settings.parse(nil).tickSec == 300)
        #expect(Settings.parse(Data(#"{"tickSec": 900, "preview": false}"#.utf8)).tickSec == 900)
        let bad = Settings.parse(Data(#"{"tickSec": 5, "preview": false}"#.utf8))
        #expect(bad.tickSec == 300 && bad.preview)
    }

    // MARK: island or pill

    @Test func notchedScreenGetsAnIsland() {
        let screen = ScreenShape(width: 1512, height: 982, safeAreaTop: 32, auxLeftWidth: 661, auxRightWidth: 661)
        #expect(Placement.make(screen: screen) == .island(centerX: 756, notchWidth: 190, notchHeight: 32))
    }

    @Test func flatScreenGetsAPill() {
        #expect(Placement.make(screen: ScreenShape(width: 1920, height: 1080)) == .pill)
        // An inset without the two strips is not a notch.
        #expect(Placement.make(screen: ScreenShape(width: 1920, height: 1080, safeAreaTop: 24)) == .pill)
    }

    @Test func islandCentresOnASecondScreenToo() {
        let screen = ScreenShape(x: 1512, width: 1512, height: 982, safeAreaTop: 32, auxLeftWidth: 661, auxRightWidth: 661)
        #expect(Placement.make(screen: screen) == .island(centerX: 1512 + 756, notchWidth: 190, notchHeight: 32))
    }
}
