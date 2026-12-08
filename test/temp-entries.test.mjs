/**
 * test/temp-entries.test.mjs — old test entries of the user temp folder,
 * src/temp-entries.mjs, and the tests' own temp folders.
 *
 * Real files under one fake temp root. lsof and top are faked through the
 * injected exec, and the pause is recorded, never waited. An entry's age is set
 * by the injected clock, because no test can set a birth time.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { removeDirectChild, runLeftoversCleanup, summaryLine, userTempDir } from "../src/claude-leftovers.mjs";
import { DEFAULTS, readSettings } from "../src/settings.mjs";
import { TEMP_ROOT_RE, TOP_BIN, fseventsdMb, sweepTempEntries } from "../src/temp-entries.mjs";
import { reportOnly, runOnce } from "../src/triggers.mjs";
import { LSOF_BIN } from "../src/worktree-liveness.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DAY = 86_400_000;
const HOUR = 3_600_000;
const LATER = Date.now() + 8 * DAY;
const newRoot = () => realpathSync(mkdtempSync(join(tmpdir(), "temp-entries-")));

/** lsof answers `open` and top answers `mb`; each may be a function of its call number, and null means the probe fails. */
function fakeExec({ open = [], mb = 10 } = {}) {
	const calls = { lsof: 0, top: 0 };
	const exec = async (cmd) => {
		const key = cmd === LSOF_BIN ? "lsof" : cmd === TOP_BIN ? "top" : null;
		assert.ok(key, `unexpected command ${cmd}`);
		calls[key] += 1;
		const given = key === "lsof" ? open : mb;
		const v = typeof given === "function" ? given(calls[key]) : given;
		if (v === null) throw new Error(`${key} failed`);
		return { stdout: key === "lsof" ? v.map((p, i) => `p${100 + i}\nn${p}`).join("\n") : `COMMAND          MEM\nfseventsd        ${v}M+\nother            9G\n` };
	};
	exec.calls = calls;
	return exec;
}

function scene(names) {
	const root = newRoot();
	const at = (n) => join(root, n);
	for (const n of names) {
		mkdirSync(at(n));
		writeFileSync(join(at(n), "f"), "x");
	}
	return { root, at };
}

async function sweep(root, over = {}) {
	const pauses = [];
	const { settings, exec = {}, ...rest } = over;
	const execImpl = fakeExec(exec);
	const out = await sweepTempEntries({
		root,
		rootRe: /./,
		settings: { ...DEFAULTS, tempPrefixes: ["job-"], ...settings },
		apply: true,
		now: LATER,
		alive: () => false,
		sleep: async (ms) => pauses.push(ms),
		execImpl,
		...rest,
	});
	return { out, pauses, calls: execImpl.calls };
}

test("an entry younger than tempMinAgeDays stays, and one older than 6 hours goes by default", async () => {
	const { root, at } = scene(["job-a", "job-b"]);
	const five = await sweep(root, { now: Date.now() + 5 * HOUR });
	assert.equal(five.out.removedCount, 0);
	assert.ok(existsSync(join(at("job-a"), "f")));
	assert.equal((await sweep(scene(["job-c"]).root, { now: Date.now() + 7 * HOUR })).out.removedCount, 1);
	// The age is a setting.
	assert.equal((await sweep(scene(["job-d"]).root, { now: Date.now() + 6 * DAY, settings: { tempMinAgeDays: 7 } })).out.removedCount, 0);
	assert.equal((await sweep(scene(["job-e"]).root, { now: Date.now() + 6 * DAY, settings: { tempMinAgeDays: 5 } })).out.removedCount, 1);
	// A content date set back does not make it old: its last change is now.
	utimesSync(at("job-a"), new Date("2020-01-01"), new Date("2020-01-01"));
	assert.equal((await sweep(root, { now: Date.now() })).out.removedCount, 0);
	// A content date inside the age keeps it, though its birth is old.
	utimesSync(at("job-b"), new Date(LATER - HOUR), new Date(LATER - HOUR));
	const eight = await sweep(root);
	assert.deepEqual(readdirSync(root), ["job-b"], "the old twin goes");
	assert.equal(eight.out.removedCount, 1);
});

