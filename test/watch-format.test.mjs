/**
 * The watch screen (feature watch-screen): src/tui/format.mjs builds the frame,
 * src/tui/watch.mjs reads the files and draws it. Every test uses made-up files
 * in a temporary folder, never ~/.trash-panda.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { main } from "../scripts/claude-leftovers-cleanup.mjs";
import { appendHistory, refreshLive } from "../src/triggers.mjs";
import { bar, buildFrame, DEMOS, demoView } from "../src/tui/format.mjs";
import { frameText, readView, watch } from "../src/tui/watch.mjs";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const HOUR = 3600_000;
const GB = 1e9;
const TICK = "┃";
const ticks = (line) => [...line].filter((c) => c === TICK).length;
const tmp = () => mkdtempSync(join(tmpdir(), "tp-watch-"));
const until = async (check) => {
	while (!check()) await new Promise((resolve) => setTimeout(resolve, 5));
};

/** A stdout that keeps what is written. */
function fakeOut({ tty = false, columns = 80, rows = 24 } = {}) {
	const out = new Writable({
		write(chunk, _enc, cb) {
			out.text += chunk;
			cb();
		},
	});
	return Object.assign(out, { text: "", isTTY: tty, columns, rows });
}

/** A terminal keyboard: raw mode is accepted and ignored. */
function fakeIn() {
	return Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
}

const historyLine = (hoursAgo, over = {}) => ({ by: "schedule", only: null, startedAt: new Date(NOW - hoursAgo * HOUR - 60_000).toISOString(), finishedAt: new Date(NOW - hoursAgo * HOUR).toISOString(), preview: false, removed: hoursAgo, freedBytes: hoursAgo * GB, critical: false, ...over });
// Ten runs, oldest first as the file holds them; the newest removed 1.
const TEN = Array.from({ length: 10 }, (_, i) => historyLine(10 - i));
const writeLive = (dir, over = {}) => writeFileSync(join(dir, "live.json"), JSON.stringify({ ...demoView("idle", NOW).live, ...over }));
const writeHistory = (dir, lines) => writeFileSync(join(dir, "history.jsonl"), lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));

test("bar-shows-both-marks: the bar is 24 cells with a tick at the low and the critical mark, and the frame names both marks", () => {
	const b = bar(50, { lowPct: 20, criticalPct: 10 }, 24);
	assert.equal(b.length, 24);
	assert.equal(b[5], TICK, "low mark at 20%");
	assert.equal(b[2], TICK, "critical mark at 10%");
	assert.equal(ticks(b), 2);
	assert.equal(b[11], "█", "free space is filled");
	assert.equal(b[20], "░", "used space is empty");
	assert.equal(ticks(bar(50, { lowPct: 11, criticalPct: 10 }, 10)), 2, "two marks that round to one cell still show as two ticks");
	assert.equal(ticks(bar(null, { lowPct: 20, criticalPct: 10 }, 24)), 2, "no data still shows both marks");
	const text = frameText(demoView("idle", NOW), { width: 80, height: 24 });
	assert.equal(ticks(text.split("\n").find((l) => l.includes("disk"))), 2);
	assert.match(text, /low 20%/);
	assert.match(text, /critical 10%/);
});

