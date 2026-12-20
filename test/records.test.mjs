/**
 * test/records.test.mjs — the run history, the falls, the errors, and the
 * `stats` and `diagnose` commands: src/records.mjs.
 * Features: history-details, session-name, mark-events, stats-command, diagnose-command.
 *
 * Hermetic: every case works in its own temp folder with the disk, the clock
 * and the cleanup injected; no launchd is asked.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLEANUP_RULES } from "../src/claude-leftovers.mjs";
import { DEFAULTS } from "../src/settings.mjs";
import { main } from "../scripts/claude-leftovers-cleanup.mjs";

// Loaded inside each case, so one missing piece fails one case, not the file.
const T = () => import("../src/triggers.mjs");
const R = () => import("../src/records.mjs");

const GB = 1e9;
const SCRIPT_FILE = fileURLToPath(new URL("../scripts/claude-leftovers-cleanup.mjs", import.meta.url));
const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const newDir = () => {
	const dir = join(mkdtempSync(join(tmpdir(), "tp-rec-")), ".trash-panda");
	mkdirSync(dir);
	return dir;
};
const disk = (freePct) => ({ freeBytes: freePct * 10 * GB, totalBytes: 1000 * GB, freePct });
const NO_DISK = { freeBytes: null, totalBytes: null, freePct: null };
const lines = (dir, name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const write = (dir, name, list) => writeFileSync(join(dir, name), list.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
const rule = (over = {}) => ({ removed: [], kept: [], errors: 0, bytes: 0, skipped: null, ...over });
const fakeResult = (over = {}) => ({ at: iso(NOW), apply: true, ...Object.fromEntries(CLEANUP_RULES.map(({ key }) => [key, rule()])), duBytes: 0, dfDeltaBytes: null, freeBytesAfter: null, largest: [], ...over });
const SOME = fakeResult({
	duBytes: 9 * GB,
	repos: rule({ removed: [{ path: "/w/a", bytes: GB, reason: "x", repo: "/w" }], bytes: GB, kept: [["b", "locked"], ["c", "locked"], ["d", "gh failed"]].map(([name, reason]) => ({ path: `/w/${name}`, reason, repo: "/w" })) }),
	codeFolder: rule({ removed: [{ path: "/w/e", bytes: 2 * GB, reason: "x", repo: "/w" }], bytes: 2 * GB }),
	records: rule({ removed: [{ path: "/r", bytes: null, reason: "x" }] }),
	rebuild: rule({ removed: [{ path: "/n", bytes: 6 * GB, reason: "x" }], bytes: 6 * GB, errors: 1, kept: [{ path: "/t", reason: "process 4242 is running" }] }),
	uv: rule({ skipped: "uv cache dir failed" }),
	tests: rule({ skipped: "not in --only" }),
	temp: rule({ removedCount: 3 }),
});

async function run(dir, { by = "schedule", session, pcts = [12, 40], result = SOME, now = NOW } = {}) {
	// The lock and live.json look too; the first looks are before the cleanup.
	let cleaned = false;
	await (await T()).runOnce({ dir, by, session, runImpl: async () => ((cleaned = true), result), now: () => now, diskImpl: () => disk(pcts[cleaned ? 1 : 0]), criticalImpl: async () => {} });
}

test("history-details: a run of every trigger records free space, its kinds, why items stayed and its errors", async () => {
	for (const by of ["lowDisk", "schedule", "sessionStart", "hand", "sage"]) {
		const dir = newDir();
		writeFileSync(join(dir, "settings.json"), '{"preview": false}');
		await run(dir, { by });
		const [line] = lines(dir, "history.jsonl");
		// One failed removal and one check that could not run (uv), each counted once, with the check's reason.
		assert.deepEqual([line.by, line.freeBefore, line.freeAfter, line.freedBytes, line.errors], [by, 120 * GB, 400 * GB, 9 * GB, 2]);
		const uvLabel = CLEANUP_RULES.find((r) => r.key === "uv").label;
		assert.deepEqual(line.checkErrors?.[uvLabel], { "uv cache dir failed": 1 });
		assert.deepEqual(line.kinds, {
			worktrees: { items: 2, freedBytes: 3 * GB },
			records: { items: 1, freedBytes: 0 },
			rebuildables: { items: 1, freedBytes: 6 * GB },
			caches: { items: 0, freedBytes: 0 },
			scratch: { items: 0, freedBytes: 0 },
			tests: { items: 0, freedBytes: 0 },
			chrome: { items: 0, freedBytes: 0 },
			uv: { items: 0, freedBytes: 0 },
			playwright: { items: 0, freedBytes: 0 },
			devcaches: { items: 0, freedBytes: 0 },
			temp: { items: 3, freedBytes: 0 },
			vm: { items: 0, freedBytes: 0 },
		});
		assert.deepEqual(line.kept, [{ reason: "locked", count: 2 }, { reason: "gh failed", count: 1 }, { reason: "process N is running", count: 1 }]);
		// The kinds add up to the run's freed bytes.
		assert.equal(Object.values(line.kinds).reduce((n, k) => n + k.freedBytes, 0), line.freedBytes);
	}
	// A preview frees nothing in any kind, and unknown free space is null.
	const { KINDS, runDetails } = await R();
	const preview = runDetails(SOME, { before: NO_DISK, after: undefined, deleted: false });
	assert.deepEqual([preview.freeBefore, preview.freeAfter, preview.kinds.worktrees], [null, null, { items: 2, freedBytes: 0 }]);
	// Every rule belongs to exactly one kind.
	assert.deepEqual(Object.values(KINDS).flat().sort(), CLEANUP_RULES.map((r) => r.key).sort());
});

test("history-details: a keep reason in the record holds no path, number or command line", async () => {
	const { plainReason } = await R();
	assert.equal(plainReason("EACCES: permission denied, rmdir '/home/me/My Work/x'"), "EACCES: permission denied, rmdir <path>");
	assert.equal(plainReason("cannot open /home/me/x (again)"), "cannot open <path> (again)");
	assert.equal(plainReason("Command failed: git -C /home/me/x worktree remove\nfatal: /y"), "Command failed");
	assert.equal(plainReason("3 merged pull requests"), "N merged pull requests");
	assert.equal(plainReason("the app's registry names it"), "the app's registry names it");
});

test("history-details: a full record file is rotated, both are read, and older or broken lines still read", async () => {
	const { appendRecord, readRecords } = await R();
	const { readView } = await import("../src/tui/watch.mjs");
	const dir = newDir();
	const at = (n) => ({ finishedAt: iso(NOW + n), freedBytes: n });
	for (let n = 0; n < 3; n++) appendRecord(dir, "history.jsonl", at(n), { maxBytes: 80 });
	appendRecord(dir, "history.jsonl", at(3), { maxBytes: 80 });
	assert.deepEqual(readRecords(dir, "history.jsonl", "finishedAt").map((r) => r.freedBytes), [0, 1, 2, 3]);
	assert.deepEqual([lines(dir, "history.jsonl.1").length, lines(dir, "history.jsonl").length], [2, 2]);
	// The next rotation replaces the older file, so two files is the most there is.
	appendRecord(dir, "history.jsonl", at(4), { maxBytes: 80 });
	assert.deepEqual(readRecords(dir, "history.jsonl", "finishedAt").map((r) => r.freedBytes), [2, 3, 4]);
	assert.equal(readView(dir, { now: NOW }).history.length, 3, "the watch screen reads the rotated runs too");
	write(dir, "history.jsonl", ["not json", "[]", '{"finishedAt":"soon"}', at(7)]);
	assert.deepEqual(readRecords(dir, "history.jsonl", "finishedAt").map((r) => r.freedBytes), [2, 3, 7]);
	assert.deepEqual(readRecords(dir, "none.jsonl"), []);
});

test("session-name: a session-start line carries the session's title, else its folder's name, and nothing else does", async () => {
	const { sessionName } = await R();
	assert.equal(sessionName({ session_title: " Fix the\nlogin ", cwd: "/code/app" }), "Fix the login");
	assert.equal(sessionName({ session_title: "", cwd: "/code/app/" }), "app");
	assert.equal(sessionName({ session_title: 7, cwd: "/" }), null);
	assert.equal(sessionName({ session_title: "x".repeat(500) }).length, 200);
	assert.equal(sessionName(null), null);

	const dir = newDir();
	await run(dir, { by: "sessionStart", session: "Fix the login" });
	await run(dir, { by: "sessionStart" });
	await run(dir, { by: "schedule", session: "Fix the login" });
	assert.deepEqual(lines(dir, "history.jsonl").map((l) => l.session), ["Fix the login", null, undefined]);
	for (const name of ["state.json", "live.json", "events.jsonl"]) assert.ok(!readFileSync(join(dir, name), "utf8").includes("Fix the login"), `${name} holds the session's name`);

	// The hook hands it on in the environment, never in the arguments.
	const spawned = [];
	const { SESSION_ENV, sessionStart } = await T();
	sessionStart({ dir, session: "Fix the login", log: () => {}, spawnImpl: (...a) => (spawned.push(a), { unref: () => {} }) });
	assert.equal(spawned[0][2].env[SESSION_ENV], "Fix the login");
	assert.ok(!spawned[0][1].join(" ").includes("Fix"));

	// The command line reads the hook input and passes the name; the child reads it once and drops it.
	const seen = [];
	const deps = { dir, log: () => {}, out: () => {}, notice: async () => {}, readHookInput: async () => ({ cwd: "/code/app" }), sessionStart: (o) => seen.push(o.session), runOnce: async (o) => seen.push(o.session) };
	assert.equal(await main(["session-start"], deps), 0);
	process.env[SESSION_ENV] = "from the hook";
	assert.equal(await main(["_cleanup", "--by", "sessionStart"], deps), 0);
	assert.equal(process.env[SESSION_ENV], undefined);
	assert.equal(await main(["_cleanup"], deps), 0);
	assert.deepEqual(seen, ["app", "from the hook", null]);
});

test("session-name: the hook input is never waited for", async () => {
	const { readHookInput } = await R();
	const pipe = (text) => {
		const s = new PassThrough();
		s.end(text);
		return s;
	};
	assert.deepEqual(await readHookInput(pipe('{"cwd":"/a"}')), { cwd: "/a" });
	assert.equal(await readHookInput(pipe("")), null);
	assert.equal(await readHookInput({ isTTY: true }), null);
	// A pipe nobody closes, and one that breaks.
	assert.equal(await readHookInput(new PassThrough(), { waitMs: 20 }), null);
	const broken = new PassThrough();
	const read = readHookInput(broken);
	broken.emit("error", new Error("gone"));
	assert.equal(await read, null);

	// For real: the program with an open pipe on stdin ends by itself, and reads a closed one.
	const home = mkdtempSync(join(tmpdir(), "tp-rec-home-"));
	mkdirSync(join(home, ".trash-panda"));
	writeFileSync(join(home, ".trash-panda", "settings.json"), '{"triggers": {"sessionStart": {"on": false}}}');
	const child = spawn(process.execPath, [fileURLToPath(new URL("../scripts/claude-leftovers-cleanup.mjs", import.meta.url)), "session-start"], { env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "ignore", "ignore"] });
	const code = await new Promise((resolve) => child.on("close", resolve));
	child.stdin.destroy();
	assert.equal(code, 0);
});

test("mark-events: each fall under a mark and each return is one line, with its time under, even with no run", async () => {
	const { tick } = await T();
	const dir = newDir();
	let at = NOW;
	const look = async (d) => {
		await tick({ dir, now: () => at, diskImpl: () => d, startImpl: async () => 0 });
		at += 60_000;
	};
	await look(disk(50));
	assert.deepEqual(lines(dir, "events.jsonl"), [], "a first look above both marks is no crossing");
	for (const d of [disk(15), disk(14), NO_DISK, disk(8), disk(20), disk(20.1), disk(19.9)]) await look(d);
	const seen = lines(dir, "events.jsonl");
	assert.deepEqual(seen[0], { at: iso(NOW + 60_000), mark: "low", to: "under", markPct: 20, freeBytes: 150 * GB, freePct: 15 });
	assert.deepEqual(seen.map((e) => [e.mark, e.to, e.underSec]), [["low", "under", undefined], ["critical", "under", undefined], ["low", "back", 240], ["critical", "back", 60], ["low", "under", undefined]]);
	// A run sees a fall before it and the return after it.
	const runDir = newDir();
	await run(runDir, { pcts: [5, 40] });
	assert.deepEqual(lines(runDir, "events.jsonl").map((e) => `${e.mark} ${e.to}`), ["low under", "critical under", "low back", "critical back"]);
	// A folder that cannot be written stops nothing.
	const { recordCrossings } = await R();
	const locked = newDir();
	chmodSync(locked, 0o555);
	try {
		assert.doesNotThrow(() => recordCrossings(locked, { disk: disk(5), settings: DEFAULTS, now: NOW }));
	} finally {
		chmodSync(locked, 0o755);
	}
	// A record file that cannot be appended to is itself named in the errors (a new folder: Windows ignores the mode above).
	const broken = newDir();
	mkdirSync(join(broken, "events.jsonl"));
	recordCrossings(broken, { disk: disk(5), settings: DEFAULTS, now: NOW });
	assert.equal(lines(broken, "errors.jsonl")[0].command, "events");
});

test("stats-command: falls, time under each mark, runs per trigger, space per kind, keep reasons and runs that freed nothing", async () => {
	const { buildStats, parseSince, statsLines } = await R();
	assert.deepEqual(["7d", "12h", "2w", "0d", "7", "d", "-1d", "7 d", ""].map(parseSince), [7 * 24 * HOUR, 12 * HOUR, 14 * 24 * HOUR, null, null, null, null, null, null]);
	const dir = newDir();
	const empty = buildStats(dir, { sinceMs: 24 * HOUR, now: NOW });
	assert.deepEqual([empty.runs.total, empty.freedBytes, empty.falls.low], [0, 0, { falls: 0, underSec: 0, underNow: false }]);
	assert.equal(statsLines(empty).length, 5);

	const event = (hoursAgo, mark, to) => ({ at: iso(NOW - hoursAgo * HOUR), mark, to });
	write(dir, "events.jsonl", [
		event(26, "low", "under"), // began before the window: its time counts from the window's start, the fall does not
		event(23, "low", "back"),
		event(20, "low", "under"),
		event(19.5, "low", "under"), // two processes saw one fall
		event(19, "low", "back"),
		event(18.5, "low", "back"),
		event(1, "critical", "under"),
		event(-1, "critical", "back"), // after the window
	]);
	const line = (hoursAgo, by, over = {}) => ({ by, only: null, finishedAt: iso(NOW - hoursAgo * HOUR), preview: false, removed: 1, freedBytes: 0, critical: false, ...over });
	const kinds = (k) => ({ worktrees: { items: 1, freedBytes: 3 * GB }, records: { items: 2, freedBytes: 0 }, ...k });
	write(dir, "history.jsonl", [
		line(30, "hand", { freedBytes: 99 * GB, kinds: kinds() }),
		line(5, "lowDisk", { freedBytes: 4 * GB }), // an older version's line
		line(4, "schedule", { freedBytes: 3 * GB, freeBefore: 100 * GB, freeAfter: 103 * GB, kinds: kinds(), kept: [{ reason: "locked", count: 2 }] }),
		line(3, "sessionStart", { session: "Fix the login", freedBytes: 3 * GB, freeBefore: 103 * GB, freeAfter: 106 * GB, kinds: kinds(), kept: [{ reason: "locked", count: 1 }, { reason: "gh failed", count: 5 }] }),
		line(2, "schedule", { kinds: {} }),
		line(1, "schedule", { preview: true, kinds: kinds() }),
	]);
	const s = buildStats(dir, { sinceMs: 24 * HOUR, now: NOW });
	assert.deepEqual(s.falls, { low: { falls: 1, underSec: 2 * 3600, underNow: false }, critical: { falls: 1, underSec: 3600, underNow: true } });
	assert.deepEqual(s.runs, { total: 5, byTrigger: { lowDisk: 1, schedule: 3, sessionStart: 1 }, preview: 1, freedNothing: 1, withoutKinds: 1 });
	assert.equal(s.freedBytes, 10 * GB);
	assert.deepEqual([s.kinds.worktrees, s.kinds.records, s.kinds.uv], [{ items: 2, freedBytes: 6 * GB }, { items: 4, freedBytes: 0 }, { items: 0, freedBytes: 0 }]);
	assert.deepEqual(s.kept, [{ reason: "gh failed", count: 5 }, { reason: "locked", count: 3 }]);
	assert.deepEqual(s.recoveries.map((r) => [r.by, r.session, r.freedBytes, r.freeBefore]), [["lowDisk", null, 4 * GB, null], ["schedule", null, 3 * GB, 100 * GB], ["sessionStart", "Fix the login", 3 * GB, 103 * GB]]);
	const text = statsLines(s);
	for (const want of ["Falls under the low mark: 1, 2 h 0 min under it", "Falls under the critical mark: 1, 1 h 0 min under it, under it now", "Runs: 5 (lowDisk 1, schedule 3, sessionStart 1), 1 in preview, 1 freed nothing", "Recovered: 10.0 GB", "  worktrees: 2, 6.0 GB", "  1 older runs did not record their kinds", `  ${iso(NOW - 3 * HOUR)} sessionStart (Fix the login): 3.0 GB, free 103.0 GB to 106.0 GB`, "  5 gh failed"]) assert.ok(text.includes(want), `${want}\n${text.join("\n")}`);
	assert.match(statsLines({ ...s, falls: { low: { falls: 1, underSec: 90 }, critical: { falls: 0, underSec: 5 } } })[1], /1 min under it$/);

	// The command line, over a real run's own records.
	const real = newDir();
	writeFileSync(join(real, "settings.json"), '{"preview": false}');
	await run(real, { by: "sessionStart", session: "Fix the login", now: Date.now() - 1000 });
	const out = [];
	const errs = [];
	const go = (argv) => main(argv, { dir: real, log: (l) => out.push(l), err: (l) => errs.push(l), notice: async () => {} });
	assert.equal(await go(["stats", "--since", "1d", "--json"]), 0);
	const parsed = JSON.parse(out.pop());
	assert.deepEqual([parsed.format, parsed.falls.low.falls, parsed.freedBytes, parsed.kinds.rebuildables.freedBytes, parsed.recoveries[0].session], [1, 1, 9 * GB, 6 * GB, "Fix the login"]);
	assert.equal(await go(["stats"]), 0);
	assert.ok(out.includes("Recovered: 9.0 GB"), out.join("\n"));
	for (const argv of [["stats", "--since"], ["stats", "--since", "soon"], ["stats", "--x"], ["stats", "x", "--since", "7d"], ["diagnose", "x"]]) assert.equal(await go(argv), 1, argv.join(" "));
	assert.match(errs[0], /^Usage:/);
});

test("diagnose-command: the last errors, the checks with no answer, the job and the hook, and the tick log", async () => {
	const { diagnosisLines } = await R();
	const { setup } = await import("../src/setup.mjs");
	const dir = newDir();
	const home = join(dir, "..");
	const asked = [];
	const go = async (argv, over = {}) => {
		const out = [];
		const code = await main(argv, { dir, home, scriptPath: "/s.mjs", log: (l) => out.push(l), err: () => {}, out: () => {}, notice: async () => {}, launchctl: (a) => asked.push(a.join(" ")), ...over });
		return { code, out };
	};
	const diagnose = async (over) => JSON.parse((await go(["diagnose", "--json"], over)).out[0]);
	const notLoaded = { launchctl: () => { throw new Error("not loaded"); } };
	const none = await diagnose(notLoaded);
	assert.deepEqual([none.lastLookAt, none.lastRunAt, none.errors, none.unreadable, none.skipped, none.job, none.hook, none.tickLog], [null, null, [], [], [], { installed: false, loaded: false }, { installed: false }, []]);
	assert.ok(diagnosisLines(none).includes("Last errors: none"));

	// Setup's own wiring is what diagnose looks for.
	await setup({ home, dir, nodePath: "/n", scriptPath: "/p/claude-leftovers-cleanup.mjs", uid: 501, launchctl: () => {}, tickSec: 300, refreshLiveImpl: async () => {}, cwds: [] });
	const wired = await diagnose();
	assert.deepEqual([wired.job, wired.hook], [{ installed: true, loaded: true }, { installed: true }]);
	assert.match(asked[0], /^print gui\/\d+\/io\.github\.trash-panda\.tick$/);

	// diagnose-catches-a-missing-or-temporary-job-path: the job quits when its file goes, so diagnose names it.
	assert.equal(none.script, null, "no setup, no path to check");
	assert.deepEqual(wired.script, { path: "/p/claude-leftovers-cleanup.mjs", problem: "is missing" });
	assert.ok((await go(["diagnose"])).out.includes("Job script: /p/claude-leftovers-cleanup.mjs is missing; run setup again from the installed copy"));
	const temp = join(realpathSync(mkdtempSync(join(tmpdir(), "tp-npx-"))), "claude-leftovers-cleanup.mjs");
	writeFileSync(temp, "");
	writeFileSync(join(dir, "setup.json"), JSON.stringify({ command: ["/n", temp] }));
	assert.deepEqual((await diagnose()).script, { path: temp, problem: "is in a temporary folder" });
	writeFileSync(join(dir, "setup.json"), JSON.stringify({ command: ["/n", SCRIPT_FILE] }));
	assert.deepEqual((await diagnose()).script, { path: SCRIPT_FILE, problem: null });
	assert.ok((await go(["diagnose"])).out.includes(`Job script: ${SCRIPT_FILE}`));

	// A run's own records, then each command that fails.
	await run(dir, { by: "hand" });
	writeFileSync(join(dir, "tick.log"), Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n"));
	writeFileSync(join(dir, "settings.json"), '{"nope": 1}');
	const boom = async () => {
		throw new Error("boom\nstack");
	};
	assert.equal((await go(["_cleanup", "--by", "schedule"], { runOnce: boom })).code, 1);
	assert.equal((await go(["tick"], { tick: boom })).code, 0);
	assert.equal((await go(["tick"], { tick: async () => ({ by: "lowDisk", code: 1 }) })).code, 0);
	assert.equal((await go(["tick"], { tick: async () => ({ by: "lowDisk", code: 3 }) })).code, 0);
	assert.equal((await go(["run"], { startRun: async () => 1 })).code, 1);
	assert.equal((await go(["run"], { startRun: async () => 3 })).code, 3);
	const d = await diagnose();
	assert.deepEqual(d.errors.map((e) => [e.command, e.message]), [["cleanup by schedule", "boom"], ["tick", "boom"], ["tick by lowDisk", "Could not start a cleanup."], ["run by hand", "Could not start a cleanup."]]);
	assert.deepEqual(d.unreadable, [{ reason: "gh failed", count: 1 }], "in use or locked is an answer");
	assert.deepEqual(d.skipped, [{ rule: "uv cache", reason: "uv cache dir failed" }]);
	assert.deepEqual([d.lastLookAt, d.lastRunAt], [iso(NOW), iso(NOW)]);
	assert.deepEqual(d.settingsProblems, ["nope: unknown key"]);
	assert.deepEqual([d.tickLog.length, d.tickLog.at(-1)], [20, "line 29"]);
	const { out } = await go(["diagnose"]);
	for (const want of ["Session-start hook: installed", "  1 gh failed", "  uv cache: uv cache dir failed", "  nope: unknown key", "  line 29"]) assert.ok(out.includes(want), `${want}\n${out.join("\n")}`);
	assert.ok(out.some((l) => l.endsWith("tick by lowDisk: Could not start a cleanup.")));
});
