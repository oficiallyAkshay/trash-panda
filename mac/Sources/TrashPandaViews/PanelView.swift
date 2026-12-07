import SwiftUI
import TrashPandaCore

/// The panel under the icon: free space, the day's graph, the run list, Clean now, the update line.
public struct PanelView: View {
    let summary: PanelSummary
    let rows: [RunRow]
    let graph: Graph
    let zone: TimeZone
    let onCleanNow: () -> Void
    let onUpdate: () -> Void

    public init(summary: PanelSummary, rows: [RunRow], graph: Graph, zone: TimeZone = .current,
                onCleanNow: @escaping () -> Void = {}, onUpdate: @escaping () -> Void = {}) {
        self.summary = summary
        self.rows = rows
        self.graph = graph
        self.zone = zone
        self.onCleanNow = onCleanNow
        self.onUpdate = onUpdate
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            head
            if summary.freeText != nil {
                DiskBarView(used: summary.usedFraction, critical: summary.level == .critical)
            }
            if !summary.setUp { message(PanelSummary.notSetUpText) }
            if let stopped = summary.stoppedText { message(stopped) }
            if !graph.isEmpty { chart }
            if !rows.isEmpty { runList }
            Button(action: onCleanNow) {
                Text(summary.running ? "Cleaning\u{2026}" : "Clean now")
                    .font(.system(size: 13, weight: .semibold)).foregroundStyle(.white)
                    .frame(maxWidth: .infinity, minHeight: 32)
                    .background(Capsule().fill(Color(white: 0.08, opacity: 0.82)))
            }
            .buttonStyle(.plain)
            .disabled(!summary.setUp || summary.running)
            .opacity(summary.setUp && !summary.running ? 1 : 0.5)
            foot
        }
        .padding(14)
        .frame(width: 380)
        .surface()
    }

    private func message(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 12.5)).foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10).inset()
    }

    private var head: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 2) {
                if let free = summary.freeText {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(free).font(.system(size: 26, weight: .bold)).monospacedDigit().tracking(-0.5)
                        if let of = summary.ofText { Text(of).font(.system(size: 13)).foregroundStyle(.secondary) }
                    }
                }
                Text(summary.clearedText).font(.system(size: 12)).foregroundStyle(.secondary).monospacedDigit()
            }
            Spacer(minLength: 8)
            switch summary.level {
            case .normal: EmptyView()
            case .low: pill("Low", critical: false)
            case .critical: pill("Critical", critical: true)
            }
        }
    }

    private func pill(_ text: String, critical: Bool) -> some View {
        Text(text).font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(critical ? Color.white : Color.primary)
            .padding(.horizontal, 8).padding(.vertical, 2)
            .background(Capsule().fill(critical ? Color.black : Color.primary.opacity(0.08)))
    }

    private var chart: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("FREE SPACE").font(.system(size: 11)).tracking(0.5)
                Spacer()
                Text("Today").font(.system(size: 11)).foregroundStyle(.primary)
                    .padding(.horizontal, 7).padding(.vertical, 1)
                    .background(Capsule().fill(Color.primary.opacity(0.08)))
            }
            .foregroundStyle(.secondary)
            FreeSpaceChart(graph: graph, zone: zone, critical: summary.level == .critical)
                .frame(height: 96)
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .inset()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Free space today")
    }

    private var runList: some View {
        VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                if index > 0 { Divider().opacity(0.5) }
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(row.title).lineLimit(1).foregroundStyle(row.isNext ? .secondary : .primary)
                        Text(row.subtext).font(.system(size: 11.5)).foregroundStyle(.secondary).monospacedDigit()
                    }
                    Spacer(minLength: 8)
                    Text(row.figure).monospacedDigit()
                        .font(.system(size: row.hasGain ? 12.5 : 12, weight: row.hasGain ? .semibold : .regular))
                        .foregroundStyle(row.hasGain ? .primary : Palette.ink3)
                }
                .font(.system(size: 12.5))
                .padding(.vertical, 6)
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 2)
        .inset()
    }

    private var foot: some View {
        HStack(spacing: 8) {
            Text(summary.updateText)
            if summary.updateReady && summary.setUp {
                Button(action: onUpdate) {
                    Text("Update now").font(.system(size: 12, weight: .semibold)).foregroundStyle(.primary)
                        .padding(.horizontal, 10).padding(.vertical, 3)
                        .background(Capsule().fill(Color.primary.opacity(0.08)))
                }
                .buttonStyle(.plain)
            }
            Spacer()
            if let v = summary.versionText { Text(v).foregroundStyle(Palette.ink3) }
        }
        .font(.system(size: 12)).foregroundStyle(.secondary)
    }
}

