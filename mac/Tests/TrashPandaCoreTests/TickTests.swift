import Foundation
import Testing
@testable import TrashPandaCore

@Suite struct TickTests {
    let shown = ISO.parse("2026-12-02T15:42:10Z")!

    @Test func aQuietTickInTheSameMinutePublishesNothing() {
        #expect(!Tick.publishes(shown: shown, at: shown.addingTimeInterval(3), liveChanged: false))
        #expect(!Tick.publishes(shown: shown, at: shown.addingTimeInterval(49), liveChanged: false))
    }

    @Test func aNewMinutePublishes() {
        #expect(Tick.publishes(shown: shown, at: shown.addingTimeInterval(50), liveChanged: false))
    }

    @Test func aChangedLiveFilePublishesAtOnce() {
        #expect(Tick.publishes(shown: shown, at: shown.addingTimeInterval(3), liveChanged: true))
    }

    @Test func anHourOfQuietTicksPublishesOncePerMinute() {
        var current = shown
        var published = 0
        for step in 1...1200 {
            let now = shown.addingTimeInterval(Double(step) * 3)
            if Tick.publishes(shown: current, at: now, liveChanged: false) {
                current = now
                published += 1
            }
        }
        #expect(published == 60)
    }

    @Test func theParserKeepsOneFormatterOfEachKind() {
        #expect(ISO.withFraction === ISO.withFraction)
        #expect(ISO.plain === ISO.plain)
        #expect(ISO.parse("2026-12-02T15:42:00.250Z") != nil)
        #expect(ISO.parse("2026-12-02T15:42:00Z") != nil)
    }
}
