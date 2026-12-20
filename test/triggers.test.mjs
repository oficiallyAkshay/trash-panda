/**
 * test/triggers.test.mjs — when a cleanup starts, the one lock, the in-charge
 * signal, the critical script and live.json: src/triggers.mjs and the thin
 * command line in scripts/claude-leftovers-cleanup.mjs.
 * Features: triggers, run-command, one-lock, in-charge-signal, live-file, critical-script.
 *
 * Hermetic: every case works in its own temp folder with the disk, the clock,
 * the sleep and the cleanup itself injected. The real-process cases use the
 * small scripts in test/fixtures/ and never scan a real disk.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as L from "../src/claude-leftovers.mjs";
import { DEFAULTS } from "../src/settings.mjs";

// Loaded inside each case, so one missing export fails one case, not the file.
const T = () => import("../src/triggers.mjs");
const CLI = () => import("../scripts/claude-leftovers-cleanup.mjs");

const GB = 1e9;
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), "tp-trig-"));
const newDir = () => {
	const dir = join(tmp(), ".trash-panda");
	mkdirSync(dir);
	return dir;
};
const writeJson = (dir, name, value) => writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
const readJson = (dir, name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
const disk = (freePct, totalBytes = 1000 * GB) => ({ freeBytes: (totalBytes * freePct) / 100, totalBytes, freePct });
const settingsWith = (change) => {
	const s = structuredClone(DEFAULTS);
	change?.(s);
	return s;
};
const rule = (removed = []) => ({ removed, kept: [], errors: 0, bytes: 0, skipped: null });
const fakeResult = (over = {}) => ({ at: "2026-12-01T12:00:00.000Z", apply: false, ...Object.fromEntries(L.CLEANUP_RULES.map(({ key }) => [key, rule()])), duBytes: 0, dfDeltaBytes: null, freeBytesAfter: null, largest: [], ...over });
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (fn()) return true;
		await sleepMs(50);
	}
	return fn();
}
const freshSignal = (over = {}) => ({ format: 1, tool: "sage", pid: process.pid, at: new Date().toISOString(), ttlSec: 600, ...over });

/** One runOnce with a fake cleanup; returns what it saw. */
async function runWith(dir, { pct = 50, by = "hand", only = null, limit, result = fakeResult(), criticalImpl, now = () => NOW } = {}) {
	const reports = [];
	const calls = [];
	const T_ = await T();
	await T_.runOnce({
		dir,
		by,
		only,
		limit,
		report: (w) => reports.push(w),
		runImpl: async (a) => {
			calls.push(a);
			return result;
		},
		now,
		diskImpl: () => disk(pct),
		criticalImpl,
	});
	return { reports, calls };
}

test("triggers-work-together-and-each-can-be-off", async () => {
	const { decideStart, tick, sessionStart } = await T();
	const state = { lastFullStartAt: new Date(NOW - 60_000).toISOString() };
	const dueState = { lastFullStartAt: new Date(NOW - 7200_000).toISOString() };
	const base = { inCharge: null, now: NOW };
	// Low disk wins over the schedule when both want to start.
	assert.equal(decideStart({ ...base, settings: settingsWith(), state: dueState, disk: disk(15) }), "lowDisk");
	// Each one starts on its own.
	assert.equal(decideStart({ ...base, settings: settingsWith(), state, disk: disk(15) }), "lowDisk");
	assert.equal(decideStart({ ...base, settings: settingsWith(), state: dueState, disk: disk(50) }), "schedule");
	assert.equal(decideStart({ ...base, settings: settingsWith(), state: {}, disk: disk(50) }), "schedule");
	// Each one can be off, alone and together.
	const noLow = settingsWith((s) => (s.triggers.lowDisk.on = false));
	const noSched = settingsWith((s) => (s.triggers.schedule.on = false));
	assert.equal(decideStart({ ...base, settings: noLow, state: dueState, disk: disk(15) }), "schedule");
	assert.equal(decideStart({ ...base, settings: noSched, state: dueState, disk: disk(15) }), "lowDisk");
	assert.equal(decideStart({ ...base, settings: noSched, state: dueState, disk: disk(50) }), null);
	assert.equal(decideStart({ ...base, settings: noLow, state, disk: disk(15) }), null);
	noSched.triggers.lowDisk.on = false;
	assert.equal(decideStart({ ...base, settings: noSched, state: dueState, disk: disk(5) }), null);
	// Neither low nor due: nothing. Unreadable disk is not low.
	assert.equal(decideStart({ ...base, settings: settingsWith(), state, disk: disk(50) }), null);
	assert.equal(decideStart({ ...base, settings: settingsWith(), state, disk: { freeBytes: null, totalBytes: null, freePct: null } }), null);
	// A tool in charge stops every automatic start.
	assert.equal(decideStart({ settings: settingsWith(), state: dueState, disk: disk(5), inCharge: "sage", now: NOW }), null);

	// tick starts at most one cleanup, by the decision.
	const dir = newDir();
	writeJson(dir, "state.json", dueState);
	const starts = [];
	const startImpl = async (o) => {
		starts.push(o.by);
		return 0;
	};
	const r = await tick({ dir, now: () => NOW, diskImpl: () => disk(5), startImpl });
	assert.deepEqual([r, starts], [{ by: "lowDisk", code: 0 }, ["lowDisk"]]);
	writeJson(dir, "settings.json", { triggers: { lowDisk: { on: false }, schedule: { on: false } } });
	assert.deepEqual(await tick({ dir, now: () => NOW, diskImpl: () => disk(5), startImpl }), { by: null, code: null });
	assert.equal(starts.length, 1);

	// The session-start switch.
	const spawned = [];
	const spawnImpl = (...a) => {
		spawned.push(a);
		return { unref: () => spawned.push("unref") };
	};
	writeJson(dir, "settings.json", { triggers: { sessionStart: { on: false } } });
	sessionStart({ dir, spawnImpl, log: () => {}, scriptPath: "/s.mjs" });
	assert.equal(spawned.length, 0);
	writeJson(dir, "settings.json", {});
	sessionStart({ dir, spawnImpl, log: () => {}, scriptPath: "/s.mjs" });
	assert.deepEqual(spawned[0].slice(0, 2), [process.execPath, ["/s.mjs", "run", "--by", "sessionStart"]]);
	assert.deepEqual(spawned[0][2], { detached: true, windowsHide: true, stdio: "ignore" });
	assert.equal(spawned[1], "unref");
});

test("low-disk-starts-on-every-tick-under-the-mark", async () => {
	const { decideStart, housekeeping } = await T();
	const s = settingsWith();
	// A run that ends still low, having freed nothing, leaves no wait behind.
	const dir = newDir();
	for (const pct of [15, 15, 12.4]) {
		await runWith(dir, { pct });
		const state = readJson(dir, "state.json");
		assert.equal(Object.hasOwn(state, "lowDiskWaitPct"), false);
		assert.equal(decideStart({ settings: s, state, disk: disk(pct), inCharge: null, now: NOW }), "lowDisk");
	}
	// Back above critical re-arms the script; nothing else changes.
	assert.deepEqual(housekeeping({ criticalFired: true }, disk(25), s), { criticalFired: false });
	assert.deepEqual(housekeeping({ criticalFired: true }, disk(5), s), { criticalFired: true });
	assert.deepEqual(housekeeping({ criticalFired: true }, { freeBytes: null, totalBytes: null, freePct: null }, s), { criticalFired: true });
});

