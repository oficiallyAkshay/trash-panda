/**
 * test/rules-proof.test.mjs — every cleanup rule decides by proof, never by
 * age, and every keep reason has a named test.
 *
 * Real files and real git (a bare repository stands in for the live remote);
 * only lsof, ps and gh are faked, through the injected exec. Every fixture is
 * made just now, so a rule that still waited on age would keep everything.
 * Each keep test also checks that a twin copy without that reason goes, so
 * the reason named is what keeps the item.
 */

import "./_lib/hermetic-env.mjs";
import { git } from "./_lib/git.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { runOnce } from "../scripts/claude-leftovers-cleanup.mjs";
import { claudeScratchName, commitsMissingFromLiveRemote, runLeftoversCleanup, stillGoes, summaryLine } from "../src/claude-leftovers.mjs";
import { DEFAULTS, readSettings } from "../src/settings.mjs";
import { LSOF_BIN } from "../src/worktree-liveness.mjs";

const execFileP = promisify(execFile);
const FAKE_GH = "/fake/bin/gh";
const PS_BIN = "/bin/ps";
const LIVE = { preview: false, lowMarkPct: 20, repoRoots: [] };
const GB = 1024 ** 3;
const roomy = () => ({ bavail: 90, blocks: 100, bsize: GB });
const tight = () => ({ bavail: 5, blocks: 100, bsize: GB });
const OLD_CHROME = { etime: "10-00:00:00", args: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" };

const base = (prefix = "rules-proof-") => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const branchExists = (repo, branch) => {
	try {
		git(repo, "rev-parse", "--verify", "-q", `refs/heads/${branch}`);
		return true;
	} catch {
		return false;
	}
};

/**
 * lsof answers from `cwds` / `openFiles`, ps from `procs`, gh from `merged` /
 * `open` (by branch; "fail" throws). Each may be a function of its call number,
 * so an answer can change between the first look and the recheck. Every other
 * command runs for real and is logged.
 */
function fakeExec({ cwds = [], openFiles = [], procs = [], merged = {}, open = {}, log = [] } = {}) {
	const calls = {};
	const next = (key) => {
		calls[key] = (calls[key] ?? -1) + 1;
		return calls[key];
	};
	const pick = (v, key) => (typeof v === "function" ? v(next(key)) : v);
	return async (cmd, args, opts) => {
		log.push([cmd, ...args]);
		if (cmd === LSOF_BIN) {
			const list = args.includes("cwd") ? pick(cwds, "cwd") : pick(openFiles, "open");
			if (list === null) throw new Error("lsof failed");
			return { stdout: list.map((p, i) => `p${100 + i}\nn${p}`).join("\n") };
		}
		if (cmd === PS_BIN) {
			const list = pick(procs, "ps");
			if (list === null) throw new Error("ps failed");
			return { stdout: list.map((p) => `${p.etime} ${p.args}`).join("\n") };
		}
		if (cmd === FAKE_GH) {
			const branch = args[args.indexOf("--head") + 1];
			const isOpen = args[args.indexOf("--state") + 1] === "open";
			const rows = isOpen ? (pick(open[branch], `open:${branch}`) ?? []) : pick(merged[branch], `merged:${branch}`);
			if (rows === "fail" || rows === undefined) throw new Error("gh: not logged in");
			return { stdout: JSON.stringify(rows) };
		}
		return execFileP(cmd, args, opts);
	};
}

// ─── fixtures ───────────────────────────────────────────────────────────────

/** One repository with a live remote, its worktree folder, an app registry, session records and a history folder. */
function scene(prefix) {
	const root = base(prefix);
	const repo = join(root, "repo");
	const remote = join(root, "remote.git");
	execFileSync("git", ["init", "-q", "--bare", "-b", "trunk", remote]);
	mkdirSync(repo);
	git(repo, "init", "-q", "-b", "trunk");
	writeFileSync(join(repo, ".gitignore"), "node_modules/\n*.log\n");
	writeFileSync(join(repo, "a.txt"), "a\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "init");
	git(repo, "remote", "add", "origin", remote);
	git(repo, "push", "-q", "origin", "trunk");
	const wtRoot = join(repo, ".claude", "worktrees");
	mkdirSync(wtRoot, { recursive: true });
	const fx = { root, repo, remote, wtRoot, merged: {}, open: {}, sessions: join(root, "sessions"), history: join(root, "history"), registry: join(root, "git-worktrees.json"), listed: {}, sessionCount: 0 };
	mkdirSync(fx.sessions);
	mkdirSync(fx.history);
	fx.wt = (name, { branch = `claude/${name}`, push = true, merged = true, detached = false } = {}) => {
		const path = join(wtRoot, name);
		if (detached) git(repo, "worktree", "add", "-q", "--detach", path, "trunk");
		else git(repo, "worktree", "add", "-q", "-b", branch, path, "trunk");
		writeFileSync(join(path, `${name}.wt.txt`), `${name}\n`);
		git(path, "add", ".");
		git(path, "commit", "-q", "-m", name);
		const head = git(path, "rev-parse", "HEAD");
		if (push && !detached) git(path, "push", "-q", "origin", branch);
		if (!detached) fx.merged[branch] = merged ? [{ number: 100 + Object.keys(fx.merged).length, mergedAt: "2026-10-01T00:00:00Z", headRefOid: head }] : [];
		return { path, branch, head };
	};
	fx.session = (cwd, isArchived) => {
		const dir = join(fx.sessions, "account", "org");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `local_${fx.sessionCount++}.json`), JSON.stringify({ cwd, isArchived }));
	};
	fx.list = (name, path) => {
		fx.listed[name] = { name, path, leasedBy: "local_1", baseRepo: repo };
	};
	fx.writeRegistry = () => {
		// An entry for a copy that is gone, so the repository is always named.
		const worktrees = { pool: { name: "pool", path: join(wtRoot, "pool-gone"), leasedBy: null, baseRepo: repo }, ...fx.listed };
		writeFileSync(fx.registry, JSON.stringify({ schemaVersion: 2, worktrees }));
	};
	return fx;
}

