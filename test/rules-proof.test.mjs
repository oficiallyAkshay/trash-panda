/**
 * test/rules-proof.test.mjs — every cleanup rule decides by proof, and every
 * keep reason has a named test.
 *
 * Real files and real git (a bare repository stands in for the live remote);
 * only lsof and ps are faked, through the injected exec. The run's clock is set
 * past the idle days that anything nothing can prove either way waits for. Each keep test also checks that a twin copy without that reason goes, so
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
 * lsof answers from `cwds` / `openFiles`, ps from `procs`. Each may be a
 * function of its call number, so an answer can change between the first look
 * and the recheck. Every other command runs for real and is logged.
 */
function fakeExec({ cwds = [], openFiles = [], procs = [], log = [] } = {}) {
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
	const fx = { root, repo, remote, wtRoot, sessions: join(root, "sessions"), history: join(root, "history"), registry: join(root, "git-worktrees.json"), listed: {}, sessionCount: 0 };
	mkdirSync(fx.sessions);
	mkdirSync(fx.history);
	fx.wt = (name, { branch = `claude/${name}`, push = true, detached = false } = {}) => {
		const path = join(wtRoot, name);
		if (detached) git(repo, "worktree", "add", "-q", "--detach", path, "trunk");
		else git(repo, "worktree", "add", "-q", "-b", branch, path, "trunk");
		writeFileSync(join(path, `${name}.wt.txt`), `${name}\n`);
		git(path, "add", ".");
		git(path, "commit", "-q", "-m", name);
		const head = git(path, "rev-parse", "HEAD");
		if (push && !detached) git(path, "push", "-q", "origin", branch);
		return { path, branch, head };
	};
	fx.session = (cwd, isArchived, cliSessionId) => {
		const dir = join(fx.sessions, "account", "org");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `local_${fx.sessionCount++}.json`), JSON.stringify({ cwd, isArchived, cliSessionId }));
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
	const project = join(fx.scratch, claudeScratchName(fx.repo));
	mkdirSync(project, { recursive: true });
	const out = {};
	for (const n of names) {
		out[n] = { id: n, dir: join(project, n) };
		mkdirSync(join(out[n].dir, "tasks"), { recursive: true });
		writeFileSync(join(out[n].dir, "tasks", "out.txt"), "x");
	}
	return out;
}

// The run's clock is set past the idle time, so fixtures made now count as idle.
const LATER = Date.now() + 31 * 24 * 60 * 60 * 1000;

function run(fx, exec, { settings = LIVE, statfsImpl = roomy, apply = true, now = LATER, deps = {} } = {}) {
	return runLeftoversCleanup({
		apply,
		now,
		volume: fx.root,
		deps: {
			execImpl: exec,
			chromeRoots: fx.chromeRoots ?? [],
			vmRoots: [],
			chromeRootRe: fx.rootRe,
			registryPath: fx.registry,
			home: fx.root,
			scratchRoot: fx.scratch ?? join(fx.root, "no-scratch"),
			settings,
			sessionsDir: fx.sessions,
			headlessDir: join(fx.root, "headless"),
			historyDir: fx.history,
			cacheDir: join(fx.root, "cache"),
			statfsImpl,
			uvBin: null,
			playwrightRoot: null,
			...deps,
		},
	});
}

const keptReason = (rule, path) => rule.kept.find((k) => k.path === path)?.reason ?? "(not kept)";
const gone = (p) => !existsSync(p);

// ─── proof-first ────────────────────────────────────────────────────────────