test("only-worktrees-does-not-move-the-schedule", async () => {
	const { isDue, readState } = await T();
	const dir = newDir();
	const { calls } = await runWith(dir, { only: "worktrees" });
	assert.deepEqual(calls, [{ apply: false, only: "worktrees", lowMarkPct: 20, measureLargest: true, caps: {}, recheck: [] }]);
	let state = readState(dir);
	assert.equal(state.lastFullStartAt, undefined);
	assert.equal(state.last.only, "worktrees");
	assert.equal(isDue(state, NOW, 3600), true);
	await runWith(dir);
	state = readState(dir);
	assert.equal(state.lastFullStartAt, new Date(NOW).toISOString());
	assert.equal(isDue(state, NOW, 3600), false);
	await runWith(dir, { only: "chrome", now: () => NOW + 86_400_000 });
	assert.equal(readState(dir).lastFullStartAt, new Date(NOW).toISOString());
	// A limit reaches the rules, and a limited run of the test folders still keeps the schedule.
	const limited = await runWith(dir, { only: "tests", limit: 2, now: () => NOW + 86_400_000 });
	assert.deepEqual(limited.calls, [{ apply: false, only: "tests", lowMarkPct: 20, measureLargest: true, caps: {}, recheck: [], limit: 2 }]);
	assert.equal(readState(dir).lastFullStartAt, new Date(NOW).toISOString());

	// The cleanup itself skips what is not in the class, whichever class it is.
	const root = tmp();
	const base = { apply: false, now: NOW, volume: root, deps: { execImpl: async () => ({ stdout: "" }), chromeRoots: [], vmRoots: [], registryPath: join(root, "none.json"), home: root, scratchRoot: join(root, "no-scratch"), settingsPath: join(root, "no-settings.json"), sessionsDir: join(root, "no-sessions"), historyDir: join(root, "no-history"), playwrightRoot: null, uvBin: null } };
	const skipped = (r) => ["chrome", "repos", "codeFolder", "scratch"].filter((k) => r[k].skipped === "not in --only");
	assert.deepEqual(skipped(await L.runLeftoversCleanup({ ...base, only: "chrome" })), ["repos", "codeFolder", "scratch"]);
	assert.deepEqual(skipped(await L.runLeftoversCleanup({ ...base, only: "worktrees" })), ["chrome", "scratch"]);
	const scratchOnly = await L.runLeftoversCleanup({ ...base, only: "scratch" });
	assert.deepEqual(skipped(scratchOnly), ["chrome", "repos", "codeFolder"]);
	assert.deepEqual(scratchOnly.repos.removed, []);
	assert.deepEqual(skipped(await L.runLeftoversCleanup(base)), []);
	assert.deepEqual(Object.keys(L.CLASSES), ["chrome", "worktrees", "scratch", "rebuildables", "tests", "caches", "uv", "playwright", "devcaches", "temp", "vm"]);
	// Every rule of a run belongs to exactly one class.
	assert.deepEqual(Object.values(L.CLASSES).flat().sort(), L.CLEANUP_RULES.map((r) => r.key).sort());
	const uvOnly = await L.runLeftoversCleanup({ ...base, only: "uv" });
	assert.equal(uvOnly.chrome.skipped, "not in --only");
	assert.notEqual(uvOnly.uv.skipped, "not in --only");
	assert.equal(typeof scratchOnly.disk, "object");
});

test("run-exit-codes", async () => {
	const { startRun, acquireRunLock, releaseRunLock } = await T();
	const scriptPath = fixture("fake-cleanup.mjs");
	process.env.FIXTURE_RUN = "1";
	const code = async (o = {}, mode = "started") => {
		process.env.FIXTURE_MODE = mode;
		return startRun({ dir: o.dir ?? newDir(), scriptPath, ...o });
	};
	try {
		assert.equal(await code(), 0);
		assert.equal(await code({ by: "lowDisk" }), 0);
		// 1: bad names, a child that dies without a line, junk, a child that cannot start.
		assert.equal(await code({ only: "everything" }), 1);
		assert.equal(await code({ only: "toString" }), 1);
		assert.equal(await code({ by: "has space" }), 1);
		assert.equal(await code({ by: "" }), 1);
		assert.equal(await code({}, "die"), 1);
		assert.equal(await code({}, "junk"), 1);
		assert.equal(await code({ scriptPath: join(tmp(), "missing.mjs") }), 1);
		assert.equal(await code({ spawnImpl: () => { throw new Error("no spawn"); } }), 1);
		// What the child says is what the caller returns.
		assert.equal(await code({}, "busy"), 3);
		assert.equal(await code({}, "waits"), 4);
		for (const only of ["chrome", "worktrees", "scratch"]) assert.equal(await code({ only }), 0);
		// A limit is a positive whole number, handed to the child as --limit.
		for (const limit of [0, -1, 1.5, "3"]) assert.equal(await code({ limit }), 1, String(limit));
		let args;
		const seeArgs = (_node, a) => {
			args = a;
			throw new Error("seen");
		};
		assert.equal(await code({ limit: 3, only: "tests", spawnImpl: seeArgs }), 1);
		assert.deepEqual(args.slice(1), ["_cleanup", "--by", "hand", "--only", "tests", "--limit", "3"]);

		// 3: a live pid holds the lock; nothing is spawned and nothing waits for later.
		const dir = newDir();
		assert.equal(acquireRunLock(dir, { pid: process.pid }), true);
		let spawns = 0;
		const spawnImpl = () => {
			spawns++;
			throw new Error("must not spawn");
		};
		assert.equal(await code({ dir, spawnImpl }), 3);
		assert.equal(spawns, 0);
		releaseRunLock(dir);

		// 4: a fresh signal stops every automatic trigger; hand and another tool's name still start.
		writeJson(dir, "in-charge.json", freshSignal());
		for (const by of ["lowDisk", "schedule", "sessionStart", "sessionEnd"]) assert.equal(await code({ dir, by }), 4, by);
		assert.equal(await code({ dir }), 0);
		assert.equal(await code({ dir, by: "sage" }), 0);
		assert.equal(await code({ dir, by: "sage", only: "chrome" }), 0);
	} finally {
		delete process.env.FIXTURE_RUN;
		delete process.env.FIXTURE_MODE;
	}
});

test("a-killed-starter-does-not-stop-the-cleanup", async () => {
	const home = tmp();
	const dir = join(home, ".trash-panda");
	const starter = spawn(process.execPath, [fixture("starter.mjs"), fixture("slow-cleanup.mjs")], { env: { ...process.env, HOME: home, USERPROFILE: home, FIXTURE_RUN: "1" }, stdio: ["ignore", "pipe", "ignore"] });
	let out = "";
	starter.stdout.on("data", (d) => (out += d));
	assert.equal(await until(() => out.includes("code ")), true, "starter never reported");
	assert.match(out, /code 0/);
	starter.kill("SIGKILL");
	assert.equal(await until(() => existsSync(join(dir, "marker")) && !existsSync(join(dir, "lock"))), true, "the cleanup did not finish after its starter died");
});

// What the macOS part does that Windows has no form of: pid 1 that refuses a signal, /bin/sh scripts and process
// groups. The Windows part ends a script's tree with taskkill instead (test/platform-win32.test.mjs).
const POSIX = { skip: process.platform === "win32" && "pid 1, /bin/sh and process groups are POSIX only" };

