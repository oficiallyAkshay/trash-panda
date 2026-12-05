import AppKit
import SwiftUI
import TrashPandaCore
import TrashPandaViews

/// The borderless, non-activating panel that shows the recap card, the island or the pill, and takes no focus.
@MainActor
final class Overlay {
    private var panel: NSPanel?
    private var closing: Task<Void, Never>?

    /// The screen that holds the menu bar.
    private var screen: NSScreen? { return NSScreen.screens.first ?? NSScreen.main }

    static func shape(of screen: NSScreen) -> ScreenShape {
        let f = screen.frame
        return ScreenShape(x: f.minX, y: f.minY, width: f.width, height: f.height,
                           safeAreaTop: screen.safeAreaInsets.top,
                           auxLeftWidth: screen.auxiliaryTopLeftArea.map { $0.width },
                           auxRightWidth: screen.auxiliaryTopRightArea.map { $0.width })
    }

    func showRecap(_ recap: Recap, art: Art) {
        guard let screen else { return }
        let view = RecapCard(recap: recap, art: art).padding(20)
        show(view, seconds: 9) { size in
            NSPoint(x: screen.frame.maxX - size.width + 6, y: screen.visibleFrame.maxY - size.height + 14)
        }
    }

    func showIslandOrPill(_ text: IslandText, art: Art) {
        guard let screen else { return }
        switch Placement.make(screen: Overlay.shape(of: screen)) {
        case .island(let centerX, let notchWidth, let notchHeight):
            let view = IslandView(text: text, art: art, notchWidth: notchWidth, notchHeight: notchHeight)
            show(view, seconds: 3.5) { size in
                NSPoint(x: centerX - size.width / 2, y: screen.frame.maxY - size.height)
            }
        case .pill:
            show(PillView(text: text, art: art), seconds: 3.5) { size in
                NSPoint(x: screen.frame.maxX - size.width - 90, y: screen.visibleFrame.maxY - size.height + 12)
            }
        }
    }

    private func show<V: View>(_ view: V, seconds: Double, origin: (CGSize) -> NSPoint) {
        close()
        let host = NSHostingView(rootView: view)
        let size = host.fittingSize
        let panel = NSPanel(contentRect: NSRect(origin: origin(size), size: size),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.contentView = host
        panel.isFloatingPanel = true
        panel.level = .statusBar
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        panel.orderFrontRegardless()
        self.panel = panel
        closing = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            if !Task.isCancelled { self?.close() }
        }
    }

    private func close() {
        closing?.cancel()
        panel?.orderOut(nil)
        panel = nil
    }
}
