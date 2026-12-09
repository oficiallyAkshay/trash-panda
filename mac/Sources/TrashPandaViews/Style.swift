import SwiftUI
import TrashPandaCore

// MARK: environment

/// How a surface is drawn. `system` is Liquid Glass on macOS 26 and later and the standard material before;
/// `plain` is a flat fill, used by the picture tool only, since glass and materials can draw blank offscreen.
public enum SurfaceStyle: Sendable {
    case system
    case plain
}

private struct SurfaceStyleKey: EnvironmentKey { static let defaultValue = SurfaceStyle.system }
private struct StaticControlsKey: EnvironmentKey { static let defaultValue = false }

public extension EnvironmentValues {
    var surfaceStyle: SurfaceStyle {
        get { self[SurfaceStyleKey.self] }
        set { self[SurfaceStyleKey.self] = newValue }
    }

    /// True when a view is drawn to a picture: system controls (menus) do not draw offscreen, so plain labels stand in.
    var staticControls: Bool {
        get { self[StaticControlsKey.self] }
        set { self[StaticControlsKey.self] = newValue }
    }
}

// MARK: colors

enum Palette {
    static let critical = Color(red: 0.76, green: 0.23, blue: 0.19)
    static let usedBar = Color(red: 0.23, green: 0.23, blue: 0.23)
    static let good = Color(red: 0.18, green: 0.54, blue: 0.34)
    static let on = Color(red: 0.20, green: 0.78, blue: 0.35)
    static let ink3 = Color.secondary.opacity(0.8)
}

// MARK: type and rules

extension Font {
    /// The text size of a list row and of body text in the panel, settings and card.
    static let row = Font.system(size: 12.5)
}

/// The faint line between rows.
struct SoftDivider: View {
    var body: some View { Divider().opacity(0.5) }
}

// MARK: surfaces

struct Surface: ViewModifier {
    let radius: CGFloat
    @Environment(\.surfaceStyle) private var style

    @ViewBuilder
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        if style == .plain {
            content
                .background(shape.fill(Color(white: 0.97, opacity: 0.94)))
                .overlay(shape.strokeBorder(Color.black.opacity(0.12), lineWidth: 0.5))
                .shadow(color: .black.opacity(0.22), radius: 14, y: 8)
        } else {
            system(content, shape: shape)
        }
    }

    @ViewBuilder
    private func system(_ content: Content, shape: RoundedRectangle) -> some View {
        #if compiler(>=6.2)
        if #available(macOS 26, *) {
            content.glassEffect(.regular, in: shape)
        } else {
            material(content, shape: shape)
        }
        #else
        material(content, shape: shape)
        #endif
    }

    private func material(_ content: Content, shape: RoundedRectangle) -> some View {
        content
            .background(shape.fill(.regularMaterial))
            .overlay(shape.strokeBorder(Color.black.opacity(0.18), lineWidth: 0.5))
            .shadow(color: .black.opacity(0.25), radius: 12, y: 6)
    }
}

struct Inset: ViewModifier {
    var radius: CGFloat = 12
    func body(content: Content) -> some View {
        content.background(RoundedRectangle(cornerRadius: radius, style: .continuous).fill(Color.primary.opacity(0.055)))
    }
}

extension View {
    func surface(radius: CGFloat = 22) -> some View { modifier(Surface(radius: radius)) }
    func inset(radius: CGFloat = 12) -> some View { modifier(Inset(radius: radius)) }
}

// MARK: motion

/// Reduce Motion swaps every animation for a plain fade.
func motion(_ reduce: Bool, _ animation: Animation) -> Animation {
    return reduce ? .easeInOut(duration: 0.2) : animation
}

// MARK: the raccoon glyph (menu bar)

struct RaccoonGlyph: Shape {
    func path(in rect: CGRect) -> Path {
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x / 18 * rect.width, y: rect.minY + y / 16 * rect.height)
        }
        var path = Path()
        path.move(to: p(2.2, 6.2))
        path.addLine(to: p(1.6, 1.2))
        path.addLine(to: p(5.6, 3.6))
        path.addQuadCurve(to: p(12.4, 3.6), control: p(9, 2.4))
        path.addLine(to: p(16.4, 1.2))
        path.addLine(to: p(15.8, 6.2))
        path.addQuadCurve(to: p(16.6, 10), control: p(17, 8))
        path.addQuadCurve(to: p(9, 14.6), control: p(15.6, 14.6))
        path.addQuadCurve(to: p(1.4, 10), control: p(2.4, 14.6))
        path.addQuadCurve(to: p(2.2, 6.2), control: p(1, 8))
        path.closeSubpath()
        // The mask, cut out with the even-odd rule.
        path.move(to: p(3, 8.6))
        path.addQuadCurve(to: p(8, 8.4), control: p(5.6, 6.8))
        path.addQuadCurve(to: p(10, 8.4), control: p(9, 9))
        path.addQuadCurve(to: p(15, 8.6), control: p(12.4, 6.8))
        path.addQuadCurve(to: p(12, 10.8), control: p(14, 11))
        path.addQuadCurve(to: p(9, 10), control: p(10.2, 10.6))
        path.addQuadCurve(to: p(6, 10.8), control: p(7.8, 10.6))
        path.addQuadCurve(to: p(3, 8.6), control: p(4, 11))
        path.closeSubpath()
        // The eyes, filled again inside the cut.
        for cx: CGFloat in [6, 12] {
            path.addEllipse(in: CGRect(x: p(cx - 1, 8).x, y: p(0, 8).y, width: 2 / 18 * rect.width, height: 2 / 16 * rect.height))
        }
        return path
    }
}