function chromeCopies(fx, names) {
	const x = join(fx.root, "X");
	const chromeRoot = join(x, "com.google.Chrome.code_sign_clone");
	mkdirSync(chromeRoot, { recursive: true });
	fx.chromeRoots = [chromeRoot];
	fx.rootRe = new RegExp(`^${escapeRe(x)}[\\\\/](com\\.google\\.Chrome|org\\.chromium\\.Chromium)\\.code_sign_clone$`);
	const out = {};
	for (const n of names) {
		out[n] = join(chromeRoot, `code_sign_clone.${n}`);
		mkdirSync(join(out[n], "Google Chrome.app"), { recursive: true });
		writeFileSync(join(out[n], "Google Chrome.app", "binary"), "x");
	}
	return out;
}

function scratchDirs(fx, names) {
	fx.scratch = join(fx.root, "scratch");
	mkdirSync(fx.scratch, { recursive: true });
	const out = {};
	for (const n of names) {
		const gonePath = join(fx.wtRoot, n);
		out[n] = { gonePath, dir: join(fx.scratch, claudeScratchName(gonePath)) };
		mkdirSync(join(out[n].dir, "tasks"), { recursive: true });
		writeFileSync(join(out[n].dir, "tasks", "out.txt"), "x");
	}
	return out;
}

function run(fx, exec, { settings = LIVE, statfsImpl = roomy, gh = FAKE_GH, apply = true, deps = {} } = {}) {
	return runLeftoversCleanup({
		apply,
		volume: fx.root,
		deps: {
			execImpl: exec,
			chromeRoots: fx.chromeRoots ?? [],
			vmRoots: [],
			chromeRootRe: fx.rootRe,
			registryPath: fx.registry,
			gh,
			home: fx.root,
			scratchRoot: fx.scratch ?? join(fx.root, "no-scratch"),
			settings,
			sessionsDir: fx.sessions,
			historyDir: fx.history,
			statfsImpl,
			uvBin: null,
			playwrightRoot: null,
			...deps,
		},
	});
}

const keptReason = (rule, path) => rule.kept.find((k) => k.path === path)?.reason ?? "(not kept)";
const gone = (p) => !existsSync(p);

// ─── no-age-limit-in-any-rule ───────────────────────────────────────────────

test("no-age-limit-in-any-rule: no rule names an age limit, and copies made just now go once proven", async () => {
	const src = readFileSync(new URL("../src/claude-leftovers.mjs", import.meta.url), "utf8");
	assert.doesNotMatch(src, /MIN_AGE_MS|younger than|newestMtimeMs/);
	const fx = scene();
	const done = fx.wt("done");
	fx.writeRegistry();
	const chrome = chromeCopies(fx, ["NEW"]);
	const scratch = scratchDirs(fx, ["gone-a"]);
	const r = await run(fx, fakeExec({ merged: fx.merged, open: fx.open }));
	assert.ok(gone(chrome.NEW), keptReason(r.chrome, chrome.NEW));
	assert.ok(gone(done.path), keptReason(r.repos, done.path));
	assert.ok(gone(scratch["gone-a"].dir), keptReason(r.scratch, scratch["gone-a"].dir));
});

// ─── step 2: Chrome copies ──────────────────────────────────────────────────

test("chrome-keep-reasons: a copy with a file open inside stays, its twin goes", async () => {
	const fx = scene();
	fx.writeRegistry();
	const c = chromeCopies(fx, ["OPEN", "TWIN"]);
	const r = await run(fx, fakeExec({ openFiles: [join(c.OPEN, "Google Chrome.app", "binary")] }));
	assert.ok(existsSync(c.OPEN));
	assert.match(keptReason(r.chrome, c.OPEN), /file open/);
	assert.ok(gone(c.TWIN), keptReason(r.chrome, c.TWIN));
});

