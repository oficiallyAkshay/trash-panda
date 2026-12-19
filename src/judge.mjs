/**
 * src/judge.mjs — the one judge of what may be removed. A finder hands it a
 * kind and an item; it runs that kind's checks (KINDS, at the end) in order and
 * answers `{ keep: why }` or `{ remove: why }`. A check that fails or cannot run
 * keeps the item. The finder asks again just before it deletes. The judge
 * removes nothing.
 *
 * A finder hands over every item of its kind and picks none out itself.
 *
 * "Is this item's session over?" is asked of the owner readers (src/owners/),
 * which answer yes, no or not mine: any no keeps it, and an item no reader
 * knows also needs 30 days idle. Nothing here names a product.
 *
 * A check answers null to pass, a string to keep, or `{ remove }` to decide
 * early. It may leave what it found in `item.found`, which comes back with a
 * remove.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { VERDICT_MAX_AGE_MS } from "./cache.mjs";
import { commitsMissingFromLiveRemote, git } from "./probes.mjs";
import { parseWorktreePorcelain } from "./worktree-git.mjs";
import { dirHasLiveCwd } from "./worktree-liveness.mjs";
import { platform, within } from "./platform/index.mjs";

const { OPEN_FILES_FAILED, PROCESSES_FAILED } = platform;

/** `{ keep, error? }` or `{ remove, ... }` for one item of one kind. */
export async function judge(kind, item) {
	const it = { ...item, found: {}, memo: {} };
	try {
		if (!Object.hasOwn(KINDS, kind)) return { keep: "no rule judges this kind" };
		for (const check of KINDS[kind]) {
			const v = await check(it);
			if (typeof v === "string") return { keep: v };
			if (v) return { ...it.found, ...v };
		}
		return { ...it.found, remove: true };
	} catch (e) {
		return { keep: e.message, error: e };
	}
}

/** judge(), for a finder that counts a failed check: the error is thrown, and so is a keep. */
export async function mustGo(kind, item) {
	const v = await judge(kind, item);
	if (v.keep !== undefined) throw v.error ?? new Error(v.keep);
	return v;
}

/** The last check before a delete: true only for a clean remove. */
export const stillRemovable = async (kind, item) => (await judge(kind, item)).keep === undefined;

// ── in use ──────────────────────────────────────────────────────────────────

/** What keeps a path in use: a process inside, a file open inside, a process naming it; or null. */
function inUse(path, { cwds, openPaths, procs }) {
	if (dirHasLiveCwd(cwds, path) !== false) return "a process is inside, or that could not be checked";
	if (!Array.isArray(openPaths)) return "open files could not be checked";
	// Callers resolved the path just before; a throw here keeps the item.
	const roots = [path, realpathSync(path)];
	if (openPaths.some((o) => roots.some((r) => within(o, r)))) return "a process has a file open inside";
	if (!Array.isArray(procs)) return "processes could not be checked";
	if (procs.some((p) => roots.some((r) => p.args.includes(r)))) return "a live process names it";
	return null;
}
const notInUse = (it) => inUse(it.path, it.look);

// A process whose open files could not be read may be inside (src/platform/linux.mjs).
const unreadableInside = (path, open) => (open.unreadableMayBeIn?.(path) ? "a process that could not be read may be inside" : null);

/** True when a folder holds a `<pid>-*` child of a running process. */
const holdsLiveChild = (path, alive) =>
	readdirSync(path).some((n) => {
		const m = /^(\d+)-./.exec(n);
		return m !== null && alive(Number(m[1]));
	});

/** A folder that is not a link; a linked one is never removed. */
function plainDir(it) {
	const st = lstatSync(it.path);
	return st.isSymbolicLink() || !st.isDirectory() ? "not a plain directory" : null;
}

// ── unsaved work ────────────────────────────────────────────────────────────