test("missing-old-and-broken-files-show-no-data: a missing, broken or old file never stops the screen, and old is never shown as now", () => {
	const dir = tmp();
	try {
		let view = readView(join(dir, "absent"), { now: NOW });
		assert.equal(view.live, null);
		assert.deepEqual(view.history, []);
		assert.match(frameText(view, {}), /no data/);

		writeFileSync(join(dir, "live.json"), "{ not json");
		writeHistory(dir, [historyLine(1), "not json", '{"finishedAt":"never"}', "null"]);
		writeFileSync(join(dir, "in-charge.json"), "[]");
		writeFileSync(join(dir, "settings.json"), "{");
		view = readView(dir, { now: NOW });
		assert.equal(view.live, null);
		assert.equal(view.history.length, 1, "only the good history line is kept");
		assert.equal(view.inCharge, null);
		assert.equal(view.settings.preview, true, "a broken settings file means preview");
		const text = frameText(view, {});
		assert.match(text, /no data/);
		assert.match(text, /freed 1\.0 GB/);

		for (const bad of [{ format: 2 }, { at: "never" }, { disk: null }]) {
			writeLive(dir, bad);
			assert.equal(readView(dir, { now: NOW }).live, null, JSON.stringify(bad));
		}
		writeFileSync(join(dir, "live.json"), "null");
		assert.equal(readView(dir, { now: NOW }).live, null);

		writeLive(dir, { at: new Date(NOW - 2 * HOUR).toISOString(), state: "running", run: { by: "schedule", only: null, startedAt: new Date(NOW - 2 * HOUR).toISOString(), item: "/tmp/x", freedBytes: 0 } });
		view = readView(dir, { now: NOW });
		assert.equal(view.old, true);
		const oldText = frameText(view, {});
		assert.match(oldText, /old data/);
		assert.doesNotMatch(oldText, /cleaning|idle/, "an old running file is not shown as running now");

		writeLive(dir);
		view = readView(dir, { now: NOW });
		assert.equal(view.old, false);
		assert.match(frameText(view, {}), /idle/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("each-demo-state-renders-with-no-terminal: every demo prints one plain frame and exits 0", async () => {
	const expect = { idle: /idle/, running: /cleaning/, critical: /Space is still critical/, "in-charge": /disk-agent/, preview: /PREVIEW/, empty: /no data/ };
	assert.deepEqual(Object.keys(DEMOS).sort(), Object.keys(expect).sort());
	for (const [name, want] of Object.entries(expect)) {
		const out = fakeOut();
		assert.equal(await watch(["--demo", name], { stdout: out, now: () => NOW }), 0, name);
		assert.match(out.text, want, name);
		assert.match(out.text, /╭/, `${name} has its status box`);
		assert.doesNotMatch(out.text, /\u001b/, `${name} is plain`);
	}
	const out = fakeOut();
	assert.equal(await main(["watch", "--demo", "idle"], { stdout: out }), 0);
	assert.match(out.text, /idle/);

	const errs = [];
	assert.equal(await watch(["--demo", "nope"], { stdout: fakeOut(), err: (l) => errs.push(l) }), 1);
	assert.equal(await watch(["--other"], { stdout: fakeOut(), err: (l) => errs.push(l) }), 1);
	assert.equal(errs.length, 2);
	assert.match(errs[0], /Usage: trash-panda watch/);
});

test("narrow-terminal-keeps-the-warning: a narrow, short terminal still shows the bar, both marks and the warning", () => {
	const text = frameText(demoView("critical", NOW), { width: 30, height: 8 });
	assert.equal(ticks(text.split("\n").find((l) => l.includes("disk"))), 2);
	assert.match(text, /low 20%/);
	assert.match(text, /critical 10%/);
	assert.match(text, /Space still critical/);
	assert.doesNotMatch(text, /triggers/, "the other rows make room");
	for (const line of text.split("\n")) assert.ok(line.length <= 30, `fits 30 columns: ${line}`);
});

test("history-scrolls: the arrow keys move the history window, which stops at both ends", { timeout: 20_000 }, async () => {
	const view = { ...demoView("idle", NOW), history: TEN };
	const at = (scroll) => buildFrame(view, { height: 20, scroll });
	const plain = (row) => row.map((p) => p.text).join("");
	assert.match(plain(at(0).history[1]), /removed 1$/, "newest first");
	assert.match(plain(at(1).history[1]), /removed 2$/);
	assert.ok(at(0).maxScroll > 0);
	assert.equal(at(99).scroll, at(0).maxScroll);
	assert.equal(at(-5).scroll, 0);

	const dir = tmp();
	try {
		writeLive(dir);
		writeHistory(dir, TEN);
		const out = fakeOut({ tty: true, columns: 80, rows: 20 });
		const keys = fakeIn();
		const done = watch([], { dir, stdout: out, stdin: keys, now: () => NOW, refreshMs: 10 });
		await until(() => / 1-\d+ of 10/.test(out.text));
		let mark = out.text.length;
		keys.write("\u001B[B");
		await until(() => / 2-\d+ of 10/.test(out.text.slice(mark)));
		mark = out.text.length;
		keys.write("\u001B[A");
		await until(() => / 1-\d+ of 10/.test(out.text.slice(mark)));
		mark = out.text.length;
		keys.write("\u001B[A");
		keys.write("x");
		writeLive(dir, { disk: { freeBytes: 30 * GB, totalBytes: 500 * GB, freePct: 6 } });
		await until(() => /6% free/.test(out.text.slice(mark)));
		assert.doesNotMatch(out.text.slice(mark), / 0-/, "up at the top stays at the top");
		keys.write("q");
		assert.equal(await done, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("watch-reads-history-only-after-a-run: a tick with the same last run keeps the history it has; a new finishedAt reads it again", () => {
	const dir = tmp();
	try {
		const last = { finishedAt: TEN.at(-1).finishedAt };
		writeLive(dir, { last });
		writeHistory(dir, TEN);
		const first = readView(dir, { now: NOW });
		assert.equal(first.history.length, 10);
		writeHistory(dir, TEN.slice(0, 3));
		writeFileSync(join(dir, "history.jsonl.1"), "");
		const same = readView(dir, { now: NOW, prev: first });
		assert.equal(same.history, first.history, "history.jsonl is not read again while no run has finished");
		writeLive(dir, { last: { finishedAt: new Date(NOW).toISOString() } });
		assert.equal(readView(dir, { now: NOW, prev: same }).history.length, 3, "a finished run reads history.jsonl again");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("watch-writes-nothing: reading the folder, with or without a terminal, changes no file and makes no folder", { timeout: 20_000 }, async () => {
	const dir = tmp();
	try {
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ preview: false }));
		// The files come from the cleanup's own writers, so the screen reads what a real run leaves.
		refreshLive({ dir, now: () => NOW, diskImpl: () => ({ freeBytes: 30 * GB, totalBytes: 500 * GB, freePct: 6 }) });
		for (const run of TEN) appendHistory(dir, run);
		const view = readView(dir, { now: NOW });
		assert.equal(view.live.disk.freePct, 6);
		assert.equal(view.history.length, 10);
		writeFileSync(join(dir, "in-charge.json"), JSON.stringify({ format: 1, tool: "disk-agent", pid: process.pid, at: new Date(NOW).toISOString(), ttlSec: 60 }));
		const snap = () => readdirSync(dir).sort().map((n) => [n, statSync(join(dir, n)).mtimeMs, readFileSync(join(dir, n), "utf8")]);
		const before = snap();

		const out = fakeOut();
		assert.equal(await watch([], { dir, stdout: out, now: () => NOW }), 0);
		assert.match(out.text, /disk-agent/, "the tool in charge is read");
		assert.doesNotMatch(out.text, /PREVIEW/, "the settings file is read");

		const keys = fakeIn();
		const live = fakeOut({ tty: true });
		const done = watch(["--demo", "running"], { dir, stdout: live, stdin: keys, now: () => NOW });
		await until(() => /cleaning/.test(live.text));
		keys.write("\u001B");
		assert.equal(await done, 0);

		assert.deepEqual(snap(), before);
		const absent = join(dir, "absent");
		assert.equal(await watch([], { dir: absent, stdout: fakeOut(), now: () => NOW }), 0);
		assert.equal(existsSync(absent), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("sizes are decimal gigabytes, as in the Mac app: 494,000,000,000 bytes print as 494 GB", () => {
	const view = demoView("idle", NOW);
	view.live.disk = { freeBytes: 182_300_000_000, totalBytes: 494_000_000_000, freePct: 36.9 };
	view.history = [{ ...view.history.at(-1), freedBytes: 28_300_000_000 }];
	const text = buildFrame(view, {}).box.map((row) => row.map((p) => p.text).join("")).join("\n");
	assert.match(text, /182\.3 GB of 494 GB/);
	assert.match(text, /28\.3 GB last run/);
});
