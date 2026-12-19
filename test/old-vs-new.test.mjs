/**
 * test/old-vs-new.test.mjs — the design change, proved on planted leftovers.
 *
 * Two identical homes are seeded. Each holds one leftover of every finished
 * kind the new design removes (a session worktree whose session is archived, a
 * worktree outside `.claude/worktrees`, the scratch folder of an archived app
 * session, the scratch folder of a headless session whose process is gone, and
 * a developer cache under the low mark) and four protected kinds inside
 * finished ones (uncommitted work, a secrets file git ignores, a paused session,
 * a file a running process holds open). The old engine (the last commit of main
 * before the design, read from git) runs on one home and this engine on the
 * other, each through its real command line with preview off. The new one must
 * remove every finished kind the old one keeps, and both must keep all four
 * protected kinds. An unused module cache, which both engines remove, shows
 * that the old run really ran.
 *
 * Space counts as low (the low mark is 99.9 percent) so the developer cache
 * rule may act; that is also the case where the old engine removed the most.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseReport } from "../scripts/e2e.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// main just before the design: the old engine.
const OLD_COMMIT = "e27044664b36278f56fe5aed15c8ffba289a187b";
const WINDOWS = process.platform === "win32";
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
const scratchName = (p) => p.replace(/[^a-zA-Z0-9]/g, "-");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The old engine's command line and modules, written from git into `dir`; returns its folder. */
function oldEngine(dir) {
	const files = execFileSync("git", ["-C", ROOT, "ls-tree", "-r", "-z", "--name-only", OLD_COMMIT, "--", "src", "scripts", "package.json"], { encoding: "utf8" }).split("\0").filter(Boolean);
	for (const f of files) {
		mkdirSync(dirname(join(dir, f)), { recursive: true });
		writeFileSync(join(dir, f), execFileSync("git", ["-C", ROOT, "show", `${OLD_COMMIT}:${f}`], { maxBuffer: 1 << 26 }));
	}
	// No node_modules: only the live screen imports a package, and no run here starts it.
	return dir;
}