test("chrome-keep-reasons: a running Chrome that started before the copy was made keeps it", async () => {
	const fx = scene();
	fx.writeRegistry();
	const c = chromeCopies(fx, ["OLDER"]);
	const r = await run(fx, fakeExec({ procs: [OLD_CHROME] }));
	assert.ok(existsSync(c.OLDER));
	assert.match(keptReason(r.chrome, c.OLDER), /Chrome started before/);
	const fx2 = scene();
	fx2.writeRegistry();
	const c2 = chromeCopies(fx2, ["OTHER"]);
	await run(fx2, fakeExec({ procs: [{ etime: "10-00:00:00", args: "/usr/bin/vim" }] }));
	assert.ok(gone(c2.OTHER), "an old process that is not Chrome kept the copy");
});

test("chrome-keep-reasons: a process list that cannot be read keeps every copy", async () => {
	const fx = scene();
	fx.writeRegistry();
	const c = chromeCopies(fx, ["A"]);
	const r = await run(fx, fakeExec({ procs: null }));
	assert.ok(existsSync(c.A));
	assert.match(String(r.chrome.skipped), /ps failed/);
});

// ─── step 3: worktree keep reasons ──────────────────────────────────────────

const worktreeKeeps = (async () => {
	const fx = scene();
	const k = {};
	for (const n of ["registry", "live-session", "app-session", "locked", "cwd", "open-file", "changed", "untracked", "ignored", "nested-repo", "link-out", "dangling-link", "unreadable", "open-pr", "twin"]) k[n] = fx.wt(n);
	k.detached = fx.wt("detached", { detached: true });
	k["default-branch"] = fx.wt("default-branch", { branch: "main" });
	fx.list("registry", k.registry.path);
	fx.writeRegistry();
	fx.session(k["app-session"].path, false);
	git(fx.repo, "worktree", "lock", k.locked.path);
	writeFileSync(join(k.changed.path, "a.txt"), "changed\n");
	writeFileSync(join(k.untracked.path, "new.txt"), "new\n");
	writeFileSync(join(k.ignored.path, "notes.log"), "keep me\n");
	// Inside an ignored cache folder, where the status scan does not look.
	mkdirSync(join(k["nested-repo"].path, "node_modules", "dep"), { recursive: true });
	git(join(k["nested-repo"].path, "node_modules", "dep"), "init", "-q");
	mkdirSync(join(k["link-out"].path, "node_modules"), { recursive: true });
	symlinkSync(fx.root, join(k["link-out"].path, "node_modules", "outside"));
	mkdirSync(join(k["dangling-link"].path, "node_modules"), { recursive: true });
	symlinkSync(join(fx.root, "nothing-here"), join(k["dangling-link"].path, "node_modules", "broken"));
	mkdirSync(join(k.unreadable.path, "node_modules", "locked-away"), { recursive: true });
	chmodSync(join(k.unreadable.path, "node_modules", "locked-away"), 0o000);
	fx.open[k["open-pr"].branch] = [{ number: 7 }];
	const exec = fakeExec({
		cwds: [k.cwd.path],
		openFiles: [join(k["open-file"].path, "open-file.txt")],
		procs: [{ etime: "01:00", args: `claude --add-dir ${k["live-session"].path}` }],
		merged: fx.merged,
		open: fx.open,
	});
	return { fx, k, r: await run(fx, exec) };
})();

for (const [name, why] of [
	["registry", /registry/],
	["live-session", /live process names it/],
	["app-session", /unarchived app session/],
	["locked", /locked/],
	["cwd", /process is inside/],
	["open-file", /file open/],
	["detached", /detached/],
	["default-branch", /default branch/],
	["changed", /uncommitted/],
	["untracked", /untracked/],
	["ignored", /ignored files/],
	["nested-repo", /nested repository/],
	["link-out", /link out/],
	["dangling-link", /link out/],
	["unreadable", /unreadable/],
	["open-pr", /open pull request/],
]) {
	// Windows keeps no POSIX mode bits, so a folder cannot be shut to its owner there.
	const opts = { skip: name === "unreadable" && process.platform === "win32" && "Windows keeps no POSIX mode bits" };
	test(`worktree-keep-reasons: ${name} keeps the worktree, its twin goes`, opts, async () => {
		const { k, r } = await worktreeKeeps;
		assert.ok(existsSync(join(k[name].path, ".git")), `${name} removed`);
		assert.match(keptReason(r.repos, k[name].path), why);
		assert.ok(gone(k.twin.path), keptReason(r.repos, k.twin.path));
	});
}

test("worktree-keep-reasons: unreadable app session records keep every worktree", async () => {
	const fx = scene();
	const a = fx.wt("a");
	fx.writeRegistry();
	const r = await run(fx, fakeExec({ merged: fx.merged }), { deps: { sessionsDir: join(fx.root, "missing") } });
	assert.ok(existsSync(a.path));
	assert.match(keptReason(r.repos, a.path), /session records/);
});

// ─── step 4: the three ways a worktree goes ─────────────────────────────────

