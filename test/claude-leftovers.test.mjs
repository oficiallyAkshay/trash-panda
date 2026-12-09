#!/usr/bin/env node
/**
 * test/claude-leftovers.test.mjs — fixture tests for src/claude-leftovers.mjs
 * and scripts/claude-leftovers-cleanup.mjs, the session-start cleanup of
 * Chrome copies, merged repo copies and orphaned scratch.
 *
 * Real files, real git: every case builds its fixture in a temp dir, runs the
 * cleanup with --apply semantics, and checks what is still on disk. Only lsof
 * and gh are faked, through the injected exec.
 *
 * Covered — each keep case must still be on disk after the run:
 *   - Chrome: unopened copies go, old or young; a copy with a file open
 *     inside, a symlink escaping the root, a non-matching name, a root
 *     resolving outside the pattern and the root itself stay; lsof failing
 *     keeps every copy
 *   - repo copies: merged copies with only cache files ignored go, old or
 *     young, their branches kept; registry-listed (leased and pooled), locked,
 *     dirty, untracked, other ignored files, detached HEAD, the default branch,
 *     commits beyond the PR head, gh failure, zero or two merged PRs, one
 *     merged PR with no usable merge time, a live process inside and the main
 *     checkout stay; a missing or unknown-schema registry or unknown liveness
 *     keeps everything; with status.showUntrackedFiles=no the untracked and
 *     ignored copies still stay, each copy runs one git status, and a failed
 *     status keeps the copy
 *   - repo roots: on low space a clean pushed copy goes with no merged pull
 *     request; dirty, unpushed and app-owned copies stay; the summary counts
 *     per repository
 *   - scratch: a gone copy's folders go, old or young; a live copy's, a live
 *     copy's subfolder's, an unrelated one and a symlink stay
 * Every other keep reason, preview and the settings: rules-proof.test.mjs.
 *   - the run lock (dead or unreadable reclaimed, live respected at any age),
 *     the hook's start, and the low-space lines (in percent of the disk)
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
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { acquireRunLock, isDue, nextState, readState, runOnce, sessionStart } from "../scripts/claude-leftovers-cleanup.mjs";
import { CHROME_ROOT_RE, PS_BIN, chromeCopyRoots, claudeScratchName, findGh, largestFolders, runLeftoversCleanup, summaryLine, sweepScratch } from "../src/claude-leftovers.mjs";
import { reportOnly } from "../src/triggers.mjs";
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
// Every fixture file is "now" in real time; the cleanup runs three days later,
// so a file is young only when a case dates it forward on purpose.
const NOW = Date.now() + 72 * HOUR;
const makeYoung = (p) => utimesSync(p, new Date(NOW - HOUR), new Date(NOW - HOUR));
// Dates a whole tree back past the 7-day scratch floor.
function makeAncient(dir) {
	const t = new Date(NOW - 10 * 24 * HOUR);
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, ent.name);
		if (ent.isDirectory()) makeAncient(p);
		if (!ent.isSymbolicLink()) utimesSync(p, t, t);
	}
	utimesSync(dir, t, t);
}
const FAKE_GH = "/fake/bin/gh";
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
 * set to null), ps with no process, gh from `prs[branch]` for merged pull
 * requests (an array, or "fail") and with none open unless it fails, and git
 * and du run for real.
 */
