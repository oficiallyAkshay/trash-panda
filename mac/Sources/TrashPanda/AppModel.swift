import AppKit
import Foundation
import SwiftUI
import TrashPandaCore
import TrashPandaViews

/// What the app knows, read from the files in ~/.trash-panda. The app never deletes anything and never reads or writes
/// settings.json: the settings it shows come from live.json, and every change goes through the trash-panda command.
@MainActor
final class AppModel: ObservableObject {
    @Published private(set) var live: Live?
    @Published private(set) var history: [Run] = []
    @Published private(set) var settings = Settings()
    @Published private(set) var update = UpdateInfo()
    @Published private(set) var openAtLogin = false
    @Published private(set) var now = Date()
    @Published private(set) var iconShown = true

    let art: Art
    private let dir: URL
    private let home: URL
    private let overlay = Overlay()
    private var lastFinishedAt: Date?
    private var primed = false
    private var timer: Timer?
    private var chain: Task<Void, Never>?

    init(art: Art) {
        self.art = art
        self.home = FileManager.default.homeDirectoryForCurrentUser
        self.dir = home.appendingPathComponent(".trash-panda")
    }

    var zone: TimeZone { return .current }

    var summary: PanelSummary {
        return PanelSummary.make(live: live, history: history, update: update, now: now, zone: zone, tickSec: settings.tickSec)
    }

    var rows: [RunRow] { return Runs.rows(live: live, history: history, now: now, zone: zone, tickSec: settings.tickSec) }
    var graph: Graph { return Graph.today(history: history, live: live, now: now, zone: zone) }
    var menuState: MenuBarState { return MenuBarState.make(live: live, update: update, now: now, tickSec: settings.tickSec) }

    var settingsModel: SettingsModel {
        return SettingsModel(settings: settings, totalBytes: live?.disk?.totalBytes ?? 0, openAtLogin: openAtLogin)
    }

    // MARK: watching

    func start() {
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refresh() }
        }
    }

    /// Reads live.json (a few seconds apart) and the rest when something changed. A published value is set only
    /// when it changed, and the time only once a minute or with a new live.json, so a quiet tick redraws nothing.
    func refresh() {
        let shown = MenuBarIcon.shown { !NSRunningApplication.runningApplications(withBundleIdentifier: $0).isEmpty }
        if shown != iconShown { iconShown = shown }
        let newLive = Live.load(dir: dir)
        let clock = Date()
        if Tick.publishes(shown: now, at: clock, liveChanged: newLive != live) { now = clock }
        if newLive != live {
            live = newLive
            settings = Settings(live: newLive)
        }
        let finished = newLive?.last?.finishedAt
        if finished != lastFinishedAt || !primed {
            history = History.load(dir: dir)
            update = UpdateInfo.load(dir: dir)
            openAtLogin = FileManager.default.fileExists(atPath: Engine.loginItemURL(home: home).path)
            if primed, let last = newLive?.last { announce(last) }
            lastFinishedAt = finished
            primed = true
        }
    }

    /// A run finished: a hand run shows the recap card, any other run that freed space shows the island or the pill.
    private func announce(_ last: Run) {
        let run = History.line(for: last, in: history) ?? last
        if run.isHand {
            overlay.showRecap(Recap.make(run: run, live: live), art: art)
        } else if let text = IslandText.make(run: run) {
            overlay.showIslandOrPill(text, art: art)
        }
    }

    // MARK: changes, one at a time, each through the engine command

    func perform(_ action: EngineAction) {
        guard let argv = Engine.argv(action, command: live?.command) else { return }
        let previous = chain
        chain = Task { [weak self] in
            await previous?.value
            let result = await Runner.run(argv)
            await self?.readBack(after: action, ok: result.status == 0)
        }
    }

    private func readBack(after action: EngineAction, ok: Bool) async {
        switch action {
        case .on(let key, _), .number(let key, _):
            if let argv = Engine.argv(.read(key), command: live?.command),
               let line = await Runner.run(argv).output.split(separator: "\n").last,
               let parsed = Engine.parseConfigLine(String(line)) {
                settings = settings.applying(key, parsed.value)
            } else {
                settings = Settings(live: live)
            }
        case .metrics(let on):
            // live.json catches up on the next tick; until then the command's success is the read-back.
            if ok { settings.metrics = on }
        case .appLogin:
            openAtLogin = FileManager.default.fileExists(atPath: Engine.loginItemURL(home: home).path)
        case .update:
            update = UpdateInfo.load(dir: dir)
        case .cleanNow, .read:
            break
        }
        refresh()
    }
}

/// Runs the trash-panda command with `Process`. Never a shell, never the network from here.
enum Runner {
    static func run(_ argv: [String]) async -> (status: Int32, output: String) {
        return await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: argv[0])
                process.arguments = Array(argv.dropFirst())
                let pipe = Pipe()
                process.standardOutput = pipe
                process.standardError = FileHandle.nullDevice
                do {
                    try process.run()
                } catch {
                    continuation.resume(returning: (-1, ""))
                    return
                }
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                continuation.resume(returning: (process.terminationStatus, String(decoding: data, as: UTF8.self)))
            }
        }
    }
}