test("one-lock-one-cleanup", async () => {
	const { acquireRunLock, releaseRunLock, lockHolder, startRun, runOnce } = await T();
	const dir = newDir();
	const yes = () => true;
	const no = () => false;
	assert.equal(acquireRunLock(dir, { pid: 11, startedAt: "1999-01-01T00:00:00.000Z", alive: yes }), true);
	assert.deepEqual(lockHolder(dir, { alive: yes }), { pid: 11, startedAt: "1999-01-01T00:00:00.000Z" });
	// No age makes a live lock stale, and nothing is queued behind it.
	assert.equal(acquireRunLock(dir, { pid: 12, alive: yes }), false);
	assert.deepEqual(readdirSync(dir), ["lock"]);
	assert.equal(await startRun({ dir, scriptPath: "/none.mjs", alive: yes, spawnImpl: () => { throw new Error("no"); } }), 3);
	// A dead pid is reclaimed.
	assert.equal(lockHolder(dir, { alive: no }), null);
	assert.equal(acquireRunLock(dir, { pid: 13, alive: no }), true);
	assert.equal(readJson(join(dir, "lock"), "owner.json").pid, 13);
	assert.deepEqual(readdirSync(dir), ["lock"]);
	// An owner file that cannot be read, or has no usable pid, is reclaimed.
	for (const owner of ["not json", '{"pid":"x"}', '{"pid":-4}']) {
		releaseRunLock(dir);
		mkdirSync(join(dir, "lock"));
		writeJson(join(dir, "lock"), "owner.json", owner);
		assert.equal(acquireRunLock(dir, { pid: 14, alive: yes }), true, owner);
		assert.equal(readJson(join(dir, "lock"), "owner.json").pid, 14);
	}
	// A lock folder with no owner file at all is reclaimed too.
	releaseRunLock(dir);
	mkdirSync(join(dir, "lock"));
	assert.equal(acquireRunLock(dir, { pid: 15, alive: yes }), true);
	// A real pid is alive by default.
	releaseRunLock(dir);
	assert.equal(acquireRunLock(dir, { pid: process.pid }), true);
	assert.equal(acquireRunLock(dir, { pid: 1 }), false);
	assert.equal(lockHolder(dir)?.pid, process.pid);
	releaseRunLock(dir);
	assert.equal(lockHolder(dir), null);
	assert.deepEqual(readdirSync(dir), []);
	// A pid that really ended is dead by default.
	const ended = spawnSync(process.execPath, ["-e", ""]).pid;
	assert.equal(acquireRunLock(dir, { pid: ended }), true);
	assert.equal(lockHolder(dir), null);
	assert.equal(acquireRunLock(dir, { pid: process.pid }), true);
	releaseRunLock(dir);
	// A folder that cannot be written takes no lock and throws nothing (Windows keeps no POSIX mode bits).
	chmodSync(dir, 0o555);
	try {
		if (process.platform !== "win32") assert.equal(acquireRunLock(dir, { pid: 16 }), false);
	} finally {
		chmodSync(dir, 0o755);
	}
	// The cleanup child gives way with "busy" when a live process holds the lock.
	assert.equal(acquireRunLock(dir, { pid: 17, alive: yes }), true);
	const reports = [];
	let ran = 0;
	await runOnce({ dir, alive: yes, report: (w) => reports.push(w), runImpl: async () => ran++ });
	assert.deepEqual([reports, ran], [["busy"], 0]);
});

test("two-takers-of-a-dead-lock-never-both-win", async () => {
	const { acquireRunLock, lockHolder } = await T();
	const dir = newDir();
	const alive = (pid) => pid !== 11 && pid !== 12;
	assert.equal(acquireRunLock(dir, { pid: 11, alive: () => true }), true);
	// The second taker reads the dead owner, and the first one takes the lock before it acts.
	let first = null;
	const slow = (pid) => {
		if (pid === 11 && first === null) first = acquireRunLock(dir, { pid: 21, alive });
		return alive(pid);
	};
	assert.equal(acquireRunLock(dir, { pid: 20, alive: slow }), false);
	assert.equal(first, true);
	assert.equal(lockHolder(dir, { alive }).pid, 21);
	assert.deepEqual(readdirSync(dir), ["lock"]);
	assert.deepEqual(readdirSync(join(dir, "lock")), ["owner.json"]);

	// A taker that is removing a dead lock holds the others back; one that died doing so is cleared for the next try.
	writeJson(join(dir, "lock"), "owner.json", JSON.stringify({ pid: 11 }));
	writeJson(join(dir, "lock"), "reclaim", JSON.stringify({ pid: 21 }));
	assert.equal(acquireRunLock(dir, { pid: 22, alive }), false);
	assert.equal(acquireRunLock(dir, { pid: 22, alive }), false);
	writeJson(join(dir, "lock"), "reclaim", JSON.stringify({ pid: 12 }));
	assert.equal(acquireRunLock(dir, { pid: 22, alive }), false);
	assert.equal(acquireRunLock(dir, { pid: 22, alive }), true);
	assert.equal(lockHolder(dir, { alive }).pid, 22);
});

test("eperm-process-is-alive-for-the-lock", POSIX, async () => {
	const { acquireRunLock, lockHolder, releaseRunLock } = await T();
	const dir = newDir();
	// pid 1 belongs to the system: a signal to it fails with EPERM, yet it runs.
	mkdirSync(join(dir, "lock"));
	writeJson(join(dir, "lock"), "owner.json", JSON.stringify({ pid: 1, startedAt: "1999-01-01T00:00:00.000Z" }));
	assert.equal(lockHolder(dir)?.pid, 1);
	assert.equal(acquireRunLock(dir, { pid: process.pid }), false);
	assert.equal(readJson(join(dir, "lock"), "owner.json").pid, 1);
	releaseRunLock(dir);
});