test("an entry that becomes young during the pause stays", async () => {
	const { root, at } = scene(["job-a", "job-b"]);
	const touch = async () => {
		for (const n of readdirSync(root)) utimesSync(at(n), new Date(LATER), new Date(LATER));
	};
	const { out } = await sweep(root, { settings: { tempBatchSize: 1 }, sleep: touch });
	assert.equal(out.removedCount, 1);
	assert.equal(readdirSync(root).length, 1);
});

test("an entry with a recent write deep inside stays", async () => {
	const { root, at } = scene(["job-a", "job-b"]);
	mkdirSync(join(at("job-a"), "sub"));
	writeFileSync(join(at("job-a"), "sub", "run.log"), "x");
	utimesSync(join(at("job-a"), "sub", "run.log"), new Date(LATER - HOUR), new Date(LATER - HOUR));
	await sweep(root);
	assert.deepEqual(readdirSync(root), ["job-a"], "the old twin goes");
});

test("a folder that holds another volume is not removed", async () => {
	const { root, at } = scene(["job-a"]);
	const mount = join(at("job-a"), "sub", "mnt");
	mkdirSync(mount, { recursive: true });
	writeFileSync(join(mount, "precious"), "keep");
	// No test can mount a volume: the inside folder reports another device.
	const lstat = (p) => {
		const st = lstatSync(p);
		if (p === mount) st.dev += 1;
		return st;
	};
	await assert.rejects(removeDirectChild(at("job-a"), root, { lstat }), /another volume/);
	assert.equal(readFileSync(join(mount, "precious"), "utf8"), "keep");
	// Without the volume the same folder goes.
	await removeDirectChild(at("job-a"), root);
	assert.equal(existsSync(at("job-a")), false);
});

test("an unlisted prefix stays", async () => {
	const { root, at } = scene(["job-a", "other-job-a", "JOB-a2", "com.apple.x", "TemporaryItems"]);
	const { out } = await sweep(root);
	assert.equal(existsSync(at("job-a")), false, "the listed one goes");
	assert.deepEqual(readdirSync(root).sort(), ["JOB-a2", "TemporaryItems", "com.apple.x", "other-job-a"]);
	assert.deepEqual(out.byPrefix, { "job-": { matched: 1, removed: 1 } });
	// Nothing listed: nothing is looked at, and no command runs.
	const none = await sweep(root, { settings: { tempPrefixes: [] }, exec: { open: null, mb: null } });
	assert.deepEqual(none.calls, { lsof: 0, top: 0 });
	assert.equal(none.out.skipped, null);
	assert.equal(none.out.byPrefix, undefined);
});

test("an entry with an open file stays", async () => {
	const { root, at } = scene(["job-a", "job-b", "job-ab"]);
	const { out } = await sweep(root, { exec: { open: [join(at("job-a"), "deep", "f"), "/elsewhere/job-b/f"] } });
	assert.deepEqual(readdirSync(root), ["job-a"], "a name it is a prefix of still goes");
	assert.equal(out.inUse, 1);
	// Open files are read once for each batch, so one opened in the pause counts.
	const two = scene(["job-a", "job-b"]);
	const later = await sweep(two.root, { settings: { tempBatchSize: 1 }, exec: { open: (n) => (n === 1 ? [] : readdirSync(two.root).map((x) => join(two.root, x, "f"))) } });
	assert.equal(later.out.removedCount, 1);
	assert.equal(later.out.inUse, 1);
	assert.equal(later.calls.lsof, 2);
});

test("a folder that holds the folder of a running process stays", async () => {
	const { root, at } = scene(["job-live", "job-dead", "job-plain"]);
	mkdirSync(join(at("job-live"), "4242-x"));
	mkdirSync(join(at("job-dead"), "4243-x"));
	const { out } = await sweep(root, { alive: (pid) => pid === 4242 });
	assert.deepEqual(readdirSync(root), ["job-live"]);
	assert.equal(out.inUse, 1);
});