export const DIRTY_REASON = "uncommitted or untracked files";
const IGNORED_REASON = "ignored files outside caches";
// Ignored paths a merged repo copy may still hold: dependencies, coverage and
// the code graph, which a fresh checkout rebuilds. Generic names (build, dist,
// .cache) are not here: a hand-placed file there, a secret included, keeps the
// copy. Any other ignored file keeps it too.
const CACHE_SEGMENTS = new Set(["node_modules", "coverage", ".nyc_output", "graphify-out", "__pycache__", ".pytest_cache"]);
// One status scan with both modes named, so the user's git config cannot hide a
// file; `matching` lists an ignored folder as one line, never its contents. `-z`
// keeps git from quoting a path with a space or a non-ASCII letter.
const STATUS_ARGS = ["status", "--porcelain", "-z", "--ignored=matching", "--untracked-files=all"];

/** One copy's status lines; throws when git could not say. */
const readStatus = async (path, execImpl) => (await git(["--no-optional-locks", "-C", path, ...STATUS_ARGS], execImpl)).split("\0").filter(Boolean);
/** The same, or null when git could not say. */
const statusLines = (path, execImpl) => readStatus(path, execImpl).catch(() => null);

/** Why one copy's status lines keep it, or null when nothing does. */
function filesThatKeep(lines) {
	if (lines === null) return DIRTY_REASON;
	if (lines.some((l) => !l.startsWith("!! "))) return DIRTY_REASON;
	// The ignored entry itself must be a cache: a file only under a folder with such a name is not one.
	if (lines.some((l) => !CACHE_SEGMENTS.has(basename(l.slice(3))))) return IGNORED_REASON;
	return null;
}

/**
 * Why a folder's own tree keeps it, or null: a `.git` below its top (a nested
 * repository) or a link resolving outside it. Never follows a link.
 */
function nestedRepoOrLinkOut(dir, { links = true } = {}) {
	try {
		const realDir = realpathSync(dir);
		const stack = [dir];
		while (stack.length) {
			const cur = stack.pop();
			for (const ent of readdirSync(cur, { withFileTypes: true })) {
				const p = join(cur, ent.name);
				if (ent.name === ".git" && cur !== dir) return "a nested repository";
				if (ent.isSymbolicLink()) {
					if (!links) continue;
					let target;
					try {
						target = realpathSync(p);
					} catch {
						return "a link out";
					}
					if (!within(target, realDir)) return "a link out";
				} else if (ent.isDirectory() && !(ent.name === ".git" && cur === dir)) stack.push(p);
			}
		}
		return null;
	} catch {
		return "files unreadable";
	}
}

// ── idle ────────────────────────────────────────────────────────────────────

export const OUTSIDE_IDLE_DAYS = 30;
const OUTSIDE_IDLE_MS = OUTSIDE_IDLE_DAYS * 24 * 60 * 60 * 1000;

/** True when `path` or anything inside it changed after `since` (ms), or could not be read. No link is followed. */
function changedSince(path, since) {
	try {
		const stack = [path];
		while (stack.length) {
			const cur = stack.pop();
			const st = lstatSync(cur);
			if (Math.max(st.mtimeMs, st.ctimeMs) > since) return true;
			if (st.isDirectory()) for (const name of readdirSync(cur)) stack.push(join(cur, name));
		}
		return false;
	} catch {
		return true;
	}
}

/**
 * True when the worktree at `path` had no change for the idle time: none of its
 * files, and no checkout or commit in its git folder. The index is left out,
 * since a `git status`, ours included, rewrites it.
 */
async function idleLongEnough(path, now, execImpl) {
	const since = now - OUTSIDE_IDLE_MS;
	if (changedSince(path, since)) return false;
	try {
		const admin = await git(["-C", path, "rev-parse", "--absolute-git-dir"], execImpl);
		return ["HEAD", "logs/HEAD"].map((f) => join(admin, f)).every((f) => !existsSync(f) || !changedSince(f, since));
	} catch {
		return false;
	}
}

/**
 * True when the birth and last change of the entry, and of everything inside it,
 * are all before `cutoff`: a write deep in a folder does not touch the folder's
 * own times. No link is followed; a folder that cannot be read throws.
 */
