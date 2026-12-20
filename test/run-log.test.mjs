/**
 * test/run-log.test.mjs — each run explained, its own cost, the warnings, the
 * removal log and the always-on part's cost (src/run-log.mjs, with the tally in
 * src/judge.mjs and the owner counts in src/owners/index.mjs).
 * Feature: it-is-watched.
 *
 * Hermetic: every case works in its own temp folder; nothing is removed but
 * files the case made.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../scripts/claude-leftovers-cleanup.mjs";
import { openCache } from "../src/cache.mjs";
import { CLEANUP_RULES, runLeftoversCleanup } from "../src/claude-leftovers.mjs";
import { CAP_REASON, beginTally, checkFailed, failReason, judge } from "../src/judge.mjs";
import { dailyFacts } from "../src/metrics.mjs";
import { loadOwners, newAnswers } from "../src/owners/index.mjs";
import { buildStats, statsLines } from "../src/records.mjs";
import * as R from "../src/run-log.mjs";
import { runOnce } from "../src/triggers.mjs";

const GB = 1e9;
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const tmp = () => mkdtempSync(join(tmpdir(), "tp-runlog-"));
const newDir = (settings = {}) => {
	const dir = join(tmp(), ".trash-panda");
	mkdirSync(dir);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
	return dir;
};
const disk = (freePct) => ({ freeBytes: freePct * 10 * GB, totalBytes: 1000 * GB, freePct });
const rule = (removed = [], kept = []) => ({ removed, kept, errors: 0, bytes: 0, skipped: null });
const fakeResult = (over = {}) => ({ at: new Date(NOW).toISOString(), apply: false, ...Object.fromEntries(CLEANUP_RULES.map(({ key }) => [key, rule()])), duBytes: 0, dfDeltaBytes: null, freeBytesAfter: null, largest: [], ...over });
const history = (dir) =>
	readFileSync(join(dir, "history.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l));

/** One run through runOnce with a fake cleanup; returns the notes and what the cleanup was asked. */
async function run(dir, { result = fakeResult(), pct = 50, now = NOW } = {}) {
	const notes = [];
	const calls = [];
	await runOnce({
		dir,
		report: () => {},
		runImpl: async (a) => {
			calls.push(a);
			return result;
		},
		now: () => now,
		diskImpl: () => disk(pct),
		notifyImpl: async (n) => notes.push(n),
		spawnImpl: () => ({ on() {}, unref() {} }),
	});
	return { notes, calls };
}

test("every-run-is-explained", async () => {
	const dir = newDir();
	const decided = new Map([["/s/a", { kind: "scratch", reader: "desktop", session: "s1" }]]);
	const result = fakeResult({
		scratch: rule([{ path: "/s/a", bytes: 5, reason: "its session is over" }], [{ path: "/s/b", reason: "a process is inside /s/b" }, { path: "/s/c", reason: "changed too recently" }]),
		watch: { finders: { look: 12, scratch: 30 }, owners: { readers: { desktop: { over: 1, running: 1, notMine: 0, failed: 0 } }, unreadable: [] }, cacheHits: { verdicts: 4 }, checksFailed: { inUse: 1 }, capped: {}, decided, children: { count: 3, wallMs: 40 }, wrongRemovals: [] },
	});
	await run(dir, { result });
	const [line] = history(dir);
	assert.equal(line.by, "hand");
	for (const k of ["wallMs", "cpuUserMs", "cpuSystemMs", "peakRssBytes", "fsReads", "fsWrites", "children", "childWallMs", "itemsSeen", "itemsPerSec"]) assert.ok(Number.isInteger(line.cost[k]) && line.cost[k] >= 0, k);
	assert.ok(line.cost.peakRssBytes > 0);
	assert.deepEqual([line.cost.children, line.cost.childWallMs, line.cost.itemsSeen], [3, 40, 3]);
	assert.deepEqual(line.finders, { look: 12, scratch: 30 });
	assert.deepEqual(line.judged.scratch, { found: 3, kept: 2, removed: 1, keptBy: { "a process is inside <path>": 1, "changed too recently": 1 } });
	assert.deepEqual(line.owners.readers.desktop, { over: 1, running: 1, notMine: 0, failed: 0 });
	assert.deepEqual(line.cacheHits, { verdicts: 4 });
	// A check that threw, and a rule that could not run, are both named.
	assert.deepEqual(line.checksFailed, { inUse: 1 });
	assert.deepEqual([line.freeBefore, line.freeAfter], [500 * GB, 500 * GB]);
	assert.deepEqual(line.warnings, [{ code: "error", text: "The run had errors: inUse failed 1 times." }]);
	const skipped = R.explainRun(fakeResult({ uv: { ...rule(), skipped: "uv failed" } }));
	assert.deepEqual(skipped.checksFailed, { "uv cache": 1 });
	// Paths stay in the local log only: the run's metrics take counts and durations.
	assert.ok(!JSON.stringify(R.explainRun(result)).includes("/s/"), "no path in the explained run");
});