test("a pass stops when fseventsd is above tempStopFseventsdMb", async () => {
	const { root } = scene(["job-a", "job-b", "job-c"]);
	const settings = { tempBatchSize: 1, tempStopFseventsdMb: 300 };
	const { out, calls, pauses } = await sweep(root, { settings, exec: { mb: (n) => (n === 1 ? 300 : 301) } });
	assert.equal(readdirSync(root).length, 2, "the batch at the limit ran, the next did not");
	assert.deepEqual(out.fseventsdMb, [300, 301]);
	assert.equal(out.skipped, "stopped: fseventsd uses 301 MB, above 300 MB");
	assert.deepEqual(calls, { lsof: 1, top: 2 }, "read before each batch");
	assert.deepEqual(pauses, [30_000]);
	// Memory that cannot be read stops it too, and so does a failed lsof.
	assert.equal((await sweep(root, { exec: { mb: null } })).out.skipped, "stopped: the memory of fseventsd could not be read");
	assert.equal((await sweep(root, { exec: { open: null } })).out.skipped, "stopped: open files could not be checked");
	assert.equal(readdirSync(root).length, 2);
	// The next run goes on.
	assert.equal((await sweep(root, { settings })).out.removedCount, 2);
	assert.deepEqual(readdirSync(root), []);
});

test("a pass ends after tempMaxBatches batches and pauses between batches only", async () => {
	const { root } = scene(["job-a", "job-b", "job-c", "job-d", "job-e"]);
	const { out, pauses } = await sweep(root, { settings: { tempBatchSize: 2, tempBatchPauseSec: 5, tempMaxBatches: 2 } });
	assert.equal(out.removedCount, 4);
	assert.deepEqual(pauses, [5000]);
	assert.equal(out.startEntries, 5);
	assert.equal(out.endEntries, 1);
	assert.deepEqual(out.byPrefix, { "job-": { matched: 5, removed: 4 } });
});

test("a link is removed as a link, and its target stays", async () => {
	const { root, at } = scene(["job-dir"]);
	const outside = newRoot();
	writeFileSync(join(outside, "precious"), "keep");
	symlinkSync(outside, at("job-link"));
	symlinkSync(join(outside, "gone"), at("job-broken"));
	symlinkSync(outside, join(at("job-dir"), "inner-link"));
	writeFileSync(at("job-file"), "x");
	const { out } = await sweep(root);
	assert.deepEqual(readdirSync(root), []);
	assert.equal(out.removedCount, 4);
	assert.equal(readFileSync(join(outside, "precious"), "utf8"), "keep");
});

test("an entry that fails to delete is kept and counted, and the pass goes on", async (t) => {
	if (process.getuid() === 0) return t.skip("root can delete everything");
	const { root, at } = scene(["job-a", "job-stuck", "job-z"]);
	mkdirSync(join(at("job-stuck"), "shut"));
	writeFileSync(join(at("job-stuck"), "shut", "f"), "x");
	chmodSync(join(at("job-stuck"), "shut"), 0o500);
	try {
		const { out } = await sweep(root);
		assert.deepEqual(readdirSync(root), ["job-stuck"]);
		assert.equal(out.errors, 1);
		assert.equal(out.removedCount, 2);
	} finally {
		chmodSync(join(at("job-stuck"), "shut"), 0o700);
	}
	// One that is gone before its turn is neither removed nor a failure.
	const two = scene(["job-a", "job-b"]);
	const vanish = (n) => (n === 1 ? [] : (rmSync(two.at(readdirSync(two.root)[0]), { recursive: true }), []));
	const gone = await sweep(two.root, { settings: { tempBatchSize: 1 }, exec: { open: vanish } });
	assert.deepEqual([gone.out.removedCount, gone.out.errors], [1, 0]);
	// Nor is one that is gone before its batch is made.
	const three = scene(["job-a", "job-b", "job-c"]);
	const early = (n) => (n === 1 ? (rmSync(three.at(readdirSync(three.root)[2]), { recursive: true }), []) : []);
	const skipped = await sweep(three.root, { settings: { tempBatchSize: 1 }, exec: { open: early } });
	assert.deepEqual([skipped.out.removedCount, skipped.out.errors], [2, 0]);
});

