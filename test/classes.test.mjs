/**
 * test/classes.test.mjs — fixture tests for the new cleanup kinds in
 * src/rebuildables.mjs and the settings reader in src/settings.mjs.
 *
 * Real temp dirs, real git. Only lsof and uv are faked, through the injected
 * exec (lsof by LSOF_BIN, uv by a fake bin path whose calls are recorded).
 * Every case asserts on what is still on disk plus the result lists.
 *
 * Usage:
 *   node --test test/classes.test.mjs
 */

import "./_lib/hermetic-env.mjs";
import { git as sh } from "./_lib/git.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { within } from "../src/platform/index.mjs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { main } from "../scripts/claude-leftovers-cleanup.mjs";
import { CLASSES, CLEANUP_RULES, runLeftoversCleanup, stillGoes, summaryLine, vmBundleRoots } from "../src/claude-leftovers.mjs";
import { findUv, isAlive, pruneUvCache, pruneWorktreeRecords, sweepModuleCaches, sweepPlaywright, sweepRebuildables, sweepTestFolders } from "../src/rebuildables.mjs";
import { DEFAULTS, readSettings } from "../src/settings.mjs";
import { parseWorktreePorcelain } from "../src/worktree-git.mjs";
import { LSOF_BIN } from "../src/worktree-liveness.mjs";

const execFileP = promisify(execFile);
const FAKE_UV = "/fake/bin/uv";
const CLI = fileURLToPath(new URL("../scripts/claude-leftovers-cleanup.mjs", import.meta.url));

// ─── harness ────────────────────────────────────────────────────────────────

const base = () => realpathSync(mkdtempSync(join(tmpdir(), "classes-")));

/**
 * The injected exec. lsof: an args list with "cwd" answers `cwds`; one whose
 * last arg ends `.lock` answers `locks` as `p<pid>` / `c<command>` lines (an
 * empty list exits 1 with no output, like lsof); any other answers open files
 * (`open` is a list, or a function of the call number). uv answers from
 * `cacheDir` and records every call in `uvCalls`. git and du run for real.
 */
function fakeExec({ cwds = [], open = [], locks = [], cacheDir = null } = {}) {
	const uvCalls = [];
	let openCalls = 0;
	const exec = async (cmd, args, opts) => {
		if (cmd === LSOF_BIN) {
			if (String(args.at(-1)).endsWith(".lock")) {
				if (locks.length === 0) throw Object.assign(new Error("lsof exit 1"), { code: 1, stdout: "" });
				return { stdout: locks.map((h) => `p${h.pid}\nc${h.command}`).join("\n") };
			}
			if (args.includes("cwd")) return { stdout: cwds.map((p, i) => `p${100 + i}\nn${p}`).join("\n") };
			openCalls += 1;
			const list = typeof open === "function" ? open(openCalls) : open;
			return { stdout: list.map((p, i) => `p${200 + i}\nn${p}`).join("\n") };
		}
		if (cmd === FAKE_UV) {
			uvCalls.push(args);
			if (args[0] === "cache" && args[1] === "dir") return { stdout: `${cacheDir}\n` };
			return { stdout: "" };
		}
		return execFileP(cmd, args, opts);
	};
	exec.uvCalls = uvCalls;
	return exec;
}

const fill = (dir) => {
	mkdirSync(join(dir, "pkg"), { recursive: true });
	writeFileSync(join(dir, "pkg", "index.js"), "x".repeat(2048));
};

/**
 * A main checkout `main` with an origin that already holds trunk, package files
 * for npm and Swift committed, and node_modules / .build ignored. `ignoreLock`
 * leaves package-lock.json ignored and uncommitted instead.
 */
function makeRepo({ ignoreLock = false } = {}) {
	const root = base();
	const repo = join(root, "main");
	mkdirSync(repo);
	const remote = join(root, "remote.git");
	mkdirSync(remote);
	execFileSync("git", ["init", "-q", "--bare", remote]);
	sh(repo, "init", "-q", "-b", "trunk");
	writeFileSync(join(repo, ".gitignore"), `node_modules\n.build\n${ignoreLock ? "package-lock.json\n" : ""}`);
	writeFileSync(join(repo, "package.json"), '{"name":"x"}\n');
	writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
	writeFileSync(join(repo, "Package.swift"), "// swift\n");
	writeFileSync(join(repo, "Package.resolved"), "{}\n");
	sh(repo, "add", ".gitignore", "package.json", "Package.swift", "Package.resolved", ...(ignoreLock ? [] : ["package-lock.json"]));
	sh(repo, "commit", "-q", "-m", "init");
	sh(repo, "remote", "add", "origin", remote);
	sh(repo, "push", "-q", "origin", "trunk");
	const wtDir = join(root, "wts");
	mkdirSync(wtDir);
	const wts = [];
	const addWt = (name) => {
		const p = join(wtDir, name);
		sh(repo, "worktree", "add", "-q", "-b", `b-${name}`, p, "trunk");
		const real = realpathSync(p);
		wts.push(real);
		if (ignoreLock) writeFileSync(join(real, "package-lock.json"), '{"lockfileVersion":3}\n');
		return real;
	};
	const repos = () => [{ realRepo: repo, realWtRoot: realpathSync(wtDir), records: parseWorktreePorcelain(sh(repo, "worktree", "list", "--porcelain")) }];
	return { root, repo, addWt, wts, repos };
}

const keptFor = (res, path) => res.kept.find((k) => within(k.path, path));
const wasRemoved = (res, path) => res.removed.some((r) => r.path === path);
const emptyResult = (res) => {
	assert.deepEqual(res.removed, []);
	assert.deepEqual(res.kept, []);
	assert.equal(res.skipped, null);
};

// ─── rebuildable folders ────────────────────────────────────────────────────

test("rebuild-needs-committed-unchanged-lockfile: only a committed, unchanged lockfile lets node_modules or .build go", async () => {
	const a = makeRepo();
	const ok = a.addWt("ok");
	const changed = a.addWt("changed");
	const swift = a.addWt("swift");
	for (const wt of [ok, changed]) fill(join(wt, "node_modules"));
	fill(join(swift, ".build"));
	appendFileSync(join(changed, "package-lock.json"), "\n");
	const b = makeRepo({ ignoreLock: true });
	const uncommitted = b.addWt("uncommitted");
	fill(join(uncommitted, "node_modules"));

	const res = await sweepRebuildables({
		repos: [...a.repos(), ...b.repos()],
		listedPaths: [...a.wts, ...b.wts],
		cwds: [],
		openPaths: [],
		lowSpace: false,
		apply: true,
		execImpl: fakeExec(),
	});

	assert.equal(existsSync(join(ok, "node_modules")), false, "unchanged committed lockfile: node_modules should go");
	assert.equal(existsSync(join(swift, ".build")), false, "Package.swift and Package.resolved committed: .build should go");
	assert.equal(existsSync(join(changed, "node_modules", "pkg", "index.js")), true, "a changed lockfile keeps it");
	assert.equal(existsSync(join(uncommitted, "node_modules", "pkg", "index.js")), true, "an uncommitted lockfile keeps it");
	assert.equal(wasRemoved(res, join(ok, "node_modules")), true);
	assert.equal(wasRemoved(res, join(swift, ".build")), true);
	assert.equal(res.removed.length, 2);
	assert.ok(keptFor(res, changed), "changed worktree listed as kept");
	assert.ok(keptFor(res, uncommitted), "uncommitted-lockfile worktree listed as kept");
});

