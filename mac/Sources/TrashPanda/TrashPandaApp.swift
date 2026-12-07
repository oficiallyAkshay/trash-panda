import AppKit
import SwiftUI
import TrashPandaCore
import TrashPandaViews

/// `TrashPanda --art <dir>` reads the raccoon frames from a folder; otherwise from the bundle's `art` folder.
func artFolder() -> URL? {
    let args = CommandLine.arguments
    if let i = args.firstIndex(of: "--art"), i + 1 < args.count { return URL(fileURLWithPath: args[i + 1]) }
    return Bundle.main.resourceURL?.appendingPathComponent("art")
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationWillFinishLaunching(_ notification: Notification) {
        // A menu bar app: no Dock icon, no app menu.
        NSApp.setActivationPolicy(.accessory)
    }
}

struct TrashPandaApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var model: AppModel

    init() {
        let art = artFolder().map { Art.load(from: $0) } ?? Art()
        let model = AppModel(art: art)
        _model = StateObject(wrappedValue: model)
        model.start()
    }

    var body: some Scene {
        // Read only: the model decides, from whether Virama runs.
        MenuBarExtra(isInserted: .constant(model.iconShown)) {
            HStack(alignment: .top, spacing: 16) {
                PanelView(summary: model.summary, rows: model.rows, graph: model.graph, zone: model.zone,
                          onCleanNow: { model.perform(.cleanNow) },
                          onUpdate: { model.perform(.update) })
                SettingsView(model: model.settingsModel, enabled: model.summary.setUp, onAction: { model.perform($0) })
            }
            .padding(16)
        } label: {
            MenuBarLabel(state: model.menuState)
        }
        .menuBarExtraStyle(.window)
    }
}