test("fresh-signal-waits-and-stale-signal-starts", async () => {
	const { readInCharge, inChargeFresh, whoIsInCharge, runOnce, tick, refreshLive, readState } = await T();
	const dir = newDir();
	const slept = [];
	const sleep = async (ms) => slept.push(ms);
	const who = (o = {}) => whoIsInCharge({ dir, sleep, ...o });
	assert.equal(await who(), null);
	// A fresh signal waits, with no sleep.
	writeJson(dir, "in-charge.json", freshSignal());
	assert.equal(await who(), "sage");
	assert.deepEqual(slept, []);
	// A dead pid is no signal, however fresh.
	assert.equal(await who({ alive: () => false }), null);
	// A stale signal with a live pid waits 15 s once, then starts if still stale.
	const stale = freshSignal({ at: new Date(Date.now() - 3600_000).toISOString(), ttlSec: 60 });
	writeJson(dir, "in-charge.json", stale);
	assert.equal(await who(), null);
	assert.deepEqual(slept, [15000]);
	// Bad files are no signal.
	const bad = ["not json", JSON.stringify([]), { ...stale, format: 2 }, { ...stale, tool: "" }, { ...stale, pid: "7" }, { ...stale, pid: 0 }, { ...stale, at: "yesterday" }, { ...stale, ttlSec: 9 }, { ...stale, ttlSec: 3601 }, { ...stale, ttlSec: 60.5 }, { format: 1 }];
	for (const content of bad) {
		writeJson(dir, "in-charge.json", content);
		assert.equal(readInCharge(dir), null, JSON.stringify(content));
		assert.equal(await who(), null);
	}
	assert.equal(slept.length, 1);
	writeJson(dir, "in-charge.json", freshSignal({ ttlSec: 10 }));
	assert.equal(readInCharge(dir).ttlSec, 10);
	assert.equal(readInCharge(dir, { readImpl: () => { throw new Error("no"); } }), null);
	assert.equal(inChargeFresh(null, { now: NOW }), false);
	const sig = { pid: process.pid, at: new Date(NOW).toISOString(), ttlSec: 30 };
	assert.equal(inChargeFresh(sig, { now: NOW + 30_000 }), true);
	assert.equal(inChargeFresh(sig, { now: NOW + 30_001 }), false);
	assert.equal(inChargeFresh(sig, { now: NOW, alive: () => false }), false);

	// An automatic run that finds a fresh signal gives way: no history, no lock left.
	writeJson(dir, "in-charge.json", freshSignal());
	const reports = [];
	let ran = 0;
	const runImpl = async () => {
		ran++;
		return fakeResult();
	};
	const common = { dir, runImpl, now: () => Date.now(), diskImpl: () => disk(50), report: (w) => reports.push(w) };
	await runOnce({ ...common, by: "schedule" });
	assert.deepEqual(reports, ["waits"]);
	assert.equal(ran, 0);
	assert.equal(existsSync(join(dir, "lock")), false);
	assert.equal(existsSync(join(dir, "history.jsonl")), false);
	assert.equal(refreshLive({ dir, now: () => Date.now() }).inCharge, "sage");
	// Hand and another tool's name run anyway.
	await runOnce({ ...common, by: "hand" });
	await runOnce({ ...common, by: "sage" });
	assert.deepEqual(reports, ["waits", "started", "started"]);
	assert.equal(ran, 2);
	// A stale signal does not stop a tick or a run.
	writeJson(dir, "in-charge.json", stale);
	assert.equal(refreshLive({ dir }).inCharge, null);
	await runOnce({ ...common, by: "schedule" });
	assert.equal(ran, 3);
	const starts = [];
	const r = await tick({ dir, now: () => Date.now(), diskImpl: () => disk(5), startImpl: async (o) => starts.push(o.by) && 0 });
	assert.deepEqual([r.by, starts], ["lowDisk", ["lowDisk"]]);
	assert.equal(readState(dir).last.by, "schedule");
});

test("signal-does-not-change-switches", async () => {
	const { runOnce, tick, refreshLive } = await T();
	const dir = newDir();
	const settings = { preview: false, triggers: { schedule: { everySec: 120 } } };
	writeJson(dir, "settings.json", settings);
	writeJson(dir, "in-charge.json", freshSignal());
	writeJson(dir, "state.json", { lastFullStartAt: new Date(NOW - 7200_000).toISOString() });
	const before = ["settings.json", "in-charge.json", "state.json"].map((f) => readFileSync(join(dir, f), "utf8"));
	let ran = 0;
	let starts = 0;
	await runOnce({ dir, by: "schedule", runImpl: async () => ran++, now: () => Date.now(), diskImpl: () => disk(5) });
	const r = await tick({ dir, now: () => Date.now(), diskImpl: () => disk(5), startImpl: async () => starts++ });
	refreshLive({ dir, now: () => Date.now(), diskImpl: () => disk(5) });
	assert.deepEqual([ran, starts, r.by], [0, 0, null]);
	const after = ["settings.json", "in-charge.json"].map((f) => readFileSync(join(dir, f), "utf8"));
	assert.deepEqual(after, before.slice(0, 2));
	// The schedule time did not move either; the state file only gained housekeeping keys.
	assert.equal(readJson(dir, "state.json").lastFullStartAt, new Date(NOW - 7200_000).toISOString());
	assert.equal(readJson(dir, "live.json").preview, false);
});

test("wake-from-sleep-is-not-a-stop", async () => {
	const { whoIsInCharge, startRun } = await T();
	const dir = newDir();
	const scriptPath = fixture("fake-cleanup.mjs");
	process.env.FIXTURE_RUN = "1";
	process.env.FIXTURE_MODE = "started";
	const stale = freshSignal({ at: new Date(Date.now() - 3600_000).toISOString(), ttlSec: 60 });
	try {
		// The tool wrote a fresh signal while we waited: still in charge.
		const slept = [];
		const refresh = async (ms) => {
			slept.push(ms);
			writeJson(dir, "in-charge.json", freshSignal());
		};
		writeJson(dir, "in-charge.json", stale);
		assert.equal(await whoIsInCharge({ dir, sleep: refresh }), "sage");
		assert.deepEqual(slept, [15000]);
		writeJson(dir, "in-charge.json", stale);
		assert.equal(await startRun({ dir, by: "lowDisk", scriptPath, whoIsInChargeImpl: (o) => whoIsInCharge({ ...o, sleep: refresh }) }), 4);
		// Not refreshed: start.
		writeJson(dir, "in-charge.json", stale);
		const idle = async (ms) => slept.push(ms);
		assert.equal(await startRun({ dir, by: "lowDisk", scriptPath, whoIsInChargeImpl: (o) => whoIsInCharge({ ...o, sleep: idle }) }), 0);
		assert.deepEqual(slept, [15000, 15000, 15000]);
	} finally {
		delete process.env.FIXTURE_RUN;
		delete process.env.FIXTURE_MODE;
	}
});