test("rebuild-skips-main-checkout-lock-use-and-no-owner: main, locked, in-use stay; no owner goes only on low space", async () => {
	const r = makeRepo();
	fill(join(r.repo, "node_modules"));
	const locked = r.addWt("locked");
	const live = r.addWt("live");
	const orphan = r.addWt("orphan");
	for (const wt of [locked, live, orphan]) fill(join(wt, "node_modules"));
	sh(r.repo, "worktree", "lock", locked);
	const run = (lowSpace) =>
		sweepRebuildables({
			repos: r.repos(),
			listedPaths: [locked, live],
			cwds: [live],
			openPaths: [],
			lowSpace,
			apply: true,
			execImpl: fakeExec({ cwds: [live] }),
		});

	const first = await run(false);
	assert.equal(existsSync(join(r.repo, "node_modules", "pkg", "index.js")), true, "main checkout node_modules stays");
	assert.equal(existsSync(join(locked, "node_modules", "pkg", "index.js")), true, "locked worktree stays");
	assert.equal(existsSync(join(live, "node_modules", "pkg", "index.js")), true, "a live cwd inside keeps it");
	assert.equal(existsSync(join(orphan, "node_modules", "pkg", "index.js")), true, "no owner and space not low keeps it");
	assert.equal(first.removed.length, 0);
	assert.ok(keptFor(first, orphan), "orphan listed as kept");

	const second = await run(true);
	assert.equal(existsSync(join(orphan, "node_modules")), false, "no owner goes when space is low");
	assert.equal(wasRemoved(second, join(orphan, "node_modules")), true);
	assert.equal(existsSync(join(locked, "node_modules", "pkg", "index.js")), true, "locked still stays on low space");
	assert.equal(existsSync(join(live, "node_modules", "pkg", "index.js")), true, "live still stays on low space");
	assert.equal(existsSync(join(r.repo, "node_modules", "pkg", "index.js")), true, "main checkout still stays on low space");
});

test("rebuild-owner-check-runs-before-git: a folder with no owner on a disk with room gets no git run", async () => {
	const r = makeRepo();
	const orphan = r.addWt("orphan");
	fill(join(orphan, "node_modules"));
	const inner = fakeExec();
	const gitRuns = [];
	const execImpl = async (cmd, args, opts) => {
		if (cmd === "git" && args[0] === "-C" && args[1] === orphan) gitRuns.push(args.slice(2).join(" "));
		return inner(cmd, args, opts);
	};
	const res = await sweepRebuildables({ repos: r.repos(), listedPaths: [], cwds: [], openPaths: [], lowSpace: false, apply: true, execImpl });
	assert.ok(keptFor(res, orphan), "orphan listed as kept");
	assert.deepEqual(gitRuns, []);
});

test("rebuild-idle-checkout-with-unsaved-work: an idle checkout loses only node_modules; a recent one or one with no lockfile keeps it", async () => {
	const r = makeRepo();
	const idle = r.addWt("idle");
	const recent = r.addWt("recent");
	const noLock = r.addWt("no-lock");
	const unsaved = Buffer.from("unsaved work é\n\u0000ÿ", "utf8");
	for (const wt of [idle, recent, noLock]) {
		fill(join(wt, "node_modules"));
		writeFileSync(join(wt, "draft.txt"), unsaved);
		appendFileSync(join(wt, "package.json"), "\n");
	}
	rmSync(join(noLock, "package-lock.json"));
	const changedPackage = readFileSync(join(idle, "package.json"));
	const run = (now) =>
		sweepRebuildables({ repos: r.repos(), listedPaths: [], cwds: [], openPaths: [], lowSpace: false, apply: true, execImpl: fakeExec(), now, idleDays: 7, bootMs: 0 });

	const DAY = 24 * 60 * 60 * 1000;
	const inWindow = await run(Date.now());
	assert.equal(existsSync(join(recent, "node_modules", "pkg", "index.js")), true, "a checkout changed inside the window keeps node_modules");
	assert.equal(inWindow.removed.length, 0);

	const later = await run(Date.now() + 8 * DAY);
	assert.equal(existsSync(join(idle, "node_modules")), false, "an idle checkout with unsaved work loses node_modules");
	assert.equal(wasRemoved(later, join(idle, "node_modules")), true);
	assert.deepEqual(readFileSync(join(idle, "draft.txt")), unsaved, "the untracked file is kept byte for byte");
	assert.deepEqual(readFileSync(join(idle, "package.json")), changedPackage, "the changed tracked file is kept byte for byte");
	assert.equal(existsSync(join(idle, "package-lock.json")), true);
	assert.equal(existsSync(join(noLock, "node_modules", "pkg", "index.js")), true, "no lockfile keeps node_modules");
	assert.ok(keptFor(later, noLock), "no-lockfile checkout listed as kept");
});

// ─── test folders ───────────────────────────────────────────────────────────

test("test-folder-kept-while-its-id-runs: a running pid, an open file or a name without a pid keeps it", async () => {
	const dir = base();
	const mk = (name) => {
		mkdirSync(join(dir, name));
		writeFileSync(join(dir, name, "f"), "x".repeat(1024));
		return join(dir, name);
	};
	const aliveDir = mk("4242-x");
	const deadDir = mk("4243-x");
	const plain = mk("no-pid-here");
	const openDir = mk("4244-x");

	const res = await sweepTestFolders({
		dirs: [dir],
		openPaths: [join(openDir, "f")],
		apply: true,
		alive: (pid) => Number(pid) === 4242,
		execImpl: fakeExec(),
	});

	assert.equal(existsSync(aliveDir), true, "alive pid stays");
	assert.equal(existsSync(deadDir), false, "dead pid goes");
	assert.equal(existsSync(plain), true, "a name without a pid prefix is untouched");
	assert.equal(existsSync(openDir), true, "an open file inside keeps it");
	assert.equal(wasRemoved(res, deadDir), true);
	assert.equal(res.removed.length, 1);
	assert.ok(keptFor(res, aliveDir), "alive listed as kept");
	assert.ok(keptFor(res, openDir), "open listed as kept");
	assert.equal(keptFor(res, plain), undefined, "a name without a pid is not even listed");
});

test("limit-caps-one-run: --limit caps removals per run, and a bad --limit exits 2", async () => {
	const make = () => {
		const dir = base();
		for (let i = 0; i < 5; i++) {
			mkdirSync(join(dir, `90${i}-x`));
			writeFileSync(join(dir, `90${i}-x`, "f"), "x");
		}
		return dir;
	};
	const dir = make();
	const res = await sweepTestFolders({ dirs: [dir], openPaths: [], apply: true, limit: 2, alive: () => false, execImpl: fakeExec() });
	assert.equal(res.removed.length, 2);
	assert.equal(res.kept.length, 3);
	assert.ok(res.kept.every((k) => k.reason === "over this run's limit"), JSON.stringify(res.kept));
	assert.equal(readdirSync(dir).length, 3, "three folders remain on disk");

	const previewDir = make();
	const preview = await sweepTestFolders({ dirs: [previewDir], openPaths: [], apply: false, limit: 2, alive: () => false, execImpl: fakeExec() });
	assert.equal(preview.removed.length, 2, "the limit counts in preview too");
	assert.equal(readdirSync(previewDir).length, 5, "preview deletes nothing");

	const home = base();
	const cli = spawnSync(process.execPath, [CLI, "--limit", "abc"], { encoding: "utf8", timeout: 60_000, env: { ...process.env, HOME: home, USERPROFILE: home } });
	assert.equal(cli.status, 2, `exit status ${cli.status}, stderr: ${cli.stderr}`);
	assert.match(cli.stderr, /--limit needs a positive whole number/);
});

test("only-help-names-every-class: the usage line lists each class --only takes, and the file's help points at CLASSES", async () => {
	const errs = [];
	assert.equal(await main(["run", "--only"], { err: (l) => errs.push(l), log: () => {}, notice: async () => {} }), 1);
	const helpLine = readFileSync(CLI, "utf8").split("\n").find((l) => l.includes("run --only <"));
	assert.match(errs[0], new RegExp(`--only ${Object.keys(CLASSES).join("\\|")}\\]`), "usage lists every class");
	assert.match(helpLine, /--only <class>\s+one class of CLASSES/);
});

