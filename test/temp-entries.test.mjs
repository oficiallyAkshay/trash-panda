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
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { PS_BIN, removeDirectChild, runLeftoversCleanup, summaryLine, userTempDir } from "../src/claude-leftovers.mjs";
import { DEFAULTS, readSettings } from "../src/settings.mjs";
import { HELD_OPEN } from "../src/judge.mjs";
import { TEMP_ROOT_RE, TOP_BIN, fseventsdMb, sweepTempEntries, tempReport } from "../src/temp-entries.mjs";
import { reportOnly, runOnce } from "../src/triggers.mjs";
import { LSOF_BIN } from "../src/worktree-liveness.mjs";

const execFileP = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const DAY = 86_400_000;
const HOUR = 3_600_000;
const LATER = Date.now() + 8 * DAY;
const newRoot = () => realpathSync(mkdtempSync(join(tmpdir(), "temp-entries-")));

/** lsof answers `open`, top answers `mb`, ps answers `ps` (command lines) and git runs for real; each may be a function of its call number, and null means the probe fails. */
function fakeExec({ open = [], mb = 10, ps = [] } = {}) {
	const calls = { lsof: 0, top: 0 };
	const exec = async (cmd, args, opts) => {
		if (cmd === "git") return execFileP(cmd, args, opts);
		if (cmd === PS_BIN) {
			calls.ps = (calls.ps ?? 0) + 1;
			if (ps === null) throw new Error("ps failed");
			return { stdout: ps.map((a) => `01:00 ${a}`).join("\n") };
		}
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
		settings: { ...DEFAULTS, tempPrefixes: ["job-"], tempUnlisted: false, ...settings },
		apply: true,
		now: LATER,
		bootMs: LATER,
		alive: () => false,
		sleep: async (ms) => pauses.push(ms),
		execImpl,
		...rest,
	});
	return { out, pauses, calls: execImpl.calls };
}

test("an entry changed since the last restart and within the idle days stays", async () => {
	const { root, at } = scene(["job-a", "job-b"]);
	const soon = Date.now() + HOUR;
	const young = await sweep(root, { now: soon, bootMs: Date.now() - HOUR });
	assert.equal(young.out.removedCount, 0);
	assert.ok(existsSync(join(at("job-a"), "f")));
	// A restart since it was made lets it go.
	assert.equal((await sweep(scene(["job-d"]).root, { now: soon, bootMs: Date.now() + HOUR })).out.removedCount, 1);
	// So do the idle days, with no restart since: the one setting.
	assert.equal((await sweep(scene(["job-c"]).root, { now: Date.now() + 2 * DAY, bootMs: Date.now() - 30 * DAY, settings: { idleDays: 1 } })).out.removedCount, 1);
	assert.equal((await sweep(scene(["job-e"]).root, { now: Date.now() + 2 * DAY, bootMs: Date.now() - 30 * DAY, settings: { idleDays: 3 } })).out.removedCount, 0);
	// A content date set back does not make it old: its last change is now.
	utimesSync(at("job-a"), new Date("2020-01-01"), new Date("2020-01-01"));
	assert.equal((await sweep(root, { now: soon, bootMs: Date.now() - HOUR })).out.removedCount, 0);
	// A content date after the restart keeps it, though its birth is old.
	utimesSync(at("job-b"), new Date(LATER - HOUR), new Date(LATER - HOUR));
	const eight = await sweep(root, { bootMs: LATER - 2 * HOUR });
	assert.deepEqual(readdirSync(root), ["job-b"], "the old twin goes");
	assert.equal(eight.out.removedCount, 1);
});

