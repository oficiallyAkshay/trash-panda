import Foundation
import Testing
@testable import TrashPandaCore

@Suite struct FormatTests {
    @Test func sizeTextIsDecimalWithOneDecimal() {
        #expect(Format.gb(28_300_000_000) == "28.3 GB")
        #expect(Format.gb(600_000_000) == "0.6 GB")
        #expect(Format.gb(56_700_000_000) == "56.7 GB")
    }

    @Test func nothingIsZeroGB() {
        #expect(Format.gb(0) == "0 GB")
    }

    @Test func diskTotalHasNoDecimal() {
        #expect(Format.totalGB(494_384_795_648) == "494 GB")
        #expect(Format.totalGB(494_000_000_000) == "494 GB")
    }

    @Test func gainedHasAPlus() {
        #expect(Format.gained(600_000_000) == "+0.6 GB")
    }

    @Test func clockUsesTheZone() {
        let utc = TimeZone(identifier: "UTC")!
        let la = TimeZone(identifier: "America/Los_Angeles")!
        let date = ISO.parse("2026-12-02T15:42:00Z")!
        #expect(Format.clock(date, utc) == "3:42 PM")
        #expect(Format.clock(date, la) == "7:42 AM")
    }
}
