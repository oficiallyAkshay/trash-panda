/**
 * test/low-space-alert.test.mjs — the notification for a disk that stays low and
 * what it names: the alert in src/triggers.mjs, src/largest.mjs and each
 * platform's notify. Nothing here shows a notification or cleans anything.
 * Features: low-space-alert.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CLEANUP_RULES, largestFolders, runLeftoversCleanup } from "../src/claude-leftovers.mjs";
import { measureLeft } from "../src/largest.mjs";
import * as darwin from "../src/platform/darwin.mjs";
import * as linux from "../src/platform/linux.mjs";
import * as win32 from "../src/platform/win32.mjs";
import { lowSpaceNote, reportOnly, runOnce } from "../src/triggers.mjs";

const GB = 1e9;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const disk = (freePct) => ({ freeBytes: 10 * freePct * GB, totalBytes: 1000 * GB, freePct });
const rule = () => ({ removed: [], kept: [], errors: 0, bytes: 0, skipped: null });
const fakeResult = (largest) => ({ at: new Date(NOW).toISOString(), apply: false, ...Object.fromEntries(CLEANUP_RULES.map(({ key }) => [key, rule()])), duBytes: 0, dfDeltaBytes: null, freeBytesAfter: null, largest });
const newDir = (settings = {}) => {
	const dir = join(mkdtempSync(join(tmpdir(), "tp-alert-")), ".trash-panda");
	mkdirSync(dir);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
	return dir;
};
const read = (dir, name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
const big = [{ path: "/code/big", bytes: 81 * GB }];

/** One run at `hours` after NOW; returns the notes it asked to show and whether it asked for sizes. */
async function run(dir, hours, pct, { largest = big, only = null } = {}) {
	const notes = [];
	let measured;
	await runOnce({
		dir,
		only,
		now: () => NOW + hours * HOUR,
		diskImpl: () => disk(pct),
		runImpl: async (o) => ((measured = o.measureLargest), fakeResult(pct < 20 ? (o.measureLargest ? largest : null) : [])),
		notifyImpl: async (n) => notes.push(n),
	});
	return { notes, measured };
}

test("low-space-alert: once when a low stretch starts, then once a day, and again in a new stretch", async () => {
	const dir = newDir();
	const count = async (hours, pct, opts) => (await run(dir, hours, pct, opts)).notes.length;
	assert.equal(await count(0, 50), 0);
	assert.equal(await count(1, 10.7), 1);
	assert.equal(await count(2, 10.7), 0);
	assert.equal(await count(24, 10.7), 0);
	assert.equal(await count(25, 10.7), 1);
	assert.equal(await count(26, 50), 0);
	assert.equal(await count(27, 10.7), 1);
});

test("low-space-alert: says free space, what was freed and what is left", async () => {
	const { notes } = await run(newDir(), 0, 10.7);
	assert.deepEqual(notes, [{ title: "Low disk: 107.0 GB free (10.7%)", body: "Preview is on, so nothing was deleted. Biggest folders left: /code/big 81.0 GB." }]);
	const note = lowSpaceNote({ disk: disk(5), freedBytes: 0, preview: false, home: "/h", largest: [{ path: '/h/a\n"b', bytes: 2 * GB, partial: true }] });
	assert.equal(note.body, 'Cleanup freed only 0.0 KB. Biggest folders left: ~/a "b at least 2.0 GB.');
});

test("low-space-alert: notify off, and a run limited to one class, show nothing", async () => {
	assert.equal((await run(newDir({ notify: false }), 0, 5)).notes.length, 0);
	assert.equal((await run(newDir(), 0, 5, { only: "uv" })).notes.length, 0);
});

test("low-space-alert: a notification that fails is recorded and the run finishes", async () => {
	const dir = newDir();
	await runOnce({ dir, now: () => NOW, diskImpl: () => disk(5), runImpl: async () => fakeResult(big), notifyImpl: async () => { throw new Error("no screen"); } });
	assert.match(readFileSync(join(dir, "errors.jsonl"), "utf8"), /no screen/);
	assert.equal(read(dir, "live.json").state, "idle");
});

test("low-space-alert: sizes once a day, also across a recovery, into state, history and live.json", async () => {
	const dir = newDir();
	assert.equal((await run(dir, 0, 10)).measured, true);
	assert.equal((await run(dir, 1, 10)).measured, false);
	await run(dir, 2, 50);
	assert.equal(read(dir, "live.json").largest, undefined);
	const again = await run(dir, 3, 10);
	assert.equal(again.measured, false);
	assert.match(again.notes[0].body, /\/code\/big 81\.0 GB/);
	assert.deepEqual(read(dir, "live.json").largest, big);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "history.jsonl"), "utf8").trim().split("\n").at(-1)).largest, big);
	assert.equal((await run(dir, 24, 10)).measured, true);
});