test("worktree-low-space-only-without-merged-pr", async () => {
	const build = () => {
		const fx = scene();
		const w = { pushed: fx.wt("pushed", { merged: false }), unpushed: fx.wt("unpushed", { merged: false, push: false }), twoPrs: fx.wt("two-prs") };
		fx.merged[w.twoPrs.branch].push({ ...fx.merged[w.twoPrs.branch][0], number: 9 });
		fx.writeRegistry();
		return { fx, w };
	};
	const roomyRun = build();
	const r1 = await run(roomyRun.fx, fakeExec({ merged: roomyRun.fx.merged }), { statfsImpl: roomy });
	assert.ok(existsSync(roomyRun.w.pushed.path), "a pushed copy with no pull request went while space was fine");
	assert.match(keptReason(r1.repos, roomyRun.w.pushed.path), /space is not low/);
	const tightRun = build();
	const r2 = await run(tightRun.fx, fakeExec({ merged: tightRun.fx.merged }), { statfsImpl: tight });
	assert.ok(gone(tightRun.w.pushed.path), keptReason(r2.repos, tightRun.w.pushed.path));
	assert.ok(existsSync(tightRun.w.unpushed.path), "an unpushed copy went on low space");
	assert.ok(existsSync(tightRun.w.twoPrs.path), "a copy with merged pull requests went by the low-space rule");
	const unknownRun = build();
	const r3 = await run(unknownRun.fx, fakeExec({ merged: unknownRun.fx.merged }), {
		statfsImpl: () => {
			throw new Error("statfs failed");
		},
	});
	assert.ok(existsSync(unknownRun.w.pushed.path), "a pushed copy went while free space could not be read");
	assert.match(keptReason(r3.repos, unknownRun.w.pushed.path), /space is not low/);
});