test("a-failed-check-leaves-its-reason-and-counts-as-an-error", async () => {
	// The judge records why a check threw, with no path, and marks the error so a finder does not count it again.
	const tally = beginTally();
	const root = mkdtempSync(join(tmpdir(), "tp-why-"));
	const gone = await judge("chrome", { path: join(root, "gone"), look: { openPaths: [], procs: [] } });
	const [[name, why]] = Object.entries(tally.checkErrors);
	assert.deepEqual(why, { [`ENOENT ${gone.error.syscall}`]: 1 });
	assert.equal(tally.checksFailed[name], 1);
	assert.ok(checkFailed(gone.error));
	assert.ok(!checkFailed(new Error("a removal failed")));
	// An error with no code gives its first line, its paths taken out.
	assert.equal(failReason(new Error("Command failed: /usr/bin/find /tmp/x -flags\nmore")), "Command failed: <path> <path> -flags");
	beginTally();

	// Through a run: the history line names the reason, its errors include the failed checks, and the warning says why.
	const dir = newDir();
	const result = fakeResult({ scratch: { ...rule(), errors: 1 }, watch: { checksFailed: { looseAndFree: 2 }, checkErrors: { looseAndFree: { "EIO scandir": 2 } } } });
	await run(dir, { result });
	const [line] = history(dir);
	assert.deepEqual(line.checkErrors, { looseAndFree: { "EIO scandir": 2 } });
	assert.equal(line.errors, 3, "one failed removal and two failed checks");
	assert.deepEqual(line.warnings, [{ code: "error", text: "The run had errors: 1 removals failed, looseAndFree failed 2 times (EIO scandir: 2)." }]);
	const skipped = R.explainRun(fakeResult({ uv: { ...rule(), skipped: "uv failed" } }));
	assert.deepEqual([skipped.errors, skipped.checkErrors], [1, { "uv cache": { "uv failed": 1 } }]);
});

test("a-loose-folder-that-changes-or-cannot-be-read-is-kept-for-a-named-reason", async () => {
	const tally = beginTally();
	const root = mkdtempSync(join(tmpdir(), "tp-loose-"));
	const item = (name) => ({ path: join(root, name), name, listed: true, uid: process.getuid?.() ?? 0, used: new Set(), procs: [], flags: new Map([[join(root, name), false]]), rootForms: [root], alive: () => false, now: Date.now() + DAY, idleDays: 0, bootMs: 0 });
	// An entry its own test removed while the run read it.
	assert.equal((await judge("temp", item("gone"))).keep, "it changed while it was read");
	if (process.getuid?.() !== 0 && process.platform !== "win32") {
		const guarded = join(root, "guarded");
		mkdirSync(join(guarded, "inside"), { recursive: true });
		chmodSync(join(guarded, "inside"), 0);
		try {
			assert.equal((await judge("temp", item("guarded"))).keep, "holds a folder this user cannot read");
		} finally {
			chmodSync(join(guarded, "inside"), 0o700);
		}
	}
	assert.deepEqual(tally.checksFailed, {}, "neither is a failed check");
	// Any other throw is still a failed check, with its reason.
	mkdirSync(join(root, "odd", "123-x"), { recursive: true });
	const odd = await judge("temp", { ...item("odd"), alive: () => { throw new Error("alive failed"); } });
	assert.equal(odd.keep, "alive failed");
	assert.deepEqual(tally.checkErrors, { looseAndFree: { "alive failed": 1 } });
	rmSync(root, { recursive: true, force: true });
	beginTally();
});

