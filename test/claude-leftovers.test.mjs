#!/usr/bin/env node
/**
 * test/claude-leftovers.test.mjs — fixture tests for src/claude-leftovers.mjs
 * and scripts/claude-leftovers-cleanup.mjs, the session-start cleanup of
 * Chrome copies, merged repo copies and orphaned scratch.
 *
 * Real files, real git: every case builds its fixture in a temp dir, runs the
 * cleanup with --apply semantics, and checks what is still on disk. Only lsof
 * and ps are faked, through the injected exec.
 *
 * Covered — each keep case must still be on disk after the run:
 *   - Chrome: unopened copies go, old or young; a copy with a file open
 *     inside, a symlink escaping the root, a non-matching name, a root
 *     resolving outside the pattern and the root itself stay; lsof failing
 *     keeps every copy
 *   - repo copies: clean copies with only cache files ignored go once idle,
 *     their branches kept; registry-listed, locked, dirty, untracked, other
 *     ignored files, a detached HEAD no ref holds, the default branch, a live
 *     process inside and the main checkout stay; a missing or unknown-schema
 *     registry or unknown liveness keeps everything
 *   - scratch: an idle session folder goes; a running or paused session's, a
 *     fresh one and a symlink stay
 * Every other keep reason, preview and the settings: rules-proof.test.mjs.
 *
 * Usage:
 *   node test/claude-leftovers.test.mjs
 */

import "./_lib/hermetic-env.mjs";
import { git as sh } from "./_lib/git.mjs";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CHROME_ROOT_RE, PS_BIN, chromeCopyRoots, claudeScratchName, largestFolders, runLeftoversCleanup, summaryLine, sweepScratch } from "../src/claude-leftovers.mjs";
import { LSOF_BIN } from "../src/worktree-liveness.mjs";
import { appendStepSummary } from "./_lib/step-summary.mjs";

const execFileP = promisify(execFile);

// ─── harness ────────────────────────────────────────────────────────────────

const tests = [];
function test(name, fn) {
	tests.push({ name, fn });
}
function assert(cond, msg) {
	if (!cond) throw new Error(msg);
}

const HOUR = 60 * 60 * 1000;
// Every fixture file is "now" in real time; the cleanup runs after the idle time.
const NOW = Date.now() + 31 * 24 * HOUR;
const makeYoung = (p) => utimesSync(p, new Date(NOW - HOUR), new Date(NOW - HOUR));
// Live settings and empty, readable app-session and history folders, so the
// rules may delete; rules-proof.test.mjs covers preview and the records.
const LIVE = { preview: false, lowMarkPct: 20, repoRoots: [] };
function recordDirs(root) {
	const sessionsDir = join(root, "sessions");
	const historyDir = join(root, "history");
	mkdirSync(sessionsDir, { recursive: true });
	mkdirSync(historyDir, { recursive: true });
	return { sessionsDir, historyDir };
}

const base = () => realpathSync(mkdtempSync(join(tmpdir(), "claude-leftovers-")));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The injected exec: lsof answers from `cwds` / `openFiles` (or throws when
 * set to null), ps from `ps`, and git and du run for real.
 */
function fakeExec({ cwds = [], openFiles = [], ps = "" } = {}) {
	return async (cmd, args, opts) => {
		if (cmd === LSOF_BIN) {
			const list = args.includes("cwd") ? cwds : openFiles;
			if (list === null) throw new Error("lsof failed");
			return { stdout: list.map((p, i) => `p${100 + i}\nn${p}`).join("\n") };
		}
		if (cmd === PS_BIN) return { stdout: ps };
		return execFileP(cmd, args, opts);
	};
}

// ─── fixtures ───────────────────────────────────────────────────────────────