test("worktree-low-space-merged-goes: under the low mark a merged copy goes though the registry names it, it is detached or has untracked files", async () => {
	const build = () => {
		const fx = scene();
		git(fx.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
		// A copy with no commit of its own: its HEAD is the default branch's tip.
		const atTrunk = (name, { detached = false } = {}) => {
			const path = join(fx.wtRoot, name);
			git(fx.repo, "worktree", "add", "-q", ...(detached ? ["--detach"] : ["-b", `claude/${name}`]), path, "trunk");
			fx.merged[`claude/${name}`] = [];
			return { path, branch: `claude/${name}` };
		};
		const w = {};
		for (const n of ["reg-merged", "changed", "cwd", "nested", "app-session"]) w[n] = fx.wt(n);
		w["in-main"] = atTrunk("in-main");
		w["detached-in-main"] = atTrunk("detached-in-main", { detached: true });
		w["detached-ahead"] = fx.wt("detached-ahead", { detached: true });
		w["unmerged-untracked"] = fx.wt("unmerged-untracked", { merged: false });
		for (const n of ["reg-merged", "detached-in-main", "unmerged-untracked", "app-session", "nested"]) writeFileSync(join(w[n].path, "scratch.txt"), "untracked\n");
		writeFileSync(join(w.changed.path, "a.txt"), "changed\n");
		mkdirSync(join(w.nested.path, "inner"));
		git(join(w.nested.path, "inner"), "init", "-q");
		fx.list("reg-merged", w["reg-merged"].path);
		fx.list("in-main", w["in-main"].path);
		fx.writeRegistry();
		fx.session(w["app-session"].path, false);
		return { fx, w };
	};
	const tightRun = build();
	const log = [];
	const r = await run(tightRun.fx, fakeExec({ cwds: [tightRun.w.cwd.path], merged: tightRun.fx.merged, log }), { statfsImpl: tight });
	for (const n of ["reg-merged", "in-main", "detached-in-main"]) assert.ok(gone(tightRun.w[n].path), `${n}: ${keptReason(r.repos, tightRun.w[n].path)}`);
	for (const n of ["changed", "cwd", "nested", "app-session", "detached-ahead", "unmerged-untracked"]) assert.ok(existsSync(join(tightRun.w[n].path, ".git")), `${n} removed on low space`);
	assert.match(r.repos.removed.find((x) => x.path === tightRun.w["reg-merged"].path).reason, /merged in pull request \d+, and space is low/);
	assert.match(r.repos.removed.find((x) => x.path === tightRun.w["in-main"].path).reason, /head is in the default branch/);
	const removals = log.filter((argv) => argv.includes("worktree") && argv.includes("remove"));
	const forced = (p) => removals.some((argv) => argv.includes(p) && argv.includes("--force"));
	assert.ok(forced(tightRun.w["reg-merged"].path) && forced(tightRun.w["detached-in-main"].path), "untracked files were removed without --force");
	assert.ok(!forced(tightRun.w["in-main"].path), "a copy with no untracked file was forced");
	for (const w of Object.values(tightRun.w)) if (w.branch && !w.branch.includes("detached")) assert.ok(branchExists(tightRun.fx.repo, w.branch), `${w.branch} deleted`);
	// Over the low mark, the usual rules keep all three.
	const roomyRun = build();
	const r2 = await run(roomyRun.fx, fakeExec({ cwds: [roomyRun.w.cwd.path], merged: roomyRun.fx.merged }), { statfsImpl: roomy });
	assert.match(keptReason(r2.repos, roomyRun.w["reg-merged"].path), /registry/);
	assert.match(keptReason(r2.repos, roomyRun.w["in-main"].path), /registry/);
	assert.match(keptReason(r2.repos, roomyRun.w["detached-in-main"].path), /detached/);
});

test("worktree-owner-archived-needs-live-remote", async () => {
	const fx = scene();
	const pushed = fx.wt("pushed", { merged: false });
	const unpushed = fx.wt("unpushed", { merged: false, push: false });
	const stale = fx.wt("stale", { merged: false });
	// The live remote loses the branch; the local copy of the remote still holds it.
	execFileSync("git", ["--git-dir", fx.remote, "branch", "-D", stale.branch], { stdio: "ignore" });
	const unarchived = fx.wt("unarchived", { merged: false });
	for (const w of [pushed, unpushed, stale]) fx.session(w.path, true);
	fx.session(unarchived.path, false);
	fx.writeRegistry();
	const r = await run(fx, fakeExec({ merged: fx.merged }));
	assert.ok(gone(pushed.path), keptReason(r.repos, pushed.path));
	assert.ok(existsSync(unpushed.path), "archived but unpushed went");
	assert.ok(existsSync(stale.path), "archived, on the local remote copy only, went");
	assert.match(keptReason(r.repos, stale.path), /live remote/);
	assert.ok(existsSync(unarchived.path), "an unarchived owner's copy went");
});

test("github-failure-keeps", async () => {
	const fx = scene();
	const mergedFails = fx.wt("merged-fails");
	const openFails = fx.wt("open-fails");
	const twin = fx.wt("twin");
	fx.merged[mergedFails.branch] = "fail";
	fx.open[openFails.branch] = "fail";
	fx.writeRegistry();
	const r = await run(fx, fakeExec({ merged: fx.merged, open: fx.open }), { statfsImpl: tight });
	assert.ok(existsSync(mergedFails.path) && existsSync(openFails.path), "a gh failure let a copy go");
	assert.match(keptReason(r.repos, mergedFails.path), /gh failed/);
	assert.match(keptReason(r.repos, openFails.path), /gh failed/);
	assert.ok(gone(twin.path), keptReason(r.repos, twin.path));
	const fx2 = scene();
	const a = fx2.wt("a");
	fx2.writeRegistry();
	const r2 = await run(fx2, fakeExec({ merged: fx2.merged }), { gh: null, statfsImpl: tight });
	assert.ok(existsSync(a.path), "a copy went with no gh");
	assert.match(keptReason(r2.repos, a.path), /gh unavailable/);
});

// ─── step 5: branches and locks ─────────────────────────────────────────────

/** True for a logged git call that forces a worktree removal: a `-f` or `--force` argument, never a letter pair inside a path. */
const forcesRemoval = (argv) => argv.includes("worktree") && argv.includes("remove") && argv.some((a) => a === "-f" || a === "--force");
/** True for a logged git call that deletes a branch or unlocks a worktree. */
const dropsBranchOrLock = (argv) => (argv.includes("branch") && argv.some((a) => a === "-d" || a === "-D")) || argv.includes("unlock");

/** The step 5 scene: one proven copy goes, one locked copy stays; returns the git calls as argument lists. */
async function lockScene(prefix) {
	const fx = scene(prefix);
	const done = fx.wt("done");
	const locked = fx.wt("locked");
	git(fx.repo, "worktree", "lock", locked.path);
	fx.writeRegistry();
	const log = [];
	await run(fx, fakeExec({ merged: fx.merged, log }), { statfsImpl: tight });
	assert.ok(gone(done.path), "the proven copy stayed");
	assert.ok(branchExists(fx.repo, done.branch), "the removed copy's branch was deleted");
	assert.ok(existsSync(join(locked.path, ".git")), "the locked copy was removed");
	assert.match(git(fx.repo, "worktree", "list", "--porcelain"), /\nlocked/);
	return { fx, log };
}

test("branch-and-lock-are-never-removed", async () => {
	const { log } = await lockScene();
	assert.deepEqual(log.filter((argv) => forcesRemoval(argv) || dropsBranchOrLock(argv)), []);
});

test("force-check-reads-arguments-not-path-text", async () => {
	// A folder name that holds "-f" (a random temp name does so one run in about sixty) must not read as a forced removal.
	const { fx, log } = await lockScene("rules-proof-f-force-");
	assert.match(fx.root, /-f/);
	assert.ok(log.some((argv) => argv.includes("worktree") && argv.includes("remove")), "no removal ran, so nothing was checked");
	assert.deepEqual(log.filter((argv) => forcesRemoval(argv) || dropsBranchOrLock(argv)), []);
	assert.equal(forcesRemoval(["git", "worktree", "remove", "--force", "/x"]), true);
	assert.equal(forcesRemoval(["git", "worktree", "remove", "-f", "-f", "/x"]), true);
	assert.equal(forcesRemoval(["git", "worktree", "remove", "/x-foo/-f"]), false);
});

// ─── step 6: session scratch ────────────────────────────────────────────────

const scratchKeeps = (async () => {
	const fx = scene();
	fx.writeRegistry();
	const s = scratchDirs(fx, ["resumable", "app-session", "cwd", "open-file", "git-change", "git-unpushed", "git-broken", "git-no-remote", "git-ignored", "git-other-branch", "git-stash", "git-inner-remote", "archived", "twin"]);
	// Claude history still holds these, so they can resume.
	for (const n of ["resumable", "archived"]) mkdirSync(join(fx.history, claudeScratchName(s[n].gonePath)));
	fx.session(s["app-session"].gonePath, false);
	fx.session(s.archived.gonePath, true);
	const sub = join(s["git-change"].dir, "copy");
	mkdirSync(sub);
	git(sub, "init", "-q", "-b", "trunk");
	writeFileSync(join(sub, "work.txt"), "unsaved\n");
	const sub2 = join(s["git-unpushed"].dir, "copy");
	git(fx.root, "clone", "-q", fx.remote, sub2);
	writeFileSync(join(sub2, "b.txt"), "b\n");
	git(sub2, "add", ".");
	git(sub2, "commit", "-q", "-m", "local only");
	// A git copy git cannot read, and one whose live remote cannot be reached.
	mkdirSync(join(s["git-broken"].dir, "copy"));
	writeFileSync(join(s["git-broken"].dir, "copy", ".git"), "gitdir: /nonexistent/git-dir\n");
	const sub3 = join(s["git-no-remote"].dir, "copy");
	git(fx.root, "clone", "-q", fx.remote, sub3);
	git(sub3, "remote", "set-url", "origin", join(fx.root, "no-such-remote.git"));
	// Work a plain status and HEAD do not show: an ignored file, another branch, a stash.
	const clone = (n) => {
		const dir = join(s[n].dir, "copy");
		git(fx.root, "clone", "-q", fx.remote, dir);
		return dir;
	};
	const sub4 = clone("git-ignored");
	writeFileSync(join(sub4, ".git", "info", "exclude"), ".env\n");
	writeFileSync(join(sub4, ".env"), "made-up\n");
	const sub5 = clone("git-other-branch");
	git(sub5, "checkout", "-q", "-b", "side");
	writeFileSync(join(sub5, "c.txt"), "c\n");
	git(sub5, "add", ".");
	git(sub5, "commit", "-q", "-m", "side only");
	git(sub5, "checkout", "-q", "-");
	const sub6 = clone("git-stash");
	writeFileSync(join(sub6, "d.txt"), "d\n");
	git(sub6, "stash", "push", "-q", "-u");
	// Its only remote is a bare repository inside the folder that would be removed.
	const sub7 = clone("git-inner-remote");
	const inner = join(s["git-inner-remote"].dir, "remote.git");
	git(fx.root, "clone", "-q", "--bare", fx.remote, inner);
	git(sub7, "remote", "set-url", "origin", inner);
	const exec = fakeExec({ cwds: [s.cwd.dir], openFiles: [join(s["open-file"].dir, "tasks", "out.txt")], merged: fx.merged });
	return { fx, s, r: await run(fx, exec) };
})();

for (const [name, why] of [
	["resumable", /can still resume/],
	["app-session", /unarchived app session/],
	["cwd", /process is inside/],
	["open-file", /file open/],
	["git-change", /local change/],
	["git-unpushed", /live remote lacks/],
	["git-broken", /local change/],
	["git-no-remote", /live remote lacks/],
	["git-ignored", /ignored files outside caches/],
	["git-other-branch", /live remote lacks/],
	["git-stash", /live remote lacks/],
	["git-inner-remote", /live remote lacks/],
]) {
	test(`scratch-keep-reasons: ${name} keeps the scratch folder, its twin goes`, async () => {
		const { s, r } = await scratchKeeps;
		assert.ok(existsSync(s[name].dir), `${name} removed`);
		assert.match(keptReason(r.scratch, s[name].dir), why);
		assert.ok(gone(s.twin.dir), keptReason(r.scratch, s.twin.dir));
	});
}

test("scratch-keep-reasons: only a remote outside the doomed folder counts, by path, file URL or host", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "doomed-")));
	const asked = async (url) => {
		const calls = [];
		const exec = async (_cmd, args) => {
			calls.push(args[2]);
			return { stdout: args[2] === "remote" ? (args[3] ? url : "origin") : "0" };
		};
		await commitsMissingFromLiveRemote(root, exec, { doomed: root });
		return calls.includes("ls-remote");
	};
	assert.equal(await asked("https://example.invalid/r.git"), true);
	assert.equal(await asked("example.invalid:r.git"), true);
	assert.equal(await asked(String(pathToFileURL(root))), false);
	assert.equal(await asked("."), false);
});