test("only the user's own temp folder is swept", async () => {
	const { root, at } = scene(["job-a"]);
	assert.match((await sweep(root, { rootRe: TEMP_ROOT_RE })).out.skipped, /not the user temp folder/);
	assert.match((await sweep(root, { uid: process.getuid() + 1 })).out.skipped, /not owned by this user/);
	assert.equal((await sweep(null)).out.skipped, "no user temp folder");
	assert.match((await sweep(join(root, "none"))).out.skipped, /unreadable/);
	assert.ok(existsSync(at("job-a")));
	assert.match("/private/var/folders/ab/xyz/T", TEMP_ROOT_RE);
	assert.doesNotMatch("/private/var/folders/ab/xyz/T/inner", TEMP_ROOT_RE);
	assert.equal(userTempDir({ execFileSyncImpl: () => "/var/folders/ab/xyz/T/\n" }), "/var/folders/ab/xyz/T");
	assert.equal(userTempDir({ execFileSyncImpl: () => "\n" }), null);
	assert.equal(userTempDir({ execFileSyncImpl: () => { throw new Error("no getconf"); } }), null);
});

test("fseventsd's memory is read in MB, and an unclear answer is null", async () => {
	const says = (stdout) => fseventsdMb({ execImpl: async () => ({ stdout }) });
	assert.equal(await says("COMMAND MEM\nfseventsd        2048K \n"), 2);
	assert.equal(await says("fseventsd        5G-\n"), 5120);
	assert.equal(await says("fseventsd 1048576B\n"), 1);
	assert.equal(await says("notfseventsd 5G\n"), null);
	assert.equal(await says("fseventsd N/A\n"), null);
});

test("preview deletes nothing, and both runs report counts, entries and memory with no line for each entry", async () => {
	const { root } = scene(["job-a", "job-b", "log-c"]);
	const home = newRoot();
	const none = join(home, "none");
	const run = async (apply, preview, only = "temp") => {
		const execImpl = fakeExec({ mb: 12 });
		return runLeftoversCleanup({
			apply,
			only,
			now: LATER,
			volume: home,
			deps: {
				execImpl: async (cmd, args, opts) => (cmd === LSOF_BIN || cmd === TOP_BIN ? execImpl(cmd, args, opts) : { stdout: "" }),
				settings: { preview, tempPrefixes: ["job-", "log-"], tempBatchSize: 2 },
				registryPath: none, gh: null, home, scratchRoot: none, sessionsDir: none, historyDir: none, chromeRoots: [], playwrightRoot: null, uvBin: null,
				tempRoot: root, tempRootRe: /./, alive: () => false, sleep: async () => {},
			},
		});
	};
	const counts = "job- 2 of 2, log- 1 of 1";
	for (const [apply, preview] of [[true, true], [false, false]]) {
		const r = await run(apply, preview);
		assert.equal(readdirSync(root).length, 3, "nothing deleted");
		assert.deepEqual([r.temp.startEntries, r.temp.endEntries], [3, 3]);
		assert.ok(summaryLine(r).includes(`. Old temp entries: would remove 3 (${counts}), 0 in use, 0 failed; temp folder entries: 3 at the start, 3 at the end; fseventsd MB before each batch: 12`), summaryLine(r));
		const printed = [];
		await reportOnly({ runImpl: async () => r, log: (l) => printed.push(l) });
		assert.deepEqual(printed, [summaryLine(r)], "no line for each entry");
	}
	const real = await run(true, false);
	assert.deepEqual(readdirSync(root), []);
	assert.ok(summaryLine(real).includes(`. Old temp entries: removed 3 (${counts}), 0 in use, 0 failed; temp folder entries: 3 at the start, 0 at the end; fseventsd MB before each batch: 12, 12`), summaryLine(real));
	assert.deepEqual([real.temp.removed, real.temp.kept], [[], []]);
	// The finished run's record counts them.
	const dir = join(home, ".trash-panda");
	await runOnce({ dir, runImpl: async () => real, diskImpl: () => ({ freeBytes: 1, totalBytes: 2, freePct: 50 }) });
	assert.equal(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).last.removed, 3);
	// A class that does not hold the rule leaves it alone.
	assert.equal((await run(true, false, "uv")).temp.skipped, "not in --only");
});

