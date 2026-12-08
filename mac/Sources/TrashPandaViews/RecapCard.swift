import SwiftUI
import TrashPandaCore

/// The hand-run card: the raccoon hides, peeks, munches one item per item cleared while the figure counts up,
/// then takes its end pose. With `animate` false it shows the end state at once (pictures, Reduce Motion).
public struct RecapCard: View {
    let recap: Recap
    let art: Art
    let animate: Bool

    @Environment(\.accessibilityReduceMotion) private var reduce
    @State private var pose: Pose
    @State private var shown: Int64
    @State private var used: Double
    @State private var item: Int?
    @State private var itemLanded = false
    @State private var squash = false

    public init(recap: Recap, art: Art, animate: Bool = true) {
        self.recap = recap
        self.art = art
        self.animate = animate
        _pose = State(initialValue: animate ? .hide : recap.endPose)
        _shown = State(initialValue: animate ? 0 : recap.freedBytes)
        let after = recap.disk?.usedFraction ?? 0
        _used = State(initialValue: animate ? after + (recap.disk?.freedFraction ?? 0) : after)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 12) {
                stage
                VStack(alignment: .leading, spacing: 8) {
                    figure
                    if let bar = recap.disk {
                        VStack(alignment: .leading, spacing: 5) {
                            DiskBarView(used: used, critical: bar.critical, freedFrom: bar.usedFraction, freed: bar.freedFraction)
                            CaptionView(text: bar.caption)
                        }
                    }
                }
            }
            if !recap.lines.isEmpty || recap.note != nil {
                VStack(spacing: 0) {
                    ForEach(Array(recap.lines.enumerated()), id: \.element.id) { index, line in
                        if index > 0 { Divider().opacity(0.5) }
                        KindRow(label: line.label, count: "\(line.items)", size: line.sizeText, zero: line.bytes == 0)
                    }
                    if let note = recap.note {
                        if !recap.lines.isEmpty { Divider().opacity(0.5) }
                        Text(note).font(.system(size: 12.5)).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 6)
                    }
                }
                .padding(.horizontal, 10).padding(.vertical, 4)
                .inset()
            }
        }
        .padding(14)
        .frame(width: 372)
        .surface()
        .task { await play() }
    }

    private var stage: some View {
        ZStack {
            RaccoonStage(art: art, pose: pose)
                .scaleEffect(squash ? CGSize(width: 1.05, height: 0.95) : CGSize(width: 1, height: 1), anchor: UnitPoint(x: 0.5, y: 0.9))
            if let index = item, let image = art.item(index) {
                image.resizable().scaledToFit().frame(width: 34, height: 34)
                    .scaleEffect(itemLanded ? 0.2 : 0.9)
                    .opacity(itemLanded ? 0 : 1)
                    .rotationEffect(.degrees(itemLanded ? 0 : -14))
                    .offset(x: itemLanded ? 0 : -150, y: itemLanded ? -8 : 120)
                    .accessibilityHidden(true)
            }
        }
        .frame(width: 128, height: 108)
    }

    @ViewBuilder
    private var figure: some View {
        if recap.freedBytes == 0 && recap.lines.isEmpty {
            Text(recap.headline).font(.system(size: 20, weight: .bold))
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(String(format: "%.1f", Format.gbValue(shown)))
                    .font(.system(size: 34, weight: .bold)).monospacedDigit().tracking(-0.7)
                    .contentTransition(.numericText(value: Double(shown)))
                Text("GB").font(.system(size: 15, weight: .semibold)).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(recap.headline)
        }
    }

    private func sleep(_ seconds: Double) async {
        try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
    }

    private func finish() {
        withAnimation(.easeInOut(duration: 0.25)) {
            pose = recap.endPose
            shown = recap.freedBytes
            used = recap.disk?.usedFraction ?? used
        }
    }

    private func play() async {
        guard animate else { return }
        if reduce {
            await sleep(0.3)
            finish()
            return
        }
        await sleep(0.3)
        pose = .peek
        await bump()
        let drops = recap.drops
        for i in 0..<drops {
            await sleep(0.45)
            item = i
            itemLanded = false
            withAnimation(.easeIn(duration: 0.62)) { itemLanded = true }
            await sleep(0.64)
            pose = .munch
            await bump()
            withAnimation(.easeOut(duration: 0.24)) { shown = recap.freedBytes / Int64(drops) * Int64(i + 1) }
            await sleep(0.2)
            pose = .peek
        }
        item = nil
        if drops == 0 { await sleep(0.8) } else { await sleep(0.2) }
        withAnimation(.easeOut(duration: 1)) {
            shown = recap.freedBytes
            used = recap.disk?.usedFraction ?? used
        }
        await sleep(0.5)
        pose = recap.endPose
        await bump()
    }

    private func bump() async {
        withAnimation(.easeOut(duration: 0.11)) { squash = true }
        await sleep(0.11)
        withAnimation(.easeOut(duration: 0.11)) { squash = false }
    }
}
