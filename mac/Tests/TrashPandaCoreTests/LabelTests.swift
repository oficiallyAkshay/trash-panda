import Foundation
import Testing
@testable import TrashPandaCore

/// Every label the app shows is in sentence case: the one step, `Format.label`, leaves it as it is.
@Suite struct LabelTests {
    @Test func theStepCapitalizesAndLowers() {
        #expect(Format.label("nothing to clear") == "Nothing to clear")
        #expect(Format.label("FREE SPACE") == "Free space")
        #expect(Format.label("APP") == "App")
        for kept in ["46 items", "+4.1 GB", "3 PM", "GB", "iOS build", "Run trash-panda setup in a terminal."] {
            #expect(Format.label(kept) == kept)
        }
    }

    @Test func labelsFromTheCoreAreInSentenceCase() {
        let byWho = ["hand", "lowDisk", "schedule", "some-tool", "sessionStart"].map { Run(by: $0) }
        var labels = byWho.map { Runs.title($0) }
        labels.append(Runs.title(Run(by: "sessionStart", session: "notes importer")))
        for run in [Run(by: "hand"), Run(by: "hand", removed: 1), Run(by: "hand", removed: 4),
                    Run(by: "schedule", preview: true, removed: 46), Run(by: "schedule", preview: true)] {
            labels.append(Runs.figure(run).text)
        }
        for row in Runs.rows(live: Fx.live, history: Fx.history, now: Fx.now, zone: Fx.utc) {
            labels += [row.title, row.subtext, row.figure]
        }
        let late = Fx.now.addingTimeInterval(901)
        for (update, now) in [(UpdateInfo(current: "0.4.2", latest: "0.4.2"), Fx.now), (UpdateInfo(current: "0.4.2", latest: "0.5.0"), late)] {
            let s = PanelSummary.make(live: Fx.live, history: Fx.history, update: update, now: now, zone: Fx.utc)
            labels += [s.freeText, s.ofText, s.clearedText, s.updateText, s.versionText, s.stoppedText].compactMap { $0 }
        }
        labels.append(PanelSummary.notSetUpText)
        labels += [MenuBarState.low(percent: 11), .running(freed: "+4.1 GB"), .updateReady, .stopped].compactMap(\.text)
        labels += Kind.allCases.map(\.label)
        for run in Fx.history {
            let recap = Recap.make(run: run, live: Fx.live)
            labels += [recap.headline, recap.note, recap.disk?.caption, IslandText.make(run: run)?.what].compactMap { $0 }
        }
        labels += SettingsModel.intervals.map(\.label)
        for label in labels {
            #expect(Format.label(label) == label, "not in sentence case: \(label)")
        }
    }

    /// The words typed into the views. Art.swift holds picture file names only.
    @Test func labelsTypedIntoTheViewsAreInSentenceCase() throws {
        let views = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources/TrashPandaViews")
        let files = try FileManager.default.contentsOfDirectory(atPath: views.path)
            .filter { $0.hasSuffix(".swift") && $0 != "Art.swift" }
        var found = 0
        for file in files {
            let source = try String(contentsOf: views.appendingPathComponent(file), encoding: .utf8)
            for line in source.components(separatedBy: "\n") where !line.trimmingCharacters(in: .whitespaces).hasPrefix("//") {
                // A change of case in a view would get past the words as typed.
                for change in ["uppercased()", "lowercased()", "textCase("] where line.contains(change) {
                    Issue.record("\(file) changes the case of a label: \(line)")
                }
                for literal in Self.literals(line) {
                    found += 1
                    #expect(Format.label(literal) == literal, "\(file): not in sentence case: \(literal)")
                }
            }
        }
        #expect(found > 20)
    }

    /// The string literals of one line, with each interpolation, escape and format mark replaced by a digit.
    private static func literals(_ line: String) -> [String] {
        let flat = line
            .replacingOccurrences(of: #"\\\((?:[^()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*\)"#, with: "0", options: .regularExpression)
            .replacingOccurrences(of: #"\\u\{[0-9A-Fa-f]+\}"#, with: "0", options: .regularExpression)
            .replacingOccurrences(of: #"%[0-9.]*[a-z@]"#, with: "0", options: .regularExpression)
        let quoted = try! NSRegularExpression(pattern: #""([^"]*)""#)
        return quoted.matches(in: flat, range: NSRange(flat.startIndex..., in: flat)).compactMap {
            Range($0.range(at: 1), in: flat).map { String(flat[$0]) }
        }
    }
}