test("scratch-keep-reasons: an archived app session lets the folder go though its history remains", async () => {
	const { s, r } = await scratchKeeps;
	assert.ok(gone(s.archived.dir), keptReason(r.scratch, s.archived.dir));
});

test("scratch-keep-reasons: unreadable history or session records keep every folder", async () => {
	for (const deps of [{ historyDir: "/nonexistent/history" }, { sessionsDir: "/nonexistent/sessions" }]) {
		const fx = scene();
		fx.writeRegistry();
		const s = scratchDirs(fx, ["a"]);
		await run(fx, fakeExec(), { deps });
		assert.ok(existsSync(s.a.dir), `removed with ${JSON.stringify(deps)}`);
	}
});

// ─── step 7: recheck before each delete ─────────────────────────────────────

test("delete-rechecked-before-remove", async () => {
	const fx = scene();
	const a = fx.wt("a");
	const b = fx.wt("b");
	fx.writeRegistry();
	const c = chromeCopies(fx, ["C"]);
	const s = scratchDirs(fx, ["gone-s"]);
	// Each first look is clean; the second look, just before the delete, is not.
	const exec = fakeExec({
		cwds: (n) => (n === 0 ? [] : [a.path, s["gone-s"].dir]),
		openFiles: (n) => (n === 0 ? [] : [join(c.C, "Google Chrome.app", "binary")]),
		merged: fx.merged,
		open: { [b.branch]: (n) => (n === 0 ? [] : [{ number: 3 }]) },
	});
	const r = await run(fx, exec);
	assert.ok(existsSync(a.path), "a copy a process entered before the delete went");
	assert.ok(existsSync(b.path), "a copy whose pull request opened before the delete went");
	assert.ok(existsSync(c.C), "a Chrome copy opened before the delete went");
	assert.ok(existsSync(s["gone-s"].dir), "a scratch folder entered before the delete went");
	for (const p of [a.path, b.path]) assert.match(keptReason(r.repos, p), /changed before the delete/);
	assert.match(keptReason(r.chrome, c.C), /changed before the delete/);
	assert.match(keptReason(r.scratch, s["gone-s"].dir), /changed before the delete/);
	assert.equal(await stillGoes({ check: async () => "yes" }), false);
	assert.equal(await stillGoes({ check: async () => { throw new Error("probe failed"); } }), false);
	assert.equal(await stillGoes({ check: async () => true }), true);
});