test("still-goes-only-on-true: a reason or a throw in the re-check keeps the item", async () => {
	assert.equal(await stillGoes({ check: async () => true }), true);
	assert.equal(await stillGoes({ check: async () => "in use" }), false);
	assert.equal(await stillGoes({ check: async () => { throw new Error("lsof died"); } }), false);
});

test("limit-reaches-the-run: a good --limit is passed on, session start runs alone", async () => {
	// Every start goes through the one run command, which hands the limit to the cleanup child.
	const runs = [];
	const reports = [];
	let started = 0;
	const deps = { startRun: async (o) => (runs.push(o), 0), reportOnly: async (o) => reports.push(o), sessionStart: () => started++, err: () => {}, scriptPath: "/x.mjs" };
	assert.equal(await main(["--apply", "--limit", "3"], deps), 0);
	assert.deepEqual(runs, [{ by: "hand", only: null, limit: 3, scriptPath: "/x.mjs" }]);
	assert.equal(await main(["--limit", "0"], deps), 2, "zero is refused");
	assert.equal(await main(["run", "--limit"], deps), 2, "a missing number is refused");
	assert.equal(await main(["--limit", "4"], deps), 0);
	assert.equal(reports[0].limit, 4, "the report takes the limit too");
	assert.equal(await main(["--session-start"], deps), 0);
	assert.equal(started, 1);
	assert.equal(runs.length, 1, "session start started no run in process");
});

test("session-end: the hook starts the waiter for its session, and the waiter runs once", async () => {
	const ended = [];
	const waited = [];
	const deps = { sessionEnd: (o) => ended.push(o), endingSessionPid: ({ input }) => input.pid, readHookInput: async () => ({ pid: 12 }), sessionEndWait: async (o) => waited.push(o), err: () => {}, scriptPath: "/x.mjs" };
	assert.equal(await main(["session-end"], deps), 0);
	assert.deepEqual(ended, [{ pid: 12, scriptPath: "/x.mjs" }]);
	assert.equal(await main(["session-end-wait", "77"], deps), 0);
	assert.equal(await main(["session-end-wait"], deps), 0);
	assert.deepEqual(waited, [{ pid: 77, scriptPath: "/x.mjs" }, { pid: 0, scriptPath: "/x.mjs" }]);
});

// ─── module caches ──────────────────────────────────────────────────────────

test("linked-or-used-cache-stays: linked, lockfile-needed or open caches stay; an unused one goes", async () => {
	const r = makeRepo();
	const cdir = base();
	const cache = (name) => {
		fill(join(cdir, name, "node_modules"));
		return join(cdir, name);
	};
	const lockHash = createHash("sha256").update(readFileSync(join(r.repo, "package-lock.json"))).digest("hex");
	const linked = cache("abcdef0123456789");
	const needed = cache(lockHash.slice(0, 16));
	const used = cache("cccccccc22222222");
	const unused = cache("dddddddd33333333");
	const wt = r.addWt("links");
	symlinkSync(join(linked, "node_modules"), join(wt, "node_modules"));
	const openFile = join(used, "node_modules", "pkg", "index.js");

	const res = await sweepModuleCaches({ dirs: [cdir], repos: r.repos(), cwds: [], openPaths: [openFile], apply: true, execImpl: fakeExec({ open: [openFile] }) });

	assert.equal(existsSync(join(linked, "node_modules", "pkg", "index.js")), true, "linked stays");
	assert.equal(existsSync(join(needed, "node_modules", "pkg", "index.js")), true, "lockfile hash match stays");
	assert.equal(existsSync(join(used, "node_modules", "pkg", "index.js")), true, "open file inside stays");
	assert.equal(existsSync(unused), false, "unused goes");
	assert.equal(wasRemoved(res, unused), true);
	assert.equal(res.removed.length, 1);
	for (const p of [linked, needed, used]) assert.ok(keptFor(res, p), `${p} listed as kept`);
});

test("cache-aside-is-put-back: a cache that turns up in use after the rename is put back", async () => {
	const r = makeRepo();
	const cdir = base();
	const name = "eeeeeeee44444444";
	const cache = join(cdir, name);
	fill(join(cache, "node_modules"));
	const aside = join(cdir, `.trash-panda-aside-${name}`);
	// The fresh read taken after the rename finds a file open inside the aside path.
	const exec = fakeExec({ open: () => [join(aside, "node_modules", "pkg", "index.js")] });

	const res = await sweepModuleCaches({ dirs: [cdir], repos: r.repos(), cwds: [], openPaths: [], apply: true, execImpl: exec });

	assert.equal(existsSync(join(cache, "node_modules", "pkg", "index.js")), true, "back at its original name");
	assert.equal(wasRemoved(res, cache), false, "not removed");
	assert.equal(res.removed.length, 0);
	const kept = keptFor(res, cache);
	assert.ok(kept, "listed as kept");
	assert.match(kept.reason, /put back/);
	assert.deepEqual(
		readdirSync(cdir).filter((n) => n.startsWith(".trash-panda-aside-")),
		[],
		"no aside entry left",
	);
});

test("stopped-run-restores-a-cache: an aside left by a stopped run is renamed back when in use, removed when not", async () => {
	const r = makeRepo();
	const cdir = base();
	const usedName = "ffffffff55555555";
	const unusedName = "99999999aaaaaaaa";
	for (const n of [usedName, unusedName]) fill(join(cdir, `.trash-panda-aside-${n}`, "node_modules"));
	symlinkSync(join(cdir, usedName, "node_modules"), join(r.repo, "node_modules"));

	const res = await sweepModuleCaches({ dirs: [cdir], repos: r.repos(), cwds: [], openPaths: [], apply: true, execImpl: fakeExec() });

	assert.equal(existsSync(join(cdir, usedName, "node_modules", "pkg", "index.js")), true, "linked cache renamed back");
	assert.equal(existsSync(join(cdir, `.trash-panda-aside-${usedName}`)), false, "its aside is gone");
	assert.equal(existsSync(join(cdir, unusedName)), false, "unused one is not restored");
	assert.equal(existsSync(join(cdir, `.trash-panda-aside-${unusedName}`)), false, "unused aside is removed");
	assert.equal(res.removed.length, 1);
	assert.ok(keptFor(res, join(cdir, usedName)) || keptFor(res, join(cdir, `.trash-panda-aside-${usedName}`)), "restored cache listed as kept");
});

// ─── uv ─────────────────────────────────────────────────────────────────────

test("uv-prune-never-forced: apply runs exactly `uv cache prune`, preview never prunes, no uv skips", async () => {
	const cacheDir = base();
	const exec = fakeExec({ cacheDir });
	const applied = await pruneUvCache({ uvBin: FAKE_UV, apply: true, execImpl: exec });
	assert.deepEqual(exec.uvCalls.filter((a) => a[1] === "prune"), [["cache", "prune"]]);
	assert.ok(exec.uvCalls.some((a) => a.length === 2 && a[0] === "cache" && a[1] === "dir"), "asked for the cache dir");
	assert.ok(!exec.uvCalls.some((a) => a.includes("--force")), "never forced");
	assert.equal(applied.removed[0]?.path, cacheDir);

	const previewExec = fakeExec({ cacheDir });
	const preview = await pruneUvCache({ uvBin: FAKE_UV, apply: false, execImpl: previewExec });
	assert.equal(previewExec.uvCalls.some((a) => a[1] === "prune"), false, "preview never prunes");
	assert.equal(preview.wouldPrune, true);
	assert.equal(preview.removed[0]?.path, cacheDir);

	const none = await pruneUvCache({ uvBin: null, apply: true, execImpl: fakeExec() });
	assert.equal(none.skipped, "uv not found");
	assert.equal(none.quietSkip, true);
	assert.deepEqual(none.removed, []);
});