test("odd-runs-warn", async () => {
	const base = { only: null, preview: false, errors: 0, freeBefore: 100 * GB, freeAfter: 100 * GB, kinds: { scratch: { items: 1 } }, cost: { wallMs: 1000 } };
	const usual = Array.from({ length: 5 }, () => ({ ...base }));
	assert.deepEqual(R.runWarnings(base, usual), [], "a usual run gives none");
	const codes = (line, h = usual) => R.runWarnings({ ...base, ...line }, h).map((w) => w.code);
	assert.deepEqual(codes({ errors: 8 }), ["error"]);
	assert.deepEqual(codes({ kinds: { scratch: { items: 0 } } }, [...usual, { ...base, preview: true, kinds: { scratch: { items: 4 } } }]), ["previewNotReal"]);
	assert.deepEqual(codes({ cost: { wallMs: 2500 } }), ["slow"]);
	assert.deepEqual(codes({ cost: { wallMs: 2500 } }, usual.slice(0, 4)), [], "too few runs make no usual time");
	assert.deepEqual(codes({ capped: { scratch: 2 } }), ["many"]);
	assert.deepEqual(codes({ owners: { unreadable: ["desktop"] } }), ["ownerUnreadable"]);
	assert.deepEqual(codes({ freeAfter: 98 * GB }), ["spaceFell"]);
	assert.deepEqual(codes({ wrongRemovals: ["/s/a"] }), ["wrongRemoval"]);

	// Through a run: a preview found items, the real run removed none; one Mac alert and one line in stats.
	const dir = newDir({ preview: false });
	writeFileSync(join(dir, "history.jsonl"), `${JSON.stringify({ by: "hand", only: null, startedAt: new Date(NOW - 60_000).toISOString(), finishedAt: new Date(NOW - 60_000).toISOString(), preview: true, kinds: { scratch: { items: 3, freedBytes: 0 } } })}\n`);
	const { notes } = await run(dir, { result: fakeResult({ apply: true }) });
	assert.equal(notes.length, 1);
	assert.equal(notes[0].title, "Trash Panda: 1 warning");
	assert.match(notes[0].body, /scratch: the preview found 3 to remove, the real run removed none\. Run: trash-panda stats/);
	const lines = statsLines(buildStats(dir, { sinceMs: 7 * DAY, now: NOW }));
	assert.ok(lines.includes("Warnings: 1"), lines.join("\n"));
	assert.ok(lines.some((l) => l.includes("the preview found 3 to remove")));

	// A run that throws warns too, and notify off keeps it quiet.
	const failing = newDir();
	const caught = [];
	await assert.rejects(runOnce({ dir: failing, report: () => {}, runImpl: async () => Promise.reject(new Error("boom")), now: () => NOW, diskImpl: () => disk(50), notifyImpl: async (n) => caught.push(n) }), /boom/);
	assert.match(caught[0].body, /The cleanup failed: boom\./);
	const quiet = newDir({ notify: false });
	writeFileSync(join(quiet, "history.jsonl"), readFileSync(join(dir, "history.jsonl"), "utf8").split("\n")[0] + "\n");
	assert.deepEqual((await run(quiet, { result: fakeResult({ apply: true }) })).notes, []);
});

test("a-rule-stops-at-three-times-its-usual-count", async () => {
	const live = (n) => ({ only: null, preview: false, finishedAt: new Date(NOW).toISOString(), kinds: { scratch: { items: n }, temp: { items: 10 } } });
	assert.deepEqual(R.usualCaps([live(1), live(1), live(1), live(1)]), {}, "too few runs: no cap");
	assert.deepEqual(R.usualCaps([live(1), live(1), live(1), live(1), live(1)]), { scratch: 3, temp: 30 });
	// A preview is never capped: it shows everything it would remove.
	const dir = newDir();
	writeFileSync(join(dir, "history.jsonl"), Array.from({ length: 5 }, () => `${JSON.stringify(live(1))}\n`).join(""));
	assert.deepEqual((await run(dir)).calls[0].caps, {});
	const realDir = newDir({ preview: false });
	writeFileSync(join(realDir, "history.jsonl"), Array.from({ length: 5 }, () => `${JSON.stringify(live(1))}\n`).join(""));
	assert.deepEqual((await run(realDir)).calls[0].caps, { scratch: 3, temp: 30 });

	// The judge keeps what passes the cap, names the reader that decided, and counts a path once.
	const tally = beginTally({ scratch: 1 });
	const owner = Object.assign(() => "yes", { reader: "desktop" });
	const folder = () => {
		const path = mkdtempSync(join(tmpdir(), "tp-cap-"));
		writeFileSync(join(path, "f"), "x");
		return path;
	};
	const ask = (path, id) => judge("scratch", { path, id, realRoot: path, now: Date.now(), uid: process.getuid?.() ?? 0, look: { owners: [owner], cwds: [], openPaths: [], procs: [] } });
	const [a, b] = [folder(), folder()];
	assert.match((await ask(a, "s1")).remove, /its session is over/);
	assert.match((await ask(a, "s1")).remove, /its session is over/, "the same path again is not a second removal");
	assert.equal((await ask(b, "s2")).keep, CAP_REASON);
	assert.deepEqual(tally.capped, { scratch: 1 });
	assert.deepEqual(tally.decided.get(a), { kind: "scratch", reader: "desktop", session: "s1" });
	// A check that throws is counted by its name.
	await judge("chrome", { path: join(a, "gone"), look: { openPaths: [], procs: [] } });
	assert.deepEqual(Object.values(tally.checksFailed), [1]);
	beginTally();
});

