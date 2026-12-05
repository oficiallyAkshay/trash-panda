import AppKit
import SwiftUI
import TrashPandaCore

/// The raccoon frames, injected into the views. Nothing here is bundled in the package: the app loads them from
/// its bundle's `art` folder (or `--art <dir>`), `tp-pictures` from the folder it is given. NSImage decodes WebP.
public struct Art {
    public var poses: [Pose: NSImage]
    public var items: [NSImage]

    public init(poses: [Pose: NSImage] = [:], items: [NSImage] = []) {
        self.poses = poses
        self.items = items
    }

    /// Reads `hide`, `peek`, `munch`, `happy`, `look`, `worry` and `item-0` to `item-5` (`.webp`) from `dir`.
    /// A frame that is missing is left out, and its place draws nothing.
    public static func load(from dir: URL) -> Art {
        var poses: [Pose: NSImage] = [:]
        for pose in Pose.allCases {
            if let image = NSImage(contentsOf: dir.appendingPathComponent("\(pose.rawValue).webp")) { poses[pose] = image }
        }
        var items: [NSImage] = []
        for i in 0..<6 {
            if let image = NSImage(contentsOf: dir.appendingPathComponent("item-\(i).webp")) { items.append(image) }
        }
        return Art(poses: poses, items: items)
    }

    public func image(_ pose: Pose) -> Image? {
        return poses[pose].map { Image(nsImage: $0) }
    }

    public func item(_ index: Int) -> Image? {
        guard !items.isEmpty else { return nil }
        return Image(nsImage: items[index % items.count])
    }
}

/// One raccoon frame; every frame is stacked and faded so a change of pose is a cross-fade.
struct RaccoonStage: View {
    let art: Art
    let pose: Pose

    var body: some View {
        ZStack {
            ForEach(Pose.allCases, id: \.self) { p in
                if let image = art.image(p) {
                    image.resizable().scaledToFit().opacity(p == pose ? 1 : 0)
                }
            }
        }
        .animation(.easeInOut(duration: 0.18), value: pose)
        .accessibilityHidden(true)
    }
}