test("uv-lock-holders-reported: a held cache lock skips the prune and names every holder", async () => {
	const cacheDir = base();
	const exec = fakeExec({
		cacheDir,
		locks: [
			{ pid: 11, command: "uvx" },
			{ pid: 12, command: "uvx" },
		],
	});
	const res = await pruneUvCache({ uvBin: FAKE_UV, apply: true, execImpl: exec });
	assert.equal(exec.uvCalls.some((a) => a[1] === "prune"), false, "no prune call");
	assert.match(res.skipped ?? "", /11/);
	assert.match(res.skipped ?? "", /12/);
	assert.match(res.skipped ?? "", /uv tool install/);
	assert.equal(res.holders?.length, 2);
	assert.deepEqual(res.removed, []);
});

// ─── stale worktree records ─────────────────────────────────────────────────

test("stale-worktree-records-pruned: preview lists a dead record, apply prunes it, a live one stays", async () => {
	const r = makeRepo();
	const live = r.addWt("live-wt");
	const gone = r.addWt("gone-wt");
	rmSync(gone, { recursive: true, force: true });
	const listed = () => sh(r.repo, "worktree", "list", "--porcelain");
	const record = join(r.repo, ".git", "worktrees", "gone-wt");

	const preview = await pruneWorktreeRecords({ repos: r.repos(), apply: false, execImpl: fakeExec() });
	assert.match(listed(), /gone-wt/, "preview leaves the record");
	assert.equal(wasRemoved(preview, record), true, "preview lists it");

	const applied = await pruneWorktreeRecords({ repos: r.repos(), apply: true, execImpl: fakeExec() });
	assert.doesNotMatch(listed(), /gone-wt/, "apply removes the record");
	assert.match(listed(), /live-wt/, "a live worktree's record stays");
	assert.equal(wasRemoved(applied, record), true);
	assert.equal(existsSync(live), true);
});

test("records-keep-hand-made-worktree: a moved worktree outside the session copies keeps the repository unpruned", async () => {
	const r = makeRepo();
	const gone = r.addWt("gone-wt");
	rmSync(gone, { recursive: true, force: true });
	const hand = join(r.root, "hand");
	sh(r.repo, "worktree", "add", "-q", "-b", "b-hand", hand, "trunk");
	writeFileSync(join(hand, "staged.txt"), "work\n");
	sh(hand, "add", "staged.txt");
	renameSync(hand, join(r.root, "hand-moved"));
	const listed = () => sh(r.repo, "worktree", "list", "--porcelain");

	const res = await pruneWorktreeRecords({ repos: r.repos(), apply: true, execImpl: fakeExec() });
	assert.match(listed(), /hand/, "the hand-made worktree's record stays");
	assert.match(listed(), /gone-wt/, "git prunes all at once, so the session copy's record waits too");
	assert.deepEqual(res.removed, []);
	assert.equal(res.kept[0]?.path, join(r.repo, ".git", "worktrees", "hand"));
	assert.equal(res.errors, 0);
	renameSync(join(r.root, "hand-moved"), hand);
	assert.match(sh(hand, "diff", "--cached", "--name-only"), /staged\.txt/, "moved back, its staged change is still there");
});

test("records-keep-unmounted-or-unreadable: a record whose disk is gone, or whose gitdir file is gone, keeps the repository unpruned", async () => {
	const r = makeRepo();
	const disk = join(r.root, "disk");
	mkdirSync(disk);
	sh(r.repo, "worktree", "add", "-q", "-b", "b-far", join(disk, "far"), "trunk");
	rmSync(disk, { recursive: true, force: true });
	const listed = () => sh(r.repo, "worktree", "list", "--porcelain");

	const unmounted = await pruneWorktreeRecords({ repos: r.repos(), apply: true, execImpl: fakeExec() });
	assert.match(listed(), /far/, "a record on a missing disk stays");
	assert.deepEqual(unmounted.removed, []);
	assert.equal(unmounted.kept[0]?.path, join(r.repo, ".git", "worktrees", "far"));

	rmSync(join(r.repo, ".git", "worktrees", "far", "gitdir"));
	const unreadable = await pruneWorktreeRecords({ repos: r.repos(), apply: true, execImpl: fakeExec() });
	assert.equal(existsSync(join(r.repo, ".git", "worktrees", "far")), true, "a record without a gitdir file stays");
	assert.deepEqual(unreadable.removed, []);
	assert.equal(unreadable.kept[0]?.path, join(r.repo, ".git", "worktrees", "far"));
});

// ─── Playwright ─────────────────────────────────────────────────────────────

test("playwright-keeps-needed-builds: only a build no installed playwright names is removed", async () => {
	const tmp = base();
	const root = join(tmp, "ms-playwright");
	for (const n of ["chromium-1100", "chromium-1200", "chromium_headless_shell-1200", "firefox-1000", "ffmpeg-1010"]) {
		mkdirSync(join(root, n), { recursive: true });
		writeFileSync(join(root, n, "f"), "x".repeat(1024));
	}
	const core = join(tmp, "core");
	mkdirSync(core);
	writeFileSync(
		join(core, "browsers.json"),
		JSON.stringify({
			browsers: [
				{ name: "chromium", revision: "1200" },
				{ name: "chromium-headless-shell", revision: "1200" },
				{ name: "firefox", revision: "1000" },
			],
		}),
	);
	mkdirSync(join(root, ".links"));
	writeFileSync(join(root, ".links", "x"), core);

	const res = await sweepPlaywright({ root, repos: [], openPaths: [], apply: true, execImpl: fakeExec() });

	assert.equal(existsSync(join(root, "chromium-1100")), false, "old chromium goes");
	for (const n of ["chromium-1200", "chromium_headless_shell-1200", "firefox-1000", "ffmpeg-1010"]) assert.equal(existsSync(join(root, n)), true, `${n} stays`);
	assert.equal(res.removed.length, 1);
	assert.equal(wasRemoved(res, join(root, "chromium-1100")), true);

	const bare = join(base(), "ms-playwright");
	mkdirSync(join(bare, "chromium-1100"), { recursive: true });
	const none = await sweepPlaywright({ root: bare, repos: [], openPaths: [], apply: true, execImpl: fakeExec() });
	assert.ok(none.skipped, "no browsers.json found skips the rule");
	assert.deepEqual(none.removed, []);
	assert.equal(existsSync(join(bare, "chromium-1100")), true, "nothing removed");
});

// ─── links and bad paths ────────────────────────────────────────────────────

test("a-link-is-never-followed: links and bad listed paths are refused and nothing behind them is touched", async () => {
	const outside = base();
	writeFileSync(join(outside, "precious"), "keep");

	const realDir = base();
	mkdirSync(join(realDir, "1-x"));
	const linkedDir = join(base(), "linked");
	symlinkSync(realDir, linkedDir);
	const dirRes = await sweepTestFolders({ dirs: [linkedDir], openPaths: [], apply: true, alive: () => false, execImpl: fakeExec() });
	assert.equal(keptFor(dirRes, linkedDir)?.reason, "a link");
	assert.equal(existsSync(join(realDir, "1-x")), true, "behind a linked testDirs entry nothing is read or removed");

	const dir = base();
	symlinkSync(outside, join(dir, "5-x"));
	const childRes = await sweepTestFolders({ dirs: [dir], openPaths: [], apply: true, alive: () => false, execImpl: fakeExec() });
	assert.equal(keptFor(childRes, join(dir, "5-x"))?.reason, "a link");
	assert.equal(readFileSync(join(outside, "precious"), "utf8"), "keep", "target's file survives");
	assert.equal(childRes.removed.length, 0);

	const r = makeRepo();
	const wt = r.addWt("linkmods");
	symlinkSync(outside, join(wt, "node_modules"));
	const rebuild = await sweepRebuildables({ repos: r.repos(), listedPaths: [wt], cwds: [], openPaths: [], lowSpace: true, apply: true, execImpl: fakeExec() });
	assert.equal(readFileSync(join(outside, "precious"), "utf8"), "keep");
	assert.equal(rebuild.removed.length, 0);
	assert.equal(keptFor(rebuild, join(wt, "node_modules"))?.reason, "a link");

	const missing = join(base(), "not-there");
	const caches = await sweepModuleCaches({ dirs: ["rel/dir", missing], repos: r.repos(), cwds: [], openPaths: [], apply: true, execImpl: fakeExec() });
	assert.equal(caches.kept.find((k) => k.path === "rel/dir")?.reason, "not an absolute path");
	assert.equal(caches.kept.find((k) => k.path === missing)?.reason, "missing");
	assert.equal(caches.removed.length, 0);
});