test("owner-readers-are-counted-and-an-unreadable-one-is-named", async () => {
	const root = tmp();
	const answers = newAnswers();
	const execImpl = async (_bin, args) => ({ stdout: args.at(-1) === "/mine" ? "no" : args.at(-1) === "/bad" ? "perhaps" : "not mine" });
	const owners = loadOwners({ commands: [["/bin/owner"]], execImpl, answers, sessionsDir: join(root, "none"), headlessDir: join(root, "none"), historyDir: root, registryPath: null, cache: openCache(join(root, "cache")) });
	assert.deepEqual(owners.map((o) => o.reader), ["desktop", "headless", "command 1"]);
	const cmd = owners[2];
	assert.equal((await cmd({ path: "/mine" }))[0], "no");
	assert.equal(await cmd({ path: "/other" }), "not mine");
	await assert.rejects(cmd({ path: "/bad" }));
	assert.deepEqual(answers.readers["command 1"], { over: 0, running: 1, notMine: 1, failed: 1 });
	// A registry that cannot be read: the reader is named, and every item is kept.
	const registryPath = join(root, "registry.json");
	writeFileSync(registryPath, "{ not json");
	const unread = newAnswers();
	assert.equal(loadOwners({ answers: unread, sessionsDir: join(root, "none"), headlessDir: join(root, "none"), historyDir: root, registryPath, cache: openCache(join(root, "cache2")) }), null);
	assert.deepEqual(unread.unreadable, ["desktop"]);
	// Cache reuses are counted by part.
	const cache = openCache(join(root, "cache3"));
	cache.hit("verdicts");
	cache.hit("verdicts");
	assert.deepEqual(cache.hits, { verdicts: 2 });
});

