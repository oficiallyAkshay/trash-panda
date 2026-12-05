import SwiftUI
import TrashPandaCore

/// The black island that grows out of the notch after an automatic run: the raccoon, what was cleared, the figure.
/// `notchWidth` and `notchHeight` are the notch's own size; the island grows from it to `width` by `height`.
public struct IslandView: View {
    public static let width: CGFloat = 380
    public static let height: CGFloat = 52

    let text: IslandText
    let art: Art
    let notchWidth: CGFloat
    let notchHeight: CGFloat
    let animate: Bool

    @Environment(\.accessibilityReduceMotion) private var reduce
    @State private var open: Bool
    @State private var pose: Pose

    public init(text: IslandText, art: Art, notchWidth: CGFloat = 190, notchHeight: CGFloat = 30, animate: Bool = true) {
        self.text = text
        self.art = art
        self.notchWidth = notchWidth
        self.notchHeight = notchHeight
        self.animate = animate
        _open = State(initialValue: !animate)
        _pose = State(initialValue: animate ? .munch : .happy)
    }

    public var body: some View {
        UnevenRoundedRectangle(bottomLeadingRadius: open ? 24 : 14, bottomTrailingRadius: open ? 24 : 14)
            .fill(Color.black)
            .frame(width: open ? Self.width : notchWidth, height: open ? Self.height : notchHeight)
            .overlay(alignment: .top) {
                HStack(spacing: 10) {
                    RaccoonStage(art: art, pose: pose).frame(width: 42, height: 36)
                    if let what = text.what {
                        Text(what).font(.system(size: 12)).foregroundStyle(Color(white: 0.74)).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    Text(text.figure).font(.system(size: 15, weight: .bold)).monospacedDigit().foregroundStyle(.white)
                }
                .padding(.horizontal, 14)
                .frame(width: Self.width, height: Self.height)
                .opacity(open ? 1 : 0)
            }
            .frame(width: Self.width, height: Self.height, alignment: .top)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([text.figure, text.what].compactMap { $0 }.joined(separator: ", "))
        .task { await play() }
    }

    private func play() async {
        guard animate else { return }
        withAnimation(motion(reduce, .spring(response: 0.42, dampingFraction: 0.62))) { open = true }
        try? await Task.sleep(nanoseconds: 1_300_000_000)
        pose = .happy
        try? await Task.sleep(nanoseconds: 1_900_000_000)
        withAnimation(motion(reduce, .easeOut(duration: 0.36))) { open = false }
    }
}

/// The pill under the icon, for a Mac with no notch.
public struct PillView: View {
    let text: IslandText
    let art: Art
    let animate: Bool
    @Environment(\.accessibilityReduceMotion) private var reduce
    @State private var shown: Bool

    public init(text: IslandText, art: Art, animate: Bool = true) {
        self.text = text
        self.art = art
        self.animate = animate
        _shown = State(initialValue: !animate)
    }

    public var body: some View {
        HStack(spacing: 8) {
            RaccoonStage(art: art, pose: .happy).frame(width: 34, height: 30)
            Text([text.figure, text.what].compactMap { $0 }.joined(separator: " \u{B7} "))
                .font(.system(size: 13, weight: .semibold)).monospacedDigit().lineLimit(1)
        }
        .padding(.leading, 6).padding(.trailing, 14).padding(.vertical, 5)
        .surface(radius: 22)
        .padding(18)
        .opacity(shown ? 1 : 0)
        .offset(y: shown ? 0 : (reduce ? 0 : -8))
        .scaleEffect(shown || reduce ? 1 : 0.9)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([text.figure, text.what].compactMap { $0 }.joined(separator: ", "))
        .task {
            guard animate else { return }
            withAnimation(motion(reduce, .spring(response: 0.36, dampingFraction: 0.65))) { shown = true }
            try? await Task.sleep(nanoseconds: 3_200_000_000)
            withAnimation(motion(reduce, .easeOut(duration: 0.26))) { shown = false }
        }
    }
}