/// Today's free space as a line, the low and critical marks dashed, a ring where a run gave space back.
struct FreeSpaceChart: View {
    let graph: Graph
    let zone: TimeZone
    let critical: Bool

    var body: some View {
        Canvas { ctx, size in
            let pl: CGFloat = 4, pr: CGFloat = 40, pt: CGFloat = 6, pb: CGFloat = 16
            let w = size.width - pl - pr, h = size.height - pt - pb
            let span = max(1, graph.end.timeIntervalSince(graph.start))
            let maxBytes = Double(max(graph.points.map(\.freeBytes).max() ?? 1, graph.lowBytes)) * 1.15
            func x(_ d: Date) -> CGFloat { pl + CGFloat(d.timeIntervalSince(graph.start) / span) * w }
            func y(_ b: Int64) -> CGFloat { pt + CGFloat(1 - Double(b) / maxBytes) * h }
            let tone = critical ? Palette.critical : Palette.usedBar

            func mark(_ bytes: Int64, _ name: String, _ color: Color) {
                var line = Path()
                line.move(to: CGPoint(x: pl, y: y(bytes)))
                line.addLine(to: CGPoint(x: pl + w, y: y(bytes)))
                ctx.stroke(line, with: .color(color.opacity(0.5)), style: StrokeStyle(lineWidth: 1, dash: [2, 3]))
                ctx.draw(Text(name).font(.system(size: 9.5)).foregroundColor(color),
                         at: CGPoint(x: pl + w + 4, y: y(bytes)), anchor: .leading)
            }
            mark(graph.lowBytes, "low", Color(white: 0.35))
            mark(graph.criticalBytes, "critical", Palette.critical)

            if let first = graph.points.first, let last = graph.points.last {
                var area = Path()
                area.move(to: CGPoint(x: x(first.at), y: y(0)))
                for p in graph.points { area.addLine(to: CGPoint(x: x(p.at), y: y(p.freeBytes))) }
                area.addLine(to: CGPoint(x: x(last.at), y: y(0)))
                area.closeSubpath()
                ctx.fill(area, with: .color(tone.opacity(0.10)))
                var line = Path()
                for (i, p) in graph.points.enumerated() {
                    let pt = CGPoint(x: x(p.at), y: y(p.freeBytes))
                    if i == 0 { line.move(to: pt) } else { line.addLine(to: pt) }
                }
                ctx.stroke(line, with: .color(tone), style: StrokeStyle(lineWidth: 1.8, lineJoin: .round))
            }
            for r in graph.reclaims {
                let c = CGPoint(x: x(r.at), y: y(r.freeBytes))
                let ring = Path(ellipseIn: CGRect(x: c.x - 3.2, y: c.y - 3.2, width: 6.4, height: 6.4))
                ctx.fill(ring, with: .color(.white))
                ctx.stroke(ring, with: .color(tone), lineWidth: 1.6)
                ctx.draw(Text(Format.gained(r.gainedBytes)).font(.system(size: 9.5, weight: .semibold)).foregroundColor(.primary),
                         at: CGPoint(x: c.x + 5, y: c.y - 8), anchor: .leading)
            }
            let axis = Color(white: 0.5)
            ctx.draw(Text(Format.hour(graph.start, zone)).font(.system(size: 9.5)).foregroundColor(axis),
                     at: CGPoint(x: pl, y: size.height - 3), anchor: .bottomLeading)
            ctx.draw(Text(Format.hour(graph.end, zone)).font(.system(size: 9.5)).foregroundColor(axis),
                     at: CGPoint(x: pl + w, y: size.height - 3), anchor: .bottomTrailing)
        }
        .accessibilityHidden(true)
    }
}