test("empty-lists-touch-nothing: empty testDirs and moduleCacheDirs remove and read nothing", async () => {
	const unlisted = base();
	mkdirSync(join(unlisted, "4243-x"));
	writeFileSync(join(unlisted, "4243-x", "f"), "x");

	// openPaths null would be "lsof failed" if anything were read.
	const tests = await sweepTestFolders({ dirs: [], openPaths: null, apply: true, alive: () => false, execImpl: fakeExec() });
	emptyResult(tests);
	const caches = await sweepModuleCaches({ dirs: [], repos: [], cwds: null, openPaths: null, apply: true, execImpl: fakeExec() });
	emptyResult(caches);
	assert.equal(existsSync(join(unlisted, "4243-x", "f")), true, "an unlisted temp dir is not looked at");
	assert.deepEqual(DEFAULTS.testDirs, []);
	assert.deepEqual(DEFAULTS.moduleCacheDirs, []);

	const root = base();
	const r = await runLeftoversCleanup({
		apply: false,
		volume: root,
		deps: {
			execImpl: fakeExec(),
			chromeRoots: [],
			vmRoots: [],
			registryPath: join(root, "no-registry.json"),
			home: root,
			scratchRoot: join(root, "no-scratch"),
			codeRoot: null,
			settings: DEFAULTS,
			uvBin: null,
			playwrightRoot: null,
			alive: () => false,
		},
	});
	assert.ok(r.tests.removed.length === 0 && r.tests.kept.length === 0 && r.caches.removed.length === 0 && r.caches.kept.length === 0, "default settings touch no test folder or cache");
	assert.equal(existsSync(join(unlisted, "4243-x", "f")), true, "the unlisted dead-pid folder survives a full run");
});

// ─── Claude VM images ───────────────────────────────────────────────────────

// The macOS part reads processes with ps, which Windows does not have; the app has no VM image there.
const PS = { skip: process.platform === "win32" && "the macOS part reads processes with /bin/ps" };

test("claude-vm-images: an image no process uses goes; an open one, a non-Claude folder and the rest of vm_bundles stay", PS, async () => {
	const support = base();
	const bundle = (app) => {
		const b = join(support, app, "vm_bundles", "claudevm.bundle");
		mkdirSync(b, { recursive: true });
		writeFileSync(join(b, "rootfs.img"), "x".repeat(8192));
		return b;
	};
	const unused = bundle("Claude");
	const open = bundle("Claude-3p");
	const other = bundle("NotClaude");
	mkdirSync(join(support, "Claude", "vm_bundles", "warm"));
	assert.deepEqual(vmBundleRoots(support).sort(), [join(support, "Claude", "vm_bundles"), join(support, "Claude-3p", "vm_bundles")].sort());
	assert.deepEqual(vmBundleRoots(join(support, "missing")), [], "an Application Support folder that cannot be read gives no roots");
	const root = base();
	const run = (execImpl, apply = true) =>
		runLeftoversCleanup({
			apply,
			only: "vm",
			volume: root,
			deps: { execImpl, chromeRoots: [], vmRoots: vmBundleRoots(support), registryPath: join(root, "none.json"), home: root, scratchRoot: join(root, "none"), settings: { preview: false }, uvBin: null, playwrightRoot: null, alive: () => false },
		});
	const r = await run(fakeExec({ open: [join(open, "rootfs.img")] }));
	assert.deepEqual(r.vm.removed.map((x) => x.path), [unused]);
	assert.ok(r.vm.removed[0].bytes >= 8192);
	assert.deepEqual(r.vm.kept, [{ path: open, reason: "a process has a file open inside" }]);
	assert.equal(existsSync(unused), false);
	assert.equal(existsSync(join(support, "Claude", "vm_bundles", "warm")), true);
	assert.equal(existsSync(open) && existsSync(other), true);
	assert.match(summaryLine(r), /removed .*1 Claude VM images \(0\.0 GB\)/);
	// Opened between the look and the delete: kept.
	const again = bundle("Claude");
	const late = await run(fakeExec({ open: (n) => (n === 1 ? [join(open, "rootfs.img")] : [join(again, "rootfs.img"), join(open, "rootfs.img")]) }));
	assert.equal(existsSync(again), true);
	assert.deepEqual(late.vm.kept.map((k) => k.reason).sort(), ["a process has a file open inside", "changed before the delete"]);
	// No lsof answer keeps every image.
	const blind = await run(async (cmd, args, opts) => (cmd === LSOF_BIN && !args.includes("cwd") ? Promise.reject(new Error("lsof failed")) : fakeExec()(cmd, args, opts)));
	assert.equal(existsSync(again), true);
	assert.deepEqual(blind.vm.removed, []);
});

// ─── why each item goes ─────────────────────────────────────────────────────

test("report-shows-reason-and-size: every rule says why its item goes, the same in preview and on a delete", async () => {
	const r = makeRepo();
	const owned = r.addWt("owned");
	const orphan = r.addWt("orphan");
	for (const wt of [owned, orphan]) fill(join(wt, "node_modules"));
	const tdir = base();
	mkdirSync(join(tdir, "4243-x"));
	const cdir = base();
	fill(join(cdir, "dddddddd33333333", "node_modules"));
	fill(join(cdir, ".trash-panda-aside-99999999aaaaaaaa", "node_modules"));
	const tmp = base();
	const root = join(tmp, "ms-playwright");
	mkdirSync(join(root, "chromium-1100"), { recursive: true });
	mkdirSync(join(root, ".links"));
	writeFileSync(join(root, ".links", "x"), tmp);
	writeFileSync(join(tmp, "browsers.json"), JSON.stringify({ browsers: [{ name: "chromium", revision: "1200" }] }));
	const uvDir = base();
	for (const apply of [false, true]) {
		const execImpl = fakeExec({ cacheDir: uvDir });
		const why = (res) => Object.fromEntries(res.removed.map((x) => [x.path, x.reason]));
		const rebuild = await sweepRebuildables({ repos: r.repos(), listedPaths: [owned], cwds: [], openPaths: [], lowSpace: true, apply, execImpl });
		assert.deepEqual(why(rebuild), {
			[join(owned, "node_modules")]: "can be rebuilt from its committed lockfile, and the app owns its worktree",
			[join(orphan, "node_modules")]: "can be rebuilt from its committed lockfile, and space is low",
		});
		// The macOS part sizes with du, which Windows does not have.
		assert.ok(rebuild.removed.every((x) => x.repo === r.repo && (x.bytes > 0 || process.platform === "win32")));
		assert.deepEqual(why(await sweepTestFolders({ dirs: [tdir], openPaths: [], apply, alive: () => false, execImpl })), {
			[join(tdir, "4243-x")]: "process 4243 is gone, and no process has a file open inside",
		});
		assert.deepEqual(why(await sweepModuleCaches({ dirs: [cdir], repos: r.repos(), cwds: [], openPaths: [], apply, execImpl })), {
			[join(cdir, "dddddddd33333333")]: "no repository links to it, no lockfile hash needs it, and nothing uses it",
			[join(cdir, ".trash-panda-aside-99999999aaaaaaaa")]: "no repository links to it, no lockfile hash needs it, and nothing uses it",
		});
		const uv = await pruneUvCache({ uvBin: FAKE_UV, apply, execImpl });
		assert.deepEqual(why(uv), { [uvDir]: "unused downloads are pruned, and no process holds the cache lock" });
		assert.equal(uv.removed[0].bytes === null, !apply, "only a prune measures the uv cache");
		assert.deepEqual(why(await sweepPlaywright({ root, repos: [], openPaths: [], apply, execImpl })), {
			[join(root, "chromium-1100")]: "no installed Playwright needs it, and no process has a file open inside",
		});
	}
	rmSync(orphan, { recursive: true, force: true });
	for (const apply of [false, true]) {
		const records = await pruneWorktreeRecords({ repos: r.repos(), apply, execImpl: fakeExec() });
		assert.equal(records.removed.length, 1);
		assert.match(records.removed[0].reason, /non-existent location/, "git's own reason");
		assert.equal(records.removed[0].bytes, null, "a record has no measured size");
	}
});