/** One home with every planted item; the same layout each time. */
function seed(base) {
	const home = join(base, "home");
	const repo = join(home, "code", "app");
	const wtRoot = join(repo, ".claude", "worktrees");
	mkdirSync(wtRoot, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, "README.md"), "app\n");
	writeFileSync(join(repo, ".gitignore"), ".env\n");
	git(repo, "add", "README.md", ".gitignore");
	git(repo, "commit", "-q", "-m", "start");
	const worktree = (path, branch) => {
		git(repo, "worktree", "add", "-q", "-b", branch, path);
		writeFileSync(join(path, `${branch}.txt`), "work\n");
		git(path, "add", `${branch}.txt`);
		git(path, "commit", "-q", "-m", branch);
		return path;
	};

	// Finished kinds: archived sessions' worktrees, in and outside .claude/worktrees, with commits only on their branch.
	const finishedWorktree = worktree(join(wtRoot, "finished"), "finished-work");
	const elsewhere = worktree(join(home, "elsewhere", "feature"), "feature-work");
	// Protected kinds inside finished ones.
	const uncommitted = worktree(join(wtRoot, "uncommitted"), "uncommitted-work");
	writeFileSync(join(uncommitted, "README.md"), "changed\n");
	const secrets = worktree(join(wtRoot, "secrets"), "secrets-work");
	writeFileSync(join(secrets, ".env"), "TOKEN=planted-not-a-key\n");
	const paused = worktree(join(wtRoot, "paused"), "paused-work");

	// Scratch: one folder per session, inside the folder named after the repository.
	const tmpBase = join(base, "claude-tmp");
	const scratchRoot = join(tmpBase, WINDOWS ? "claude-0" : `claude-${process.getuid()}`);
	const project = join(scratchRoot, scratchName(repo));
	const scratch = (id) => {
		mkdirSync(join(project, id, "files"), { recursive: true });
		writeFileSync(join(project, id, "files", "note.txt"), "scratch\n");
		return join(project, id);
	};
	const archivedScratch = scratch("33333333-archived");
	const headlessScratch = scratch("44444444-headless");
	const openScratch = scratch("55555555-open");

	// The desktop app's records: archived for each finished item, unarchived for the paused one.
	const appData = join(home, "AppData", "Roaming");
	const app = { linux: join(home, ".config", "Claude"), win32: join(appData, "Claude") }[process.platform] ?? join(home, "Library", "Application Support", "Claude");
	const records = join(app, "claude-code-sessions");
	mkdirSync(records, { recursive: true });
	writeFileSync(join(app, "git-worktrees.json"), JSON.stringify({ schemaVersion: 2, worktrees: {} }));
	const record = (name, r) => writeFileSync(join(records, `local_${name}.json`), JSON.stringify(r));
	for (const [i, cwd] of [finishedWorktree, elsewhere, uncommitted, secrets].entries()) record(i, { cwd, isArchived: true });
	record("paused", { cwd: paused, isArchived: false });
	record("archived-scratch", { sessionId: "33333333-archived", cwd: join(wtRoot, "gone"), isArchived: true });
	record("open-scratch", { sessionId: "55555555-open", cwd: join(wtRoot, "gone-too"), isArchived: true });

	// A headless session whose process is gone.
	const sessionFiles = join(home, ".claude", "sessions");
	mkdirSync(sessionFiles, { recursive: true });
	// A process id no system hands out: Windows reuses a finished process's id within seconds.
	const gone = 2147483644;
	writeFileSync(join(sessionFiles, `${gone}.json`), JSON.stringify({ pid: gone, sessionId: "44444444-headless", cwd: scratchRoot, entrypoint: "sdk-cli" }));

	// A developer cache, and an unused module cache both engines remove.
	const devCache = WINDOWS ? join(home, "AppData", "Local", "npm-cache", "_cacache") : join(home, ".npm", "_cacache");
	mkdirSync(join(devCache, "index-v5"), { recursive: true });
	const caches = join(home, "module-cache");
	const unusedCache = join(caches, "aaaaaaaa11");
	mkdirSync(join(unusedCache, "node_modules", "pkg"), { recursive: true });

	const dir = join(home, ".trash-panda");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ preview: false, repoRoots: [join(home, "code")], moduleCacheDirs: [caches], lowMarkPct: 99.9, criticalMarkPct: 0.1 }));

	const env = { ...GIT_ENV, HOME: home, CLAUDE_CODE_TMPDIR: tmpBase };
	for (const name of ["TRASH_PANDA_PLATFORM", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "PLAYWRIGHT_BROWSERS_PATH", "NODE_OPTIONS"]) delete env[name];
	if (WINDOWS) Object.assign(env, { USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: join(home, "AppData", "Local") });
	return {
		home,
		dir,
		env,
		scratchRoot,
		openFile: join(openScratch, "files", "note.txt"),
		finished: { "session worktree": finishedWorktree, "worktree outside .claude/worktrees": elsewhere, "archived session's scratch": archivedScratch, "headless session's scratch": headlessScratch, "developer cache": devCache },
		protectedKinds: { "uncommitted work": uncommitted, "secrets file": secrets, "paused session": paused, "open file": openScratch },
		control: unusedCache,
	};
}

/** A process that holds `file` open from outside its folder until killed; resolves once it runs. */
function holdOpen(file, cwd) {
	const code = `require("node:fs").openSync(${JSON.stringify(file)}, "r"); console.log("ready"); setInterval(() => {}, 1e6)`;
	const child = spawn(process.execPath, ["-e", code], { cwd, stdio: ["ignore", "pipe", "ignore"] });
	return new Promise((res, rej) => {
		child.once("error", rej);
		child.stdout.once("data", () => res(child));
	});
}