export function isOld(path, cutoff) {
	const st = lstatSync(path);
	if (Math.max(st.birthtimeMs, st.ctimeMs, st.mtimeMs) >= cutoff) return false;
	return !st.isDirectory() || readdirSync(path).every((n) => isOld(join(path, n), cutoff));
}

// ── Chrome copies ───────────────────────────────────────────────────────────

// The browser executable itself: the command up to its first option ends in
// the app's own binary name. An app that only names Chromium in its options
// (an Electron or CEF helper) is not a running Chrome.
const CHROME_EXEC_RE = /(?:^|\/)(?:Google Chrome|Chromium)$/;
const isChrome = (args) => CHROME_EXEC_RE.test(args.split(" -")[0].trimEnd());
// ps gives a start time to the second only: a Chrome this close to the copy's
// birth counts as started before it.
const PS_CLOCK_SLACK_MS = 5_000;

const chromeListsKnown = ({ look }) => (!Array.isArray(look.openPaths) ? OPEN_FILES_FAILED : !Array.isArray(look.procs) ? PROCESSES_FAILED : null);
const noOpenFile = ({ path, look }) => (look.openPaths.some((o) => within(o, path)) ? "a process has a file open inside" : null);
function noOlderChrome({ path, look }) {
	const st = lstatSync(path);
	// The later of birth and change time: a file system without birth times,
	// or a copy changed since, only makes more running Chromes count as older.
	const made = Math.max(st.birthtimeMs || 0, st.ctimeMs);
	return look.procs.some((p) => isChrome(p.args) && p.startMs <= made + PS_CLOCK_SLACK_MS) ? "a Chrome started before it is running" : null;
}

// ── replaceable: caches ─────────────────────────────────────────────────────

export const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"];

// A developer cache downloads or builds again; it is worth removing only under the low mark.
const spaceIsLow = ({ look }) => (look.lowSpace ? null : "space is not low");

const moduleListsKnown = ({ cwds, open }) => (!Array.isArray(cwds) || !Array.isArray(open) ? OPEN_FILES_FAILED : null);
// `orig` is the cache's own name, `path` where it is now (it may be set aside).
function noRepoLinks({ orig, repoPaths }) {
	for (const p of repoPaths) {
		const link = join(p, "node_modules");
		try {
			if (lstatSync(link).isSymbolicLink() && within(resolve(dirname(link), readlinkSync(link)), orig)) return "a repository links to it";
		} catch {
			// no node_modules there
		}
	}
	return null;
}
function noLockfileNeeds({ name, repoPaths }) {
	for (const p of repoPaths) {
		for (const f of LOCKFILES) {
			try {
				if (createHash("sha256").update(readFileSync(join(p, f))).digest("hex").startsWith(name.toLowerCase())) return "a repository's lockfile hash needs it";
			} catch {
				// no such lockfile
			}
		}
	}
	return null;
}
const noInstallRuns = ({ path, cwds, open }) => (dirHasLiveCwd(cwds, path) !== false || open.some((o) => within(o, path)) ? "in use, or an install runs in it" : null);

const openKnown = ({ open }) => (Array.isArray(open) ? null : OPEN_FILES_FAILED);
const noPlaywrightNeeds = ({ name, needed }) => (needed.has(name) ? "needed by an installed playwright" : null);
const buildNotInUse = ({ path, open }) => (open.some((o) => within(o, path)) ? "in use" : unreadableInside(path, open));

// ── owners ──────────────────────────────────────────────────────────────────

const sessionsReadable = ({ look }) => (Array.isArray(look.owners) ? null : "session records unreadable");

/** `yes`, `no` with its reason, or `not mine`, over every owner reader: one no is enough. */
async function askOwners(owners, item) {
	let answer = "not mine";
	for (const ask of owners) {
		const [said, why] = [await ask(item)].flat();
		if (said === "yes") answer = "yes";
		else if (said !== "not mine") return { answer: "no", why: why ?? "its session is not over" };
	}
	return { answer };
}

/** Keeps an item whose session is not over; `memo.over` says whether a reader knew it. */
async function sessionOver(it) {
	const { answer, why } = await askOwners(it.look.owners, { path: it.path, id: it.id, shortScratch: it.shortScratch });
	if (answer === "no") return why;
	it.memo.over = answer === "yes";
	return null;
}