test("an entry that becomes young during the pause stays", async () => {
	const { root, at } = scene(["job-a", "job-b"]);
	const touch = async () => {
		// One second past the cutoff: the clock reads a file date back as a float.
		for (const n of readdirSync(root)) utimesSync(at(n), new Date(LATER + 1000), new Date(LATER + 1000));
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
	await sweep(root, { bootMs: LATER - 2 * HOUR });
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
	// Open files are read for each batch and again before its deletes, so one opened in between counts.
	const two = scene(["job-a", "job-b"]);
	const later = await sweep(two.root, { settings: { tempBatchSize: 1 }, exec: { open: (n) => (n === 2 ? readdirSync(two.root).map((x) => join(two.root, x, "f")) : []) } });
	assert.equal(later.out.removedCount, 1);
	assert.equal(later.out.inUse, 1);
	assert.equal(later.calls.lsof, 4);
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
	assert.deepEqual(calls, { lsof: 2, ps: 2, top: 2 }, "read before the batch that ran, and again before its deletes");
	assert.deepEqual(pauses, [30_000]);
	// Memory that cannot be read stops it too, and so does a failed lsof.
	assert.equal((await sweep(root, { exec: { mb: null } })).out.skipped, "stopped: the memory of fseventsd could not be read");
	assert.equal((await sweep(root, { exec: { open: null } })).out.skipped, "stopped: open files could not be checked");
	assert.equal(readdirSync(root).length, 2);
	// The next run goes on.
	assert.equal((await sweep(root, { settings })).out.removedCount, 2);
	assert.deepEqual(readdirSync(root), []);
});

test("open files that cannot be read before the deletes stop the pass and keep the batch", async () => {
	const { root } = scene(["job-a", "job-b"]);
	const { out } = await sweep(root, { exec: { open: (n) => (n === 1 ? [] : null) } });
	assert.equal(out.skipped, "stopped: open files could not be checked");
	assert.equal(readdirSync(root).length, 2);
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

test("a batch that removed nothing makes no pause, and one that removed some pauses in proportion", async () => {
	// Every entry changed after the cutoff: four batches judged, none waited for.
	const young = scene(["job-a", "job-b", "job-c", "job-d", "job-e", "job-f", "job-g"]);
	for (const n of readdirSync(young.root)) utimesSync(young.at(n), new Date(LATER + 1000), new Date(LATER + 1000));
	const none = await sweep(young.root, { settings: { tempBatchSize: 2 } });
	assert.equal(none.out.removedCount, 0);
	assert.equal(none.out.fseventsdMb.length, 4);
	assert.deepEqual(none.pauses, []);
	assert.equal(none.out.phases.pause, 0);
	assert.deepEqual(Object.keys(none.out.phases), ["pause", "probe", "look", "judge", "remove"]);
	// The listed entries come first: one of the first batch of two goes, so the pause is half of 30 s.
	const mixed = scene(["job-young", "job-old", "zz-old1", "zz-old2"]);
	utimesSync(mixed.at("job-young"), new Date(LATER + 1000), new Date(LATER + 1000));
	const half = await sweep(mixed.root, { settings: { tempBatchSize: 2, tempUnlisted: true } });
	assert.equal(half.out.removedCount, 3);
	assert.deepEqual(half.pauses, [15_000]);
});

test("a link stays, a folder with a link inside goes, and no target is touched", async () => {
	const { root, at } = scene(["job-dir"]);
	const outside = newRoot();
	writeFileSync(join(outside, "precious"), "keep");
	symlinkSync(outside, at("job-link"));
	symlinkSync(join(outside, "gone"), at("job-broken"));
	symlinkSync(outside, join(at("job-dir"), "inner-link"));
	writeFileSync(at("job-file"), "x");
	const { out } = await sweep(root);
	// A link, socket or pipe is never an entry that may go; a file and a folder with a link inside do.
	assert.deepEqual(readdirSync(root).sort(), ["job-broken", "job-link"]);
	assert.equal(out.removedCount, 2);
	assert.equal(readFileSync(join(outside, "precious"), "utf8"), "keep");
});

test("an entry that fails to delete is kept and counted, and the pass goes on", async (t) => {
	if (process.getuid?.() === 0) return t.skip("root can delete everything");
	if (process.platform === "win32") return t.skip("Windows keeps no POSIX mode bits, so the folder cannot be shut");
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
	// The second look is the one before the first batch's deletes.
	const vanish = (n) => (n === 2 ? (rmSync(two.at(readdirSync(two.root)[0]), { recursive: true }), []) : []);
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
	assert.match((await sweep(root, { uid: (process.getuid?.() ?? 0) + 1 })).out.skipped, /not owned by this user/);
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
				settings: { preview, tempPrefixes: ["job-", "log-"], tempUnlisted: false, tempBatchSize: 2 },
				registryPath: none, home, scratchRoot: none, sessionsDir: none, historyDir: none, chromeRoots: [], vmRoots: [], playwrightRoot: null, uvBin: null,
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
	assert.deepEqual(calls, { lsof: 1, ps: 1, top: 1 });
	assert.equal(readdirSync(root).length, 3);
});

test("the temp settings have defaults, and a prefix that matches everything or leaves the folder is refused", () => {
	assert.deepEqual([DEFAULTS.tempPrefixes, DEFAULTS.idleDays, DEFAULTS.tempBatchSize, DEFAULTS.tempBatchPauseSec, DEFAULTS.tempStopFseventsdMb, DEFAULTS.tempMaxBatches], [[], 7, 2000, 30, 300, 20]);
	const path = join(newRoot(), "settings.json");
	const read = (v) => {
		writeFileSync(path, JSON.stringify({ preview: false, ...v }));
		return readSettings(path);
	};
	assert.deepEqual(read({ tempPrefixes: ["job-"], tempBatchSize: 5 }).problems, []);
	for (const bad of [{ tempPrefixes: [""] }, { tempPrefixes: ["a/b"] }, { tempPrefixes: "job-" }, { tempPrefixes: [1] }, { idleDays: 0 }, { tempBatchSize: 0 }, { tempBatchPauseSec: 0 }, { tempStopFseventsdMb: 0 }, { tempMaxBatches: 1.5 }]) {
		const r = read(bad);
		assert.equal(r.problems.length, 1, JSON.stringify(bad));
		assert.ok(r.problems[0].startsWith(Object.keys(bad)[0]));
		assert.equal(r.settings.preview, true);
		assert.deepEqual(r.settings.tempPrefixes, []);
	}
});

// ─── unlisted entries ──────────────────────────────────────────────────────

// Past the 30 days an unlisted entry must be idle by default.
const unlisted = (root, over = {}) => sweep(root, { now: Date.now() + 31 * DAY, ...over, settings: { tempPrefixes: [], tempUnlisted: true, ...over.settings } });
const sh = (cwd, ...args) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A bare remote outside the temp folder, holding one commit. */
function remote() {
	const outside = newRoot();
	const bare = join(outside, "remote.git");
	const seed = join(outside, "seed");
	sh(outside, "init", "--bare", bare);
	sh(outside, "clone", bare, seed);
	writeFileSync(join(seed, "a"), "a");
	sh(seed, "add", "a");
	sh(seed, "commit", "-m", "a");
	sh(seed, "push", "origin", "HEAD:main");
	return { bare, seed };
}
const clone = (bare, at) => (sh(dirname(at), "clone", bare, at), at);
const commit = (dir, name) => {
	writeFileSync(join(dir, name), name);
	sh(dir, "add", name);
	sh(dir, "commit", "-m", name);
};

test("a temp checkout of a session that is over goes at once; one of a session not over stays", async () => {
	const { bare } = remote();
	const root = newRoot();
	clone(bare, join(root, "copy"));
	const ask = (answer) => sweep(root, { now: Date.now() + HOUR, bootMs: Date.now() - HOUR, loadOwners: () => [() => answer], settings: { tempPrefixes: [], tempUnlisted: true } });
	assert.deepEqual((await ask("not mine")).out.unlisted.kept, { "changed too recently": 1 });
	assert.deepEqual((await ask(["no", "paused"])).out.unlisted.kept, { paused: 1 });
	await ask("yes");
	assert.deepEqual(readdirSync(root), []);
});

test("an old unlisted file or folder goes; one changed since the restart and within the idle days stays", async () => {
	const { root, at } = scene(["build-x", "job-a"]);
	writeFileSync(at("loose.log"), "x");
	const young = await unlisted(root, { now: Date.now() + 2 * DAY, bootMs: Date.now() - HOUR });
	assert.deepEqual(young.out.unlisted, { removed: 0, kept: { "changed too recently": 3 } });
	assert.equal(readdirSync(root).length, 3);
	const old = await unlisted(root);
	assert.deepEqual(old.out.unlisted, { removed: 3, kept: {} });
	assert.equal(old.out.removedCount, 3);
	assert.deepEqual(readdirSync(root), []);
	// Off: nothing unlisted is looked at.
	const off = scene(["build-x"]);
	await unlisted(off.root, { settings: { tempUnlisted: false } });
	assert.ok(existsSync(off.at("build-x")));
});

test("an unlisted entry with an app's own name, or of another user, stays", async () => {
	const names = [".hidden", "com.apple.x", "org.x", "net.x", "io.x", "notion.x", "group.x", "claude-501", "homed", "TemporaryItems"];
	const { root } = scene(names);
	const { out } = await unlisted(root);
	assert.deepEqual(out.unlisted, { removed: 0, kept: { "an app's own name": names.length } });
	assert.equal(readdirSync(root).length, names.length);
	const other = scene(["build-x"]);
	const realUid = lstatSync(other.root).uid;
	// Another user's entry: no test can chown, so the sweep is told it is another user, who must own the root.
	const r = await unlisted(other.root, { uid: realUid + 1 });
	assert.match(r.out.skipped, /not owned by this user/);
	assert.ok(existsSync(other.at("build-x")));
});

test("an unlisted link or pipe stays", { skip: process.platform === "win32" }, async () => {
	const root = newRoot();
	const outside = newRoot();
	symlinkSync(outside, join(root, "link"));
	execFileSync("mkfifo", [join(root, "pipe")]);
	const { out } = await unlisted(root);
	assert.deepEqual(out.unlisted, { removed: 0, kept: { "a link, socket or pipe": 2 } });
	assert.equal(readdirSync(root).length, 2);
});

test("an unlisted entry that is open, named by a process or holds a running process's folder stays", async () => {
	const { root, at } = scene(["open", "named", "live", "gone"]);
	mkdirSync(join(at("live"), "4242-x"));
	const { out, calls } = await unlisted(root, { alive: (pid) => pid === 4242, exec: { open: [join(at("open"), "f")], ps: [`node server.js --data=${at("named")}/f`] } });
	assert.deepEqual(readdirSync(root).sort(), ["live", "named", "open"]);
	assert.deepEqual(out.unlisted, { removed: 1, kept: { "a process has it open or works inside": 1, "a live process names it": 1, "holds the folder of a running process": 1 } });
	assert.deepEqual([calls.lsof, calls.ps], [2, 2], "one look for the batch, and one before its deletes");
	// A process list that cannot be read keeps everything unlisted.
	const failed = await unlisted(root, { exec: { ps: null } });
	assert.deepEqual(failed.out.unlisted, { removed: 0, kept: { "processes could not be checked": 3 } });
});

test("an unlisted entry goes with a clean, pushed git checkout inside, and stays when work could be lost", async () => {
	const { bare } = remote();
	const root = newRoot();
	const make = (n) => (mkdirSync(join(root, n)), clone(bare, join(root, n, "repo")));
	make("clean");
	writeFileSync(join(make("untracked"), "new"), "x");
	commit(make("unpushed"), "u");
	const branch = make("branch");
	sh(branch, "checkout", "-b", "side");
	commit(branch, "s");
	sh(branch, "checkout", "main");
	const stash = make("stash");
	writeFileSync(join(stash, "a"), "changed");
	sh(stash, "stash");
	sh(make("noremote"), "remote", "remove", "origin");
	sh(make("unread"), "remote", "set-url", "origin", join(root, "missing"));
	sh(make("filter"), "config", "filter.x.clean", "false");
	mkdirSync(join(root, "broken", ".git"), { recursive: true });
	const { out } = await unlisted(root);
	assert.deepEqual(out.unlisted.kept, {
		"a git checkout with local changes": 1,
		"a git checkout with commits its live remote lacks, or an unread remote": 4,
		"a git checkout with no remote": 1,
		"git settings that run a command or point elsewhere": 1,
		"a check or the removal failed": 1,
	});
	assert.equal(out.unlisted.removed, 1);
	assert.equal(existsSync(join(root, "clean")), false);
	assert.equal(readdirSync(root).length, 8);
});

test("a checkout with an ignored file outside the caches stays, and one with only caches goes", async () => {
	const { bare, seed } = remote();
	writeFileSync(join(seed, ".gitignore"), ".env\nnode_modules/\n");
	sh(seed, "add", ".gitignore");
	sh(seed, "commit", "-m", "ignore");
	sh(seed, "push", "origin", "HEAD:main");
	const root = newRoot();
	const make = (n) => (mkdirSync(join(root, n)), clone(bare, join(root, n, "repo")));
	writeFileSync(join(make("secret"), ".env"), "KEY=1");
	const cached = make("cached");
	mkdirSync(join(cached, "node_modules"));
	writeFileSync(join(cached, "node_modules", "x"), "x");
	const { out } = await unlisted(root);
	assert.deepEqual(readdirSync(root), ["secret"]);
	assert.deepEqual(out.unlisted, { removed: 1, kept: { "a git checkout with ignored files outside caches": 1 } });
});

test("a bare repository stays unless every ref's commits are on a live remote", async () => {
	const { bare } = remote();
	const root = newRoot();
	const make = (n) => (mkdirSync(join(root, n)), sh(root, "clone", "--bare", bare, join(root, n, "repo.git")), join(root, n, "repo.git"));
	make("pushed");
	const side = make("side");
	sh(side, "update-ref", "refs/heads/work", sh(side, "commit-tree", "-m", "w", "HEAD^{tree}", "-p", "HEAD"));
	sh(make("noremote"), "remote", "remove", "origin");
	sh(make("unread"), "remote", "set-url", "origin", join(root, "missing"));
	sh(make("filter"), "config", "filter.x.clean", "false");
	// Only the names of a repository: git cannot say, so it stays.
	for (const n of ["HEAD", "objects", "refs"]) mkdirSync(join(root, "shape", n), { recursive: true });
	const { out } = await unlisted(root);
	assert.deepEqual(readdirSync(root).sort(), ["filter", "noremote", "shape", "side", "unread"]);
	assert.deepEqual(out.unlisted.kept, {
		"a git checkout with commits its live remote lacks, or an unread remote": 2,
		"a git checkout with no remote": 1,
		"git settings that run a command or point elsewhere": 1,
		"a check or the removal failed": 1,
	});
	assert.equal(out.unlisted.removed, 1);
});

test("a remote inside the temp folder holds nothing", async () => {
	const { bare } = remote();
	const root = newRoot();
	sh(root, "clone", "--bare", bare, join(root, "mirror"));
	clone(join(root, "mirror"), join(root, "copy"));
	const { out } = await unlisted(root);
	assert.ok(existsSync(join(root, "copy")));
	assert.equal(out.unlisted.removed, 1, "the bare mirror holds no checkout");
});

test("a linked worktree is removed by git and its branch stays; a dirty one, or a clone with a worktree outside, stays", async () => {
	const { bare, seed } = remote();
	const root = newRoot();
	sh(seed, "worktree", "add", "-b", "done", join(root, "tree"));
	sh(seed, "worktree", "add", "-b", "dirty", join(root, "dirty"));
	writeFileSync(join(root, "dirty", "new"), "x");
	const main = clone(bare, join(root, "main"));
	sh(main, "worktree", "add", "-b", "out", join(newRoot(), "out"));
	// A preview removes nothing.
	await unlisted(root, { apply: false });
	assert.ok(existsSync(join(root, "tree")));
	const { out } = await unlisted(root);
	assert.deepEqual(readdirSync(root).sort(), ["dirty", "main"]);
	assert.equal(out.unlisted.removed, 1);
	assert.deepEqual(out.unlisted.kept, { "a git checkout with local changes": 1, "a git checkout with a worktree outside it": 1 });
	assert.doesNotMatch(sh(seed, "worktree", "list"), /tree /);
	assert.equal(sh(seed, "branch", "--list", "done").trim(), "done");
});

test("the report counts unlisted entries with their reasons and names no path", async () => {
	const { root } = scene(["build-x", "com.apple.x"]);
	const { out } = await unlisted(root);
	const text = tempReport({ ...out }, "removed");
	assert.match(text, /removed 1, unlisted: 1 removed, 1 kept \(an app's own name: 1\), 0 in use/);
	assert.ok(!text.includes(root) && !text.includes("build-x"));
});

test("the unlisted settings have defaults and refuse bad values", () => {
	assert.deepEqual([DEFAULTS.tempUnlisted, DEFAULTS.idleDays], [true, 7]);
	const path = join(newRoot(), "settings.json");
	for (const bad of [{ tempUnlisted: "no" }, { idleDays: 0 }]) {
		writeFileSync(path, JSON.stringify(bad));
		assert.ok(readSettings(path).problems[0].startsWith(Object.keys(bad)[0]));
	}
});

// ─── the tests' own folders ─────────────────────────────────────────────────

test("the test root goes even when a test left a shut folder in it", () => {
	const temp = newRoot();
	const code = `import { mkdirSync, mkdtempSync, writeFileSync, chmodSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; await import(${JSON.stringify(pathToFileURL(join(HERE, "_lib", "hermetic-env.mjs")).href)}); const d = mkdtempSync(join(tmpdir(), "x-")); mkdirSync(join(d, "shut")); writeFileSync(join(d, "shut", "f"), "x"); chmodSync(join(d, "shut"), 0); process.stdout.write(d); process.exit(3);`;
	const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } });
	assert.equal(res.status, 3, res.stderr);
	// On Windows the root sits on the drive's top level when it may (a short path for git), not under TEMP.
	if (process.platform !== "win32") assert.ok(res.stdout.startsWith(temp), res.stdout);
	assert.throws(() => lstatSync(res.stdout));
	assert.deepEqual(readdirSync(temp), []);
});

test("the shared /tmp: an idle folder of this user goes; one in use, the scratch root and another user's folder stay", async () => {
	const { root, at } = scene(["idle-x", "busy-y", "scratch-home"]);
	const scratchRoot = join(at("scratch-home"), "claude-501");
	mkdirSync(scratchRoot);
	const own = await unlisted(root, { shared: true, skip: [scratchRoot], exec: { open: [join(at("busy-y"), "f")] } });
	assert.deepEqual(readdirSync(root).sort(), ["busy-y", "scratch-home"]);
	assert.deepEqual(own.out.unlisted, { removed: 1, kept: { [HELD_OPEN]: 1, "Claude's scratch root, which has its own rule": 1 } });
	assert.equal(own.out.errors, 0);
	// The shared root is the system's: not refused for its owner, but each entry of another user stays.
	// Windows has no shared /tmp and no owner uid on a file (the judge reads uids only where the system has them).
	if (!process.getuid) return;
	const other = scene(["theirs"]);
	const r = await unlisted(other.root, { shared: true, uid: lstatSync(other.root).uid + 1 });
	assert.equal(r.out.skipped, null);
	assert.deepEqual(r.out.unlisted, { removed: 0, kept: { "owned by another user": 1 } });
	assert.ok(existsSync(other.at("theirs")));
});

test("a run sweeps the shared /tmp after the user temp folder and reports both as one", async () => {
	const user = scene(["job-a"]);
	const shared = scene(["job-b", "job-c", "idle-d"]);
	const none = join(newRoot(), "none");
	const execImpl = fakeExec({ mb: 12, open: [join(shared.at("job-c"), "f")] });
	const r = await runLeftoversCleanup({
		apply: true,
		only: "temp",
		now: LATER,
		volume: user.root,
		deps: {
			execImpl: async (cmd, args, opts) => (cmd === LSOF_BIN || cmd === TOP_BIN ? execImpl(cmd, args, opts) : { stdout: "" }),
			settings: { preview: false, tempPrefixes: ["job-"], tempUnlisted: true },
			registryPath: none, home: user.root, scratchRoot: none, sessionsDir: none, historyDir: none, chromeRoots: [], vmRoots: [], playwrightRoot: null, uvBin: null,
			tempRoot: user.root, tempRootRe: /./, sharedTempRoot: shared.root, sharedTempRe: /./, alive: () => false, sleep: async () => {},
			bootMs: LATER,
		},
	});
	assert.deepEqual([readdirSync(user.root), readdirSync(shared.root)], [[], ["job-c"]]);
	assert.deepEqual([r.temp.removedCount, r.temp.inUse, r.temp.errors], [3, 1, 0]);
	assert.deepEqual(r.temp.byPrefix, { "job-": { matched: 3, removed: 2 } });
	assert.deepEqual([r.temp.startEntries, r.temp.endEntries], [4, 1]);
	assert.deepEqual(r.temp.unlisted, { removed: 1, kept: {} });
});

// The leftover that failed on every run: an installer's folder of this user holding a root-owned file with the immutable flag.
test("a folder with an immutable file inside is kept with its reason, never counted as failed", { skip: process.platform !== "darwin" }, async () => {
	const { root, at } = scene(["MSau_1"]);
	const pkg = join(at("MSau_1"), "f");
	execFileSync("/usr/bin/chflags", ["uchg", pkg]);
	try {
		const { out } = await unlisted(root);
		assert.deepEqual([out.unlisted, out.errors], [{ removed: 0, kept: { "the system protects it from removal": 1 } }, 0]);
		assert.ok(existsSync(pkg));
	} finally {
		execFileSync("/usr/bin/chflags", ["nouchg", pkg]);
	}
});

test("a folder that holds a root-owned immutable file is kept with its reason", async (t) => {
	if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs a user other than root");
	const { root, at } = scene(["MSau_2"]);
	const pkg = join(at("MSau_2"), "f");
	const sudo = (...args) => spawnSync("sudo", ["-n", ...args], { stdio: "ignore" }).status === 0;
	if (!sudo("chown", "0", pkg)) return t.skip("no sudo without a password");
	const flag = process.platform === "darwin" ? ["/usr/bin/chflags", "schg"] : ["chattr", "+i"];
	sudo(...flag, pkg);
	try {
		const { out } = await unlisted(root);
		assert.deepEqual([out.unlisted, out.errors], [{ removed: 0, kept: { "holds a file of another user": 1 } }, 0]);
		assert.ok(existsSync(pkg));
	} finally {
		sudo(...(process.platform === "darwin" ? ["/usr/bin/chflags", "noschg"] : ["chattr", "-i"]), pkg);
		sudo("rm", "-rf", root);
	}
});