test("proof-first: the finders name no age limit, and proven copies go", async () => {
	const src = readFileSync(new URL("../src/claude-leftovers.mjs", import.meta.url), "utf8");
	assert.doesNotMatch(src, /MIN_AGE_MS|younger than|newestMtimeMs/);
	const fx = scene();
	const done = fx.wt("done");
	fx.writeRegistry();
	const chrome = chromeCopies(fx, ["NEW"]);
	const scratch = scratchDirs(fx, ["gone-a"]);
	const r = await run(fx, fakeExec());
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
	for (const n of ["registry", "live-session", "app-session", "locked", "cwd", "open-file", "changed", "untracked", "ignored", "nested-repo", "link-out", "dangling-link", "unreadable", "twin"]) k[n] = fx.wt(n);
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
	const exec = fakeExec({
		cwds: [k.cwd.path],
		openFiles: [join(k["open-file"].path, "open-file.txt")],
		procs: [{ etime: "01:00", args: `claude --add-dir ${k["live-session"].path}` }],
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
	["detached", /no ref holds/],
	["default-branch", /default branch/],
	["changed", /uncommitted/],
	["untracked", /untracked/],
	["ignored", /ignored files/],
	["nested-repo", /nested repository/],
	["link-out", /link out/],
	["dangling-link", /link out/],
	["unreadable", /could not be checked/],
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
	const r = (fx.session(a.path, true), writeFileSync(join(fx.sessions, "bad.json"), "{"), await run(fx, fakeExec()));
	assert.ok(existsSync(a.path));
	assert.match(keptReason(r.repos, a.path), /session records/);
});

// ─── step 4: what lets a worktree go ────────────────────────────────────────

test("worktree-over-or-idle: an archived session's copy goes at once, an unowned one after the restart or idle days, pushed or not", async () => {
	const fx = scene();
	const archived = fx.wt("archived", { push: false });
	const unowned = fx.wt("unowned", { push: false });
	const unarchived = fx.wt("unarchived");
	fx.session(archived.path, true);
	fx.session(unarchived.path, false);
	fx.writeRegistry();
	const now = await run(fx, fakeExec(), { now: Date.now() });
	assert.ok(gone(archived.path), keptReason(now.repos, archived.path));
	assert.match(keptReason(now.repos, unowned.path), /changed since the last restart and within the idle days/);
	const later = await run(fx, fakeExec(), { statfsImpl: tight });
	assert.ok(gone(unowned.path), keptReason(later.repos, unowned.path));
	assert.ok(existsSync(unarchived.path), "a paused session's copy went");
	assert.ok(branchExists(fx.repo, archived.branch) && branchExists(fx.repo, unowned.branch));
});

test("worktree-asks-no-remote-and-is-never-forced: untracked files stay under the low mark too", async () => {
	const fx = scene();
	const clean = fx.wt("clean");
	const untracked = fx.wt("untracked");
	writeFileSync(join(untracked.path, "new.txt"), "new\n");
	fx.writeRegistry();
	const log = [];
	await run(fx, fakeExec({ log }), { statfsImpl: tight });
	assert.ok(gone(clean.path) && existsSync(untracked.path));
	assert.deepEqual(log.filter((argv) => argv.includes("ls-remote") || argv.includes("--force")), []);
});

test("worktree-verdict-cache: a kept dirty copy is not scanned again until its checkout changes", async () => {
	const fx = scene();
	const a = fx.wt("a");
	writeFileSync(join(a.path, "new.txt"), "new\n");
	fx.writeRegistry();
	const scans = async () => {
		const log = [];
		const r = await run(fx, fakeExec({ log }));
		assert.equal(keptReason(r.repos, a.path), "uncommitted or untracked files");
		return log.filter((argv) => argv.includes("status")).length;
	};
	assert.equal(await scans(), 1);
	assert.equal(await scans(), 0);
	git(a.path, "add", "new.txt");
	assert.equal(await scans(), 1);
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
	await run(fx, fakeExec({ log }), { statfsImpl: tight });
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
	const s = scratchDirs(fx, ["app-session", "cwd", "open-file", "git-change", "git-unpushed", "git-broken", "git-no-remote", "git-ignored", "git-other-branch", "git-stash", "git-inner-remote", "archived", "twin"]);
	fx.session(join(fx.root, "a"), false, s["app-session"].id);
	fx.session(join(fx.root, "b"), true, s.archived.id);
	const sub = join(s["git-change"].dir, "copy");
	mkdirSync(sub);
	git(sub, "init", "-q", "-b", "trunk");
	writeFileSync(join(sub, "work.txt"), "unsaved\n");
	git(sub, "remote", "add", "origin", fx.remote);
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
	const exec = fakeExec({ cwds: [s.cwd.dir], openFiles: [join(s["open-file"].dir, "tasks", "out.txt")] });
	return { fx, s, r: await run(fx, exec) };
})();

for (const [name, why] of [
	["app-session", /unarchived app session/],
	["cwd", /process is inside/],
	["open-file", /file open/],
	["git-change", /local change/],
	["git-unpushed", /live remote lacks/],
	["git-broken", /Command failed|not a git repository/],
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

test("scratch-keep-reasons: an archived app session lets the folder go", async () => {
	const { s, r } = await scratchKeeps;
	assert.ok(gone(s.archived.dir), keptReason(r.scratch, s.archived.dir));
});

test("scratch-keep-reasons: unreadable session records keep every folder", async () => {
	const fx = scene();
	fx.writeRegistry();
	const s = scratchDirs(fx, ["a"]);
	writeFileSync(join(fx.sessions, "bad.json"), "{");
	await run(fx, fakeExec());
	assert.ok(existsSync(s.a.dir));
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
	const inner = fakeExec({
		cwds: (n) => (n === 0 ? [] : [a.path, s["gone-s"].dir]),
		openFiles: (n) => (n === 0 ? [] : [join(c.C, "Google Chrome.app", "binary")]),
	});
	// `b` gets an untracked file between its look and the check before its delete.
	const exec = (cmd, args, opts) => {
		if (cmd === "/usr/bin/du" && args.includes(b.path)) writeFileSync(join(b.path, "late.txt"), "late\n");
		return inner(cmd, args, opts);
	};
	const r = await run(fx, exec);
	assert.ok(existsSync(a.path), "a copy a process entered before the delete went");
	assert.ok(existsSync(b.path), "a copy that got a new file before the delete went");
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
	const r = await run(fx, fakeExec(), { settings: null, deps: { settingsPath: missing } });
	assert.ok(existsSync(done.path) && existsSync(c.C) && existsSync(s["gone-s"].dir), "preview deleted something");
	assert.equal(r.apply, false);
	assert.ok(r.repos.removed.some((x) => x.path === done.path), "preview did not report the copy it would remove");
	assert.match(summaryLine(r), /would remove .*preview is on/);
	// The --apply start, through runOnce, also only reports.
	const dir = base();
	await runOnce({ apply: true, ifDue: false, dir, runImpl: (o) => run(fx, fakeExec(), { settings: null, apply: o.apply, deps: { settingsPath: missing } }) });
	assert.ok(existsSync(done.path), "an --apply start deleted in preview");
	assert.match(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).lines[0], /would remove/);
});

test("report-shows-reason-and-size: a preview run saves the path, reason and size of each item that would go", async () => {
	const fx = scene();
	const done = fx.wt("done");
	const archivedCopy = fx.wt("archived-copy");
	fx.session(archivedCopy.path, true);
	const busy = fx.wt("busy");
	fx.writeRegistry();
	const c = chromeCopies(fx, ["C"]);
	const s = scratchDirs(fx, ["no-history", "archived"]);
	fx.session(join(fx.root, "elsewhere"), true, s.archived.id);
	const dir = base();
	let result;
	// An older version saved paths only; the next finished run replaces them.
	writeFileSync(join(dir, "state.json"), JSON.stringify({ lines: ["old"], removed: ["/old"], kept: [] }));
	await runOnce({ dir, runImpl: async (o) => (result = await run(fx, fakeExec({ cwds: [busy.path] }), { settings: null, apply: o.apply, deps: { settingsPath: join(dir, "none.json") } })) });
	const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
	const saved = Object.fromEntries(state.removed.map((r) => [r.path, r]));
	const unowned = "no session owns it";
	const reasons = {
		[done.path]: `${unowned} and it was unchanged since the last restart or for the idle days, it is clean, and the repository keeps its commits`,
		[archivedCopy.path]: "its session is over, it is clean, and the repository keeps its commits",
		[c.C]: "no process has a file open inside, and no Chrome started before it is running",
		[s["no-history"].dir]: `nothing in it changed since the last restart or for the idle days, nothing uses it, and no git copy inside holds unsaved work`,
		[s.archived.dir]: "its session is over, nothing uses it, and no git copy inside holds unsaved work",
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
	const r = await run(fx, fakeExec(), { settings: null, deps: { settingsPath: join(dir, "mark.json") } });
	assert.ok(existsSync(done.path), "broken settings deleted a copy");
	assert.match(summaryLine(r), /lowMarkPct/);
});

// ─── step 9: repoRoots ──────────────────────────────────────────────────────

test("repo-roots-use-the-same-rules-and-default-to-none", async () => {
	// No list means the known repositories' parent folders; an empty list, as here, turns the search off.
	assert.equal(DEFAULTS.repoRoots, null);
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
	const add = (name) => {
		const path = join(wtRoot, name);
		const branch = `other/${name}`;
		git(other, "worktree", "add", "-q", "-b", branch, path, "trunk");
		writeFileSync(join(path, `${name}.txt`), name);
		git(path, "add", ".");
		git(path, "commit", "-q", "-m", name);
		return { path, branch };
	};
	const done = add("done");
	const dirty = add("dirty");
	writeFileSync(join(dirty.path, "new.txt"), "new");
	const locked = add("locked");
	git(other, "worktree", "lock", locked.path);
	const none = await run(fx, fakeExec(), { settings: { ...LIVE } });
	assert.ok(existsSync(done.path), "a repository outside every root was visited with no roots set");
	assert.equal(none.codeFolder.repos.length, 0);
	const linked = join(fx.root, "linked-code");
	symlinkSync(codeRoot, linked);
	const missing = join(fx.root, "missing-code");
	const r = await run(fx, fakeExec(), { settings: { ...LIVE, repoRoots: [codeRoot, missing, linked] } });
	assert.ok(gone(done.path), keptReason(r.codeFolder, done.path));
	assert.ok(existsSync(dirty.path), "a copy with an untracked file went");
	assert.match(keptReason(r.codeFolder, dirty.path), /untracked/);
	assert.ok(existsSync(join(locked.path, ".git")), "a locked copy went");
	assert.ok(branchExists(other, done.branch), "a branch was deleted");
	assert.ok(r.codeFolder.refused.some((x) => x.includes(missing)) && r.codeFolder.refused.some((x) => x.includes(linked)), JSON.stringify(r.codeFolder.refused));
	const off = await run(fx, fakeExec(), { settings: { ...LIVE, repoRoots: [codeRoot] }, deps: { registryPath: join(fx.root, "no-registry.json") } });
	assert.match(String(off.codeFolder.skipped), /registry/);
});