// ── owner done: worktrees ───────────────────────────────────────────────────

const PROTECTED_BRANCHES = ["main", "master"];
export const protectedBranches = (defaultBranch) => new Set([...PROTECTED_BRANCHES, defaultBranch].filter(Boolean));

const gitAllows = ({ rec }) => (rec.locked ? "locked" : rec.prunable ? "registration only" : null);
const copyNotInUse = ({ path, look }) => inUse(path, look);
const notDefaultBranch = ({ rec, repo }) => (!rec.detached && repo.protectedBranches.has(rec.branch) ? "default branch" : null);

function isLinked({ path }) {
	try {
		return lstatSync(join(path, ".git")).isFile() ? null : "not a linked worktree";
	} catch {
		return "not a linked worktree";
	}
}

const unownedIdle = async ({ memo, path, now, execImpl }) =>
	memo.over || (await idleLongEnough(path, now, execImpl)) ? null : `no session owns it, and it changed in the last ${OUTSIDE_IDLE_DAYS} days, or that could not be checked`;

// What a half-done operation keeps only in the worktree's own git folder.
const HALF_DONE = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"];

/** A detached HEAD goes with its worktree, so a branch, tag or remote ref must hold it. */
const headHeld = async (dir, sha, execImpl) => (await git(["-C", dir, "for-each-ref", "--count=1", "--contains", sha, "refs/heads", "refs/tags", "refs/remotes"], execImpl)) !== "";

async function nothingOnlyHere({ rec, path, execImpl }) {
	const gitDir = await git(["-C", path, "rev-parse", "--absolute-git-dir"], execImpl);
	if (HALF_DONE.some((n) => existsSync(join(gitDir, n)))) return "a git operation is half done";
	return rec.detached && !(await headHeld(path, "HEAD", execImpl)) ? "detached HEAD that no ref holds" : null;
}

/**
 * What of a linked worktree's git state changes when a commit, checkout or
 * staging happens there, and its top folder; null when any part cannot be read.
 */
function fingerprint(path) {
	try {
		const gitDir = resolve(path, /^gitdir: (.+)$/m.exec(readFileSync(join(path, ".git"), "utf8"))[1].trim());
		const stamp = (p) => {
			const st = statSync(p);
			return `${st.mtimeMs}:${st.size}`;
		};
		const log = join(gitDir, "logs", "HEAD");
		return [readFileSync(join(gitDir, "HEAD"), "utf8").trim(), stamp(join(gitDir, "HEAD")), stamp(join(gitDir, "index")), existsSync(log) ? stamp(log) : "", statSync(path).mtimeMs].join("|");
	} catch {
		return null;
	}
}

/**
 * The one git status scan of a copy. A keep it found is reused while the
 * fingerprint holds, for a day at most; the check before a delete passes no
 * cache, so it always looks again.
 */
async function cleanCopy({ path, execImpl, cache, now }) {
	const before = cache && fingerprint(path);
	const hit = before ? cache.data.verdicts[path] : undefined;
	if (hit?.print === before && now - hit.at < VERDICT_MAX_AGE_MS) return hit.keep;
	const lines = await statusLines(path, execImpl);
	const why = filesThatKeep(lines) ?? nestedRepoOrLinkOut(path);
	if (cache) {
		delete cache.data.verdicts[path];
		if (why && lines !== null && before && fingerprint(path) === before) cache.data.verdicts[path] = { print: before, keep: why, at: now };
	}
	return why;
}

const worktreeGoes = ({ memo }) => ({ remove: `${memo.over ? "its session is over" : `no session owns it and it was idle for ${OUTSIDE_IDLE_DAYS} days`}, it is clean, and the repository keeps its commits` });

// ── rebuildable folders ─────────────────────────────────────────────────────

