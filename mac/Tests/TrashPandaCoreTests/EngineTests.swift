import Foundation
import Testing
@testable import TrashPandaCore

@Suite struct EngineTests {
    let command = ["/usr/local/bin/node", "/opt/tp/cleanup.mjs"]

    @Test func eachActionHasOneArgv() {
        func argv(_ a: EngineAction) -> [String]? { return Engine.argv(a, command: command) }
        #expect(argv(.cleanNow) == command + ["run"])
        #expect(argv(.update) == command + ["update"])
        #expect(argv(.on(.lowDiskOn, true)) == command + ["config", "triggers.lowDisk.on", "on"])
        #expect(argv(.on(.scheduleOn, false)) == command + ["config", "triggers.schedule.on", "off"])
        #expect(argv(.number(.scheduleEverySec, 7200)) == command + ["config", "triggers.schedule.everySec", "7200"])
        #expect(argv(.on(.sessionStartOn, true)) == command + ["config", "triggers.sessionStart.on", "on"])
        #expect(argv(.on(.preview, false)) == command + ["config", "preview", "off"])
        #expect(argv(.number(.lowMarkPct, 25)) == command + ["config", "lowMarkPct", "25"])
        #expect(argv(.number(.criticalMarkPct, 8)) == command + ["config", "criticalMarkPct", "8"])
        #expect(argv(.on(.autoUpdate, true)) == command + ["config", "autoUpdate", "on"])
        #expect(argv(.metrics(true)) == command + ["config", "metrics", "on"])
        #expect(argv(.metrics(false)) == command + ["config", "metrics", "off"])
        #expect(argv(.appLogin(true)) == command + ["app", "on"])
        #expect(argv(.appLogin(false)) == command + ["app", "off"])
        #expect(argv(.read(.lowMarkPct)) == command + ["config", "lowMarkPct"])
    }

    @Test func noCommandRunsNothing() {
        #expect(Engine.argv(.cleanNow, command: nil) == nil)
        #expect(Engine.argv(.update, command: []) == nil)
    }

    @Test func configOutputIsParsed() {
        #expect(Engine.parseConfigLine("lowMarkPct 25\n")?.value == .number(25))
        #expect(Engine.parseConfigLine("triggers.lowDisk.on true")?.value == .bool(true))
        #expect(Engine.parseConfigLine("triggers.lowDisk.on true")?.key == "triggers.lowDisk.on")
        #expect(Engine.parseConfigLine("nonsense") == nil)
    }

    @Test func aValueReadBackReplacesTheSetting() {
        let s = Settings().applying(.lowMarkPct, .number(25)).applying(.scheduleOn, .bool(false)).applying(.scheduleEverySec, .number(7200))
        #expect(s.lowMarkPct == 25 && s.scheduleOn == false && s.everySec == 7200)
        // A value of the wrong kind changes nothing.
        #expect(Settings().applying(.lowMarkPct, .bool(true)) == Settings())
    }

    @Test func loginItemPath() {
        let url = Engine.loginItemURL(home: URL(fileURLWithPath: "/home/someone"))
        #expect(url.path == "/home/someone/Library/LaunchAgents/io.github.trash-panda.app.plist")
    }

    // MARK: settings view model

    @Test func sixIntervalChoices() {
        #expect(SettingsModel.intervals.map(\.label) == ["15 min", "30 min", "1 hour", "2 hours", "6 hours", "1 day"])
        #expect(SettingsModel.intervals.map(\.seconds) == [900, 1800, 3600, 7200, 21_600, 86_400])
    }

    @Test func aSavedIntervalOutsideTheSixIsKept() {
        var s = Settings()
        s.everySec = 5400
        let model = SettingsModel(settings: s, totalBytes: 1)
        #expect(model.intervalChoices.count == 7)
        #expect(model.intervalChoices.first { $0.seconds == 5400 }?.label == "90 min")
    }

    @Test func markRanges() {
        #expect(SettingsModel.lowRange == 5...40)
        #expect(SettingsModel.criticalRange == 2...30)
        #expect(SettingsModel.criticalMax(low: 20) == 19)
        #expect(SettingsModel.criticalMax(low: 40) == 30)
        #expect(SettingsModel.criticalMax(low: 5) == 4)
    }

    @Test func markTextShowsPercentAndSize() {
        let model = SettingsModel(settings: Settings(), totalBytes: 494_384_795_648)
        #expect(model.markText(pct: 20).percent == "20%")
        #expect(model.markText(pct: 20).size == "98.9 GB")
        #expect(model.markText(pct: 10).size == "49.4 GB")
    }

    @Test func movingLowBelowCriticalLowersCriticalFirst() {
        #expect(SettingsModel.lowChange(to: 8, critical: 10) == [.number(.criticalMarkPct, 7), .number(.lowMarkPct, 8)])
        #expect(SettingsModel.lowChange(to: 25, critical: 10) == [.number(.lowMarkPct, 25)])
    }

    @Test func marksStayInRange() {
        #expect(SettingsModel.lowChange(to: 1, critical: 6) == [.number(.criticalMarkPct, 4), .number(.lowMarkPct, 5)])
        #expect(SettingsModel.criticalChange(to: 50, low: 20) == [.number(.criticalMarkPct, 19)])
        #expect(SettingsModel.criticalChange(to: 1, low: 20) == [.number(.criticalMarkPct, 2)])
        #expect(SettingsModel.interval(1800) == .number(.scheduleEverySec, 1800))
    }
}