test("report-shows-reason-and-size: an item kept by the re-check carries only its keep reason", async () => {
	const r = makeRepo();
	const wt = r.addWt("w");
	fill(join(wt, "node_modules"));
	const res = await sweepRebuildables({ repos: r.repos(), listedPaths: [wt], cwds: [], openPaths: [], apply: true, execImpl: fakeExec({ open: [join(wt, "f")] }) });
	assert.deepEqual(res.removed, []);
	assert.deepEqual(res.kept, [{ path: join(wt, "node_modules"), reason: "changed before delete", repo: r.repo }]);
});

// ─── the whole run ──────────────────────────────────────────────────────────

test("preview-lists-every-kind-and-deletes-nothing: a preview run reports every kind and removes nothing", async () => {
	const root = base();
	const dir = join(root, "tests");
	const cdir = join(root, "caches");
	mkdirSync(join(dir, "4242-x"), { recursive: true });
	writeFileSync(join(dir, "4242-x", "f"), "x".repeat(4096));
	const cache = join(cdir, "abababab12345678");
	fill(join(cache, "node_modules"));
	const pw = join(root, "ms-playwright");
	mkdirSync(pw);
	const cacheDir = join(root, "uv-cache");
	mkdirSync(cacheDir);

	assert.deepEqual(
		CLEANUP_RULES.map((r) => r.key),
		["chrome", "repos", "codeFolder", "scratch", "rebuild", "tests", "caches", "uv", "playwright", "records", "devCaches", "temp", "vm"],
	);

	const result = await runLeftoversCleanup({
		apply: false,
		volume: root,
		deps: {
			execImpl: fakeExec({ cacheDir }),
			chromeRoots: [],
			vmRoots: [],
			registryPath: join(root, "no-registry.json"),
			home: root,
			scratchRoot: join(root, "no-scratch"),
			codeRoot: null,
			settings: { testDirs: [dir], moduleCacheDirs: [cdir], lowMarkPct: 20 },
			uvBin: FAKE_UV,
			playwrightRoot: pw,
			alive: () => false,
		},
	});

	assert.equal(existsSync(join(dir, "4242-x", "f")), true, "test folder still there");
	assert.equal(existsSync(join(cache, "node_modules", "pkg", "index.js")), true, "cache still there");
	const line = summaryLine(result);
	for (const word of ["test folders", "module caches", "rebuildable folders", "uv cache", "old Playwright builds", "stale worktree records", "listed"]) {
		assert.ok(line.includes(word), `summary names "${word}": ${line}`);
	}
	assert.match(line, /test folders \(\d+\.\d GB\)/);
	assert.equal(line.includes("\n"), false, "one line");
});

// ─── settings ───────────────────────────────────────────────────────────────

test("settings-read-with-defaults: missing, bad or mistyped settings fall back and are reported", () => {
	const dir = base();

	const missing = readSettings(join(dir, "none.json"));
	assert.deepEqual(missing.settings, DEFAULTS);
	assert.deepEqual(missing.problems, []);

	const bad = join(dir, "bad.json");
	writeFileSync(bad, "{ not json");
	const badRes = readSettings(bad);
	assert.deepEqual(badRes.settings, DEFAULTS);
	assert.equal(badRes.problems.length, 1);

	const wrongType = join(dir, "type.json");
	writeFileSync(wrongType, JSON.stringify({ testDirs: "x" }));
	const typeRes = readSettings(wrongType);
	assert.deepEqual(typeRes.settings.testDirs, []);
	assert.equal(typeRes.problems.length, 1);
	assert.match(typeRes.problems[0], /testDirs/);

	const odd = join(dir, "odd.json");
	writeFileSync(odd, JSON.stringify({ foo: { a: 1 }, lowMarkPct: 30, testDirs: ["/a"], moduleCacheDirs: ["/b"] }));
	const oddRes = readSettings(odd);
	assert.equal(oddRes.settings.foo, undefined, "the settings reader reads only the keys it knows");
	assert.equal(oddRes.settings.lowMarkPct, 30);
	assert.deepEqual(oddRes.settings.testDirs, ["/a"]);
	assert.deepEqual(oddRes.settings.moduleCacheDirs, ["/b"]);
	// An unknown key is refused by name, and the known keys are still read.
	assert.equal(oddRes.problems.length, 1);
	assert.match(oddRes.problems[0], /foo/);

	const range = join(dir, "range.json");
	writeFileSync(range, JSON.stringify({ lowMarkPct: 150 }));
	const rangeRes = readSettings(range);
	assert.equal(rangeRes.settings.lowMarkPct, DEFAULTS.lowMarkPct);
	assert.match(rangeRes.problems[0], /lowMarkPct/);
});

// ─── edge cases ─────────────────────────────────────────────────────────────

test("settings-not-an-object-falls-back: a JSON list is one problem and the defaults", () => {
	const file = join(base(), "list.json");
	writeFileSync(file, "[1]");
	const res = readSettings(file);
	assert.deepEqual(res.settings, DEFAULTS);
	assert.equal(res.problems.length, 1);
});

test("probes-read-real-state: findUv and isAlive answer from what they are given", () => {
	assert.equal(findUv({ existsSyncImpl: (p) => p === "/opt/homebrew/bin/uv" }), "/opt/homebrew/bin/uv");
	assert.equal(findUv({ existsSyncImpl: () => false }), null);
	assert.equal(isAlive(process.pid), true);
	assert.equal(isAlive(99_999_999), false);
});

test("lsof-unknown-skips-every-rule-that-needs-it: no listing, no delete", async () => {
	const dir = base();
	mkdirSync(join(dir, "4243-x"));
	const r = makeRepo();
	const wt = r.addWt("w");
	fill(join(wt, "node_modules"));
	const tests = await sweepTestFolders({ dirs: [dir], openPaths: null, apply: true, alive: () => false, execImpl: fakeExec() });
	assert.equal(tests.skipped, "lsof failed");
	const none = await sweepModuleCaches({ dirs: [dir], repos: [], cwds: [], openPaths: [], apply: true, execImpl: fakeExec() });
	assert.match(none.skipped, /no repositories visited/);
	const caches = await sweepModuleCaches({ dirs: [dir], repos: r.repos(), cwds: null, openPaths: [], apply: true, execImpl: fakeExec() });
	assert.equal(caches.skipped, "lsof failed");
	const rebuild = await sweepRebuildables({ repos: r.repos(), listedPaths: [wt], cwds: null, openPaths: [], lowSpace: true, apply: true, execImpl: fakeExec() });
	assert.equal(rebuild.skipped, "lsof failed");
	assert.equal(existsSync(join(dir, "4243-x")), true);
	assert.equal(existsSync(join(wt, "node_modules", "pkg", "index.js")), true);
});