async function rebuildable({ wt, name, rec, owned, lowSpace, cwds, open, execImpl }) {
	if (!Array.isArray(cwds) || !Array.isArray(open)) return OPEN_FILES_FAILED;
	const st = lstatSync(join(wt, name));
	if (st.isSymbolicLink()) return "a link";
	if (!st.isDirectory()) return "not a directory";
	if (rec.locked) return "locked";
	if (rec.prunable) return "registration only";
	if (dirHasLiveCwd(cwds, wt) !== false || open.some((o) => within(o, wt))) return "in use";
	// Before any git run: an unowned worktree on a disk with room never goes.
	if (!lowSpace && !owned) return "no owner and space is not low";
	try {
		if (await git(["--no-optional-locks", "-C", wt, "status", "--porcelain", "--untracked-files=all"], execImpl)) return "unfinished: local changes";
	} catch {
		return "unfinished: local changes";
	}
	try {
		await git(["-C", wt, "check-ignore", "-q", name], execImpl);
	} catch {
		return "not ignored by git";
	}
	try {
		if (await git(["-C", wt, "ls-files", "--", name], execImpl)) return "git tracks files in it";
	} catch {
		return "git tracks files in it";
	}
	const files = name === "node_modules" ? ["package.json", LOCKFILES.find((f) => existsSync(join(wt, f))) ?? "no-lockfile"] : ["Package.swift", "Package.resolved"];
	for (const f of files) {
		try {
			await git(["-C", wt, "ls-files", "--error-unmatch", "--", f], execImpl);
			if (await git(["--no-optional-locks", "-C", wt, "status", "--porcelain", "--", f], execImpl)) throw new Error("changed");
		} catch {
			return "package file or lockfile not committed and unchanged";
		}
	}
	return null;
}

// ── test folders ────────────────────────────────────────────────────────────

function testFolderDone({ path, pid, alive, open }) {
	if (!Array.isArray(open)) return OPEN_FILES_FAILED;
	if (alive(pid)) return `process ${pid} is running`;
	if (open.some((o) => within(o, path))) return "a process has a file open inside";
	return unreadableInside(path, open);
}

// ── scratch ─────────────────────────────────────────────────────────────────

/** Nothing inside changed for 30 days; what the walk saw serves the checkout checks. */
function scratchIdle(it) {
	const seen = inspect(it.path, it.now - OUTSIDE_IDLE_MS, it.uid);
	if (seen.keep) return seen.keep;
	it.memo.seen = seen;
	return null;
}

const scratchGoes = ({ memo }) => ({ remove: `${memo.over ? "its session is over" : "no session owns it"}, it was idle for ${OUTSIDE_IDLE_DAYS} days, nothing uses it, and no git copy inside holds unsaved work` });

// ── temp entries ────────────────────────────────────────────────────────────

export const HELD_OPEN = "a process has it open or works inside";
const TOO_YOUNG = "changed too recently";

// A listed entry: old, no open file, no folder of a running process.
const listedOld = ({ path, cutoff }) => (isOld(path, cutoff) ? null : TOO_YOUNG);
const listedNotHeld = ({ path, name, used, alive }) => (used.has(name) || (lstatSync(path).isDirectory() && holdsLiveChild(path, alive)) ? HELD_OPEN : null);

// Names apps use for their own entries: never an unlisted leftover.
const APP_NAME_STARTS = [".", "com.", "org.", "net.", "io.", "notion.", "group.", "claude"];
const APP_NAMES = new Set(["homed", "temporaryitems"]);
export const isAppName = (name) => {
	const n = name.toLowerCase();
	return APP_NAMES.has(n) || APP_NAME_STARTS.some((s) => n.startsWith(s));
};
const notAnAppName = ({ name }) => (isAppName(name) ? "an app's own name" : null);

// A bare repository holds these three; its folder is not named `.git`.
const BARE_PARTS = ["head", "objects", "refs"];

/**
 * One walk of an unlisted entry: `{ keep }` with the reason it stays, or
 * `{ isDir, checkouts, bares }`, the folders inside it that hold a `.git` and
 * those that are bare repositories. No link is followed; a folder that cannot
 * be read throws.
 */