test("a preview shows what one run would take", async () => {
	const { root } = scene(["job-a", "job-b", "job-c"]);
	const { out, calls } = await sweep(root, { apply: false, settings: { tempBatchSize: 1, tempMaxBatches: 2 }, exec: { mb: 900 } });
	assert.deepEqual(out.byPrefix, { "job-": { matched: 3, removed: 2 } });
	assert.deepEqual(out.fseventsdMb, [900]);
	assert.deepEqual(calls, { lsof: 1, top: 1 });
	assert.equal(readdirSync(root).length, 3);
});

test("the temp settings have defaults, and a prefix that matches everything or leaves the folder is refused", () => {
	assert.deepEqual([DEFAULTS.tempPrefixes, DEFAULTS.tempMinAgeDays, DEFAULTS.tempBatchSize, DEFAULTS.tempBatchPauseSec, DEFAULTS.tempStopFseventsdMb, DEFAULTS.tempMaxBatches], [[], 0.25, 2000, 30, 300, 20]);
	const path = join(newRoot(), "settings.json");
	const read = (v) => {
		writeFileSync(path, JSON.stringify({ preview: false, ...v }));
		return readSettings(path);
	};
	assert.deepEqual(read({ tempPrefixes: ["job-"], tempBatchSize: 5, tempMinAgeDays: 0.25 }).problems, []);
	for (const bad of [{ tempPrefixes: [""] }, { tempPrefixes: ["a/b"] }, { tempPrefixes: "job-" }, { tempPrefixes: [1] }, { tempMinAgeDays: 0 }, { tempMinAgeDays: 0.1 }, { tempBatchSize: 0 }, { tempBatchPauseSec: 0 }, { tempStopFseventsdMb: 0 }, { tempMaxBatches: 1.5 }]) {
		const r = read(bad);
		assert.equal(r.problems.length, 1, JSON.stringify(bad));
		assert.ok(r.problems[0].startsWith(Object.keys(bad)[0]));
		assert.equal(r.settings.preview, true);
		assert.deepEqual(r.settings.tempPrefixes, []);
	}
});

// ─── the tests' own folders ─────────────────────────────────────────────────

test("a test run leaves no folder in the temp folder", { skip: process.env.TRASH_PANDA_NESTED_TEST ? "this is the inner run" : false }, async () => {
	const temp = newRoot();
	const env = { ...process.env, TMPDIR: temp, TRASH_PANDA_NESTED_TEST: "1" };
	// The inner run reports and measures for itself.
	for (const name of ["NODE_TEST_CONTEXT", "NODE_V8_COVERAGE", "GITHUB_STEP_SUMMARY"]) delete env[name];
	const files = readdirSync(HERE).filter((f) => f.endsWith(".test.mjs")).map((f) => join(HERE, f));
	assert.ok(files.length >= 10);
	const child = spawn(process.execPath, ["--test", "--test-concurrency=2", ...files], { env, stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (out += d));
	const code = await new Promise((resolve) => child.on("close", resolve));
	assert.deepEqual(readdirSync(temp), []);
	assert.equal(code, 0, out.slice(-4000));
});

test("the test root goes even when a test left a shut folder in it", () => {
	const temp = newRoot();
	const code = `import { mkdirSync, mkdtempSync, writeFileSync, chmodSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; await import(${JSON.stringify(join(HERE, "_lib", "hermetic-env.mjs"))}); const d = mkdtempSync(join(tmpdir(), "x-")); mkdirSync(join(d, "shut")); writeFileSync(join(d, "shut", "f"), "x"); chmodSync(join(d, "shut"), 0); process.stdout.write(d); process.exit(3);`;
	const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, TMPDIR: temp } });
	assert.equal(res.status, 3, res.stderr);
	assert.ok(res.stdout.startsWith(temp), res.stdout);
	assert.throws(() => lstatSync(res.stdout));
	assert.deepEqual(readdirSync(temp), []);
});
