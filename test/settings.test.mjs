/**
 * test/settings.test.mjs — the one settings file, src/settings.mjs.
 * Feature: settings-file.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../scripts/claude-leftovers-cleanup.mjs";
import { DEFAULTS, readSettings, settingsPath } from "../src/settings.mjs";

const write = (value) => {
	const path = join(mkdtempSync(join(tmpdir(), "tp-settings-")), "settings.json");
	writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
	return path;
};

test("every-setting-has-a-default-and-bad-values-are-refused", () => {
	assert.deepEqual(DEFAULTS, {
		preview: true,
		lowMarkPct: 20,
		criticalMarkPct: 10,
		triggers: { lowDisk: { on: true }, schedule: { on: true, everySec: 900 }, sessionStart: { on: true } },
		tickSec: 300,
		onCritical: null,
		onCriticalTimeoutSec: 60,
		repoRoots: [],
		worktreesAnywhere: true,
		ownerCommands: [],
		devCaches: true,
		testDirs: [],
		moduleCacheDirs: [],
		tempPrefixes: [],
		tempMinAgeHours: 6,
		tempUnlisted: true,
		tempUnlistedAgeHours: 720,
		tempBatchSize: 2000,
		tempBatchPauseSec: 30,
		tempMaxBatches: 20,
		tempStopFseventsdMb: 300,
		autoUpdate: false,
		metrics: false,
		notify: true,
	});
	// No file: every default, no problem.
	const none = readSettings(join(tmpdir(), "tp-no-such-dir", "settings.json"));
	assert.deepEqual(none, { settings: DEFAULTS, problems: [] });

	// Good values are taken, the rest stay default.
	const good = readSettings(write({ preview: false, lowMarkPct: 30, triggers: { schedule: { on: false } }, onCritical: ["/bin/echo", "low"] }));
	assert.deepEqual(good.problems, []);
	assert.equal(good.settings.preview, false);
	assert.equal(good.settings.lowMarkPct, 30);
	assert.equal(good.settings.criticalMarkPct, 10);
	assert.equal(good.settings.triggers.schedule.on, false);
	assert.equal(good.settings.triggers.schedule.everySec, 900);
	assert.equal(good.settings.triggers.lowDisk.on, true);
	assert.deepEqual(good.settings.onCritical, ["/bin/echo", "low"]);

	// An unknown key and each bad value is refused by name; the default stays; preview turns on.
	const bad = readSettings(
		write({
			preview: false,
			colour: "red",
			lowMarkPct: 150,
			criticalMarkPct: 25,
			triggers: { lowDisk: { on: "yes" }, schedule: { everySec: 5 }, nightly: {} },
			tickSec: 1.5,
			onCritical: ["relative/script"],
			onCriticalTimeoutSec: 0,
		}),
	);
	for (const name of ["colour", "lowMarkPct", "criticalMarkPct", "triggers.lowDisk.on", "triggers.schedule.everySec", "triggers.nightly", "tickSec", "onCritical", "onCriticalTimeoutSec"]) {
		assert.ok(
			bad.problems.some((p) => p.includes(name)),
			`no problem names ${name}: ${bad.problems.join(" | ")}`,
		);
	}
	assert.equal(bad.settings.preview, true, "a problem must turn preview on");
	assert.equal(bad.settings.lowMarkPct, 20);
	assert.equal(bad.settings.criticalMarkPct, 10);
	assert.equal(bad.settings.triggers.lowDisk.on, true);
	assert.equal(bad.settings.tickSec, 300);
	assert.equal(bad.settings.onCritical, null);

	// The critical mark is always under the low mark.
	const crossed = readSettings(write({ lowMarkPct: 15, criticalMarkPct: 15 }));
	assert.ok(crossed.problems.some((p) => p.includes("criticalMarkPct")), crossed.problems.join(" | "));
	assert.equal(crossed.settings.criticalMarkPct, 10);

	// A file that is not JSON, or not an object, means every default and preview.
	for (const text of ["{not json", "[1,2]", "null"]) {
		const r = readSettings(write(text));
		assert.equal(r.problems.length, 1, text);
		assert.equal(r.settings.preview, true);
		assert.equal(r.settings.lowMarkPct, 20);
	}
	assert.ok(readSettings(write({ triggers: [] })).problems.some((p) => p.includes("triggers")));
	assert.ok(readSettings(write({ onCritical: [] })).problems.some((p) => p.includes("onCritical")));
	assert.equal(settingsPath("/x"), join("/x", "settings.json"));
});

test("object-prototype-names-are-unknown-keys: constructor, toString and __proto__ are refused by name, never thrown", () => {
	const res = readSettings(write('{"constructor": 1, "toString": {}, "__proto__": {"preview": false}, "triggers": {"constructor": {}}}'));
	for (const name of ["constructor", "toString", "__proto__", "triggers.constructor"]) assert.ok(res.problems.includes(`${name}: unknown key`), res.problems.join(" | "));
	assert.equal(res.settings.preview, true);
	assert.equal({}.preview, undefined, "nothing reaches Object.prototype");
});

test("config-sets-each-panel-setting-and-the-cli-reads-it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tp-config-"));
	writeFileSync(settingsPath(dir), JSON.stringify({ lowMarkPct: 30, repoRoots: ["/r"] }));
	const go = async (...rest) => {
		const out = [];
		const code = await main(["config", ...rest], { dir, notice: () => {}, log: (l) => out.push(l), err: (l) => out.push(`err ${l}`) });
		return { code, text: out.join("\n") };
	};
	// Each setting of the app's panel, set by the command and read back by the engine.
	const panel = [
		["preview", "off", false, "settings.preview"],
		["triggers.lowDisk.on", "off", false, "settings.triggers.lowDisk.on"],
		["triggers.schedule.on", "false", false, "settings.triggers.schedule.on"],
		["triggers.schedule.everySec", "1800", 1800, "settings.triggers.schedule.everySec"],
		["triggers.sessionStart.on", "off", false, "settings.triggers.sessionStart.on"],
		["lowMarkPct", "25", 25, "settings.lowMarkPct"],
		["criticalMarkPct", "12.5", 12.5, "settings.criticalMarkPct"],
		["autoUpdate", "on", true, "settings.autoUpdate"],
	];
	for (const [key, text, value] of panel) {
		const r = await go(key, text);
		assert.equal(r.code, 0, `${key}: ${r.text}`);
		assert.equal(r.text, `${key} ${JSON.stringify(value)}`);
		assert.equal((await go(key)).text, `${key} ${JSON.stringify(value)}`);
	}
	const { settings, problems } = readSettings(settingsPath(dir));
	assert.deepEqual(problems, []);
	for (const [key, , value] of panel) assert.equal(key.split(".").reduce((o, k) => o[k], settings), value, key);
	assert.deepEqual(settings.repoRoots, ["/r"], "the rest is kept");
	assert.equal(settings.triggers.schedule.everySec, 1800);

	// A bad value, a crossed mark, a list or an unknown key is refused and the file stays.
	const before = readFileSync(settingsPath(dir), "utf8");
	for (const argv of [["preview", "maybe"], ["lowMarkPct", "150"], ["lowMarkPct", "10"], ["criticalMarkPct", "25"], ["triggers.schedule.everySec", "5"], ["lowMarkPct", "2e1"], ["repoRoots", "/x"], ["onCritical"], ["colour", "on"], ["triggers"], ["preview", "on", "off"]]) {
		const r = await go(...argv);
		assert.equal(r.code, 1, argv.join(" "));
		assert.match(r.text, /^err /, argv.join(" "));
	}
	assert.equal(readFileSync(settingsPath(dir), "utf8"), before);
	assert.match((await go("lowMarkPct", "10")).text, /criticalMarkPct/);
	// A file it cannot read whole is left alone.
	writeFileSync(settingsPath(dir), "{broken");
	assert.equal((await go("preview", "on")).code, 1);
	assert.equal(readFileSync(settingsPath(dir), "utf8"), "{broken");
});

test("a retired key is ignored, and an owner command must start with a full path", () => {
	const old = readSettings(write({ preview: false, spotlightCheck: true }));
	assert.deepEqual(old.problems, []);
	assert.equal(old.settings.preview, false);
	assert.deepEqual(readSettings(write({ ownerCommands: [["/usr/local/bin/owner", "--check"]] })).problems, []);
	assert.equal(readSettings(write({ ownerCommands: [["owner"]] })).settings.preview, true);
});