function fakeExec({ cwds = [], openFiles = [], prs = {}, ps = "" } = {}) {
	return async (cmd, args, opts) => {
		if (cmd === LSOF_BIN) {
			const cwdPass = args.includes("cwd");
			const list = cwdPass ? cwds : openFiles;
			if (list === null) throw new Error("lsof failed");
			return { stdout: list.map((p, i) => `p${100 + i}\nn${p}`).join("\n") };
		}
		if (cmd === PS_BIN) return { stdout: ps };
		if (cmd === FAKE_GH) {
			const branch = args[args.indexOf("--head") + 1];
			const isOpen = args[args.indexOf("--state") + 1] === "open";
			const rows = isOpen && prs[branch] !== "fail" ? [] : prs[branch];
			if (rows === "fail" || rows === undefined) throw new Error("gh: not logged in");
			return { stdout: JSON.stringify(rows) };
		}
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
	fx.rootRe = new RegExp(`^${escapeRe(x)}/(com\\.google\\.Chrome|org\\.chromium\\.Chromium)\\.code_sign_clone$`);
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
	const prs = {};
	const wt = (name, { branch = `claude/${name}`, merged = true, detached = false } = {}) => {
		const path = join(wtRoot, name);
		if (detached) sh(repo, "worktree", "add", "-q", "--detach", path, "trunk");
		else sh(repo, "worktree", "add", "-q", "-b", branch, path, "trunk");
		writeFileSync(join(path, `${name}.txt`), `${name}\n`);
		sh(path, "add", ".");
		sh(path, "commit", "-q", "-m", name);
		const head = sh(path, "rev-parse", "HEAD");
		if (merged && !detached) prs[branch] = [{ number: 1000 + Object.keys(prs).length, mergedAt: "2026-10-01T00:00:00Z", headRefOid: head }];
		return { path, branch, head };
	};
	const fx = { repo, wtRoot, prs };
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
	fx.beyond = wt("beyond");
	prs[fx.beyond.branch][0].headRefOid = sh(fx.beyond.path, "rev-parse", "HEAD~1");
	fx.ghFail = wt("gh-fail");
	prs[fx.ghFail.branch] = "fail";
	fx.twoPrs = wt("two-prs");
	prs[fx.twoPrs.branch].push({ ...prs[fx.twoPrs.branch][0], number: 9 });
	fx.noPrs = wt("no-prs");
	prs[fx.noPrs.branch] = [];
	fx.noMergedAt = wt("no-merged-at");
	prs[fx.noMergedAt.branch][0].mergedAt = null;
	fx.live = wt("live");
	fx.young = wt("young");
	makeYoung(join(fx.young.path, "young.txt"));
	makeAncient(fx.leased.path);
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

function scratchFixture(root, fx) {
	const scratch = join(root, "claude-scratch");
	mkdirSync(scratch);
	const dir = (name) => {
		const p = join(scratch, name);
		mkdirSync(join(p, "tasks"), { recursive: true });
		writeFileSync(join(p, "tasks", "out.txt"), "x");
		return p;
	};
	const s = {
		scratch,
		gone: dir(claudeScratchName(join(fx.wtRoot, "long-gone-1a2b3c"))),
		goneYoung: dir(claudeScratchName(join(fx.wtRoot, "recently-gone"))),
		liveCopy: dir(claudeScratchName(fx.leased.path)),
		liveSub: dir(claudeScratchName(join(fx.locked.path, "subfolder"))),
		unrelated: dir(claudeScratchName(join(root, "somewhere-else"))),
		doneCopy: dir(claudeScratchName(fx.done.path)),
		link: join(scratch, claudeScratchName(join(fx.wtRoot, "linked-gone"))),
	};
	for (const k of ["gone", "liveCopy", "liveSub", "unrelated", "doneCopy"]) makeAncient(s[k]);
	makeYoung(join(s.goneYoung, "tasks", "out.txt"));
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
	const exec = wrap(
		fakeExec({
			cwds: lsofCwds === undefined ? [repo.live.path] : lsofCwds,
			openFiles: lsofOpen === undefined ? [join(chrome.open, "Google Chrome.app.bundle", "binary"), "/usr/lib/dyld"] : lsofOpen,
			prs: repo.prs,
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
			gh: FAKE_GH,
			home: root,
			scratchRoot: scratch.scratch,
			settings: LIVE,
			// Space is fine, whatever the test machine's disk holds: the low-space rules are tested apart.
			statfsImpl: () => ({ bavail: 90, blocks: 100, bsize: 1024 ** 3 }),
			uvBin: null,
			playwrightRoot: null,
			...recordDirs(root),
		},
	});
	return { root, chrome, repo, scratch, result };
}

// Two repositories under a code folder, neither named by the app registry: the
// first holds a clean pushed copy, a dirty one, one with an unpushed commit and
// one the app owns; the second (a level deeper) holds one clean pushed copy.
function codeFolderFixture(root) {
	const codeRoot = join(root, "code");
	const makeRepo = (rel, names) => {
		const repo = join(codeRoot, rel);
		mkdirSync(repo, { recursive: true });
		const remote = join(root, "remotes", `${rel.replace(/\//g, "-")}.git`);
		mkdirSync(remote, { recursive: true });
		execFileSync("git", ["init", "-q", "--bare", remote]);
		sh(repo, "init", "-q", "-b", "trunk");
		writeFileSync(join(repo, "a.txt"), "a\n");
		sh(repo, "add", ".");
		sh(repo, "commit", "-q", "-m", "init");
		sh(repo, "remote", "add", "origin", remote);
		sh(repo, "push", "-q", "origin", "trunk");
		const wtRoot = join(repo, ".claude", "worktrees");
		mkdirSync(wtRoot, { recursive: true });
		const out = { repo };
		for (const name of names) {
			const path = join(wtRoot, name);
			sh(repo, "worktree", "add", "-q", "-b", `claude/${name}`, path, "trunk");
			writeFileSync(join(path, `${name}.txt`), `${name}\n`);
			sh(path, "add", ".");
			sh(path, "commit", "-q", "-m", name);
			if (name !== "unpushed") sh(repo, "push", "-q", "origin", `claude/${name}`);
			out[name] = { path, branch: `claude/${name}` };
		}
		if (out.dirty) writeFileSync(join(out.dirty.path, "a.txt"), "changed\n");
		return out;
	};
	const app = makeRepo("app", ["clean", "dirty", "unpushed", "owned"]);
	const other = makeRepo("group/other", ["clean"]);
	const registry = join(root, "code-registry.json");
	writeFileSync(registry, JSON.stringify({ schemaVersion: 2, worktrees: { owned: { name: "owned", path: app.owned.path, leasedBy: "local_1", baseRepo: app.repo } } }));
	return { codeRoot, app, other, registry };
}

// Space is low and gh finds no merged pull request for any copy, so a clean
// copy with every commit on its live remote goes by the low-space rule.
async function codeFolderRun({ registry } = {}) {
	const root = base();
	const fx = codeFolderFixture(root);
	const prs = Object.fromEntries(["clean", "dirty", "unpushed", "owned"].map((n) => [`claude/${n}`, []]));
	const result = await runLeftoversCleanup({
		apply: true,
		now: NOW,
		volume: root,
		deps: {
			execImpl: fakeExec({ prs }),
			chromeRoots: [],
			vmRoots: [],
			registryPath: registry ?? fx.registry,
			gh: FAKE_GH,
			home: root,
			scratchRoot: join(root, "no-scratch"),
			settings: { ...LIVE, repoRoots: [fx.codeRoot] },
			statfsImpl: () => ({ bavail: 5, blocks: 100, bsize: 1024 ** 3 }),
			uvBin: null,
			playwrightRoot: null,
			...recordDirs(root),
		},
	});
	return { root, fx, result };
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

test("repo: a merged, clean, unowned copy with only caches ignored is removed, however young, and its branch kept", () => {
	assert(!existsSync(main.repo.done.path), "done copy still on disk");
	assert(!existsSync(main.repo.young.path), "young copy still on disk");
	assert(branchExists(main.repo.repo, main.repo.done.branch), "branch deleted");
	assert(main.result.repos.removed.length === 2, `removed ${main.result.repos.removed.map((r) => r.path)}`);
});
for (const k of ["leased", "pooled", "locked", "dirty", "untracked", "ignored", "ignoredBuild", "detached", "defaultBranch", "beyond", "ghFail", "twoPrs", "live"]) {
	test(`repo: keeps ${k}`, () => {
		assert(existsSync(join(main.repo[k].path, ".git")), `${k} copy removed`);
		if (k !== "detached") assert(branchExists(main.repo.repo, main.repo[k].branch), `${k} branch deleted`);
	});
}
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
const keptReason = (k) => main.result.repos.kept.find((c) => c.path === main.repo[k].path)?.reason;
test("repo: zero merged pull requests keeps an unpushed copy, and the reason says so", () => {
	assert(existsSync(join(main.repo.noPrs.path, ".git")) && branchExists(main.repo.repo, main.repo.noPrs.branch), "no-prs copy removed");
	assert(/^no merged pull request/.test(keptReason("noPrs")), String(keptReason("noPrs")));
});
test("repo: one merged pull request with no usable merge time keeps the copy", () => {
	assert(existsSync(join(main.repo.noMergedAt.path, ".git")) && branchExists(main.repo.repo, main.repo.noMergedAt.branch), "no-merged-at copy removed");
	assert(keptReason("noMergedAt") === "commits beyond the merged pull request", String(keptReason("noMergedAt")));
});
test("repo: the main checkout stays", () => assert(existsSync(join(main.repo.repo, ".git")), "main checkout gone"));
test("repo: a gh failure is named in the summary", () => assert(/gh failed/.test(summaryLine(main.result)), summaryLine(main.result)));

test("scratch: a gone copy's old folder is removed", () => assert(!existsSync(main.scratch.gone), "gone scratch still on disk"));
test("scratch: the just-removed copy's folder is removed too", () => assert(!existsSync(main.scratch.doneCopy), "doneCopy still on disk"));
test("scratch: a gone copy's young folder is removed", () => assert(!existsSync(main.scratch.goneYoung), "goneYoung still on disk"));
for (const k of ["liveCopy", "liveSub", "unrelated", "link"]) {
	test(`scratch: keeps ${k}`, () => assert(existsSync(main.scratch[k]), `${k} removed`));
}
test("scratch: a symlink's target is untouched", () => assert(existsSync(join(main.repo.repo, ".git")), "symlink target touched"));

test("the run records a du upper bound and a free-space delta", () => {
	assert(main.result.duBytes > 0, "no du bytes");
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
test("a missing registry turns the repo and scratch rules off", async () => {
	const r = await fullRun({ registry: "/nonexistent/git-worktrees.json" });
	assert(existsSync(r.repo.done.path), "done copy removed with no registry");
	assert(existsSync(r.scratch.gone), "scratch removed with no registry");
	assert(/no readable app worktree registry/.test(r.result.repos.skipped), r.result.repos.skipped);
});
test("an unknown registry schema turns the repo rule off", async () => {
	const root = base();
	const reg = join(root, "reg.json");
	writeFileSync(reg, JSON.stringify({ schemaVersion: 3, worktrees: {} }));
	const r = await fullRun({ registry: reg });
	assert(existsSync(r.repo.done.path), "done copy removed under unknown schema");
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
			if (cmd === "git" && args.includes("status") && args[args.indexOf("-C") + 1].endsWith("/done")) throw new Error("git status failed");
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

// ─── code-folder sweep ──────────────────────────────────────────────────────

const code = await codeFolderRun();

test("code folder: a clean, pushed copy is removed with no merged pull request when space is low", () => {
	assert(!existsSync(code.fx.app.clean.path), "clean pushed copy still on disk");
	assert(!existsSync(code.fx.other.clean.path), "clean pushed copy two levels down still on disk");
});
for (const k of ["dirty", "unpushed", "owned"]) {
	test(`code folder: keeps ${k}`, () => {
		assert(existsSync(join(code.fx.app[k].path, ".git")), `${k} copy removed`);
		assert(branchExists(code.fx.app.repo, code.fx.app[k].branch), `${k} branch deleted`);
	});
}
test("code folder: the summary line counts removed and kept per repository and lists the dirty copies", () => {
	const line = summaryLine(code.result);
	assert(line.includes("app 1 removed, 3 kept (dirty: dirty)"), line);
	assert(line.includes("other 1 removed, 0 kept"), line);
	assert(!line.includes("\n"), "summary is not one line");
});
test("code folder: an unreadable app registry keeps every copy", async () => {
	const r = await codeFolderRun({ registry: "/nonexistent/git-worktrees.json" });
	assert(existsSync(r.fx.app.clean.path), "clean copy removed without the registry check");
	assert(/registry/.test(r.result.codeFolder.skipped), String(r.result.codeFolder.skipped));
});

// ─── lock, throttle, lines ──────────────────────────────────────────────────

test("a live, recent lock is respected", () => {
	const dir = base();
	assert(acquireRunLock(dir, { pid: 1, alive: () => true }), "first acquire failed");
	assert(!acquireRunLock(dir, { pid: 2, alive: () => true }), "second acquire took a live lock");
});
test("a stale lock (dead pid) is reclaimed", () => {
	const dir = base();
	acquireRunLock(dir, { pid: 1, alive: () => true });
	assert(acquireRunLock(dir, { pid: 2, alive: () => false }), "dead-pid lock not reclaimed");
	assert(JSON.parse(readFileSync(join(dir, "lock", "owner.json"), "utf8")).pid === 2, "owner not rewritten");
});
test("a live lock is never stale, however old", () => {
	const dir = base();
	acquireRunLock(dir, { pid: 1, alive: () => true, startedAt: new Date(Date.now() - 3 * HOUR).toISOString() });
	assert(!acquireRunLock(dir, { pid: 2, alive: () => true }), "old live lock was reclaimed");
});
test("a lock with an unreadable owner file is reclaimed", () => {
	const dir = base();
	mkdirSync(join(dir, "lock"));
	writeFileSync(join(dir, "lock", "owner.json"), "not json");
	assert(acquireRunLock(dir, { pid: 2 }), "unreadable-owner lock not reclaimed");
});
test("an applied run writes its lines to state, releases the lock, and runs again right away; a held lock refuses it", async () => {
	const dir = base();
	let runs = 0;
	const reports = [];
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ preview: false }));
	const runImpl = async ({ apply }) => {
		runs++;
		assert(apply, "applied run called without apply");
		return main.result;
	};
	const common = { dir, by: "hand", runImpl, report: (w) => reports.push(w), diskImpl: () => ({ freeBytes: 500 * GB, totalBytes: 1000 * GB, freePct: 50 }) };
	await runOnce(common);
	const state = readState(dir);
	assert(runs === 1 && state.lines[0] === summaryLine(main.result), JSON.stringify(state.lines));
	assert(!existsSync(join(dir, "lock")), "lock left behind");
	await runOnce(common);
	assert(runs === 2, "the 6 h throttle is gone, a second run must start");
	acquireRunLock(dir, { pid: process.pid });
	await runOnce(common);
	assert(runs === 2, "ran while another run held the lock");
	assert(reports.join(",") === "started,started,busy", reports.join(","));
});
test("a report-only run lists what it keeps and writes nothing", async () => {
	const dir = base();
	const lines = [];
	await reportOnly({ runImpl: async () => main.result, log: (l) => lines.push(l) });
	assert(lines.some((l) => l.startsWith("  keep ")), "no keep lines");
	assert(!existsSync(join(dir, "state.json")), "report-only run wrote state");
});
test("the Chrome roots come from the user temp folder's parent", () => {
	const roots = chromeCopyRoots({ execFileSyncImpl: () => "/private/var/folders/ab/xyz/T/\n" });
	assert(roots.join("|") === "/private/var/folders/ab/xyz/X/com.google.Chrome.code_sign_clone|/private/var/folders/ab/xyz/X/org.chromium.Chromium.code_sign_clone", roots.join("|"));
	assert(chromeCopyRoots({ execFileSyncImpl: () => { throw new Error("no getconf"); } }).length === 0, "getconf failure must give no roots");
});
test("gh is found by absolute path only", () => {
	assert(findGh({ existsSyncImpl: (p) => p === "/usr/local/bin/gh" }) === "/usr/local/bin/gh", "gh not found");
	assert(findGh({ existsSyncImpl: () => false }) === null, "gh invented");
});
test("a missing scratch folder skips the scratch rule", async () => {
	const r = await sweepScratch({ scratchRoot: "/nonexistent/claude-0", repos: [] });
	assert(r.skipped === "no scratch folder" && r.removed.length === 0, JSON.stringify(r));
});
test("the hook prints the last lines and starts a run with the session-start name, with no 6 h wait", () => {
	const dir = base();
	writeFileSync(join(dir, "state.json"), JSON.stringify({ startedAt: new Date(Date.now() - HOUR).toISOString(), lines: ["L1", "L2"] }));
	const printed = [];
	const spawnedArgs = [];
	const spawnImpl = (_cmd, args) => (spawnedArgs.push(args.slice(1).join(" ")), { unref: () => {} });
	sessionStart({ dir, spawnImpl, log: (l) => printed.push(l) });
	assert(printed.join("|") === "L1|L2", printed.join("|"));
	assert(spawnedArgs.join("|") === "run --by sessionStart", spawnedArgs.join("|"));
	assert(isDue(readState(join(dir, "missing")), Date.now(), 3600), "no state must be due");
});
// Percent of the disk, 1000 GB in all; the low mark is 20% and the critical mark 10%.
const GB = 1024 ** 3;
const diskAt = (pct) => ({ freeBytes: 10 * pct * GB, totalBytes: 1000 * GB, freePct: pct });
test("the low-space line prints on the first run under the low mark, names the largest folders, and one recovery line follows", () => {
	const largest = [
		{ path: "/code/big", bytes: 81 * GB },
		{ path: "/code/mid", bytes: 12 * GB },
		{ path: "/code/small", bytes: 3 * GB },
	];
	const r = (pct) => ({ ...main.result, disk: diskAt(pct), largest: pct < 20 ? largest : [] });
	const s0 = nextState({}, r(20), "t0");
	assert(!s0.lines.some((l) => l.startsWith("Low disk")), "warned at exactly the mark");
	const s1 = nextState({}, r(15), "t1");
	const warn = s1.lines.find((l) => l.startsWith("Low disk"));
	assert(warn, "no warning on the first run under the mark");
	assert(["big", "mid", "small"].every((n) => warn.includes(`/code/${n}`)), warn);
	const s2 = nextState(s1, r(50), "t2");
	assert(s2.lines.some((l) => l.startsWith("Disk recovered")), "no recovery line");
	assert(!s2.lines.some((l) => l.startsWith("Low disk")), "warned while above the mark");
	const s3 = nextState(s2, r(50), "t3");
	assert(!s3.lines.some((l) => l.startsWith("Disk recovered")), "recovery repeated");
});
test("the low-space and recovery lines print their sizes as now, null free space included", () => {
	const low = nextState({}, { ...main.result, disk: diskAt(15), largest: [{ path: "/code/big", bytes: 81 * GB }] }, "t1");
	assert(low.lines[1] === "Low disk: 150.0 GB free (15%), under the 20% mark. Largest folders: /code/big 81.0 GB.", low.lines[1]);
	const recovered = nextState({ lowStreak: 1 }, { ...main.result, disk: { freeBytes: null, totalBytes: null, freePct: null } }, "t2");
	assert(recovered.lines[1] === "Disk recovered: null GB free.", recovered.lines[1]);
});
test("the largest-folders scan returns the top three of a code folder's top level", async () => {
	const root = base();
	for (const [name, kb] of [["one", 1], ["two", 300], ["three", 200], ["four", 100]]) {
		mkdirSync(join(root, name));
		writeFileSync(join(root, name, "f"), "x".repeat(kb * 1024));
	}
	const top = await largestFolders(root);
	assert(top.map((t) => t.path.split("/").pop()).join(",") === "two,three,four", JSON.stringify(top));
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
