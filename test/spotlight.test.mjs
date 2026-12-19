/**
 * test/spotlight.test.mjs — code files Spotlight indexes under `repoRoots`: the
 * count, the run summary and the daily notification. mdfind is always faked.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CLEANUP_RULES, runLeftoversCleanup, summaryLine } from "../src/claude-leftovers.mjs";
import { indexedCode } from "../src/largest.mjs";
import * as darwin from "../src/platform/darwin.mjs";
import * as linux from "../src/platform/linux.mjs";
import * as win32 from "../src/platform/win32.mjs";
import { runOnce } from "../src/triggers.mjs";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const newRoot = () => realpathSync(mkdtempSync(join(tmpdir(), "tp-spot-")));

test("spotlight: mdfind is asked for a count under one folder, at low priority, and an unclear answer is null", async () => {
	const calls = [];
	const says = (stdout) => darwin.indexedCodeFiles("/code", { execImpl: async (...a) => (calls.push(a), { stdout }) });
	assert.equal(await says("12\n"), 12);
	const [bin, args] = calls[0];
	assert.deepEqual([bin, ...args.slice(0, -1)], ["/usr/bin/nice", "-n", "19", "/usr/bin/mdfind", "-count", "-onlyin", "/code"]);
	assert.match(args.at(-1), /kMDItemFSName == "\*\.mjs" \|\| .*"\*\.swift"/);
	assert.equal(await says("nonsense"), null);
	assert.equal(await darwin.indexedCodeFiles("/code", { execImpl: async () => { throw new Error("no"); } }), null);
	assert.equal(await linux.indexedCodeFiles("/code"), null);
	assert.equal(await win32.indexedCodeFiles("/code"), null);
});

test("spotlight: only folders that are there and hold indexed code are reported", async () => {
	const root = newRoot();
	const [some, none, fails] = ["some", "none", "fails"].map((n) => (mkdirSync(join(root, n)), join(root, n)));
	const asked = [];
	const countImpl = async (dir) => {
		asked.push(dir);
		if (dir === fails) throw new Error("no");
		return dir === some ? 3 : 0;
	};
	assert.deepEqual(await indexedCode({ repoRoots: [some, none, fails, join(root, "gone")], countImpl }), [{ path: some, count: 3 }]);
	assert.deepEqual(asked, [some, none, fails]);
});

test("spotlight: a run asks whatever the free space, only when told to and the setting is on, and the summary says what to do", async () => {
	const root = newRoot();
	let asked = 0;
	const deps = { execImpl: async () => ({ stdout: "" }), statfsImpl: () => ({ bavail: 90n, bsize: 4096n, blocks: 100n }), settings: { repoRoots: [root] }, spotlightImpl: async () => (asked++, 7), chromeRoots: [], vmRoots: [], registryPath: join(root, "none.json"), gh: null, home: root, scratchRoot: join(root, "none"), sessionsDir: join(root, "none"), historyDir: join(root, "none"), playwrightRoot: null, uvBin: null };
	const base = { apply: false, now: NOW, volume: root, deps };
	assert.deepEqual((await runLeftoversCleanup(base)).spotlight, []);
	assert.deepEqual((await runLeftoversCleanup({ ...base, checkSpotlight: true, deps: { ...deps, settings: { repoRoots: [root], spotlightCheck: false } } })).spotlight, []);
	assert.equal(asked, 0);
	const r = await runLeftoversCleanup({ ...base, checkSpotlight: true });
	assert.deepEqual(r.spotlight, [{ path: root, count: 7 }]);
	assert.ok(summaryLine(r).includes(`Spotlight indexes code files: ${root} (7); add it under System Settings > Spotlight > Search Privacy`), summaryLine(r));
});

test("spotlight: asked and told once a day, never for one class, and notify off shows nothing", async () => {
	const rule = () => ({ removed: [], kept: [], errors: 0, bytes: 0, skipped: null });
	const result = (spotlight) => ({ at: new Date(NOW).toISOString(), apply: false, ...Object.fromEntries(CLEANUP_RULES.map(({ key }) => [key, rule()])), duBytes: 0, dfDeltaBytes: null, freeBytesAfter: null, largest: [], spotlight });
	const newDir = (settings) => {
		const dir = join(newRoot(), ".trash-panda");
		mkdirSync(dir);
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ repoRoots: ["/code"], ...settings }));
		return dir;
	};
	const run = async (dir, hours, only = null) => {
		const notes = [];
		let asked;
		await runOnce({
			dir,
			only,
			now: () => NOW + hours * HOUR,
			diskImpl: () => ({ freeBytes: 5e11, totalBytes: 1e12, freePct: 50 }),
			runImpl: async (o) => ((asked = o.checkSpotlight === true), result(asked ? [{ path: "/code", count: 4 }] : [])),
			notifyImpl: async (n) => notes.push(n),
		});
		return { asked, notes };
	};
	const dir = newDir({});
	assert.equal((await run(dir, 0, "uv")).asked, false);
	assert.deepEqual(await run(dir, 0), { asked: true, notes: [{ title: "Spotlight is indexing your code", body: "/code: 4 code files indexed; add it under System Settings > Spotlight > Search Privacy." }] });
	assert.deepEqual(await run(dir, 23), { asked: false, notes: [] });
	assert.equal((await run(dir, 24)).notes.length, 1);
	assert.deepEqual(await run(newDir({ notify: false }), 0), { asked: true, notes: [] });
	assert.equal((await run(newDir({ spotlightCheck: false }), 0)).asked, false);
	assert.equal((await run(newDir({ repoRoots: [] }), 0)).asked, false);
});
