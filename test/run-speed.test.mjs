/**
 * test/run-speed.test.mjs — a full run on a tree the size of a busy developer
 * machine finishes in 30 seconds. It plants about 135,000 temp entries (11,100
 * entries in the temp folder: young files, old folders that hold a git checkout
 * with no remote, and old files that go) and 18,000 repository entries (six
 * idle linked worktrees with uncommitted work, 3,000 files each), then runs the
 * real cleanup with its default settings and real pauses. lsof, ps and top are
 * faked; git runs for real.
 *
 * Then, on the same cache, a worktree whose cached keep still holds is kept on
 * that keep, before any walk of its files: a file written deep inside since
 * shows that no walk ran.
 */

import "./_lib/hermetic-env.mjs";
import { git } from "./_lib/git.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { PS_BIN, runLeftoversCleanup } from "../src/claude-leftovers.mjs";
import { TOP_BIN } from "../src/temp-entries.mjs";
import { LSOF_BIN } from "../src/worktree-liveness.mjs";

const execFileP = promisify(execFile);
const LIMIT_MS = 30_000;
const WORKTREES = 6;
const REPO_FILES = 3000;
const YOUNG_FILES = 9000;
const OLD_CLONES = 2000;
const CLONE_FILES = 60;
const OLD_FILES = 100;

/** No open file, no process, and fseventsd small; everything else runs for real. */
const execImpl = async (cmd, args, opts) => {
	if (cmd === LSOF_BIN || cmd === PS_BIN) return { stdout: "" };
	if (cmd === TOP_BIN) return { stdout: "COMMAND          MEM\nfseventsd        6M\n" };
	return execFileP(cmd, args, opts);
};

function plant() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "speed-")));
	const temp = join(root, "T");
	const repo = join(root, "code", "repo");
	const wtRoot = join(repo, ".claude", "worktrees");
	for (const d of [temp, wtRoot, join(root, "scratch"), join(root, "sessions"), join(root, "headless"), join(root, "history")]) mkdirSync(d, { recursive: true });
	// The repository: one commit of REPO_FILES files, checked out in each worktree, each with one file not committed.
	git(repo, "init", "-q", "-b", "trunk");
	for (let d = 0; d < REPO_FILES / 100; d++) {
		mkdirSync(join(repo, "src", `d${d}`), { recursive: true });
		for (let f = 0; f < 100; f++) writeFileSync(join(repo, "src", `d${d}`, `f${f}.js`), "x\n");
	}
	writeFileSync(join(repo, ".gitignore"), ".claude/\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "start");
	const worktrees = {};
	for (let i = 0; i < WORKTREES; i++) {
		const path = join(wtRoot, `wt-${i}`);
		git(repo, "worktree", "add", "-q", "-b", `b-${i}`, path, "trunk");
		writeFileSync(join(path, "draft.txt"), "not committed\n");
		worktrees[`wt-${i}`] = path;
	}
	// The app's registry names the repository, through a copy that is gone; a copy it names would stay for that.
	const registry = join(root, "git-worktrees.json");
	writeFileSync(registry, JSON.stringify({ schemaVersion: 2, worktrees: { pool: { name: "pool", path: join(wtRoot, "gone"), baseRepo: repo } } }));
	// Old temp entries: folders that hold a checkout with no remote (each walked in full, then kept), and files that go.
	for (let i = 0; i < OLD_CLONES; i++) {
		const dir = join(temp, `clone-${i}`);
		mkdirSync(join(dir, ".git"), { recursive: true });
		writeFileSync(join(dir, ".git", "config"), "[core]\n\tbare = false\n");
		for (let f = 0; f < CLONE_FILES; f++) writeFileSync(join(dir, `f${f}.txt`), "x");
	}
	for (let i = 0; i < OLD_FILES; i++) writeFileSync(join(temp, `leftover-${i}.txt`), "x");
	return { root, temp, repo, registry, worktrees };
}

/** Young temp entries, made after the restart the run is given. */
function plantYoung(temp) {
	for (let i = 0; i < YOUNG_FILES; i++) writeFileSync(join(temp, `young-${i}.txt`), "x");
}

const run = (fx, bootMs) =>
	runLeftoversCleanup({
		apply: true,
		measureLargest: false,
		volume: fx.root,
		deps: {
			execImpl,
			settings: { preview: false, tempUnlisted: true, tempPrefixes: [], testDirs: [], moduleCacheDirs: [], devCaches: false, ownerCommands: [] },
			statfsImpl: () => ({ bavail: 90, blocks: 100, bsize: 1024 ** 3 }),
			tempRoot: fx.temp,
			tempRootRe: /./,
			sharedTempRoot: null,
			scratchRoot: join(fx.root, "scratch"),
			registryPath: fx.registry,
			home: fx.root,
			sessionsDir: join(fx.root, "sessions"),
			headlessDir: join(fx.root, "headless"),
			historyDir: join(fx.root, "history"),
			cacheDir: join(fx.root, "state"),
			chromeRoots: [],
			vmRoots: [],
			devCacheDirs: [],
			uvBin: null,
			playwrightRoot: null,
			bootMs,
		},
	});

test("a full run over 135,000 temp entries and 18,000 repository entries takes 30 s or less", { skip: process.platform === "win32" && "planting 150,000 files under Windows' file scanner takes longer than the run measured" }, async (t) => {
	const fx = plant();
	// The last restart falls between the old entries and the young ones; file times are read back coarser than the clock.
	await sleep(1100);
	const bootMs = Date.now();
	await sleep(1100);
	plantYoung(fx.temp);
	const temp = readdirSync(fx.temp).length;
	assert.equal(temp, YOUNG_FILES + OLD_CLONES + OLD_FILES);

	const start = performance.now();
	const r = await run(fx, bootMs);
	const ms = Math.round(performance.now() - start);
	const phases = r.watch.phases;
	const why = `took ${ms} ms; finders ${JSON.stringify(r.watch.finders)}; phases ${JSON.stringify(phases)}`;
	t.diagnostic(why);
	assert.equal(r.temp.removedCount, OLD_FILES, why);
	assert.equal(r.temp.unlisted.kept["changed too recently"], YOUNG_FILES, why);
	assert.equal(r.temp.unlisted.kept["a git checkout with no remote"], OLD_CLONES, why);
	assert.equal(r.repos.kept.filter((k) => k.reason === "uncommitted or untracked files").length, WORKTREES, `${why} ${JSON.stringify([r.repos.skipped, r.repos.kept, r.repos.removed])}`);
	assert.ok(ms <= LIMIT_MS, `the run ${why}, over ${LIMIT_MS} ms`);
	// The pauses follow the removals: 100 of the 2,000 a batch may hold make 1.5 s in all, at most.
	assert.ok(phases.tempPause <= 1600, why);
	for (const k of ["tempPause", "tempProbe", "tempLook", "tempJudge", "tempRemove", "largest", "save"]) assert.ok(Number.isInteger(phases[k]), `phase ${k}: ${why}`);

	// The same run again on the same cache: each worktree is kept on its cached keep, and none is walked.
	// A file written deep inside since the restart would make the walk keep it as changed.
	const wt = fx.worktrees["wt-0"];
	writeFileSync(join(wt, "src", "d0", "late.js"), "y\n");
	const again = await run(fx, bootMs);
	assert.equal(again.watch.cacheHits.verdicts, WORKTREES);
	assert.equal(again.repos.kept.find((k) => k.path === wt)?.reason, "uncommitted or untracked files");
});