// MARK: small controls drawn by hand (they also draw into pictures)

struct SwitchView: View {
    let on: Bool
    @Environment(\.accessibilityReduceMotion) private var reduce

    var body: some View {
        Capsule().fill(on ? Palette.on : Color.primary.opacity(0.18))
            .frame(width: 30, height: 18)
            .overlay(alignment: on ? .trailing : .leading) {
                Circle().fill(Color.white).shadow(color: .black.opacity(0.2), radius: 1, y: 1)
                    .frame(width: 14, height: 14).padding(2)
            }
            .animation(motion(reduce, .spring(duration: 0.25)), value: on)
    }
}

struct SliderView: View {
    @Binding var value: Double
    let range: ClosedRange<Double>
    let onCommit: (Double) -> Void
    var label: String

    var body: some View {
        GeometryReader { geo in
            let span = range.upperBound - range.lowerBound
            let x = CGFloat((value - range.lowerBound) / span) * geo.size.width
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.15)).frame(height: 4)
                Capsule().fill(Palette.usedBar).frame(width: max(4, x), height: 4)
                Circle().fill(Color.white).frame(width: 16, height: 16)
                    .shadow(color: .black.opacity(0.3), radius: 1.5, y: 1)
                    .offset(x: min(max(0, x - 8), geo.size.width - 16))
            }
            .frame(height: geo.size.height)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0)
                .onChanged { g in value = pick(g.location.x, geo.size.width) }
                .onEnded { g in
                    value = pick(g.location.x, geo.size.width)
                    onCommit(value)
                })
        }
        .frame(height: 20)
        .accessibilityElement()
        .accessibilityLabel(label)
        .accessibilityValue("\(Int(value))")
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: value = min(range.upperBound, value + 1); onCommit(value)
            case .decrement: value = max(range.lowerBound, value - 1); onCommit(value)
            @unknown default: break
            }
        }
    }

    private func pick(_ x: CGFloat, _ width: CGFloat) -> Double {
        let f = min(max(0, Double(x / max(1, width))), 1)
        return (range.lowerBound + f * (range.upperBound - range.lowerBound)).rounded()
    }
}

struct DiskBarView: View {
    let used: Double
    let critical: Bool
    /// The part a run freed, marked from `freedFrom` (the used part after the run); 0 marks nothing.
    var freedFrom: Double = 0
    var freed: Double = 0
    @Environment(\.accessibilityReduceMotion) private var reduce

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.75))
                Capsule().strokeBorder(Color.black.opacity(0.15), lineWidth: 0.5)
                if freed > 0 {
                    Rectangle().fill(Palette.good.opacity(0.55))
                        .frame(width: max(0, min(1, freed)) * geo.size.width)
                        .offset(x: max(0, min(1, freedFrom)) * geo.size.width)
                }
                Capsule().fill(critical ? Palette.critical : Palette.usedBar)
                    .frame(width: max(0, min(1, used)) * geo.size.width)
            }
            .clipShape(Capsule())
        }
        .frame(height: 8)
        .animation(motion(reduce, .easeOut(duration: 1)), value: used)
        .accessibilityElement()
        .accessibilityLabel("Disk used")
        .accessibilityValue("\(Int((used * 100).rounded())) percent")
    }
}

/// "63.5 GB free · 12.8%": the first part bold.
struct CaptionView: View {
    let text: String
    var body: some View {
        let parts = text.components(separatedBy: " \u{B7} ")
        HStack(spacing: 0) {
            Text(parts[0]).fontWeight(.semibold).foregroundStyle(.primary)
            if parts.count > 1 { Text(" \u{B7} " + parts[1]) }
        }
        .font(.system(size: 11.5)).monospacedDigit().foregroundStyle(.secondary)
    }
}

struct KindRow: View {
    let label: String
    let count: String
    let size: String
    let zero: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(label).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
            Text(count).foregroundStyle(.secondary)
            Text(size).fontWeight(zero ? .medium : .semibold).foregroundStyle(zero ? Palette.ink3 : .primary)
                .frame(width: 64, alignment: .trailing)
        }
        .font(.row).monospacedDigit()
        .padding(.vertical, 6)
    }
}