test("critical-script-once-per-fall-with-a-time-limit", POSIX, async () => {
	const { runOnce, runCritical, readState } = await T();
	const dir = newDir();
	const work = tmp();
	const out = join(work, "out.txt");
	const script = join(work, "on-critical.sh");
	writeFileSync(script, '#!/bin/sh\necho "$TRASH_PANDA_FREE_GB $TRASH_PANDA_FREE_PCT" >> "$1"\n');
	writeJson(dir, "settings.json", { onCritical: ["/bin/sh", script, out], onCriticalTimeoutSec: 5 });
	let pct = 5;
	const calls = [];
	const run = () =>
		runOnce({
			dir,
			by: "hand",
			runImpl: async (a) => {
				calls.push(a);
				return fakeResult();
			},
			now: () => NOW,
			diskImpl: () => disk(pct),
		});
	const lines = () => (existsSync(out) ? readFileSync(out, "utf8").trim().split("\n") : []);
	await run();
	assert.deepEqual(lines(), ["50.0 5"]);
	// Still critical: not again.
	await run();
	assert.equal(lines().length, 1);
	assert.equal(readState(dir).criticalFired, true);
	// Above critical (still low): re-armed, nothing runs.
	pct = 15;
	await run();
	assert.equal(readState(dir).criticalFired, false);
	assert.equal(lines().length, 1);
	// Fell again: once more.
	pct = 4;
	await run();
	assert.deepEqual(lines(), ["50.0 5", "40.0 4"]);
	// It runs in preview, and the words are plain.
	assert.deepEqual(calls.map((c) => c.apply), [false, false, false, false]);
	const state = readState(dir);
	assert.equal(state.last.critical, true);
	assert.equal(state.last.preview, true);
	assert.ok(state.lines.includes("Space is still critical: 40.0 GB free (4%), under the 10% mark."), state.lines.join("|"));
	assert.equal(readJson(dir, "live.json").last.critical, true);
	// Not critical: the field says so.
	pct = 50;
	await run();
	assert.equal(readState(dir).last.critical, false);
	// No script set: critical is still reported, and the fall is remembered.
	writeJson(dir, "settings.json", {});
	pct = 3;
	await run();
	assert.equal(readState(dir).criticalFired, true);
	assert.equal(lines().length, 2);

	// The time limit kills the whole script, and spawn failures never throw.
	const pidFile = join(work, "pid");
	const slow = join(work, "slow.sh");
	writeFileSync(slow, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
	const res = await runCritical(["/bin/sh", slow], { timeoutSec: 1, freeGb: "1.0", freePct: "1" });
	assert.deepEqual(res, { code: null, timedOut: true });
	const pid = Number(readFileSync(pidFile, "utf8"));
	const gone = () => {
		try {
			process.kill(pid, 0);
			return false;
		} catch {
			return true;
		}
	};
	assert.equal(await until(gone), true, "the slow script is still running");
	assert.deepEqual(await runCritical(["/bin/sh", "-c", "exit 3"], { timeoutSec: 5, freeGb: "1.0", freePct: "1" }), { code: 3, timedOut: false });
	// A group that is already gone when the time is up is not an error.
	const late = await runCritical(["/bin/sh", "-c", "sleep 1"], { timeoutSec: 0.2, freeGb: "1", freePct: "1", killImpl: () => { throw new Error("ESRCH"); } });
	assert.deepEqual(late, { code: 0, timedOut: true });
	assert.deepEqual(await runCritical([join(work, "missing")], { timeoutSec: 5, freeGb: "1", freePct: "1" }), { code: null, timedOut: false });
	assert.deepEqual(await runCritical(["/x"], { timeoutSec: 5, freeGb: "1", freePct: "1", spawnImpl: () => { throw new Error("no"); } }), { code: null, timedOut: false });
});

test("a-failed-critical-script-shows-in-diagnose", POSIX, async () => {
	const { runOnce } = await T();
	const { buildDiagnosis } = await import("../src/records.mjs");
	const work = tmp();
	const errors = (dir) => buildDiagnosis({ dir, home: work, uid: 0, now: NOW, launchctl: () => "" }).errors;
	const runAt = async (cmd, timeoutSec) => {
		const dir = newDir();
		writeJson(dir, "settings.json", { onCritical: cmd, onCriticalTimeoutSec: timeoutSec });
		await runOnce({ dir, by: "hand", runImpl: async () => fakeResult(), now: () => NOW, diskImpl: () => disk(5) });
		return dir;
	};
	// A non-zero exit is recorded.
	const failed = errors(await runAt(["/bin/sh", "-c", "exit 3"], 5));
	assert.equal(failed.length, 1);
	assert.equal(failed[0].command, "onCritical");
	assert.match(failed[0].message, /exited with code 3/);
	// A time-out is recorded.
	const slow = errors(await runAt(["/bin/sh", "-c", "exec sleep 30"], 1));
	assert.equal(slow.length, 1);
	assert.match(slow[0].message, /1-second limit/);
	// A script that works records nothing.
	assert.deepEqual(errors(await runAt(["/bin/sh", "-c", "exit 0"], 5)), []);
});

test("only-setup-and-remove-change-the-saved-command", async () => {
	const { tick, runOnce, refreshLive } = await T();
	const dir = newDir();
	const saved = ["/usr/local/bin/node", "/opt/tp/scripts/claude-leftovers-cleanup.mjs"];
	assert.equal(refreshLive({ dir, now: () => NOW, diskImpl: () => disk(50) }).command, null);
	writeJson(dir, "setup.json", { format: 1, command: saved, plist: "x" });
	const live = () => readJson(dir, "live.json").command;
	assert.deepEqual(refreshLive({ dir, diskImpl: () => disk(50) }).command, saved);
	await tick({ dir, now: () => NOW, diskImpl: () => disk(50), startImpl: async () => 0 });
	assert.deepEqual(live(), saved);
	await tick({ dir, now: () => NOW, diskImpl: () => disk(5), startImpl: async (o) => (o.scriptPath === "/other/script.mjs" ? 0 : 1), startOptions: { scriptPath: "/other/script.mjs" } });
	assert.deepEqual(live(), saved);
	await runWith(dir);
	assert.deepEqual(live(), saved);
	await runOnce({ dir, by: "hand", runImpl: async () => fakeResult(), now: () => NOW, diskImpl: () => disk(50) });
	assert.deepEqual(live(), saved);
	// A damaged file is no command; deleting it gives null.
	writeJson(dir, "setup.json", { format: 2, command: saved });
	assert.equal(refreshLive({ dir, diskImpl: () => disk(50) }).command, null);
	writeJson(dir, "setup.json", { format: 1, command: ["only-one", 7] });
	assert.equal(refreshLive({ dir, diskImpl: () => disk(50) }).command, null);
	writeJson(dir, "setup.json", { format: 1, command: saved });
	assert.deepEqual(refreshLive({ dir, diskImpl: () => disk(50) }).command, saved);
	rmSync(join(dir, "setup.json"));
	assert.equal(refreshLive({ dir, diskImpl: () => disk(50) }).command, null);
	assert.equal(live(), null);
});

test("live-json-has-the-contract-keys", async () => {
	const { refreshLive, buildLive } = await T();
	const dir = newDir();
	writeJson(dir, "settings.json", { triggers: { schedule: { everySec: 600 }, sessionStart: { on: false } } });
	const idle = refreshLive({ dir, now: () => NOW, diskImpl: () => disk(40) });
	assert.deepEqual(Object.keys(idle), ["format", "at", "preview", "state", "disk", "marks", "triggers", "everySec", "tickSec", "autoUpdate", "metrics", "run", "last", "lastFullStartAt", "nextRunAt", "inCharge", "command"]);
	assert.equal(idle.format, 1);
	assert.equal(idle.at, new Date(NOW).toISOString());
	assert.equal(idle.state, "idle");
	assert.deepEqual(idle.disk, { freeBytes: 400 * GB, totalBytes: 1000 * GB, freePct: 40 });
	assert.deepEqual(idle.marks, { lowPct: 20, criticalPct: 10 });
	assert.deepEqual(idle.triggers, { lowDisk: true, schedule: true, sessionStart: false, sessionEnd: true });
	assert.deepEqual([idle.everySec, idle.run, idle.last, idle.lastFullStartAt], [600, null, null, null]);
	// Never run: due now.
	assert.equal(idle.nextRunAt, new Date(NOW).toISOString());
	assert.deepEqual(readJson(dir, "live.json"), idle);
	assert.deepEqual(readdirSync(dir).filter((n) => n.includes("tmp")), []);

	// After a run: nextRunAt is the last full start plus everySec; the history line has the last keys, then its own.
	await runWith(dir, { pct: 40, result: fakeResult({ apply: true, duBytes: 5, chrome: rule([{ path: "/a", bytes: 5 }]) }) });
	const after = refreshLive({ dir, now: () => NOW + 1000, diskImpl: () => disk(40) });
	assert.equal(after.nextRunAt, new Date(NOW + 600_000).toISOString());
	assert.equal(after.lastFullStartAt, new Date(NOW).toISOString());
	assert.deepEqual(Object.keys(after.last), ["by", "only", "startedAt", "finishedAt", "preview", "removed", "freedBytes", "critical"]);
	assert.deepEqual(after.last, { by: "hand", only: null, startedAt: new Date(NOW).toISOString(), finishedAt: new Date(NOW).toISOString(), preview: true, removed: 1, freedBytes: 0, critical: false });
	const history = readFileSync(join(dir, "history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.equal(history.length, 1);
	assert.deepEqual(Object.keys(history[0]), [...Object.keys(after.last), "freeBefore", "freeAfter", "kinds", "kept", "errors", "cost", "finders", "phases", "judged", "owners", "cacheHits", "checksFailed", "checkErrors", "warnings"]);
	assert.deepEqual({ ...history[0], ...after.last }, history[0]);
	// A bad time in the state file counts as never run.
	writeJson(dir, "state.json", { lastFullStartAt: "soon" });
	assert.equal(refreshLive({ dir, now: () => NOW, diskImpl: () => disk(40) }).nextRunAt, new Date(NOW).toISOString());

	// The schedule off: no next run. A run in progress shows only while its holder is alive.
	writeJson(dir, "settings.json", { triggers: { schedule: { on: false } } });
	assert.equal(refreshLive({ dir, now: () => NOW, diskImpl: () => disk(40) }).nextRunAt, null);
	const run = { by: "hand", only: null, startedAt: "t", item: null, freedBytes: 0 };
	writeJson(dir, "state.json", { run });
	const { acquireRunLock, releaseRunLock } = await T();
	acquireRunLock(dir, { pid: process.pid });
	const running = refreshLive({ dir, now: () => NOW, diskImpl: () => disk(40) });
	assert.deepEqual([running.state, running.run], ["running", run]);
	releaseRunLock(dir);
	const dead = refreshLive({ dir, now: () => NOW, diskImpl: () => disk(40) });
	assert.deepEqual([dead.state, dead.run], ["idle", null]);
	// buildLive is pure.
	const built = buildLive({ now: NOW, settings: settingsWith(), disk: disk(40), state: {}, holder: null, inCharge: "sage", command: null });
	assert.equal(built.inCharge, "sage");
});

test("live-json-carries-the-settings-the-engine-uses", async () => {
	const { refreshLive } = await T();
	const dir = newDir();
	// A decimal mark is a good value: the engine keeps preview off, and live.json says so for the Mac app.
	writeJson(dir, "settings.json", { preview: false, lowMarkPct: 12.5, tickSec: 900, autoUpdate: true, metrics: true });
	const live = refreshLive({ dir, now: () => NOW, diskImpl: () => disk(40) });
	assert.deepEqual([live.preview, live.marks.lowPct, live.tickSec, live.autoUpdate, live.metrics], [false, 12.5, 900, true, true]);
	rmSync(join(dir, "settings.json"));
	const defaults = refreshLive({ dir, now: () => NOW, diskImpl: () => disk(40) });
	assert.deepEqual([defaults.preview, defaults.tickSec, defaults.autoUpdate, defaults.metrics], [true, 300, false, false]);
});

test("disk-space-and-low-mark", () => {
	const stat = (o) => () => ({ bavail: 25n, bsize: 4096n, blocks: 100n, ...o });
	assert.deepEqual(L.diskSpace("/v", { statfsImpl: stat() }), { freeBytes: 25 * 4096, totalBytes: 100 * 4096, freePct: 25 });
	assert.equal(L.diskSpace("/v", { statfsImpl: stat({ bavail: 1n, blocks: 3n }) }).freePct, 33.3);
	const none = { freeBytes: null, totalBytes: null, freePct: null };
	assert.deepEqual(L.diskSpace("/v", { statfsImpl: () => { throw new Error("gone"); } }), none);
	assert.deepEqual(L.diskSpace("/v", { statfsImpl: stat({ blocks: 0n }) }), none);
	// The default volume is the macOS data volume: a number there, unknown (null) on any other system.
	const real = L.diskSpace().freePct;
	assert.ok(real === null || typeof real === "number", String(real));
	assert.equal(L.isLowSpace({ freePct: 19.9 }), true);
	assert.equal(L.isLowSpace({ freePct: 20 }), false);
	assert.equal(L.isLowSpace({ freePct: 25 }, 30), true);
	assert.equal(L.isLowSpace(none), false);
	assert.equal(L.isLowSpace(null), false);
	assert.equal(L.LOW_SPACE_BYTES, undefined);
	assert.equal(L.freeBytes, undefined);
	assert.equal(L.isCriticalSpace({ freePct: 9.9 }, 10), true);
	assert.equal(L.isCriticalSpace({ freePct: 10 }, 10), false);
	assert.equal(L.isCriticalSpace(none, 10), false);
});

test("state-lines-say-low-critical-and-recovered-in-percent", async () => {
	const { nextState, isDue, readState } = await T();
	const res = (d) => fakeResult({ disk: d });
	const s0 = nextState({}, res(disk(20)), "t0");
	assert.equal(s0.lines.length, 1);
	const s1 = nextState({}, res(disk(15)), "t1");
	assert.equal(s1.lines[1], "Low disk: 150.0 GB free (15%), under the 20% mark.");
	const s2 = nextState(s1, fakeResult({ disk: disk(14), largest: [{ path: "/code/big", bytes: 81 * GB }] }), "t2");
	assert.equal(s2.lines[1], "Low disk: 140.0 GB free (14%), under the 20% mark for 2 cleanup runs in a row. Largest folders: /code/big 81.0 GB.");
	const s3 = nextState(s2, res(disk(50)), "t3");
	assert.equal(s3.lines[1], "Disk recovered: 500.0 GB free.");
	assert.equal(nextState(s3, res(disk(50)), "t4").lines.length, 1);
	const crit = nextState({}, res(disk(5)), "t5");
	assert.equal(crit.lines[2], "Space is still critical: 50.0 GB free (5%), under the 10% mark.");
	// The marks come from the settings.
	assert.equal(nextState({}, res(disk(25)), "t6", { lowMarkPct: 30, criticalMarkPct: 26 }).lines.length, 3);
	assert.equal(nextState({ lowStreak: 1 }, res({ freeBytes: null, totalBytes: null, freePct: null }), "t8").lines[1], "Disk recovered: null GB free.");
	// Unreadable disk is neither low nor critical.
	assert.equal(nextState({}, res({ freeBytes: null, totalBytes: null, freePct: null }), "t7").lines.length, 1);
	assert.equal(readState(join(tmp(), "none")).lines, undefined);
	assert.equal(isDue({}, NOW, 60), true);
	assert.equal(isDue({ lastFullStartAt: "soon" }, NOW, 60), true);
	assert.equal(isDue({ lastFullStartAt: new Date(NOW - 59_999).toISOString() }, NOW, 60), false);
	assert.equal(isDue({ lastFullStartAt: new Date(NOW - 60_000).toISOString() }, NOW, 60), true);
});

test("largest-folders-measured-once-per-low-space-stretch", async () => {
	const { readState } = await T();
	const dir = newDir();
	const big = [{ path: "/code/big", bytes: 81 * GB }];
	const asked = [];
	// The fake cleanup measures only when asked, as runLeftoversCleanup does.
	let at = NOW;
	const run = async (pct) => {
		const r = await runWith(dir, { pct, now: () => at, result: fakeResult({ disk: disk(pct), largest: null }) });
		const opts = r.calls[0];
		asked.push(opts.measureLargest);
		return opts;
	};
	const measuring = async (pct) => {
		const r = await runWith(dir, { pct, now: () => at, result: fakeResult({ disk: disk(pct), largest: big }) });
		asked.push(r.calls[0].measureLargest);
	};
	await measuring(15);
	await run(14);
	await run(13);
	assert.deepEqual(asked, [true, false, false]);
	// Every run of the day still names the folders the first run measured.
	assert.match(readState(dir).lines[1], /Largest folders: \/code\/big 81\.0 GB\.$/);
	await run(50);
	assert.deepEqual(readState(dir).largest, []);
	at += 86_400_000;
	await measuring(15);
	assert.deepEqual(asked, [true, false, false, false, true]);
	// A state from before this field measures again.
	writeJson(dir, "state.json", { lowStreak: 3 });
	await measuring(15);
	assert.equal(asked.at(-1), true);

	// The cleanup itself: no size scan when told not to, null for "not measured".
	const root = tmp();
	const duDepth = [];
	const execImpl = async (cmd, args) => {
		if (cmd === "/usr/bin/nice" && args.includes("-d")) duDepth.push(args.at(-1));
		return { stdout: "" };
	};
	const lowFs = () => ({ bavail: 1n, bsize: 4096n, blocks: 100n });
	const base = { apply: false, now: NOW, volume: root, deps: { execImpl, statfsImpl: lowFs, settings: { repoRoots: [root] }, tempRoot: join(root, "no-temp"), chromeRoots: [], vmRoots: [], registryPath: join(root, "none.json"), home: root, scratchRoot: join(root, "no-scratch"), sessionsDir: join(root, "no-sessions"), historyDir: join(root, "no-history"), playwrightRoot: null, uvBin: null } };
	assert.deepEqual((await L.runLeftoversCleanup(base)).largest, []);
	assert.deepEqual(duDepth, [root]);
	assert.equal((await L.runLeftoversCleanup({ ...base, measureLargest: false })).largest, null);
	assert.deepEqual(duDepth, [root]);
});

test("the-report-takes-the-class-and-the-limit", async () => {
	const { reportOnly } = await T();
	const seen = [];
	const runImpl = async (o) => (seen.push(o), fakeResult());
	await reportOnly({ runImpl, log: () => {} });
	await reportOnly({ runImpl, log: () => {}, only: "tests", limit: 4 });
	assert.deepEqual(seen, [{ apply: false }, { apply: false, only: "tests", limit: 4 }]);
});

test("the-command-line", async () => {
	const { main } = await CLI();
	const out = [];
	const errs = [];
	const calls = [];
	const rec = (name, ret) => async (o) => {
		calls.push([name, o]);
		return typeof ret === "function" ? ret(o) : ret;
	};
	const deps = (over = {}) => ({
		log: (l) => out.push(l),
		err: (l) => errs.push(l),
		out: (l) => out.push(l),
		scriptPath: "/s.mjs",
		dir: newDir(),
		startRun: rec("startRun", 0),
		tick: rec("tick", { by: null, code: null }),
		sessionStart: (o) => calls.push(["sessionStart", o]),
		runOnce: rec("runOnce", undefined),
		reportOnly: rec("reportOnly", undefined),
		setup: rec("setup", { ok: true, changed: true, problems: [] }),
		remove: rec("remove", { ok: true, changed: false, problems: [] }),
		...over,
	});
	const go = (argv, over) => main(argv, deps(over));
	assert.equal(await go([]), 0);
	assert.equal(calls.at(-1)[0], "reportOnly");
	assert.equal(await go(["--apply"]), 0);
	assert.deepEqual(calls.at(-1), ["startRun", { by: "hand", only: null, limit: null, scriptPath: "/s.mjs" }]);
	assert.equal(await go(["run", "--only", "chrome", "--by", "sage", "--limit", "2"]), 0);
	assert.deepEqual(calls.at(-1), ["startRun", { by: "sage", only: "chrome", limit: 2, scriptPath: "/s.mjs" }]);
	assert.equal(await go(["run"]), 0);
	assert.deepEqual(calls.at(-1)[1], { by: "hand", only: null, limit: null, scriptPath: "/s.mjs" });
	for (const [code, text] of [[1, "Could not start a cleanup."], [3, "A cleanup is already running."], [4, "Another tool is in charge; not starting."]]) {
		errs.length = 0;
		assert.equal(await go(["run"], { startRun: async () => code }), code);
		assert.deepEqual(errs, [text]);
	}
	assert.equal(await go(["--session-start"]), 0);
	assert.equal(await go(["session-start"]), 0);
	assert.equal(calls.filter((c) => c[0] === "sessionStart").length, 2);
	assert.equal(await go(["tick"]), 0);
	assert.equal(await go(["tick"], { tick: async () => { throw new Error("boom"); } }), 0);
	assert.equal(await go(["setup"]), 0);
	assert.equal(await go(["remove"]), 0);
	errs.length = 0;
	assert.equal(await go(["setup"], { setup: async () => ({ ok: false, changed: false, problems: ["a problem"] }) }), 1);
	assert.deepEqual(errs, ["a problem"]);
	// setup-refuses-a-temporary-path: a job pointed into a temporary folder stops when the folder is cleaned.
	errs.length = 0;
	const before = calls.length;
	const temp = join(tmpdir(), "_npx", "x", "claude-leftovers-cleanup.mjs");
	assert.equal(await go(["setup"], { scriptPath: temp }), 1);
	assert.equal(calls.length, before, "setup never ran");
	assert.match(errs[0], /is in a temporary folder/);
	assert.equal(await go(["setup"], { scriptPath: "/Users/x/.npm/_npx/abc/node_modules/s.mjs" }), 1, "npx's cache counts as temporary");
	assert.equal(await go(["remove"], { remove: async () => ({ ok: false, changed: false, problems: ["another"] }) }), 1);
	// The cleanup child reports on stdout through `out`, and says nothing else.
	out.length = 0;
	let child;
	assert.equal(await go(["_cleanup", "--by", "lowDisk", "--only", "scratch", "--limit", "5"], { runOnce: async (o) => ((child = o), o.report("started")) }), 0);
	assert.deepEqual(out, ["started"]);
	assert.equal(child.limit, 5);
	assert.equal(await go(["_cleanup"], { runOnce: async () => { throw new Error("boom"); } }), 1);
	// Anything else is usage, on stderr, exit 1.
	for (const argv of [["bogus"], ["run", "--nope"], ["run", "--only"], ["run", "--by"], ["tick", "--x"], ["_cleanup", "--x"]]) {
		errs.length = 0;
		assert.equal(await go(argv), 1, argv.join(" "));
		assert.match(errs[0], /^Usage:/);
	}
	// The old report-only mode runs the cleanup in preview and prints it.
	const { reportOnly } = await T();
	const lines = [];
	await reportOnly({
		runImpl: async (a) => {
			assert.equal(a.apply, false);
			return fakeResult({ chrome: { ...rule([{ path: "/gone", bytes: 1.5 * GB, reason: "unused" }]), kept: [{ path: "/kept", reason: "young" }] } });
		},
		log: (l) => lines.push(l),
	});
	assert.ok(lines.includes("  keep /kept: young") && lines.includes("  would remove /gone (1.5 GB): unused"), lines.join("|"));
});

test("report-shows-reason-and-size: the printed report gives both, and an unmeasured size is not a number", async () => {
	const { reportOnly } = await T();
	const { pruneUvCache } = await import("../src/rebuildables.mjs");
	const uv = await pruneUvCache({ uvBin: "/fake/uv", execImpl: async (cmd) => ({ stdout: cmd === "/fake/uv" ? "/uv-cache\n" : "" }) });
	const at = (path, bytes) => ({ path, bytes, reason: `why ${path}` });
	const lines = [];
	const runImpl = async () => fakeResult({ chrome: rule([at("/g", 2 * GB), at("/m", 3e6), at("/k", 8000), at("/z", 0)]), uv });
	await reportOnly({ runImpl, log: (l) => lines.push(l) });
	assert.deepEqual(lines.slice(1), [
		"  would remove /g (2.0 GB): why /g",
		"  would remove /m (3.0 MB): why /m",
		"  would remove /k (8.0 KB): why /k",
		"  would remove /z (0.0 KB): why /z",
		"  would remove /uv-cache (size not measured): unused downloads are pruned, and no process holds the cache lock",
	]);
});

test("the-script-run-as-a-program-refuses-an-unknown-command", () => {
	const res = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/claude-leftovers-cleanup.mjs", import.meta.url)), "bogus"], { encoding: "utf8", env: (() => { const h = tmp(); return { ...process.env, HOME: h, USERPROFILE: h }; })() });
	assert.equal(res.status, 1);
	assert.match(res.stderr, /^Usage:/);
	assert.equal(res.stdout, "");
});

test("the-session-start-hook-prints-and-starts-one-run", async () => {
	const { sessionStart } = await CLI();
	const dir = newDir();
	writeJson(dir, "state.json", { lines: ["L1", "L2"] });
	const printed = [];
	const spawned = [];
	sessionStart({ dir, spawnImpl: (...a) => (spawned.push(a), { unref: () => spawned.push("unref") }), log: (l) => printed.push(l) });
	assert.deepEqual(printed, ["L1", "L2"]);
	assert.deepEqual(spawned[0][1].slice(1), ["run", "--by", "sessionStart"]);
	// It never throws, whatever breaks.
	assert.doesNotThrow(() => sessionStart({ dir, spawnImpl: () => { throw new Error("no"); }, log: () => {} }));
});

test("the-session-end-hook-returns-at-once-and-the-waiter-starts-one-run-after-the-session-exits", async () => {
	const { sessionEnd, sessionEndWait, endingSessionPid } = await T();
	const dir = newDir();
	const spawned = [];
	sessionEnd({ dir, pid: 4242, scriptPath: "/s.mjs", spawnImpl: (...a) => (spawned.push(a), { unref: () => spawned.push("unref") }) });
	assert.deepEqual(spawned[0].slice(0, 2), [process.execPath, ["/s.mjs", "session-end-wait", "4242"]]);
	assert.equal(spawned[0][2].detached, true);
	assert.equal(spawned[1], "unref");
	// Off: nothing starts. A failed start never throws.
	writeJson(dir, "settings.json", { triggers: { sessionEnd: { on: false } } });
	sessionEnd({ dir, pid: 1, spawnImpl: (...a) => spawned.push(a) });
	assert.equal(spawned.length, 2);
	writeJson(dir, "settings.json", {});
	assert.doesNotThrow(() => sessionEnd({ dir, spawnImpl: () => { throw new Error("no"); } }));
	// The waiter polls until the process is gone, then starts one run by `sessionEnd`.
	let polls = 0;
	const started = [];
	const code = await sessionEndWait({ dir, pid: 4242, alive: () => ++polls < 4, sleepImpl: async () => {}, startImpl: async (o) => (started.push(o), 0) });
	assert.equal(code, 0);
	assert.equal(polls, 4);
	assert.equal(started.length, 1);
	assert.equal(started[0].by, "sessionEnd");
	// A process that never exits is waited for only up to the limit.
	let forever = 0;
	await sessionEndWait({ dir, pid: 4242, alive: () => (forever++, true), sleepImpl: async () => {}, maxMs: 5000, startImpl: async () => 0 });
	assert.ok(forever <= 6, `polled ${forever} times`);
	// The hook input's pid wins; without one the parent (or its parent, when that is a shell) is waited for.
	assert.equal(endingSessionPid({ input: { pid: 77 }, ppid: 5 }), 77);
	assert.equal(endingSessionPid({ input: null, ppid: 5, run: (cmd, args) => (args.includes("comm=") ? "node\n" : "9\n") }), 5);
});

test("every-session-start-starts-a-run", async () => {
	const { sessionStart } = await T();
	const dir = newDir();
	writeJson(dir, "state.json", { lastFullStartAt: new Date(NOW).toISOString() });
	writeJson(dir, "settings.json", { tickSec: 600 });
	const spawned = [];
	const at = (sec) => sessionStart({ dir, now: () => NOW + sec * 1000, log: () => {}, spawnImpl: () => (spawned.push(sec), { unref: () => {} }) });
	for (const sec of [0, 1, 599, 600]) at(sec);
	assert.deepEqual(spawned, [0, 1, 599, 600]);
});

test("a-removal-log-that-cannot-be-written-is-recorded-and-the-run-still-ends", async () => {
	const dir = newDir();
	// A folder where the removal log goes: the log cannot be replaced.
	mkdirSync(join(dir, "removals.jsonl"));
	await runWith(dir);
	const errors = readFileSync(join(dir, "errors.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.ok(errors.some((e) => e.command === "removals"), "the failed removal log write is in errors.jsonl");
	assert.equal(readJson(dir, "state.json").run, null, "the run ended");
});

test("tick: each tick that starts no run adds one line to tick.log with why", async () => {
	const { tick } = await T();
	const dir = newDir();
	const lines = () => readFileSync(join(dir, "tick.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	// Not due: a full run started a minute ago, and the schedule runs every 15 minutes.
	writeJson(dir, "state.json", { lastFullStartAt: new Date(NOW - 60_000).toISOString() });
	assert.deepEqual(await tick({ dir, now: () => NOW, diskImpl: () => disk(50), startImpl: async () => 0 }), { by: null, code: null });
	assert.deepEqual(lines().at(-1), { at: new Date(NOW).toISOString(), skipped: `space is not low and the schedule is not due: the last full run started 60 s ago, it runs every ${DEFAULTS.triggers.schedule.everySec} s` });
	// Due, but a run holds the lock: its holder is named.
	writeJson(dir, "state.json", { lastFullStartAt: new Date(NOW - 7200_000).toISOString() });
	mkdirSync(join(dir, "lock"));
	writeJson(join(dir, "lock"), "owner.json", { pid: process.pid, startedAt: "2026-12-01T11:59:00.000Z" });
	assert.deepEqual(await tick({ dir, now: () => NOW, diskImpl: () => disk(50), startImpl: async () => 3 }), { by: "schedule", code: 3 });
	assert.deepEqual(lines().at(-1), { at: new Date(NOW).toISOString(), skipped: "a run already holds the lock", by: "schedule", holder: { pid: process.pid, startedAt: "2026-12-01T11:59:00.000Z" } });
	// A started run adds no line.
	const count = lines().length;
	assert.deepEqual(await tick({ dir, now: () => NOW, diskImpl: () => disk(50), startImpl: async () => 0 }), { by: "schedule", code: 0 });
	assert.equal(lines().length, count);
	// Both triggers off, and a tool in charge.
	writeJson(dir, "settings.json", { triggers: { lowDisk: { on: false }, schedule: { on: false } } });
	await tick({ dir, now: () => NOW, diskImpl: () => disk(5), startImpl: async () => 0 });
	assert.equal(lines().at(-1).skipped, "the low-disk trigger is off and the schedule is off");
	writeJson(dir, "in-charge.json", freshSignal({ at: new Date(NOW).toISOString() }));
	await tick({ dir, now: () => NOW, diskImpl: () => disk(5), startImpl: async () => 0 });
	assert.equal(lines().at(-1).skipped, "sage is in charge");
});