function chromeFixture(root) {
	const x = join(root, "X");
	const chromeRoot = join(x, "com.google.Chrome.code_sign_clone");
	mkdirSync(chromeRoot, { recursive: true });
	const copy = (name) => {
		const p = join(chromeRoot, name);
		mkdirSync(join(p, "Google Chrome.app.bundle"), { recursive: true });
		writeFileSync(join(p, "Google Chrome.app.bundle", "binary"), "x".repeat(4096));
		return p;
	};
	const outside = join(root, "outside-keep");
	mkdirSync(outside);
	writeFileSync(join(outside, "precious"), "keep");
	const fx = {
		chromeRoot,
		old: copy("code_sign_clone.OLD111"),
		young: copy("code_sign_clone.YOUNG1"),
		open: copy("code_sign_clone.OPEN11"),
		other: copy("not_a_clone.ZZZ"),
		link: join(chromeRoot, "code_sign_clone.LINK11"),
		outside,
		// A second root whose real path is not the Chrome-copy shape.
		strayRoot: join(x, "org.chromium.Chromium.code_sign_clone"),
	};
	makeYoung(fx.young);
	symlinkSync(outside, fx.link);
	const strayTarget = join(root, "elsewhere");
	mkdirSync(join(strayTarget, "code_sign_clone.STRAY1"), { recursive: true });
	symlinkSync(strayTarget, fx.strayRoot);
	fx.stray = join(strayTarget, "code_sign_clone.STRAY1");
	fx.rootRe = new RegExp(`^${escapeRe(x)}[\\\\/](com\\.google\\.Chrome|org\\.chromium\\.Chromium)\\.code_sign_clone$`);
	return fx;
}

function repoFixture(home) {
	const repo = join(home, "repo");
	mkdirSync(repo);
	sh(repo, "init", "-q", "-b", "trunk");
	writeFileSync(join(repo, ".gitignore"), "node_modules/\n*.log\nbuild/\n");
	writeFileSync(join(repo, "a.txt"), "a\n");
	sh(repo, "add", ".");
	sh(repo, "commit", "-q", "-m", "init");
	const wtRoot = join(repo, ".claude", "worktrees");
	mkdirSync(wtRoot, { recursive: true });
	const wt = (name, { branch = `claude/${name}`, detached = false } = {}) => {
		const path = join(wtRoot, name);
		if (detached) sh(repo, "worktree", "add", "-q", "--detach", path, "trunk");
		else sh(repo, "worktree", "add", "-q", "-b", branch, path, "trunk");
		writeFileSync(join(path, `${name}.txt`), `${name}\n`);
		sh(path, "add", ".");
		sh(path, "commit", "-q", "-m", name);
		return { path, branch };
	};
	const fx = { repo, wtRoot };
	fx.done = wt("done");
	// Merged into the local default branch too, so `git branch -d` may take it.
	sh(repo, "merge", "-q", "--ff-only", fx.done.branch);
	mkdirSync(join(fx.done.path, "node_modules", "pkg"), { recursive: true });
	writeFileSync(join(fx.done.path, "node_modules", "pkg", "index.js"), "1");
	writeFileSync(join(fx.done.path, "node_modules", "pkg", "package.json"), "{}");
	writeFileSync(join(fx.done.path, "node_modules", "top.js"), "2");
	fx.leased = wt("leased");
	fx.pooled = wt("pooled");
	fx.locked = wt("locked");
	sh(repo, "worktree", "lock", fx.locked.path);
	fx.dirty = wt("dirty");
	writeFileSync(join(fx.dirty.path, "a.txt"), "changed\n");
	fx.untracked = wt("untracked");
	writeFileSync(join(fx.untracked.path, "new.txt"), "new\n");
	fx.ignored = wt("ignored");
	writeFileSync(join(fx.ignored.path, "notes.log"), "keep me\n");
	fx.ignoredBuild = wt("ignored-build");
	mkdirSync(join(fx.ignoredBuild.path, "build"));
	writeFileSync(join(fx.ignoredBuild.path, "build", "credentials.env"), "SECRET=1\n");
	// An ignored file under a folder with a cache name that git does not ignore.
	fx.ignoredDeep = wt("ignored-deep");
	mkdirSync(join(fx.ignoredDeep.path, "pkg", "coverage"), { recursive: true });
	writeFileSync(join(fx.ignoredDeep.path, "pkg", "coverage", "keep.log"), "keep me\n");
	fx.detached = wt("detached", { detached: true });
	fx.defaultBranch = wt("default-branch", { branch: "main" });
	fx.live = wt("live");
	fx.young = wt("young");
	makeYoung(join(fx.young.path, "young.txt"));
	fx.registry = join(home, "git-worktrees.json");
	writeFileSync(
		fx.registry,
		JSON.stringify({
			schemaVersion: 2,
			worktrees: {
				leased: { name: "leased", path: fx.leased.path, leasedBy: "local_1", baseRepo: repo },
				pooled: { name: "pooled", path: fx.pooled.path, leasedBy: null, pooledAt: 1, baseRepo: repo },
			},
		}),
	);
	return fx;
}