test("removals-are-logged-and-a-wrong-removal-is-flagged", async () => {
	const dir = newDir();
	const old = { at: new Date(NOW - 31 * DAY).toISOString(), path: "/s/old", kind: "scratch" };
	writeFileSync(join(dir, "removals.jsonl"), `${JSON.stringify(old)}\n`);
	const decided = new Map([["/s/a", { kind: "scratch", reader: "desktop", session: "s1" }]]);
	const result = fakeResult({ apply: true, scratch: rule([{ path: "/s/a", bytes: 2048, reason: "its session is over" }]), chrome: rule([{ path: "/t/c", bytes: 10, reason: "no process" }]), watch: { decided } });
	assert.equal(R.updateRemovals(dir, { result, now: NOW }), 2);
	assert.equal(R.updateRemovals(dir, { result: { ...result, apply: false }, now: NOW }), 0, "a preview removes nothing, so logs nothing");
	const removals = R.readRemovals(dir, NOW);
	assert.deepEqual(
		removals.map((r) => [r.path, r.kind, r.bytes, r.reason, r.reader, r.session]),
		[
			["/t/c", "chrome", 10, "no process", null, undefined],
			["/s/a", "scratch", 2048, "its session is over", "desktop", "s1"],
		],
	);
	assert.ok(!readFileSync(join(dir, "removals.jsonl"), "utf8").includes("/s/old"), "older than 30 days goes");
	assert.deepEqual(R.recheckItems(dir, NOW), [{ path: "/s/a", id: "s1" }]);

	// The cleanup asks the owner readers about each: a session that shows as running is a wrong removal.
	const root = tmp();
	const execImpl = async (bin, args) => ({ stdout: bin === "/bin/owner" ? (args.at(-1) === "/s/a" ? "no" : "not mine") : "" });
	const cleanup = await runLeftoversCleanup({ now: NOW, volume: root, recheck: [{ path: "/s/a", id: "s1" }, { path: "/s/b" }], deps: { settings: { ownerCommands: [["/bin/owner"]] }, execImpl, chromeRoots: [], vmRoots: [], devCacheDirs: [], registryPath: join(root, "none.json"), home: root, scratchRoot: join(root, "no-scratch"), sessionsDir: join(root, "no-sessions"), headlessDir: join(root, "no-headless"), historyDir: join(root, "no-history"), tempRoot: join(root, "no-temp"), playwrightRoot: null, uvBin: null, cacheDir: join(root, "cache") } });
	assert.deepEqual(cleanup.watch.wrongRemovals, ["/s/a"]);
	assert.ok(Number.isInteger(cleanup.watch.finders.recheck));

	R.updateRemovals(dir, { result: fakeResult(), now: NOW + 1000, wrong: cleanup.watch.wrongRemovals });
	const flagged = R.readRemovals(dir, NOW + 1000);
	assert.equal(flagged[0].wrongAt, undefined);
	assert.equal(flagged[1].wrongAt, new Date(NOW + 1000).toISOString());
	assert.deepEqual(R.recheckItems(dir, NOW + 1000), [], "flagged once");
	const lines = R.removedLines(flagged);
	assert.equal(lines[0], "Removals in the last 30 days: 2, 1 wrong");
	assert.match(lines[2], /scratch 2\.0 KB \/s\/a: its session is over \(decided by desktop\)\. WRONG REMOVAL/);
	assert.deepEqual(R.removedLines([]), ["No removals in the last 30 days."]);

	// `trash-panda stats --removed` prints it; --json prints the list.
	const out = [];
	const deps = { dir, log: (l) => out.push(l), err: (l) => out.push(l), notice: async () => {} };
	assert.equal(await main(["stats", "--removed"], deps), 0);
	assert.match(out[0], /^No removals|^Removals in the last 30 days/);
	out.length = 0;
	assert.equal(await main(["stats", "--removed", "--json"], deps), 0);
	assert.equal(JSON.parse(out[0]).format, 1);
});

test("the-always-on-part-records-its-cost-per-day", async () => {
	const dir = newDir();
	const cost = { wallMs: 10, cpuUserMs: 3, cpuSystemMs: 2, peakRssBytes: 100 };
	R.addOverhead(dir, "tick", cost, NOW - DAY);
	R.addOverhead(dir, "tick", { ...cost, peakRssBytes: 300 }, NOW - DAY);
	R.addOverhead(dir, "session-start", cost, NOW - DAY);
	const days = R.readOverhead(dir);
	assert.deepEqual(days["2026-12-18"].tick, { count: 2, wallMs: 20, cpuMs: 10, peakRssBytes: 300 });
	assert.deepEqual(R.overheadOf(days, "2026-12-18"), { count: 3, wallMs: 30, cpuMs: 15, peakRssBytes: 300 });
	assert.equal(R.overheadOf(days, "2026-12-17"), null);
	// Only 14 days are kept.
	for (let i = 2; i < 20; i++) R.addOverhead(dir, "tick", cost, NOW - i * DAY);
	assert.equal(Object.keys(R.readOverhead(dir)).length, 14);

	// Each always-on command adds its own row; a hand command adds none.
	const cli = newDir();
	const deps = { dir: cli, log: () => {}, err: () => {}, notice: async () => {}, sessionEnd: () => {}, endingSessionPid: () => 0, readHookInput: async () => null };
	await main(["session-end"], deps);
	await main(["stats"], deps);
	const today = Object.values(R.readOverhead(cli))[0];
	assert.deepEqual(Object.keys(today), ["session-end"]);
	assert.equal(today["session-end"].count, 1);
	assert.ok(today["session-end"].peakRssBytes > 0);

	// The daily report carries yesterday's totals and the machine class.
	const facts = dailyFacts({ dir, execImpl: () => "26.4.1", appDirs: [], now: () => NOW });
	assert.ok(Number.isInteger(facts.overhead_count) && facts.cores > 0 && facts.memory_bytes > 0);
	assert.equal(facts.os, process.platform);
	assert.ok(!existsSync(join(dir, "overhead.json.tmp")));
});
