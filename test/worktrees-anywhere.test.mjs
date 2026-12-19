/**
 * test/worktrees-anywhere.test.mjs — linked worktrees outside
 * `.claude/worktrees/`: what goes after the restart or the idle days, and every reason one stays.
 * Real git with a bare repository as the live remote; lsof and ps are faked.
 * The run's clock is set ahead, so fixtures made now count as idle.
 */

import "./_lib/hermetic-env.mjs";
import { git } from "./_lib/git.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { defaultRepoRoots, runLeftoversCleanup } from "../src/claude-leftovers.mjs";
import { LSOF_BIN } from "../src/worktree-liveness.mjs";

const execFileP = promisify(execFile);
const PS = "/bin/ps";
const DAY = 24 * 60 * 60 * 1000;
const LATER = Date.now() + 31 * DAY;
const roomy = () => ({ bavail: 90, blocks: 100, bsize: 1024 ** 3 });
const tight = () => ({ bavail: 5, blocks: 100, bsize: 1024 ** 3 });

/** lsof from `cwds` / `openFiles`, ps from `procs`; git runs for real. */
function fakeExec({ cwds = () => [], openFiles = [], procs = [] } = {}) {
	return async (cmd, args, opts) => {
		if (cmd === LSOF_BIN) return { stdout: (args.includes("cwd") ? cwds() : openFiles).map((p, i) => `p${100 + i}\nn${p}`).join("\n") };
		if (cmd === PS) return { stdout: procs.map((a) => `01:00 ${a}`).join("\n") };
		return execFileP(cmd, args, opts);
	};
}

/** One repository with a live remote, an empty `.claude/worktrees`, and worktrees made beside it. */
function scene() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "anywhere-")));
	const code = join(root, "code");
	const repo = join(code, "repo");
	const remote = join(root, "remote.git");
	execFileSync("git", ["init", "-q", "--bare", "-b", "trunk", remote]);
	mkdirSync(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "trunk");
	writeFileSync(join(repo, ".gitignore"), "node_modules/\n*.log\n");
	writeFileSync(join(repo, "a.txt"), "a\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "init");
	git(repo, "remote", "add", "origin", remote);
	git(repo, "push", "-q", "origin", "trunk");
	mkdirSync(join(repo, ".claude", "worktrees"), { recursive: true });
	const sessions = join(root, "sessions");
	mkdirSync(sessions);
	mkdirSync(join(root, "history"));
	const fx = { root, code, repo, sessions, registry: join(root, "git-worktrees.json") };
	fx.wt = (name, { push = true, detached = false } = {}) => {
		const path = join(root, `${name}-wt.noindex`, "x");
		if (detached) git(repo, "worktree", "add", "-q", "--detach", path, "trunk");
		else git(repo, "worktree", "add", "-q", "-b", name, path, "trunk");
		writeFileSync(join(path, `${name}.wt.txt`), `${name}\n`);
		git(path, "add", ".");
		git(path, "commit", "-q", "-m", name);
		if (push) git(path, "push", "-q", "origin", detached ? `HEAD:refs/heads/${name}` : name);
		return path;
	};
	fx.session = (cwd, isArchived) => writeFileSync(join(sessions, `local_${isArchived}.json`), JSON.stringify({ cwd, isArchived }));
	fx.writeRegistry = (entries = {}, baseRepo = repo) => {
		const worktrees = { pool: { name: "pool", path: join(repo, ".claude", "worktrees", "gone"), baseRepo }, ...entries };
		writeFileSync(fx.registry, JSON.stringify({ schemaVersion: 2, worktrees }));
	};
	fx.writeRegistry();
	return fx;
}

function run(fx, exec = fakeExec(), { settings = {}, statfsImpl = roomy, apply = true, now = LATER, only = "worktrees" } = {}) {
	return runLeftoversCleanup({
		apply,
		only,
		now,
		volume: fx.root,
		deps: {
			execImpl: exec,
			chromeRoots: [],
			vmRoots: [],
			registryPath: fx.registry,
			home: fx.root,
			scratchRoot: join(fx.root, "no-scratch"),
			settings: { preview: false, ...settings },
			sessionsDir: fx.sessions,
			historyDir: join(fx.root, "history"),
			statfsImpl,
			uvBin: null,
			playwrightRoot: null,
		},
	});
}

const keptReason = (rule, path) => rule.kept.find((k) => k.path === path)?.reason ?? "(not kept)";
const branchExists = (repo, branch) => git(repo, "branch", "--list", branch) !== "";

test("worktrees-anywhere: an idle, clean, pushed worktree goes and its branch stays; a detached one goes too", async () => {
	const fx = scene();
	const named = fx.wt("named");
	const detached = fx.wt("detached", { detached: true });
	mkdirSync(join(named, "node_modules"));
	const r = await run(fx);
	assert.equal(existsSync(named), false, keptReason(r.repos, named));
	assert.equal(existsSync(detached), false, keptReason(r.repos, detached));
	assert.ok(branchExists(fx.repo, "named"));
	assert.ok(existsSync(join(fx.repo, "a.txt")), "the main checkout stays");
	assert.deepEqual(r.repos.removed.map((x) => x.path).sort(), [detached, named].sort());
});

