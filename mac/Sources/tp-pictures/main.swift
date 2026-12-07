import AppKit
import SwiftUI
import TrashPandaCore
import TrashPandaViews

// tp-pictures <art dir> <fixtures dir> <out dir> [system]
// Renders recap.png, island.png, pill.png, panel.png and virama.png from the fixture records with ImageRenderer at scale 2.
// Glass and materials can draw blank offscreen, so the pictures use a plain fill unless the fourth argument is
// "system". One line per picture says which surface it used.

struct Backdrop: View {
    var body: some View {
        ZStack {
            LinearGradient(colors: [Color(red: 0.95, green: 0.65, blue: 0.49), Color(red: 0.49, green: 0.42, blue: 0.77)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
            RadialGradient(colors: [Color(red: 1, green: 0.81, blue: 0.62), .clear], center: .topLeading, startRadius: 0, endRadius: 360)
            RadialGradient(colors: [Color(red: 0.61, green: 0.72, blue: 1), .clear], center: .topTrailing, startRadius: 0, endRadius: 300)
        }
    }
}

struct MenuBarStrip: View {
    let state: MenuBarState
    let clock: String
    /// Draws a plain stand-in for Virama's own icon, and asks the app's own rule whether this one still shows.
    var viramaRuns = false

    var body: some View {
        HStack(spacing: 18) {
            Text("\u{25CF}").fontWeight(.bold)
            Text("Finder").fontWeight(.bold)
            Text("File")
            Text("Edit")
            Spacer()
            if viramaRuns { Text("[Virama]").fontWeight(.semibold) }
            if MenuBarIcon.shown(isRunning: { _ in viramaRuns }) { MenuBarLabel(state: state) }
            Text(clock)
        }
        .font(.system(size: 13)).foregroundStyle(Color(white: 0.07))
        .padding(.horizontal, 14).frame(height: 28)
        .background(Color(white: 0.96, opacity: 0.7))
    }
}

@MainActor
func png<V: View>(_ view: V, to url: URL, system: Bool) throws {
    let styled = view
        .environment(\.colorScheme, .light)
        .environment(\.surfaceStyle, system ? .system : .plain)
        .environment(\.staticControls, true)
    let renderer = ImageRenderer(content: styled)
    renderer.scale = 2
    guard let cg = renderer.cgImage, let data = NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:]) else {
        throw NSError(domain: "tp-pictures", code: 1, userInfo: [NSLocalizedDescriptionKey: "could not render \(url.lastPathComponent)"])
    }
    try data.write(to: url)
    print("\(url.lastPathComponent): \(cg.width)x\(cg.height) px, surface: " +
          (system ? "system (glass on macOS 26, material before)" : "plain fill (glass and material are not drawn offscreen)"))
}

@MainActor
func renderAll() -> Int32 {
    let args = Array(CommandLine.arguments.dropFirst())
    guard args.count >= 3 else {
        print("usage: tp-pictures <art dir> <fixtures dir> <out dir> [system]")
        return 2
    }
    let artDir = URL(fileURLWithPath: args[0]), fixtures = URL(fileURLWithPath: args[1]), out = URL(fileURLWithPath: args[2])
    let system = args.count > 3 && args[3] == "system"
    let art = Art.load(from: artDir)
    print("art: \(art.poses.count) of 6 poses, \(art.items.count) of 6 items")
    guard art.poses.count == 6, let live = Live.load(dir: fixtures) else {
        print("art or fixtures missing")
        return 1
    }
    let history = History.load(dir: fixtures)
    let settings = Settings.load(dir: fixtures)
    let update = UpdateInfo.load(dir: fixtures)
    let zone = TimeZone(identifier: "UTC")!
    let now = live.at ?? Date()
    let menuState = MenuBarState.make(live: live, update: update, now: now)
    let clock = "Wed " + Format.clock(now, zone)

    do {
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

        guard let hand = history.last(where: { $0.isHand }),
              let session = history.last(where: { $0.by == "sessionStart" && $0.freedBytes > 0 }),
              let text = IslandText.make(run: session) else {
            print("fixtures lack a hand run or a session-start run that freed space")
            return 1
        }

        try png(RecapCard(recap: Recap.make(run: hand, live: live), art: art, animate: false)
            .padding(32).background(Backdrop()), to: out.appendingPathComponent("recap.png"), system: system)

        try png(ZStack(alignment: .top) {
            Backdrop()
            VStack(spacing: 0) { MenuBarStrip(state: menuState, clock: clock); Spacer() }
            IslandView(text: text, art: art, animate: false)
        }.frame(width: 760, height: 120), to: out.appendingPathComponent("island.png"), system: system)

        try png(ZStack(alignment: .topTrailing) {
            Backdrop()
            VStack(spacing: 0) { MenuBarStrip(state: menuState, clock: clock); Spacer() }
            PillView(text: text, art: art, animate: false).padding(.top, 14).padding(.trailing, 52)
        }.frame(width: 760, height: 120), to: out.appendingPathComponent("pill.png"), system: system)

        let summary = PanelSummary.make(live: live, history: history, update: update, now: now, zone: zone)
        let rows = Runs.rows(live: live, history: history, now: now, zone: zone)
        let graph = Graph.today(history: history, live: live, now: now, zone: zone)
        let model = SettingsModel(settings: settings, totalBytes: live.disk?.totalBytes ?? 0, openAtLogin: true)
        try png(VStack(spacing: 0) {
            MenuBarStrip(state: menuState, clock: clock)
            HStack(alignment: .top, spacing: 16) {
                PanelView(summary: summary, rows: rows, graph: graph, zone: zone)
                SettingsView(model: model)
            }.padding(16)
        }.background(Backdrop()), to: out.appendingPathComponent("panel.png"), system: system)

        try png(VStack(alignment: .leading, spacing: 8) {
            Text("Virama runs: one icon, Virama's")
            MenuBarStrip(state: menuState, clock: clock, viramaRuns: true)
            Text("Virama quit: Trash Panda's icon is back")
            MenuBarStrip(state: menuState, clock: clock)
        }.font(.system(size: 13, weight: .semibold)).padding(16).frame(width: 760).background(Backdrop()),
            to: out.appendingPathComponent("virama.png"), system: system)
    } catch {
        print("failed: \(error)")
        return 1
    }
    return 0
}

exit(MainActor.assumeIsolated { renderAll() })