// ─── step 8: preview ────────────────────────────────────────────────────────

test("preview-default-never-deletes", async () => {
	assert.equal(DEFAULTS.preview, true);
	assert.equal(readSettings(join(base(), "none.json")).settings.preview, true);
	const fx = scene();
	const done = fx.wt("done");
	fx.writeRegistry();
	const c = chromeCopies(fx, ["C"]);
	const s = scratchDirs(fx, ["gone-s"]);
	const missing = join(fx.root, "no-settings.json");
	const r = await run(fx, fakeExec({ merged: fx.merged }), { settings: null, deps: { settingsPath: missing } });
	assert.ok(existsSync(done.path) && existsSync(c.C) && existsSync(s["gone-s"].dir), "preview deleted something");
	assert.equal(r.apply, false);
	assert.ok(r.repos.removed.some((x) => x.path === done.path), "preview did not report the copy it would remove");
	assert.match(summaryLine(r), /would remove .*preview is on/);
	// The --apply start, through runOnce, also only reports.
	const dir = base();
	await runOnce({ apply: true, ifDue: false, dir, runImpl: (o) => run(fx, fakeExec({ merged: fx.merged }), { settings: null, apply: o.apply, deps: { settingsPath: missing } }) });
	assert.ok(existsSync(done.path), "an --apply start deleted in preview");
	assert.match(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).lines[0], /would remove/);
});

test("report-shows-reason-and-size: a preview run saves the path, reason and size of each item that would go", async () => {
	const fx = scene();
	const done = fx.wt("done");
	const archivedCopy = fx.wt("archived-copy", { merged: false });
	fx.session(archivedCopy.path, true);
	const busy = fx.wt("busy");
	fx.writeRegistry();
	const c = chromeCopies(fx, ["C"]);
	const s = scratchDirs(fx, ["no-history", "archived"]);
	fx.session(s.archived.gonePath, true);
	const dir = base();
	let result;
	// An older version saved paths only; the next finished run replaces them.
	writeFileSync(join(dir, "state.json"), JSON.stringify({ lines: ["old"], removed: ["/old"], kept: [] }));
	await runOnce({ dir, runImpl: async (o) => (result = await run(fx, fakeExec({ cwds: [busy.path], merged: fx.merged }), { settings: null, apply: o.apply, deps: { settingsPath: join(dir, "none.json") } })) });
	const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
	const saved = Object.fromEntries(state.removed.map((r) => [r.path, r]));
	const reasons = {
		[done.path]: "merged in pull request 100",
		[archivedCopy.path]: "its session is archived and the live remote has every commit",
		[c.C]: "no process has a file open inside, and no Chrome started before it is running",
		[s["no-history"].dir]: "its worktree and its Claude history are gone, and nothing uses it",
		[s.archived.dir]: "its worktree is gone, its app session is archived, and nothing uses it",
	};
	assert.deepEqual(Object.keys(saved).sort(), Object.keys(reasons).sort());
	for (const [path, reason] of Object.entries(reasons)) {
		assert.deepEqual(Object.keys(saved[path]), ["path", "reason", "bytes"]);
		assert.equal(saved[path].reason, reason);
		// The macOS part sizes with du, which Windows does not have.
		assert.ok(saved[path].bytes > 0 || process.platform === "win32", `${path} has no size`);
	}
	assert.equal(state.last.removed, 5, "the run's count is still a number");
	assert.deepEqual(
		state.kept.filter((k) => k.path !== fx.repo),
		[{ path: busy.path, reason: "a process is inside, or that could not be checked", repo: fx.repo }],
	);
	assert.ok(existsSync(done.path) && result.repos.removed.length === 2, "preview deleted something");
});