const historyLines = (dir) => {
	try {
		return readFileSync(join(dir, "history.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	} catch {
		return [];
	}
};

/** Runs one engine's command line on a seeded home, one class at a time; returns each run's history line. */
async function runEngine(engine, s, classes) {
	const cli = join(engine, "scripts", "claude-leftovers-cleanup.mjs");
	const { lockHolder } = await import(pathToFileURL(join(engine, "src", "triggers.mjs")).href);
	const lines = {};
	for (const cls of classes) {
		const before = historyLines(s.dir).length;
		const r = spawnSync(process.execPath, [cli, "run", "--only", cls], { cwd: engine, env: s.env, encoding: "utf8", timeout: 300_000 });
		assert.equal(r.status, 0, `${engine === ROOT ? "new" : "old"} run --only ${cls}: ${r.stderr}`);
		for (const until = Date.now() + 300_000; (historyLines(s.dir).length === before || lockHolder(s.dir)) && Date.now() < until; ) await sleep(200);
		lines[cls] = historyLines(s.dir).at(-1);
	}
	return lines;
}

test("old-vs-new: the new engine removes every finished kind the old one keeps, and both keep uncommitted work, a secrets file, a paused session and an open file", async () => {
	const base = realpathSync.native(mkdtempSync(join(tmpdir(), "old-vs-new-")));
	const old = oldEngine(join(base, "old-engine"));
	const before = seed(join(base, "a"));
	const after = seed(join(base, "b"));
	const holders = [];
	try {
		for (const s of [before, after]) holders.push(await holdOpen(s.openFile, base));

		// The old engine: every class of it that touches these kinds (it has no developer cache rule).
		const oldRuns = await runEngine(old, before, ["worktrees", "scratch", "caches"]);
		for (const [cls, line] of Object.entries(oldRuns)) assert.equal(line?.errors, 0, `old run --only ${cls}: ${JSON.stringify(line)}`);
		assert.equal(existsSync(before.control), false, "the old engine ran with preview off: it removed the unused module cache");

		// The new engine's report names why each protected item stays, before anything is removed.
		const report = spawnSync(process.execPath, [join(ROOT, "scripts", "claude-leftovers-cleanup.mjs")], { cwd: ROOT, env: after.env, encoding: "utf8", timeout: 300_000 });
		assert.equal(report.status, 0, report.stderr);
		const seen = parseReport(report.stdout, [after.home, realpathSync(after.scratchRoot)]);
		// Windows cannot read another process's open files: the rename probe finds the holder, and the report names a process inside.
		const openReason = WINDOWS ? /a process is inside, or that could not be checked/ : /a process has a file open inside/;
		const want = { "uncommitted work": /uncommitted or untracked files/, "secrets file": /ignored files outside caches/, "paused session": /an unarchived app session names it/, "open file": openReason };
		for (const [kind, path] of Object.entries(after.protectedKinds)) assert.match(seen.keep[path] ?? "(not kept in the report)", want[kind], `new report, ${kind}`);

		const newRuns = await runEngine(ROOT, after, ["worktrees", "scratch", "devcaches", "caches"]);
		for (const [cls, line] of Object.entries(newRuns)) assert.equal(line?.errors, 0, `new run --only ${cls}: ${JSON.stringify(line)}`);

		const oldKept = Object.keys(before.finished).filter((k) => existsSync(before.finished[k]));
		const newKept = Object.keys(after.finished).filter((k) => existsSync(after.finished[k]));
		assert.deepEqual(oldKept, Object.keys(before.finished), "the old engine keeps every finished kind");
		assert.deepEqual(newKept, [], "the new engine removes every finished kind");
		for (const [name, s] of [["old", before], ["new", after]]) {
			const lost = Object.keys(s.protectedKinds).filter((k) => !existsSync(s.protectedKinds[k]));
			assert.deepEqual(lost, [], `the ${name} engine keeps every protected kind`);
		}
		assert.equal(existsSync(after.control), false);
		// A worktree goes; its branch never does.
		assert.equal(git(join(after.home, "code", "app"), "branch", "--list", "finished-work", "feature-work").split("\n").length, 2);
	} finally {
		for (const child of holders) if (child.exitCode === null) await new Promise((res) => (child.once("exit", res), child.kill("SIGKILL")));
	}
});