// Session folders under one project folder: idle ones, a running and a paused session's, a fresh one and a link.
function scratchFixture(root, fx) {
	const scratch = join(root, "claude-scratch");
	const project = join(scratch, claudeScratchName(fx.repo));
	mkdirSync(project, { recursive: true });
	const dir = (name) => {
		const p = join(project, name);
		mkdirSync(join(p, "tasks"), { recursive: true });
		writeFileSync(join(p, "tasks", "out.txt"), "x");
		return p;
	};
	const s = { scratch, gone: dir("gone"), archived: dir("archived"), running: dir("running"), paused: dir("paused"), fresh: dir("fresh"), link: join(project, "linked") };
	makeYoung(join(s.fresh, "tasks", "out.txt"));
	symlinkSync(fx.repo, s.link);
	return s;
}

async function fullRun({ lsofCwds, lsofOpen, registry, gitConfig, setup, ps, wrap = (e) => e } = {}) {
	const root = base();
	const chrome = chromeFixture(root);
	const repo = repoFixture(root);
	if (gitConfig) sh(repo.repo, "config", ...gitConfig);
	setup?.(repo);
	const scratch = scratchFixture(root, repo);
	const records = recordDirs(root);
	writeFileSync(join(records.sessionsDir, "a.json"), JSON.stringify({ cliSessionId: "archived", cwd: join(root, "a"), isArchived: true }));
	writeFileSync(join(records.sessionsDir, "p.json"), JSON.stringify({ cliSessionId: "paused", cwd: join(root, "p"), isArchived: false }));
	const headlessDir = join(root, "headless");
	mkdirSync(headlessDir);
	writeFileSync(join(headlessDir, "1.json"), JSON.stringify({ pid: process.pid, sessionId: "running", cwd: join(root, "r"), entrypoint: "sdk-cli" }));
	const exec = wrap(
		fakeExec({
			cwds: lsofCwds === undefined ? [repo.live.path] : lsofCwds,
			openFiles: lsofOpen === undefined ? [join(chrome.open, "Google Chrome.app.bundle", "binary"), "/usr/lib/dyld"] : lsofOpen,
			ps,
		}),
	);
	const result = await runLeftoversCleanup({
		apply: true,
		now: NOW,
		volume: root,
		deps: {
			execImpl: exec,
			chromeRoots: [chrome.chromeRoot, chrome.strayRoot],
			vmRoots: [],
			chromeRootRe: chrome.rootRe,
			registryPath: registry ?? repo.registry,
			home: root,
			scratchRoot: scratch.scratch,
			settings: LIVE,
			// Space is fine, whatever the test machine's disk holds: the low-space rules are tested apart.
			statfsImpl: () => ({ bavail: 90, blocks: 100, bsize: 1024 ** 3 }),
			uvBin: null,
			playwrightRoot: null,
			headlessDir,
			cacheDir: join(root, "cache"),
			...records,
		},
	});
	return { root, chrome, repo, scratch, result };
}

const branchExists = (repo, branch) => {
	try {
		sh(repo, "rev-parse", "--verify", "-q", `refs/heads/${branch}`);
		return true;
	} catch {
		return false;
	}
};

// ─── the full run ───────────────────────────────────────────────────────────

const main = await fullRun();