test("broken-settings-mean-preview", async () => {
	const dir = base();
	const cases = { "bad.json": "{not json", "list.json": "[]", "word.json": JSON.stringify({ preview: "false" }), "mark.json": JSON.stringify({ preview: false, lowMarkPct: "20" }), "roots.json": JSON.stringify({ preview: false, repoRoots: ["relative/path"] }) };
	for (const [name, text] of Object.entries(cases)) {
		writeFileSync(join(dir, name), text);
		const { settings, problems } = readSettings(join(dir, name));
		assert.equal(settings.preview, true, name);
		assert.ok(problems.length > 0, `${name}: no problem named`);
	}
	writeFileSync(join(dir, "live.json"), JSON.stringify({ preview: false }));
	assert.equal(readSettings(join(dir, "live.json")).settings.preview, false);
	const fx = scene();
	const done = fx.wt("done");
	fx.writeRegistry();
	const r = await run(fx, fakeExec({ merged: fx.merged }), { settings: null, deps: { settingsPath: join(dir, "mark.json") } });
	assert.ok(existsSync(done.path), "broken settings deleted a copy");
	assert.match(summaryLine(r), /lowMarkPct/);
});

// ─── step 9: repoRoots ──────────────────────────────────────────────────────

test("repo-roots-use-the-same-rules-and-default-to-none", async () => {
	assert.deepEqual(DEFAULTS.repoRoots, []);
	const fx = scene();
	fx.writeRegistry();
	// A second repository the registry does not name, under a code folder.
	const codeRoot = join(fx.root, "code");
	const other = join(codeRoot, "group", "other");
	mkdirSync(other, { recursive: true });
	git(other, "init", "-q", "-b", "trunk");
	writeFileSync(join(other, "a.txt"), "a\n");
	git(other, "add", ".");
	git(other, "commit", "-q", "-m", "init");
	git(other, "remote", "add", "origin", fx.remote);
	const wtRoot = join(other, ".claude", "worktrees");
	mkdirSync(wtRoot, { recursive: true });
	const add = (name, { merged = true, push = true } = {}) => {
		const path = join(wtRoot, name);
		const branch = `other/${name}`;
		git(other, "worktree", "add", "-q", "-b", branch, path, "trunk");
		writeFileSync(join(path, `${name}.txt`), name);
		git(path, "add", ".");
		git(path, "commit", "-q", "-m", name);
		if (push) git(path, "push", "-q", "origin", branch);
		fx.merged[branch] = merged ? [{ number: 50, mergedAt: "2026-10-01T00:00:00Z", headRefOid: git(path, "rev-parse", "HEAD") }] : [];
		return { path, branch };
	};
	const done = add("done");
	const noPr = add("no-pr", { merged: false });
	const locked = add("locked");
	git(other, "worktree", "lock", locked.path);
	const none = await run(fx, fakeExec({ merged: fx.merged }), { settings: { ...LIVE } });
	assert.ok(existsSync(done.path), "a repository outside every root was visited with no roots set");
	assert.equal(none.codeFolder.repos.length, 0);
	const linked = join(fx.root, "linked-code");
	symlinkSync(codeRoot, linked);
	const missing = join(fx.root, "missing-code");
	const r = await run(fx, fakeExec({ merged: fx.merged }), { settings: { ...LIVE, repoRoots: [codeRoot, missing, linked] } });
	assert.ok(gone(done.path), keptReason(r.codeFolder, done.path));
	assert.ok(existsSync(noPr.path), "a copy with no merged pull request went while space was fine");
	assert.match(keptReason(r.codeFolder, noPr.path), /space is not low/);
	assert.ok(existsSync(join(locked.path, ".git")), "a locked copy went");
	assert.ok(branchExists(other, done.branch), "a branch was deleted");
	assert.ok(r.codeFolder.refused.some((x) => x.includes(missing)) && r.codeFolder.refused.some((x) => x.includes(linked)), JSON.stringify(r.codeFolder.refused));
	const off = await run(fx, fakeExec({ merged: fx.merged }), { settings: { ...LIVE, repoRoots: [codeRoot] }, deps: { registryPath: join(fx.root, "no-registry.json") } });
	assert.match(String(off.codeFolder.skipped), /registry/);
});