test("rebuild-keeps-on-a-failed-git-probe: a failing status or ls-files keeps the folder; preview deletes nothing", async () => {
	const r = makeRepo();
	const wt = r.addWt("w");
	const gone = r.addWt("gone");
	fill(join(wt, "node_modules"));
	rmSync(gone, { recursive: true, force: true });
	const failing = (needle) => async (cmd, args, opts) => {
		if (cmd === "git" && needle(args)) throw new Error("git failed");
		return fakeExec()(cmd, args, opts);
	};
	const cases = [
		[(a) => a.includes("status") && a.includes("--untracked-files=all"), "unfinished: local changes"],
		[(a) => a.includes("ls-files") && a.at(-1) === "node_modules", "git tracks files in it"],
	];
	for (const [needle, reason] of cases) {
		const res = await sweepRebuildables({ repos: r.repos(), listedPaths: [wt, gone], cwds: [], openPaths: [], lowSpace: false, apply: true, execImpl: failing(needle) });
		assert.equal(keptFor(res, wt)?.reason, reason);
		assert.equal(res.removed.length, 0);
		assert.equal(existsSync(join(wt, "node_modules", "pkg", "index.js")), true);
	}
	const preview = await sweepRebuildables({ repos: r.repos(), listedPaths: [wt, gone], cwds: [], openPaths: [], lowSpace: false, apply: false, execImpl: fakeExec() });
	assert.equal(wasRemoved(preview, join(wt, "node_modules")), true, "preview lists it");
	assert.equal(existsSync(join(wt, "node_modules", "pkg", "index.js")), true, "preview deletes nothing");
});

test("rebuild-keeps-a-committed-folder: a node_modules git tracks and has pushed is not ignored, so it stays", async () => {
	const r = makeRepo();
	const wt = r.addWt("w");
	fill(join(wt, "node_modules"));
	sh(wt, "add", "-f", "node_modules");
	sh(wt, "commit", "-q", "-m", "track it");
	sh(wt, "push", "-q", "origin", "HEAD");
	const res = await sweepRebuildables({ repos: r.repos(), listedPaths: [wt], cwds: [], openPaths: [], lowSpace: true, apply: true, execImpl: fakeExec() });
	assert.equal(keptFor(res, wt)?.reason, "not ignored by git");
	assert.equal(existsSync(join(wt, "node_modules", "pkg", "index.js")), true);
});

test("rebuild-needs-no-remote: a commit the branch holds is safe in the repository, so no remote is asked", async () => {
	const r = makeRepo();
	const wt = r.addWt("w");
	fill(join(wt, "node_modules"));
	writeFileSync(join(wt, "note.txt"), "work\n");
	sh(wt, "add", "note.txt");
	sh(wt, "commit", "-q", "-m", "local only");
	const asked = [];
	const inner = fakeExec();
	const execImpl = (cmd, args, opts) => (asked.push(args.join(" ")), inner(cmd, args, opts));
	await sweepRebuildables({ repos: r.repos(), listedPaths: [wt], cwds: [], openPaths: [], lowSpace: true, apply: true, execImpl });
	assert.equal(existsSync(join(wt, "node_modules")), false);
	assert.deepEqual(asked.filter((a) => a.includes("ls-remote")), []);
});

test("recheck-before-delete-keeps-a-changed-folder: a file opened after the first read keeps it; a swapped-in link is refused", async () => {
	const dir = base();
	mkdirSync(join(dir, "7001-x"));
	writeFileSync(join(dir, "7001-x", "f"), "x");
	const opened = await sweepTestFolders({ dirs: [dir], openPaths: [], apply: true, alive: () => false, execImpl: fakeExec({ open: () => [join(dir, "7001-x", "f")] }) });
	assert.equal(keptFor(opened, join(dir, "7001-x"))?.reason, "changed before delete");
	assert.equal(existsSync(join(dir, "7001-x", "f")), true);

	const dir2 = base();
	const outside = base();
	writeFileSync(join(outside, "precious"), "keep");
	mkdirSync(join(dir2, "7002-y"));
	writeFileSync(join(dir2, "7002-y", "f"), "x");
	const swap = () => {
		rmSync(join(dir2, "7002-y"), { recursive: true });
		symlinkSync(outside, join(dir2, "7002-y"));
		return [];
	};
	const swapped = await sweepTestFolders({ dirs: [dir2], openPaths: [], apply: true, alive: () => false, execImpl: fakeExec({ open: swap }) });
	assert.match(keptFor(swapped, join(dir2, "7002-y"))?.reason, /not a plain directory/);
	assert.equal(swapped.errors, 1);
	assert.equal(readFileSync(join(outside, "precious"), "utf8"), "keep");
});

test("cache-dir-odd-entries: links, a taken name and a folder with no node_modules are handled and preview moves nothing", async () => {
	const r = makeRepo();
	const cdir = base();
	const outside = base();
	writeFileSync(join(outside, "precious"), "keep");
	symlinkSync(outside, join(cdir, ".trash-panda-aside-aaaaaaaa"));
	symlinkSync(outside, join(cdir, "cccccccc"));
	fill(join(cdir, "bbbbbbbb", "node_modules"));
	fill(join(cdir, ".trash-panda-aside-bbbbbbbb", "node_modules"));
	symlinkSync(join(cdir, "bbbbbbbb", "node_modules"), join(r.repo, "node_modules"));
	mkdirSync(join(cdir, "dddddddd"));
	fill(join(cdir, ".trash-panda-aside-ffffffff", "node_modules"));
	symlinkSync(join(cdir, "ffffffff", "node_modules"), join(r.addWt("w"), "node_modules"));
	const unused = join(cdir, "12345678abcdef00");
	fill(join(unused, "node_modules"));

	const res = await sweepModuleCaches({ dirs: [cdir], repos: r.repos(), cwds: [], openPaths: [], apply: false, execImpl: fakeExec() });

	assert.equal(keptFor(res, join(cdir, ".trash-panda-aside-aaaaaaaa"))?.reason, "a link");
	assert.equal(keptFor(res, join(cdir, "cccccccc"))?.reason, "a link");
	assert.match(res.kept.find((k) => k.path === join(cdir, ".trash-panda-aside-bbbbbbbb"))?.reason, /name is taken/);
	assert.match(res.kept.find((k) => k.path === join(cdir, "ffffffff"))?.reason, /would be put back/);
	assert.equal(wasRemoved(res, unused), true, "preview lists the unused cache");
	assert.equal(res.removed.length, 1);
	assert.equal(existsSync(join(unused, "node_modules", "pkg", "index.js")), true, "preview deletes nothing");
	assert.equal(existsSync(join(cdir, ".trash-panda-aside-ffffffff")), true, "preview renames nothing");
	assert.equal(readFileSync(join(outside, "precious"), "utf8"), "keep");
});

test("cache-swapped-after-aside-is-refused: a link put where the aside folder was is never followed", async () => {
	const r = makeRepo();
	const cdir = base();
	const outside = base();
	writeFileSync(join(outside, "precious"), "keep");
	const unused = join(cdir, "99999999");
	fill(join(unused, "node_modules"));
	const aside = join(cdir, ".trash-panda-aside-99999999");
	const swap = () => {
		rmSync(aside, { recursive: true });
		symlinkSync(outside, aside);
		return [];
	};
	const res = await sweepModuleCaches({ dirs: [cdir], repos: r.repos(), cwds: [], openPaths: [], apply: true, execImpl: fakeExec({ open: swap }) });
	assert.match(keptFor(res, unused)?.reason, /not a plain directory/);
	assert.equal(res.errors, 1);
	assert.equal(res.removed.length, 0);
	assert.equal(readFileSync(join(outside, "precious"), "utf8"), "keep");
});

