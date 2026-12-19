#!/usr/bin/env node
/**
 * scripts/e2e.mjs — the end-to-end check scripts/ci-platform.mjs runs after the
 * suite, on each supported system. It seeds a home folder with one repository
 * and three session worktrees (one merged and clean, one with a live process
 * inside, one with uncommitted work), two scratch folders and two module caches,
 * then runs the real command line against it: the report first, then one real
 * run for each class. It passes when exactly the items that may go are removed
 * and every other one is kept with its reason.
 *
 * Only the seeded home is cleaned: each run is limited to one class (`--only`),
 * and a fake `gh` in the seeded home answers for the merged pull request. On
 * Linux and Windows in GitHub Actions it also installs the real job (a systemd
 * timer, a scheduled task) with `setup`, checks that it is there and takes it
 * out with `remove`. On Windows the live worktree's process holds a file open
 * inside it (Windows has no cheap read of a working folder), and `update` runs
 * npm from a global install, which must not need a shell.
 *
 * Exits 0 when every check passed, 1 otherwise.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { platform, within } from "../src/platform/index.mjs";
import { lockHolder } from "../src/triggers.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "scripts", "claude-leftovers-cleanup.mjs");
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=e2e@example.invalid", "-c", "user.name=e2e", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
// The folder name Claude derives from a working directory (src/claude-leftovers.mjs).
const scratchName = (p) => p.replace(/[^a-zA-Z0-9]/g, "-");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MERGED_PR = 7;
const WINDOWS = process.platform === "win32";

/** The real job on each system that has one: what it is, and the file setup writes for it. */
const JOBS = {
	linux: { name: "a systemd user timer", file: (home) => join(home, ".config", "systemd", "user", "trash-panda-tick.timer") },
	win32: { name: "a scheduled task", file: (home) => join(home, ".trash-panda", "trash-panda-tick.xml") },
};

/** The fake gh: no open pull request, and one merged one for `branch` at `sha`. */
export const fakeGh = (branch, sha) => `#!${process.execPath}
const a = process.argv.slice(2);
const head = a[a.indexOf("--head") + 1];
const merged = a.includes("merged") && head === ${JSON.stringify(branch)};
console.log(JSON.stringify(merged ? [{ number: ${MERGED_PR}, mergedAt: "2026-01-01T00:00:00Z", headRefOid: ${JSON.stringify(sha)} }] : []));
`;

/**
 * Windows starts only a real program for gh (a script needs a shell): gh.exe is
 * a copy of node.exe, and a preload in NODE_OPTIONS answers as the fake gh when
 * the program is named gh.exe, and does nothing in any other Node.
 */
export function fakeGhExe(bin, script) {
	execFileSync(process.execPath, ["-e", `require("node:fs").copyFileSync(process.execPath, ${JSON.stringify(join(bin, "gh.exe"))})`]);
	const preload = join(bin, "gh-preload.cjs");
	writeFileSync(preload, `if (require("node:path").basename(process.execPath).toLowerCase() === "gh.exe") { process.argv.splice(1, 0, "gh"); ${script.split("\n").slice(1).join("\n")}; process.exit(0); }\n`);
	return `--require ${JSON.stringify(preload)}`;
}