test("worktrees-anywhere: a worktree no session owns goes after the idle days, and not before", async () => {
	const fx = scene();
	const fresh = fx.wt("fresh");
	const r = await run(fx, fakeExec(), { now: Date.now() });
	assert.ok(existsSync(fresh));
	assert.match(keptReason(r.repos, fresh), /changed since the last restart and within the idle days/);
	// One file deep inside, changed later than the rest.
	mkdirSync(join(fresh, "node_modules", "dep"), { recursive: true });
	writeFileSync(join(fresh, "node_modules", "dep", "f"), "x");
	const touched = new Date(LATER - DAY);
	utimesSync(join(fresh, "node_modules", "dep", "f"), touched, touched);
	const again = await run(fx);
	assert.ok(existsSync(fresh));
	assert.match(keptReason(again.repos, fresh), /changed since the last restart and within the idle days/);
	const longer = await run(fx, fakeExec(), { now: LATER + 8 * DAY, settings: { idleDays: 30 } });
	assert.match(keptReason(longer.repos, fresh), /changed since the last restart and within the idle days/);
	await run(fx, fakeExec(), { now: LATER + 8 * DAY });
	assert.equal(existsSync(fresh), false);
});

test("worktrees-anywhere: each keep reason keeps its worktree while the twin goes", async () => {
	const fx = scene();
	const k = {};
	for (const n of ["changed", "untracked", "ignored", "nested", "locked", "cwd", "open-file", "named-by-process", "session", "registry", "twin"]) k[n] = fx.wt(n);
	const unpushed = fx.wt("unpushed", { push: false });
	k["unpushed-detached"] = fx.wt("unpushed-detached", { push: false, detached: true });
	writeFileSync(join(k.changed, "a.txt"), "changed\n");
	writeFileSync(join(k.untracked, "new.txt"), "new\n");
	writeFileSync(join(k.ignored, "notes.log"), "keep\n");
	mkdirSync(join(k.nested, "node_modules", "dep"), { recursive: true });
	git(join(k.nested, "node_modules", "dep"), "init", "-q");
	git(fx.repo, "worktree", "lock", k.locked);
	fx.session(join(k.session, "sub"), false);
	fx.writeRegistry({ mine: { name: "mine", path: k.registry, baseRepo: fx.repo } });
	const exec = fakeExec({
		cwds: () => [k.cwd],
		openFiles: [join(k["open-file"], "a.txt")],
		procs: [`node ${k["named-by-process"]}/server.js`],
	});
	// Low space eases nothing here and forces nothing.
	const r = await run(fx, exec, { statfsImpl: tight });
	const why = {
		changed: /uncommitted/,
		untracked: /untracked/,
		ignored: /ignored files/,
		nested: /nested repository/,
		locked: /locked/,
		cwd: /process is inside/,
		"open-file": /file open/,
		"named-by-process": /names it/,
		session: /unarchived app session/,
		registry: /registry/,
		"unpushed-detached": /no ref holds/,
	};
	for (const [name, pattern] of Object.entries(why)) {
		assert.ok(existsSync(k[name]), `${name} removed`);
		assert.match(keptReason(r.repos, k[name]), pattern, name);
	}
	assert.equal(existsSync(k.twin), false, keptReason(r.repos, k.twin));
	assert.equal(existsSync(unpushed), false, "its branch stays in the repository, so no remote is needed");
	assert.ok(branchExists(fx.repo, "unpushed"));
});

test("worktrees-anywhere: an archived session's worktree goes with no idle wait", async () => {
	const fx = scene();
	const a = fx.wt("a");
	fx.session(a, true);
	const r = await run(fx, fakeExec(), { now: Date.now() });
	assert.equal(existsSync(a), false, keptReason(r.repos, a));
});

test("worktrees-anywhere: the main checkout is never judged, even when the registry names a linked worktree as the repository", async () => {
	const fx = scene();
	const base = fx.wt("base");
	mkdirSync(join(base, ".claude", "worktrees"), { recursive: true });
	fx.writeRegistry({}, base);
	const r = await run(fx);
	assert.ok(existsSync(join(fx.repo, "a.txt")) && existsSync(base));
	assert.deepEqual(r.repos.removed, []);
	assert.equal(keptReason(r.repos, fx.repo), "(not kept)");
});