test("Chrome: a copy with nothing open inside and no older Chrome running is removed, however young", () => {
	assert(!existsSync(main.chrome.old), "old copy still on disk");
	assert(!existsSync(main.chrome.young), "young copy still on disk");
	assert(main.result.chrome.removed.length === 2, `removed ${main.result.chrome.removed.length}`);
});
for (const k of ["open", "other", "stray"]) {
	test(`Chrome: keeps ${k}`, () => assert(existsSync(main.chrome[k]), `${k} was removed`));
}
test("Chrome: a symlink escaping the root is kept, and its target untouched", () => {
	assert(existsSync(main.chrome.link), "symlink removed");
	assert(readFileSync(join(main.chrome.outside, "precious"), "utf8") === "keep", "target touched");
});
test("Chrome: a process that only names Chromium in its arguments does not keep a copy", async () => {
	const helper = "/Applications/Some App.app/Contents/Frameworks/Some Helper.app/Contents/MacOS/Some Helper --type=renderer --product=Chromium --flag=/x/Google Chrome";
	const r = await fullRun({ ps: `4-00:00:00 ${helper}\n` });
	assert(!existsSync(r.chrome.old), "old copy kept for a non-Chrome process");
});
test("Chrome: a Chrome or Chromium executable started before a copy keeps it", async () => {
	for (const exe of ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium --user-data-dir=/tmp/p"]) {
		const r = await fullRun({ ps: `4-00:00:00 ${exe}\n` });
		assert(existsSync(r.chrome.old), `old copy removed while ${exe} runs`);
	}
});
test("Chrome: the root itself is never removed", () => assert(existsSync(main.chrome.chromeRoot), "root removed"));
test("Chrome: the real pattern accepts a macOS temp root and refuses others", () => {
	assert(CHROME_ROOT_RE.test("/private/var/folders/rf/2sz7hr2d381c_qf09hpd4rrw0000gn/X/com.google.Chrome.code_sign_clone"), "real root refused");
	assert(CHROME_ROOT_RE.test("/private/var/folders/rf/abc/X/org.chromium.Chromium.code_sign_clone"), "chromium root refused");
	for (const bad of ["/var/folders/rf/abc/X/com.google.Chrome.code_sign_clone", "/private/var/folders/rf/abc/T/com.google.Chrome.code_sign_clone", "/private/var/folders/rf/abc/X/com.google.Chrome.code_sign_clone/code_sign_clone.A", "/Us"+"ers/x/X/com.google.Chrome.code_sign_clone"]) {
		assert(!CHROME_ROOT_RE.test(bad), `accepted ${bad}`);
	}
});

test("repo: a clean, unowned, idle copy with only caches ignored is removed and its branch kept", () => {
	assert(!existsSync(main.repo.done.path), "done copy still on disk");
	assert(branchExists(main.repo.repo, main.repo.done.branch), "branch deleted");
	assert(main.result.repos.removed.length === 1, `removed ${main.result.repos.removed.map((r) => r.path)}`);
});
// A file changed within the idle days keeps a copy no session owns.
for (const k of ["young", "leased", "pooled", "locked", "dirty", "untracked", "ignored", "ignoredBuild", "ignoredDeep", "defaultBranch", "live"]) {
	test(`repo: keeps ${k}`, () => {
		assert(existsSync(join(main.repo[k].path, ".git")), `${k} copy removed`);
		assert(branchExists(main.repo.repo, main.repo[k].branch), `${k} branch deleted`);
	});
}
test("repo: a detached copy no ref holds stays", () => assert(existsSync(join(main.repo.detached.path, ".git")), "detached copy removed"));
// Every import the session-start script reaches must be a Node built-in or a
// repo file: it runs from session copies that have no packages installed yet,
// where one bare package import crashed it before it could do anything.
test("the session-start script loads with no installed packages", () => {
	const seen = new Set();
	const bare = [];
	const walk = (file) => {
		if (seen.has(file)) return;
		seen.add(file);
		const src = readFileSync(file, "utf8");
		for (const m of src.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm)) {
			const spec = m[1] ?? m[2];
			if (isBuiltin(spec)) continue;
			if (spec.startsWith(".")) walk(join(file, "..", spec));
			else bare.push(`${file.split("/").slice(-2).join("/")} imports ${spec}`);
		}
	};
	walk(realpathSync(fileURLToPath(new URL("../scripts/claude-leftovers-cleanup.mjs", import.meta.url))));
	assert(bare.length === 0, bare.join("; "));
});
test("repo: the main checkout stays", () => assert(existsSync(join(main.repo.repo, ".git")), "main checkout gone"));