test("low-space-alert: the report prints the large folders", async () => {
	const lines = [];
	await reportOnly({ runImpl: async () => fakeResult(big), log: (l) => lines.push(l) });
	assert.equal(lines.at(-1), "  large folder /code/big: 81.0 GB");
});

test("low-space-alert: temp, history and scratch folders are sized whole, at low priority with a time limit", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-left-")));
	const [code, temp, scratch] = ["code", "temp", "scratch"].map((n) => (mkdirSync(join(root, n)), join(root, n)));
	const calls = [];
	const execImpl = async (cmd, args, opts) => {
		calls.push([cmd, ...args.slice(0, 3), opts.timeout]);
		const dir = args.at(-1);
		if (dir === scratch) throw Object.assign(new Error("timed out"), { stdout: `4\t${dir}/a\n8\t${dir}/b\n` });
		return { stdout: dir === code ? `900\t${dir}/repo\n900\t${dir}\n` : `2\t${dir}\n` };
	};
	const out = await measureLeft({ repoRoots: [code], folders: [temp, join(root, "gone"), scratch], largestFolders, execImpl });
	assert.deepEqual(out, [
		{ path: `${code}/repo`, bytes: 900 * 1024 },
		{ path: scratch, bytes: 12 * 1024, partial: true },
		{ path: temp, bytes: 2048 },
	]);
	assert.deepEqual(calls[0], ["/usr/bin/nice", "-n", "19", "/usr/bin/du", 120_000]);
});

test("low-space-alert: a low run with no repo roots still sizes what is left", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "tp-left-")));
	const execImpl = async (cmd, args) => ({ stdout: cmd === "/usr/bin/nice" ? `5\t${args.at(-1)}\n` : "" });
	const deps = { execImpl, statfsImpl: () => ({ bavail: 1n, bsize: 4096n, blocks: 100n }), settings: { repoRoots: [] }, tempRoot: root, historyDir: join(root, "none"), scratchRoot: join(root, "none"), chromeRoots: [], vmRoots: [], registryPath: join(root, "none.json"), home: root, sessionsDir: join(root, "none"), playwrightRoot: null, uvBin: null };
	assert.deepEqual((await runLeftoversCleanup({ apply: false, now: NOW, volume: root, deps })).largest, [{ path: root, bytes: 5120 }]);
});

test("low-space-alert: macOS passes the words as arguments, never as script", async () => {
	const calls = [];
	const note = { title: "T", body: '" & do shell script "boom' };
	assert.equal(await darwin.notify(note, { execImpl: async (...a) => calls.push(a) }), true);
	const [bin, args] = calls[0];
	assert.equal(bin, "/usr/bin/osascript");
	assert.deepEqual(args.slice(-2), [note.title, note.body]);
	assert.equal(args.slice(0, -2).join(" ").includes("boom"), false);
	assert.equal(await darwin.notify(note, { execImpl: async () => { throw new Error("no"); } }), false);
});

test("low-space-alert: Linux uses notify-send when there is one, Windows shows none", async () => {
	const calls = [];
	const execImpl = async (...a) => calls.push(a);
	assert.equal(await linux.notify({ title: "T", body: "<b>&" }, { execImpl, existsSyncImpl: () => false }), false);
	assert.equal(await linux.notify({ title: "T", body: "<b>&" }, { execImpl, existsSyncImpl: () => true, env: { PATH: "/usr/bin" } }), true);
	assert.deepEqual(calls[0].slice(0, 2), [join("/usr/bin", "notify-send"), ["--", "T", "&lt;b&gt;&amp;"]]);
	assert.equal(await linux.notify({ title: "T", body: "b" }, { execImpl: async () => { throw new Error("no display"); }, existsSyncImpl: () => true, env: { PATH: "/usr/bin" } }), false);
	assert.equal(await win32.notify({ title: "T", body: "b" }), false);
});

test("low-space-alert: a folder walk past its time limit gives no total", async () => {
	const root = mkdtempSync(join(tmpdir(), "tp-walk-"));
	mkdirSync(join(root, "a"));
	assert.equal((await linux.childSizes(root)).at(-1).path, root);
	assert.equal((await linux.childSizes(root, { timeoutMs: 0 })).some((r) => r.path === root), false);
});