/** Seed everything under a new folder; returns the paths, the expected outcome and the CLI's environment. */
function seed(base) {
	const home = join(base, "home");
	const repo = join(home, "code", "app");
	const wtRoot = join(repo, ".claude", "worktrees");
	mkdirSync(wtRoot, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, "README.md"), "app\n");
	git(repo, "add", "README.md");
	git(repo, "commit", "-q", "-m", "start");
	const wt = (name, branch) => {
		git(repo, "worktree", "add", "-q", "-b", branch, join(wtRoot, name));
		return join(wtRoot, name);
	};
	const merged = wt("merged", "merged-work");
	writeFileSync(join(merged, "done.txt"), "done\n");
	git(merged, "add", "done.txt");
	git(merged, "commit", "-q", "-m", "done");
	const live = wt("live", "live-work");
	const dirty = wt("dirty", "dirty-work");
	writeFileSync(join(dirty, "README.md"), "changed\n");

	// The Claude desktop app's records: a readable registry naming no copy, and no session.
	const appData = join(home, "AppData", "Roaming");
	const app = { linux: join(home, ".config", "Claude"), win32: join(appData, "Claude") }[process.platform] ?? join(home, "Library", "Application Support", "Claude");
	mkdirSync(join(app, "claude-code-sessions"), { recursive: true });
	writeFileSync(join(app, "git-worktrees.json"), JSON.stringify({ schemaVersion: 2, worktrees: {} }));

	const bin = join(home, ".local", "bin");
	mkdirSync(bin, { recursive: true });
	const gh = fakeGh("merged-work", git(merged, "rev-parse", "HEAD"));
	const nodeOptions = WINDOWS ? fakeGhExe(bin, gh) : null;
	if (!WINDOWS) {
		writeFileSync(join(bin, "gh"), gh);
		chmodSync(join(bin, "gh"), 0o755);
	}

	// Scratch folders of two worktrees that are gone: one whose Claude history is gone too, one that can resume.
	const tmpBase = join(base, "claude-tmp");
	const scratchRoot = { linux: join(tmpBase, `claude-${process.getuid?.()}`), win32: join(tmpBase, "claude-0") }[process.platform] ?? `/private/tmp/claude-${process.getuid()}`;
	const goneScratch = join(scratchRoot, scratchName(join(wtRoot, "gone-one")));
	const resumable = join(scratchRoot, scratchName(join(wtRoot, "gone-two")));
	for (const s of [goneScratch, resumable]) mkdirSync(join(s, "files"), { recursive: true });
	mkdirSync(join(home, ".claude", "projects", scratchName(join(wtRoot, "gone-two"))), { recursive: true });

	// Two module caches: one nothing needs, one the repository links to.
	const caches = join(home, "module-cache");
	const unused = join(caches, "aaaaaaaa11");
	const linked = join(caches, "bbbbbbbb22");
	for (const c of [unused, linked]) mkdirSync(join(c, "node_modules", "pkg"), { recursive: true });
	// A junction on Windows, which needs no admin rights, as npm and Claude Code make there.
	symlinkSync(join(linked, "node_modules"), join(repo, "node_modules"), "junction");

	const dir = join(home, ".trash-panda");
	mkdirSync(dir, { recursive: true });
	const settings = { preview: true, repoRoots: [join(home, "code")], moduleCacheDirs: [caches], lowMarkPct: 0.2, criticalMarkPct: 0.1 };
	writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));

	const env = { ...GIT_ENV, HOME: home, PATH: `${bin}${delimiter}${process.env.PATH}`, CLAUDE_CODE_TMPDIR: tmpBase, TRASH_PANDA_NO_USER_TEMP: "1" };
	for (const name of ["TRASH_PANDA_PLATFORM", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "PLAYWRIGHT_BROWSERS_PATH", "NODE_OPTIONS"]) delete env[name];
	// Windows reads the home folder from USERPROFILE and the app's folders from APPDATA and LOCALAPPDATA.
	if (WINDOWS) Object.assign(env, { USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: join(home, "AppData", "Local"), NODE_OPTIONS: nodeOptions });
	return {
		home,
		dir,
		repo,
		live,
		base,
		scratchRoot,
		settings,
		env,
		seeded: [goneScratch, resumable],
		// Per class: what goes, with its reason, and what stays, with its reason.
		classes: {
			worktrees: { go: { [merged]: `merged in pull request ${MERGED_PR}` }, keep: { [live]: "a process is inside, or that could not be checked", [dirty]: "uncommitted or untracked files" } },
			scratch: { go: { [goneScratch]: "its worktree and its Claude history are gone, and nothing uses it" }, keep: { [resumable]: "its session can still resume" } },
			caches: { go: { [unused]: "no repository links to it, no lockfile hash needs it, and nothing uses it" }, keep: { [linked]: "a repository links to it" } },
		},
	};
}

const cli = (args, env) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, env, encoding: "utf8", timeout: 300_000 });

/** The report's `keep` and `would remove` lines for paths under `roots`, as { go: {path: reason}, keep: {path: reason} }. */
export function parseReport(stdout, roots) {
	const out = { go: {}, keep: {} };
	const ours = (p) => roots.some((r) => within(p, r));
	for (const line of stdout.split("\n")) {
		const keep = /^ {2}keep (.+?): (.+)$/.exec(line);
		const go = /^ {2}would remove (.+?) \([^)]*\): (.+)$/.exec(line);
		if (keep && ours(keep[1])) out.keep[keep[1]] = keep[2];
		if (go && ours(go[1])) out.go[go[1]] = go[2];
	}
	return out;
}