test("scratch: an idle folder no session owns, and an archived session's, are removed", () => {
	assert(!existsSync(main.scratch.gone), "unowned scratch still on disk");
	assert(!existsSync(main.scratch.archived), "archived scratch still on disk");
});
for (const k of ["running", "paused", "fresh", "link"]) {
	test(`scratch: keeps ${k}`, () => assert(existsSync(main.scratch[k]), `${k} removed`));
}
test("scratch: a symlink's target is untouched", () => assert(existsSync(join(main.repo.repo, ".git")), "symlink target touched"));

test("the run records a du upper bound and a free-space delta", () => {
	// The macOS part sizes with du, which Windows does not have.
	assert(main.result.duBytes > 0 || process.platform === "win32", "no du bytes");
	assert(typeof main.result.dfDeltaBytes === "number", "no df delta");
});

// ─── fail-closed runs ───────────────────────────────────────────────────────

test("lsof failing for open files keeps every Chrome copy", async () => {
	const r = await fullRun({ lsofOpen: null });
	assert(existsSync(r.chrome.old), "old copy removed without lsof");
	assert(r.result.chrome.skipped === "lsof failed", r.result.chrome.skipped);
});
test("lsof failing for working directories keeps every repo copy", async () => {
	const r = await fullRun({ lsofCwds: null });
	assert(existsSync(r.repo.done.path), "done copy removed without liveness");
});
test("a missing registry turns the repo rules off", async () => {
	const r = await fullRun({ registry: "/nonexistent/git-worktrees.json" });
	assert(existsSync(r.repo.done.path), "done copy removed with no registry");
	assert(/no readable app worktree registry/.test(r.result.repos.skipped), r.result.repos.skipped);
});
test("an unknown registry schema turns the repo rule off", async () => {
	const root = base();
	const reg = join(root, "reg.json");
	writeFileSync(reg, JSON.stringify({ schemaVersion: 3, worktrees: {} }));
	const r = await fullRun({ registry: reg });
	assert(existsSync(r.repo.done.path) && existsSync(r.scratch.gone), "removed under unknown schema");
});

// ─── one git status per copy, on any git config ─────────────────────────────

// The repo sets status.showUntrackedFiles=no, the setting that hid untracked
// and ignored files from a plain `git status`.
const statusCalls = [];
const hidden = await fullRun({
	gitConfig: ["status.showUntrackedFiles", "no"],
	wrap: (exec) => async (cmd, args, opts) => {
		const res = await exec(cmd, args, opts);
		if (cmd === "git" && args.includes("status")) statusCalls.push({ path: args[args.indexOf("-C") + 1], args, stdout: String(res.stdout) });
		return res;
	},
});
test("hidden untracked files: the untracked copy and the ignored .env copy stay, the clean copy goes", () => {
	for (const k of ["untracked", "ignored", "ignoredBuild", "ignoredDeep"]) assert(existsSync(join(hidden.repo[k].path, ".git")), `${k} copy removed`);
	assert(!existsSync(hidden.repo.done.path), "clean copy still on disk");
});
test("each candidate copy runs one git status per look, with an explicit untracked mode", () => {
	const perPath = new Map();
	for (const c of statusCalls) perPath.set(c.path, (perPath.get(c.path) ?? 0) + 1);
	assert(perPath.has(hidden.repo.done.path) && perPath.has(hidden.repo.untracked.path), `scanned ${[...perPath.keys()]}`);
	// A removed copy is looked at twice: once in the sweep, once in the recheck just before its delete.
	const removed = new Set(hidden.result.repos.removed.map((r) => r.path));
	for (const [p, n] of perPath) assert(n === (removed.has(p) ? 2 : 1), `${p}: ${n} status runs`);
	for (const c of statusCalls) assert(c.args.includes("--untracked-files=all"), c.args.join(" "));
});
test("an ignored folder of several files is one entry of the scan", () => {
	const done = statusCalls.find((c) => c.path === hidden.repo.done.path);
	const lines = done.stdout.split("\0").filter(Boolean);
	assert(lines.length === 1 && lines[0] === "!! node_modules/", JSON.stringify(lines));
});
test("a copy whose git status fails is kept", async () => {
	const r = await fullRun({
		wrap: (exec) => async (cmd, args, opts) => {
			if (cmd === "git" && args.includes("status") && /[\\/]done$/.test(args[args.indexOf("-C") + 1])) throw new Error("git status failed");
			return exec(cmd, args, opts);
		},
	});
	assert(existsSync(join(r.repo.done.path, ".git")), "done copy removed although its status failed");
	assert(r.result.repos.kept.some((k) => k.path === r.repo.done.path && k.reason === "uncommitted or untracked files"), JSON.stringify(r.result.repos.kept));
});

