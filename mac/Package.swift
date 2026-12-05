// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "TrashPanda",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "TrashPandaCore", targets: ["TrashPandaCore"]),
        .library(name: "TrashPandaViews", targets: ["TrashPandaViews"]),
        .executable(name: "TrashPanda", targets: ["TrashPanda"]),
        .executable(name: "tp-pictures", targets: ["tp-pictures"]),
    ],
    targets: [
        // Logic only: Foundation, no AppKit, no SwiftUI.
        .target(name: "TrashPandaCore"),
        // SwiftUI pieces. Pictures are injected, nothing is loaded here.
        .target(name: "TrashPandaViews", dependencies: ["TrashPandaCore"]),
        // The menu bar app: draws and wires.
        .executableTarget(name: "TrashPanda", dependencies: ["TrashPandaCore", "TrashPandaViews"]),
        // Renders the four pictures for the README and the site.
        .executableTarget(name: "tp-pictures", dependencies: ["TrashPandaCore", "TrashPandaViews"]),
        // Fixtures sit in Tests/Fixtures and are found from the test file's own path.
        .testTarget(name: "TrashPandaCoreTests", dependencies: ["TrashPandaCore"]),
    ]
)