test("uv-entries-while-locked: a held lock under the low mark removes an unused entry and keeps one in use", async () => {
	const cacheDir = base();
	const archive = join(cacheDir, "archive-v0");
	const at = (n) => join(archive, n);
	const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
	for (const n of ["unused", "open", "linked", "fresh"]) {
		mkdirSync(join(at(n), "lib"), { recursive: true });
		writeFileSync(join(at(n), "lib", "f"), "x");
		if (n !== "fresh") utimesSync(at(n), old, old);
	}
	mkdirSync(join(cacheDir, "environments-v2"));
	const envLink = join(cacheDir, "environments-v2", "h");
	symlinkSync(at("linked"), envLink);
	symlinkSync(at("gone"), join(cacheDir, "environments-v2", "dangling"));
	const look = { cwds: [], openPaths: [join(at("open"), "lib", "f")], procs: [{ args: `${envLink}/bin/python server` }], lowSpace: true };
	const exec = fakeExec({ cacheDir, locks: [{ pid: 11, command: "uv" }] });
	const res = await pruneUvCache({ uvBin: FAKE_UV, apply: true, execImpl: exec, look, probe: async () => look });
	assert.deepEqual(exec.uvCalls.filter((a) => a[1] === "prune"), [], "never a prune while the lock is held");
	assert.deepEqual(res.removed.map((r) => r.path), [at("unused")]);
	assert.equal(existsSync(at("unused")), false);
	const why = Object.fromEntries(res.kept.map((k) => [k.path, k.reason]));
	assert.deepEqual(why, { [at("open")]: "a process has a file open inside", [at("linked")]: "a live process names an environment linked to it", [at("fresh")]: "changed in the last day" });
	assert.ok(["open", "linked", "fresh"].every((n) => existsSync(join(at(n), "lib", "f"))));
	const none = { removed: [], kept: [], bytes: 0 };
	const run = Object.fromEntries(["chrome", "repos", "codeFolder", "scratch", "rebuild", "tests", "caches", "playwright", "records", "vm", "devCaches", "temp"].map((k) => [k, none]));
	assert.match(summaryLine({ ...run, apply: true, at: "now", duBytes: 0, uv: res }), /uv cache 1 unused entries removed \(0\.0 GB\) while the lock is held/);

	const roomy = await pruneUvCache({ uvBin: FAKE_UV, apply: true, execImpl: exec, look: { ...look, openPaths: [], procs: [], lowSpace: false }, probe: async () => look });
	assert.match(roomy.skipped ?? "", /cache lock held by 11 uv/);
	assert.ok(existsSync(at("open")), "space not low keeps every entry");
	const bare = await pruneUvCache({ uvBin: FAKE_UV, apply: true, execImpl: fakeExec({ cacheDir: base(), locks: [{ pid: 11, command: "uv" }] }), look, probe: async () => look });
	assert.equal(bare.skipped, "uv cache could not be read");
});

test("uv-bare-path: a run started from a folder uv refuses, with PATH=/usr/bin:/bin and uv only in ~/.local/bin, finds the cache", { skip: process.platform === "win32" }, () => {
	const home = base();
	const cacheDir = join(home, ".cache", "uv");
	mkdirSync(cacheDir, { recursive: true });
	mkdirSync(join(home, ".local", "bin"), { recursive: true });
	// Like uv: a pyproject.toml it refuses in the current folder fails every command.
	const uv = join(home, ".local", "bin", "uv");
	writeFileSync(uv, `#!/bin/sh\n[ -f pyproject.toml ] && { echo "error: Required uv version" >&2; exit 2; }\n[ "$1 $2" = "cache dir" ] && echo "${cacheDir}"\nexit 0\n`, { mode: 0o755 });
	// The session's folder, where a hook starts the run.
	const session = join(home, "project");
	mkdirSync(session);
	writeFileSync(join(session, "pyproject.toml"), '[tool.uv]\nrequired-version = ">=99"\n');
	const src = fileURLToPath(new URL("../src/", import.meta.url));
	const code = `const { findUv, pruneUvCache } = await import(${JSON.stringify(`${src}rebuildables.mjs`)});
const { explainRun } = await import(${JSON.stringify(`${src}run-log.mjs`)});
const { CLEANUP_RULES } = await import(${JSON.stringify(`${src}claude-leftovers.mjs`)});
const uvBin = findUv();
const uv = await pruneUvCache({ uvBin, fileHolders: async () => [] });
const rule = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null };
const result = { ...Object.fromEntries(CLEANUP_RULES.map(({ key }) => [key, rule])), uv };
console.log(JSON.stringify({ uvBin, skipped: uv.skipped, wouldPrune: uv.wouldPrune ?? false, checksFailed: explainRun(result).checksFailed }));`;
	const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: session, env: { PATH: "/usr/bin:/bin", HOME: home }, encoding: "utf8" });
	assert.equal(r.status, 0, r.stderr);
	const out = JSON.parse(r.stdout);
	assert.equal(out.uvBin, uv);
	assert.equal(out.skipped, null);
	assert.equal(out.wouldPrune, true);
	assert.deepEqual(out.checksFailed, {});
});

test("uv-failures-are-kept: a failing cache dir skips, a failing prune is kept and counted", async () => {
	const cacheDir = base();
	const uvExec = (failing) => async (cmd, args) => {
		if (cmd === LSOF_BIN) throw Object.assign(new Error("lsof exit 1"), { stdout: "" });
		if (args[1] === failing) throw new Error("uv failed");
		return { stdout: `${cacheDir}\n` };
	};
	const noDir = await pruneUvCache({ uvBin: FAKE_UV, apply: true, execImpl: uvExec("dir") });
	assert.equal(noDir.skipped, "uv cache dir failed");
	const noPrune = await pruneUvCache({ uvBin: FAKE_UV, apply: true, execImpl: uvExec("prune") });
	assert.equal(noPrune.kept[0]?.reason, "uv cache prune failed");
	assert.equal(noPrune.errors, 1);
	assert.deepEqual(noPrune.removed, []);
});

test("playwright-unreadable-or-unknown: a broken browsers.json or no lsof skips and removes nothing", async () => {
	const tmp = base();
	const root = join(tmp, "ms-playwright");
	mkdirSync(join(root, "chromium-1100"), { recursive: true });
	mkdirSync(join(root, ".links"));
	const core = join(tmp, "core");
	mkdirSync(core);
	writeFileSync(join(root, ".links", "x"), core);
	writeFileSync(join(core, "browsers.json"), "{ not json");
	const broken = await sweepPlaywright({ root, repos: [], openPaths: [], apply: true, execImpl: fakeExec() });
	assert.equal(broken.skipped, "an installed playwright could not be read");

	writeFileSync(join(core, "browsers.json"), JSON.stringify({ browsers: [{ name: "chromium", revision: "1200" }] }));
	const unknown = await sweepPlaywright({ root, repos: [], openPaths: null, apply: true, execImpl: fakeExec() });
	assert.equal(unknown.skipped, "lsof failed");
	const open = await sweepPlaywright({ root, repos: [], openPaths: [join(root, "chromium-1100", "f")], apply: true, execImpl: fakeExec() });
	assert.equal(keptFor(open, join(root, "chromium-1100"))?.reason, "in use");
	assert.equal(existsSync(join(root, "chromium-1100")), true);
});

test("records-prune-failure-is-kept: a repository git cannot read is kept and counted", async () => {
	const missing = join(base(), "not-a-repo");
	const res = await pruneWorktreeRecords({ repos: [{ realRepo: missing, records: [] }], apply: true, execImpl: fakeExec() });
	assert.equal(res.kept[0]?.reason, "git worktree prune failed");
	assert.equal(res.errors, 1);
	assert.deepEqual(res.removed, []);
});
