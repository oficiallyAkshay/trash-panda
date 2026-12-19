/**
 * test/worktrees-anywhere.test.mjs — linked worktrees outside
 * `.claude/worktrees/`: what goes after 30 days idle, and every reason one stays.
 * Real git with a bare repository as the live remote; lsof, ps and gh are faked.
 * The run's clock is set ahead, so fixtures made now count as idle.
 */

import "./_lib/hermetic-env.mjs";
import { git } from "./_lib/git.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { runLeftoversCleanup } from "../src/claude-leftovers.mjs";
import { LSOF_BIN } from "../src/worktree-liveness.mjs";

const execFileP = promisify(execFile);
const GH = "/fake/bin/gh";
const PS = "/bin/ps";
const DAY = 24 * 60 * 60 * 1000;
const LATER = Date.now() + 31 * DAY;
const roomy = () => ({ bavail: 90, blocks: 100, bsize: 1024 ** 3 });
const tight = () => ({ bavail: 5, blocks: 100, bsize: 1024 ** 3 });

/** lsof from `cwds` / `openFiles`, ps from `procs`, open pull requests from `open` by branch; git runs for real. */
function fakeExec({ cwds = () => [], openFiles = [], procs = [], open = {} } = {}) {
	return async (cmd, args, opts) => {
		if (cmd === LSOF_BIN) return { stdout: (args.includes("cwd") ? cwds() : openFiles).map((p, i) => `p${100 + i}\nn${p}`).join("\n") };
		if (cmd === PS) return { stdout: procs.map((a) => `01:00 ${a}`).join("\n") };
		if (cmd === GH) {
			const branch = args[args.indexOf("--head") + 1];
			const rows = args[args.indexOf("--state") + 1] === "open" ? (open[branch] ?? []) : [];
			if (rows === "fail") throw new Error("gh: not logged in");
			return { stdout: JSON.stringify(rows) };
		}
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

function run(fx, exec = fakeExec(), { settings = {}, statfsImpl = roomy, gh = GH, apply = true, now = LATER, only = "worktrees" } = {}) {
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
			gh,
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

test("worktrees-anywhere: a worktree changed in the last 30 days stays", async () => {
	const fx = scene();
	const fresh = fx.wt("fresh");
	const r = await run(fx, fakeExec(), { now: Date.now() + 29 * DAY });
	assert.ok(existsSync(fresh));
	assert.match(keptReason(r.repos, fresh), /last 30 days/);
	// One file deep inside, changed later than the rest.
	mkdirSync(join(fresh, "node_modules", "dep"), { recursive: true });
	writeFileSync(join(fresh, "node_modules", "dep", "f"), "x");
	const touched = new Date(LATER - DAY);
	utimesSync(join(fresh, "node_modules", "dep", "f"), touched, touched);
	const again = await run(fx);
	assert.ok(existsSync(fresh));
	assert.match(keptReason(again.repos, fresh), /last 30 days/);
});

test("worktrees-anywhere: each keep reason keeps its worktree while the twin goes", async () => {
	const fx = scene();
	const k = {};
	for (const n of ["changed", "untracked", "ignored", "nested", "locked", "cwd", "open-file", "named-by-process", "session", "registry", "open-pr", "gh-fails", "twin"]) k[n] = fx.wt(n);
	k.unpushed = fx.wt("unpushed", { push: false });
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
		open: { "open-pr": [{ number: 7 }], "gh-fails": "fail" },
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
		"open-pr": /open pull request/,
		"gh-fails": /gh failed/,
		unpushed: /live remote lacks/,
		"unpushed-detached": /live remote lacks/,
	};
	for (const [name, pattern] of Object.entries(why)) {
		assert.ok(existsSync(k[name]), `${name} removed`);
		assert.match(keptReason(r.repos, k[name]), pattern, name);
	}
	assert.equal(existsSync(k.twin), false, keptReason(r.repos, k.twin));
});

test("worktrees-anywhere: with no gh there is no pull request check, and an archived session does not keep", async () => {
	const fx = scene();
	const a = fx.wt("a");
	fx.session(a, true);
	const r = await run(fx, fakeExec(), { gh: null });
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