export function inspect(path, cutoff, uid) {
	const top = lstatSync(path);
	if (!top.isDirectory() && !top.isFile()) return { keep: "a link, socket or pipe" };
	if (top.uid !== uid) return { keep: "owned by another user" };
	const checkouts = [];
	const bares = [];
	const stack = [[path, top, false]];
	while (stack.length) {
		const [at, st, inGit] = stack.pop();
		if (Math.max(st.birthtimeMs, st.ctimeMs, st.mtimeMs) >= cutoff) return { keep: TOO_YOUNG };
		if (st.dev !== top.dev) return { keep: "holds another volume" };
		if (!st.isDirectory()) continue;
		const names = readdirSync(at);
		const lower = new Set(names.map((n) => n.toLowerCase()));
		if (!inGit && basename(at).toLowerCase() !== ".git" && BARE_PARTS.every((n) => lower.has(n))) bares.push(at);
		for (const n of names) {
			const child = join(at, n);
			const isGit = n.toLowerCase() === ".git";
			if (isGit) checkouts.push(at);
			stack.push([child, lstatSync(child), inGit || isGit]);
		}
	}
	return { isDir: top.isDirectory(), checkouts, bares };
}

/** Why an unlisted entry itself stays, or null; what inspect saw goes to `found`. */
function looseAndFree(it) {
	const { path, name, cutoff, uid, used, procs, rootForms, alive } = it;
	const seen = inspect(path, cutoff, uid);
	if (seen.keep) return seen.keep;
	if (used.has(name)) return HELD_OPEN;
	if (!Array.isArray(procs)) return "processes could not be checked";
	if (procs.some((p) => rootForms.some((r) => p.args.includes(join(r, name))))) return "a live process names it";
	if (seen.isDir && holdsLiveChild(path, alive)) return "holds the folder of a running process";
	Object.assign(it.found, { isDir: seen.isDir });
	it.memo.seen = seen;
	return null;
}

// Git in a folder anyone may have written: no hook, no file monitor, no `ext::`
// remote, no index write (it would make the entry young), no prompt, and no
// variable that points git at another repository.
const GIT_SAFE = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never"];
const GIT_POINTERS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE", "GIT_CONFIG_PARAMETERS"];
// A repository's own settings that run a command, or make git look elsewhere.
const UNSAFE_KEY = /^(filter\.|include|url\.|credential\.|protocol\.|core\.(sshcommand|gitproxy|alternaterefscommand|worktree)$|remote\..*\.(uploadpack|receivepack|vcs|proxy)$)/;

export function guardedGit(execImpl) {
	return (cmd, args, opts) => {
		const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
		for (const name of GIT_POINTERS) delete env[name];
		return execImpl(cmd, [...GIT_SAFE, ...args], { ...opts, env });
	};
}

const UNCHECKED = "a git checkout that could not be checked";

/** A clone or bare repository takes its worktrees' records with it: none may be outside the entry. */
async function worktreeOutside(dir, entry, run) {
	const trees = parseWorktreePorcelain(await git(["-C", dir, "worktree", "list", "--porcelain"], run));
	// The first is the repository itself.
	return trees.slice(1).some((t) => !t.prunable && !within(t.path, entry));
}

/**
 * The unsaved work of every git checkout and bare repository inside the entry;
 * the linked worktrees git must remove first go to `found.worktrees`. Every
 * one's settings are read before any status runs.
 */
