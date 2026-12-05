import SwiftUI
import TrashPandaCore

/// The settings, always beside the panel. Each change is handed to `onAction` as an engine action; the view never
/// writes a file. `enabled` is false when trash-panda is not set up.
public struct SettingsView: View {
    let model: SettingsModel
    let enabled: Bool
    let onAction: (EngineAction) -> Void

    @Environment(\.staticControls) private var staticControls
    @State private var low: Double
    @State private var critical: Double

    public init(model: SettingsModel, enabled: Bool = true, onAction: @escaping (EngineAction) -> Void = { _ in }) {
        self.model = model
        self.enabled = enabled
        self.onAction = onAction
        _low = State(initialValue: Double(model.settings.lowMarkPct))
        _critical = State(initialValue: Double(model.settings.criticalMarkPct))
    }

    public var body: some View {
        let s = model.settings
        VStack(alignment: .leading, spacing: 10) {
            Text("Settings").font(.system(size: 14, weight: .semibold)).padding(.leading, 2)
            block("Run") {
                toggleRow("When free space is low", on: s.lowDiskOn) { onAction(.on(.lowDiskOn, !s.lowDiskOn)) }
                Divider().opacity(0.5)
                HStack(spacing: 8) {
                    Text("Every").frame(maxWidth: .infinity, alignment: .leading)
                    intervalPick
                    SwitchView(on: s.scheduleOn)
                        .onTapGesture { onAction(.on(.scheduleOn, !s.scheduleOn)) }
                        .accessibilityElement().accessibilityLabel("Run on a schedule")
                        .accessibilityValue(s.scheduleOn ? "on" : "off").accessibilityAddTraits(.isButton)
                }
                .font(.system(size: 12.5)).padding(.vertical, 6)
                Divider().opacity(0.5)
                toggleRow("When a Claude session starts", on: s.sessionStartOn) { onAction(.on(.sessionStartOn, !s.sessionStartOn)) }
                Divider().opacity(0.5)
                toggleRow("Preview only, remove nothing", on: s.preview) { onAction(.on(.preview, !s.preview)) }
            }
            block("Marks") {
                markRow("Low below", value: $low, range: SettingsModel.lowRange, label: "Low mark") { v in
                    SettingsModel.lowChange(to: Int(v), critical: Int(critical)).forEach(onAction)
                    critical = min(critical, Double(SettingsModel.criticalMax(low: Int(v))))
                }
                Divider().opacity(0.5)
                markRow("Critical below", value: $critical,
                        range: SettingsModel.criticalRange.lowerBound...SettingsModel.criticalMax(low: Int(low)), label: "Critical mark") { v in
                    SettingsModel.criticalChange(to: Int(v), low: Int(low)).forEach(onAction)
                }
            }
            block("App") {
                toggleRow("Open at login", on: model.openAtLogin) { onAction(.appLogin(!model.openAtLogin)) }
                Divider().opacity(0.5)
                toggleRow("Update automatically", on: s.autoUpdate) { onAction(.on(.autoUpdate, !s.autoUpdate)) }
                Divider().opacity(0.5)
                toggleRow("Share anonymous metrics", on: s.metrics) { onAction(.metrics(!s.metrics)) }
            }
        }
        .padding(14)
        .frame(width: 340)
        .surface()
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.6)
        .onChange(of: s.lowMarkPct) { _, v in low = Double(v) }
        .onChange(of: s.criticalMarkPct) { _, v in critical = Double(v) }
    }

    private func block<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title.uppercased()).font(.system(size: 11)).tracking(0.5).foregroundStyle(.secondary).padding(.vertical, 2)
            content()
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .inset()
    }

    private func toggleRow(_ title: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Text(title).frame(maxWidth: .infinity, alignment: .leading)
                SwitchView(on: on)
            }
            .font(.system(size: 12.5)).padding(.vertical, 6).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(on ? "on" : "off")
        .accessibilityAddTraits(.isToggle)
    }

    private func markRow(_ title: String, value: Binding<Double>, range: ClosedRange<Int>, label: String,
                         commit: @escaping (Double) -> Void) -> some View {
        let text = model.markText(pct: Int(value.wrappedValue))
        return HStack(spacing: 8) {
            Text(title).frame(maxWidth: .infinity, alignment: .leading)
            SliderView(value: value, range: Double(range.lowerBound)...Double(range.upperBound), onCommit: commit, label: label)
                .frame(width: 120)
            VStack(alignment: .trailing, spacing: 0) {
                Text(text.percent).fontWeight(.semibold)
                Text(text.size).font(.system(size: 11)).foregroundStyle(.secondary)
            }
            .monospacedDigit().frame(width: 64, alignment: .trailing)
        }
        .font(.system(size: 12.5)).padding(.vertical, 6)
    }

    private var intervalLabel: some View {
        let current = model.intervalChoices.first { $0.seconds == model.settings.everySec }?.label ?? ""
        return HStack(spacing: 4) {
            Text(current)
            Text("\u{25BE}")
        }
        .font(.system(size: 12)).padding(.horizontal, 8).padding(.vertical, 2)
        .background(RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(0.7)))
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Color.black.opacity(0.2), lineWidth: 0.5))
    }

    @ViewBuilder
    private var intervalPick: some View {
        if staticControls {
            intervalLabel
        } else {
            Menu {
                ForEach(model.intervalChoices) { choice in
                    Button(choice.label) { onAction(SettingsModel.interval(choice.seconds)) }
                }
            } label: { intervalLabel }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
            .accessibilityLabel("Run every")
        }
    }
}