test("worktrees-anywhere: repositories under repoRoots are judged too; off, preview and a late process all keep", async () => {
	const fx = scene();
	const a = fx.wt("a");
	const off = await run(fx, fakeExec(), { settings: { worktreesAnywhere: false } });
	assert.ok(existsSync(a));
	assert.deepEqual([off.repos.removed, off.repos.kept], [[], []]);
	const preview = await run(fx, fakeExec(), { apply: false });
	assert.ok(existsSync(a));
	assert.deepEqual(preview.repos.removed.map((x) => x.path), [a]);
	let looks = 0;
	const late = await run(fx, fakeExec({ cwds: () => (looks++ ? [a] : []) }));
	assert.ok(existsSync(a));
	assert.equal(keptReason(late.repos, a), "changed before the delete");
	// The registry names another repository, so only repoRoots reaches this one.
	fx.writeRegistry({}, join(fx.root, "elsewhere"));
	const roots = await run(fx, fakeExec(), { settings: { repoRoots: [fx.code] } });
	assert.equal(existsSync(a), false, keptReason(roots.codeFolder, a));
});

test("worktrees-anywhere: with no repoRoots setting, a checkout beside a known repository is found and judged", async () => {
	const fx = scene();
	// A second checkout of the same remote beside the known one, which the registry does not name.
	const other = join(fx.code, "other");
	git(fx.code, "clone", "-q", join(fx.root, "remote.git"), other);
	const wt = join(fx.root, "other-wt.noindex", "x");
	git(other, "worktree", "add", "-q", "-b", "beside", wt);
	writeFileSync(join(wt, "beside.txt"), "beside\n");
	git(wt, "add", ".");
	git(wt, "commit", "-q", "-m", "beside");
	git(wt, "push", "-q", "origin", "beside");
	const none = await run(fx, fakeExec(), { settings: { repoRoots: [] } });
	assert.ok(existsSync(wt), "an empty repoRoots list still searched");
	assert.equal(none.codeFolder.repos.length, 0);
	const r = await run(fx);
	assert.deepEqual(r.codeFolder.repos.map((x) => x.realRepo), [other]);
	assert.equal(existsSync(wt), false, keptReason(r.codeFolder, wt));
	assert.ok(existsSync(join(other, "a.txt")), "the checkout itself stays");
});

test("worktrees-anywhere: a plain copy that matches a pushed commit and is idle goes; one changed file keeps it, with its reason", async () => {
	const fx = scene();
	const copy = (name) => {
		const dir = join(fx.code, name);
		mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
		writeFileSync(join(dir, "node_modules", "dep", "index.js"), "x\n");
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n*.log\n");
		writeFileSync(join(dir, "a.txt"), "a\n");
		return dir;
	};
	const same = copy("same-copy");
	const changed = copy("changed-copy");
	writeFileSync(join(changed, "a.txt"), "a, changed\n");
	const unrelated = join(fx.code, "notes");
	mkdirSync(unrelated);
	writeFileSync(join(unrelated, "a.txt"), "a\n");
	// A folder that cannot be read is no copy: it is never judged.
	const locked = join(fx.code, "locked");
	mkdirSync(locked);
	const canLock = process.platform !== "win32" && process.getuid?.() !== 0;
	if (canLock) chmodSync(locked, 0);
	// Not idle yet: both stay.
	const young = await run(fx, fakeExec(), { now: Date.now() });
	assert.ok(existsSync(same));
	assert.match(keptReason(young.codeFolder, same), /changed since the last restart and within the idle days/);
	const preview = await run(fx, fakeExec(), { apply: false });
	assert.ok(existsSync(same));
	assert.deepEqual(preview.codeFolder.removed.map((x) => x.path), [same]);
	const r = await run(fx);
	assert.equal(existsSync(same), false, keptReason(r.codeFolder, same));
	assert.match(r.codeFolder.removed[0].reason, /plain copy whose files all match commit/);
	assert.ok(existsSync(join(changed, "a.txt")), "a copy with a changed file went");
	assert.equal(keptReason(r.codeFolder, changed), "its files match no commit on the remote");
	assert.ok(existsSync(unrelated), "a folder that is no copy went");
	assert.equal(keptReason(r.codeFolder, unrelated), "(not kept)", "a folder that is no copy was judged");
	assert.ok(existsSync(join(fx.repo, "a.txt")), "the known repository stays");
	assert.ok(existsSync(locked), "a folder that cannot be read went");
	assert.equal(keptReason(r.codeFolder, locked), "(not kept)", "a folder that cannot be read was judged");
	if (canLock) chmodSync(locked, 0o755);
});

test("worktrees-anywhere: the default roots are the known repositories' parent folders inside the home folder, never the home folder itself", () => {
	const home = mkdtempSync(join(tmpdir(), "tp-home-"));
	const real = realpathSync(home);
	const repos = [join(real, "code", "a"), join(real, "code", "b"), join(real, "top"), join(tmpdir(), "outside", "c")].map((realRepo) => ({ realRepo }));
	assert.deepEqual(defaultRepoRoots(repos, home), [join(real, "code")]);
	// A home folder that cannot be resolved is still compared by its literal path.
	const missing = join(real, "gone");
	assert.deepEqual(defaultRepoRoots([{ realRepo: join(missing, "code", "a") }, { realRepo: join(missing, "b") }], missing), [join(missing, "code")]);
});