/** The lines of history.jsonl as objects. */
const history = (dir) => {
	try {
		return readFileSync(join(dir, "history.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	} catch {
		return [];
	}
};

/**
 * One child that sits in `dir` until it is killed; resolves once it runs. On
 * Windows it holds a file open in `dir` from outside, the case Windows can see.
 */
function sitter(dir, outside) {
	const code = WINDOWS ? `require("node:fs").openSync(${JSON.stringify(join(dir, "README.md"))}, "r"); console.log("ready"); setInterval(() => {}, 1e6)` : 'console.log("ready"); setInterval(() => {}, 1e6)';
	const child = spawn(process.execPath, ["-e", code], { cwd: WINDOWS ? outside : dir, stdio: ["ignore", "pipe", "ignore"] });
	return new Promise((res, rej) => {
		child.once("error", rej);
		child.stdout.once("data", () => res(child));
	});
}

/**
 * The real job (`system`: linux or win32): setup installs it and it is loaded;
 * remove takes it out. `run` is the command line (a test fakes it); the problems
 * found go to `fail`.
 */
export function checkJob({ fail, log, run = cli, home = homedir(), system = process.platform }) {
	const kind = JOBS[system];
	const env = { ...process.env };
	delete env.TRASH_PANDA_PLATFORM;
	const job = () => JSON.parse(run(["diagnose", "--json"], env).stdout).job;
	const set = run(["setup"], env);
	if (set.status !== 0) return fail(`setup exited ${set.status}: ${set.stderr.trim()}`);
	log(`setup: ${set.stdout.trim()}`);
	const on = job();
	if (!on.installed || !on.loaded) fail(`after setup the job is ${JSON.stringify(on)}, want installed and loaded`);
	const off = run(["remove"], env);
	if (off.status !== 0) fail(`remove exited ${off.status}: ${off.stderr.trim()}`);
	const after = job();
	if (after.installed || after.loaded) fail(`after remove the job is ${JSON.stringify(after)}, want neither`);
	if (existsSync(kind.file(home))) fail(`after remove the ${system === "linux" ? "timer" : "task"} file is still there`);
	log(`job: installed and loaded as ${kind.name}, then removed`);
}

/**
 * Pack this copy, install it globally into a new prefix with npm (run by Node,
 * as the platform runs it), then run `update` from that install: it reads the
 * newest version with npm, and updates when one is newer. It must exit 0.
 */
export function checkUpdate({ fail, log, base, env, run = spawnSync }) {
	const [node, ...npm] = platform.npmCommand(process.execPath);
	const prefix = join(base, "prefix");
	const step = (what, args) => {
		const r = run(node, args, { cwd: base, env, encoding: "utf8", timeout: 600_000 });
		if (r.status !== 0) fail(`${what} exited ${r.status}: ${String(r.stderr || r.error || "").trim().split("\n").at(-1)}`);
		return r;
	};
	const packed = step("npm pack", [...npm, "pack", ROOT, "--pack-destination", base, "--ignore-scripts", "--silent"]).stdout?.trim().split("\n").at(-1);
	if (!packed) return;
	step("npm install", [...npm, "install", "--global", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", join(base, packed)]);
	const installed = join(platform.globalModulesDir(prefix), "@oficiallyakshay", "trash-panda", "scripts", "claude-leftovers-cleanup.mjs");
	const r = step("update", [installed, "update"]);
	if (r.status === 0) log(`update: ${r.stdout.trim().split("\n").at(-1)} (npm ran as ${node === process.execPath ? "node npm-cli.js" : node})`);
}

/** Each path of `want` whose reason in `seen` differs, and each path of `seen` not in `want`, as problem lines. */
const differences = (what, seen, want) => [
	...Object.entries(want).filter(([p, r]) => seen[p] !== r).map(([p, r]) => `${what} ${p}: got ${JSON.stringify(seen[p] ?? null)}, want ${JSON.stringify(r)}`),
	...Object.keys(seen).filter((p) => !(p in want)).map((p) => `unexpected ${what} ${p}: ${seen[p]}`),
];

/**
 * Seed, report, run each class for real, then check the job where `job` says.
 * `run` is the command line and `waitMs` how long a run may take; a test changes both.
 */
export async function main({ log = console.log, err = console.error, run = cli, job = Object.hasOwn(JOBS, process.platform) && process.env.GITHUB_ACTIONS === "true", update = WINDOWS, waitMs = 300_000 } = {}) {
	const problems = [];
	const fail = (p) => (problems.push(p), err(`e2e: ${p}`));
	// The long form on Windows (no 8.3 RUNNER~1), as git prints it.
	const base = realpathSync.native(mkdtempSync(join(tmpdir(), "tp-e2e-")));
	let child = null;
	let s = null;
	try {
		s = seed(base);
		child = await sitter(s.live, s.base);

		// 1. The report: what each class would remove and what it keeps, with why.
		const report = run([], s.env);
		if (report.status !== 0) fail(`the report exited ${report.status}: ${report.stderr.trim()}`);
		const seen = parseReport(report.stdout, [s.home, realpathSync(s.scratchRoot)]);
		const want = { go: {}, keep: {} };
		for (const c of Object.values(s.classes)) {
			Object.assign(want.go, c.go);
			Object.assign(want.keep, c.keep);
		}
		for (const p of [...differences("would remove", seen.go, want.go), ...differences("keep", seen.keep, want.keep)]) fail(`report: ${p}`);
		log(`report: ${Object.keys(seen.go).length} would go, ${Object.keys(seen.keep).length} kept, each with its reason`);

		// 2. Real runs, one class each, with preview off.
		writeFileSync(join(s.dir, "settings.json"), JSON.stringify({ ...s.settings, preview: false }));
		for (const [cls, { go, keep }] of Object.entries(s.classes)) {
			const before = history(s.dir).length;
			const started = run(["run", "--only", cls], s.env);
			if (started.status !== 0) fail(`run --only ${cls} exited ${started.status}: ${started.stderr.trim()}`);
			// The run writes its history line, then lets go of the lock: wait for both before the next start.
			for (const until = Date.now() + waitMs; started.status === 0 && (history(s.dir).length === before || lockHolder(s.dir)) && Date.now() < until; ) await sleep(200);
			const last = history(s.dir).length > before ? history(s.dir).at(-1) : { removed: "no history line", errors: "no history line" };
			if (last.removed !== Object.keys(go).length || last.errors !== 0) fail(`run --only ${cls}: removed ${last.removed} with ${last.errors} errors, want ${Object.keys(go).length} with 0`);
			for (const p of Object.keys(go).filter((p) => existsSync(p))) fail(`run --only ${cls}: ${p} is still there`);
			for (const p of Object.keys(keep).filter((p) => !existsSync(p))) fail(`run --only ${cls}: ${p} was removed`);
			log(`run --only ${cls}: ${Object.keys(go).length} to remove, ${Object.keys(keep).length} to keep`);
		}
		// A worktree goes; its branch never does.
		if (spawnSync("git", ["-C", s.repo, "rev-parse", "--verify", "-q", "merged-work"], { env: GIT_ENV }).status !== 0) fail("the merged worktree's branch is gone");

		// 3. The background job, on Linux and Windows in GitHub Actions: it installs a real job.
		if (job) checkJob({ fail, log });
		else log("job: not checked here (Linux and Windows in GitHub Actions only)");

		// 4. On Windows, `update` from a global install runs npm through Node, with no shell.
		if (update) checkUpdate({ fail, log, base: s.base, env: s.env });
	} catch (e) {
		fail(e.stack ?? String(e));
	} finally {
		// Windows keeps a folder while the process that holds a file in it runs: wait for the end.
		if (child && child.exitCode === null) await new Promise((res) => (child.once("exit", res), child.kill("SIGKILL")));
		for (const p of s?.seeded ?? []) rmSync(p, { recursive: true, force: true });
		rmSync(base, { recursive: true, force: true, maxRetries: 5 });
	}
	log(problems.length ? `e2e: ${problems.length} problems` : "e2e: passed");
	return problems.length ? 1 : 0;
}

if (realpathSync(process.argv[1] ?? ".") === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main();