async function checkoutsSaved(it) {
	const { path: entry, realRoot, execImpl } = it;
	const { checkouts, bares } = it.memo.seen;
	const run = guardedGit(execImpl);
	for (const dir of [...checkouts, ...bares]) {
		if (!bares.includes(dir)) {
			const dotGit = lstatSync(join(dir, ".git"));
			if (!dotGit.isDirectory() && !dotGit.isFile()) return UNCHECKED;
		}
		const keys = (await git(["-C", dir, "config", "--list", "--show-scope", "--name-only"], run)).split("\n");
		const unsafe = keys.some((line) => {
			const [scope, key = ""] = line.split("\t");
			return (scope === "local" || scope === "worktree") && UNSAFE_KEY.test(key);
		});
		if (unsafe) return "git settings that run a command or point elsewhere";
	}
	const worktrees = [];
	// Full clones ask their remotes, after every check that needs no network.
	const remote = [];
	for (const dir of checkouts) {
		if (realpathSync(await git(["-C", dir, "rev-parse", "--show-toplevel"], run)) !== realpathSync(dir)) return UNCHECKED;
		const files = filesThatKeep(await readStatus(dir, run));
		if (files) return files === DIRTY_REASON ? "a git checkout with local changes" : `a git checkout with ${files}`;
		const [gitDir, commonDir] = (await git(["-C", dir, "rev-parse", "--git-dir", "--git-common-dir"], run)).split("\n").map((p) => realpathSync(resolve(dir, p)));
		const linked = gitDir !== commonDir && lstatSync(join(dir, ".git")).isFile();
		if (linked) {
			if (existsSync(join(gitDir, "locked"))) return "a locked git worktree";
			if (HALF_DONE.some((n) => existsSync(join(gitDir, n)))) return "a git checkout with a half-done operation";
			worktrees.push({ dir, commonDir });
			// Its repository stays outside the entry, and a branch stays in it.
			if (!within(commonDir, realpathSync(entry))) {
				const onBranch = await git(["-C", dir, "symbolic-ref", "-q", "HEAD"], run).catch(() => "");
				if (!onBranch && !(await headHeld(dir, "HEAD", run))) return "a git checkout with a detached HEAD that no ref holds";
				continue;
			}
		} else if (await worktreeOutside(dir, entry, run)) return "a git checkout with a worktree outside it";
		// A linked worktree's branch stays; a clone takes every branch and stash with it.
		remote.push({ dir, revs: linked ? ["HEAD"] : ["--all", "HEAD"] });
	}
	for (const dir of bares) {
		if (realpathSync(await git(["-C", dir, "rev-parse", "--absolute-git-dir"], run)) !== realpathSync(dir)) return UNCHECKED;
		if (await worktreeOutside(dir, entry, run)) return "a git checkout with a worktree outside it";
		remote.push({ dir, revs: ["--all", "HEAD"] });
	}
	for (const { dir } of remote) if (!(await git(["-C", dir, "remote"], run))) return "a git checkout with no remote";
	for (const { dir, revs } of remote) {
		// A remote anywhere in the swept folder may go in the same pass, so it holds nothing.
		if ((await commitsMissingFromLiveRemote(dir, run, { revs, doomed: realRoot })) !== 0) return "a git checkout with commits its live remote lacks, or an unread remote";
	}
	// Deepest first, so no worktree is removed from under another.
	it.found.worktrees = worktrees.sort((a, b) => b.dir.length - a.dir.length);
	return null;
}

// git takes a while: look at the entry again.
const stillLooseAfterGit = (it) => (it.memo.seen.checkouts.length || it.memo.seen.bares.length ? looseAndFree(it) : null);

// ── which checks each kind needs ────────────────────────────────────────────

const KINDS = {
	chrome: [chromeListsKnown, plainDir, noOpenFile, noOlderChrome],
	vm: [notInUse],
	devCache: [spaceIsLow, plainDir, notInUse, ({ path, look }) => unreadableInside(path, look.openPaths)],
	moduleCache: [moduleListsKnown, noRepoLinks, noLockfileNeeds, noInstallRuns],
	playwright: [openKnown, noPlaywrightNeeds, buildNotInUse],
	rebuildable: [rebuildable],
	testFolder: [testFolderDone],
	worktree: [sessionsReadable, isLinked, gitAllows, sessionOver, notDefaultBranch, copyNotInUse, nothingOnlyHere, unownedIdle, cleanCopy, worktreeGoes],
	scratch: [plainDir, sessionsReadable, sessionOver, scratchIdle, notInUse, ({ path, look }) => unreadableInside(path, look.openPaths), checkoutsSaved, scratchGoes],
	listedTemp: [listedOld, listedNotHeld],
	temp: [notAnAppName, looseAndFree, checkoutsSaved, stillLooseAfterGit],
};