test("a done copy whose only ignored entries are caches under folder names with a space or an accent is removed", async () => {
	const r = await fullRun({
		setup: (fx) => {
			for (const dir of ["my pkg", "caf\u00e9"]) {
				mkdirSync(join(fx.done.path, dir, "node_modules"), { recursive: true });
				writeFileSync(join(fx.done.path, dir, "node_modules", "x.js"), "1");
			}
		},
	});
	assert(!existsSync(r.repo.done.path), `done copy kept: ${JSON.stringify(r.result.repos.kept.filter((k) => k.path === r.repo.done.path))}`);
});

// ─── Chrome roots, scratch, largest folders ─────────────────────────────

test("the Chrome roots come from the user temp folder's parent", () => {
	const roots = chromeCopyRoots({ execFileSyncImpl: () => "/private/var/folders/ab/xyz/T/\n" });
	const x = join("/private/var/folders/ab/xyz", "X");
	assert(roots.join("|") === `${join(x, "com.google.Chrome.code_sign_clone")}|${join(x, "org.chromium.Chromium.code_sign_clone")}`, roots.join("|"));
	assert(chromeCopyRoots({ execFileSyncImpl: () => { throw new Error("no getconf"); } }).length === 0, "getconf failure must give no roots");
});
test("a missing scratch folder skips the scratch rule", async () => {
	const r = await sweepScratch({ scratchRoot: "/nonexistent/claude-0" });
	assert(r.skipped === "no scratch folder" && r.removed.length === 0, JSON.stringify(r));
});
test("the largest-folders scan returns the top three of a code folder's top level", async () => {
	// The macOS part sizes with du, which Windows does not have.
	if (process.platform === "win32") return;
	const root = base();
	for (const [name, kb] of [["one", 1], ["two", 300], ["three", 200], ["four", 100]]) {
		mkdirSync(join(root, name));
		writeFileSync(join(root, name, "f"), "x".repeat(kb * 1024));
	}
	const top = await largestFolders(root);
	assert(top.map((t) => basename(t.path)).join(",") === "two,three,four", JSON.stringify(top));
});

// ─── summary ──────────────────────────────────────────────────────────────

console.log("\nclaude-leftovers:");
let passed = 0;
let failed = 0;
const failures = [];
for (const t of tests) {
	try {
		await t.fn();
		passed += 1;
		console.log(`  \x1b[32m✓\x1b[0m ${t.name}`);
	} catch (e) {
		failed += 1;
		failures.push({ name: t.name, reason: e.message });
		console.log(`  \x1b[31m✗\x1b[0m ${t.name}\n    ${e.message}`);
	}
}
console.log(`\n${passed}/${tests.length} passed`);
if (failures.length > 0) {
	console.log("\nFailures:");
	for (const f of failures) console.log(`  ${f.name}: ${f.reason}`);
}
appendStepSummary({ title: "claude-leftovers", total: tests.length, passed, failed, failures });
process.exit(failed === 0 ? 0 : 1);
