import SwiftUI
import TrashPandaCore

/// The menu bar icon. The states differ by shape and text, not by color alone:
/// raccoon only, raccoon and "11%", a solid black capsule with "8%", raccoon and "+4.1 GB" on a highlight,
/// raccoon and "Update", raccoon and "Stopped".
public struct MenuBarLabel: View {
    let state: MenuBarState

    public init(state: MenuBarState) { self.state = state }

    private var critical: Bool {
        if case .critical = state { return true }
        return false
    }

    private var running: Bool {
        if case .running = state { return true }
        return false
    }

    public var body: some View {
        HStack(spacing: 4) {
            RaccoonGlyph()
                .fill(critical ? Color.white : Color.primary, style: FillStyle(eoFill: true))
                .frame(width: 18, height: 16)
            if let text = state.text {
                Text(text).font(.system(size: 12, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(critical ? Color.white : Color.primary)
            }
        }
        .padding(.horizontal, critical ? 8 : 6)
        .frame(height: 22)
        .background {
            if critical {
                Capsule().fill(Color.black)
            } else if running {
                RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.primary.opacity(0.14))
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
    }

    private var accessibilityText: String {
        switch state {
        case .normal: return "trash-panda"
        case .low(let p): return "trash-panda, free space low, \(p) percent"
        case .critical(let p): return "trash-panda, free space critical, \(p) percent"
        case .running(let freed): return "trash-panda, cleaning, \(freed) so far"
        case .updateReady: return "trash-panda, update ready"
        case .stopped: return "trash-panda, cleanup stopped"
        }
    }
}
