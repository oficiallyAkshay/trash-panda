/**
 * src/judge.mjs — the one judge of what may be removed. A finder hands it a
 * kind and an item; it runs that kind's checks (KINDS, at the end) in order and
 * answers `{ keep: why }` or `{ remove: why }`. A check that fails or cannot run
 * keeps the item. The finder asks again just before it deletes. The judge
 * removes nothing.
 *
 * A check answers null to pass, a string to keep, or `{ remove }` to decide
 * early. It may leave what it found in `item.found`, which comes back with a
 * remove.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { commitsMissingFromLiveRemote, git, pathKeys } from "./probes.mjs";
import { commitsBeyondMergedHead, mergedPrInfo, openPrCount, parseWorktreePorcelain } from "./worktree-git.mjs";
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
const readStatus = async (path, execImpl) => (await git(["-C", path, ...STATUS_ARGS], execImpl)).split("\0").filter(Boolean);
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

/** Every git copy at or under `dir` (a folder holding `.git`), never following a link. */
function gitCopiesIn(dir) {
	const out = [];
	const stack = [dir];
	while (stack.length) {
		const cur = stack.pop();
		for (const ent of readdirSync(cur, { withFileTypes: true })) {
			if (ent.name === ".git") out.push(cur);
			else if (ent.isDirectory()) stack.push(join(cur, ent.name));
		}
	}
	return out;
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

// ── owner done: worktrees ───────────────────────────────────────────────────

const PROTECTED_BRANCHES = ["main", "master"];
export const protectedBranches = (defaultBranch) => new Set([...PROTECTED_BRANCHES, defaultBranch].filter(Boolean));

const sessionsReadable = ({ look }) => (Array.isArray(look.sessions) ? null : "app session records unreadable");
const notListed = ({ rec, listed }) => (pathKeys(rec.path).some((k) => listed.has(k)) ? "the app's registry names it" : null);
const gitAllows = ({ rec }) => (rec.locked ? "locked" : rec.prunable ? "registration only" : null);
const copyNotInUse = ({ rec, look }) => inUse(rec.path, look);

/** The session records that name exactly this copy. */
const ownersOf = ({ rec, look }) => {
	const keys = pathKeys(rec.path);
	return look.sessions.filter((s) => s.paths.some((p) => pathKeys(p).some((k) => keys.includes(k))));
};
const ownersArchived = (it) => (ownersOf(it).some((s) => !s.archived) ? "an unarchived app session names it" : null);

// Each status scan and pull request lookup runs at most once per judgement, whichever check asks first.
const ghIn = ({ gh, repo, execImpl }) => (_bin, args) => execImpl(gh, args, { cwd: repo.realRepo, timeout: 60_000 });
const scan = (it) => (it.memo.scan ??= statusLines(it.rec.path, it.execImpl));
const openPrs = (it) => (it.memo.open ??= openPrCount(it.rec.branch, { execGh: ghIn(it) }));
const mergedPr = (it) => (it.memo.merged ??= mergedCarriesAll(it.rec.branch, { repo: it.repo.realRepo, gh: it.gh, execImpl: it.execImpl }));

/** `{ ok:true, prNumber }` when exactly one merged PR carries every commit on `branch`; `count` when gh answered. */
async function mergedCarriesAll(branch, { repo, gh, execImpl }) {
	const info = await mergedPrInfo(branch, { execGh: (_bin, args) => execImpl(gh, args, { cwd: repo, timeout: 60_000 }) });
	if (info === null) return { ok: false, reason: "gh failed" };
	if (info.count !== 1) return { ok: false, count: info.count, reason: `${info.count} merged pull requests` };
	const beyond = await commitsBeyondMergedHead(branch, info.headRefOid, { execImpl, repoRoot: repo });
	if (beyond !== 0) return { ok: false, count: 1, reason: "commits beyond the merged pull request" };
	return { ok: true, prNumber: info.prNumber };
}

/** True when the copy's HEAD is in the local record of the remote's default branch. */
async function inDefaultBranch(path, defaultBranch, execImpl) {
	if (!defaultBranch) return false;
	try {
		await git(["-C", path, "merge-base", "--is-ancestor", "HEAD", `refs/remotes/origin/${defaultBranch}`], execImpl);
		return true;
	} catch {
		return false;
	}
}

/**
 * Under the low mark only: a merged copy goes even when the registry names it,
 * it is detached, or it holds untracked files. Merged means its HEAD is in the
 * default branch, or one merged pull request carries every commit. It still
 * needs no unarchived app session, no lock, nothing in use, no change to a
 * tracked file, no nested repository and, on the pull request way, no open
 * pull request and a clean answer from gh. `force` is set when untracked files
 * are left, since `git worktree remove` refuses those without it. Null lets
 * the usual checks decide.
 */
async function lowSpaceMerged(it) {
	const { rec, repo, look, gh, execImpl } = it;
	if (!look.lowSpace) return null;
	if (!Array.isArray(look.sessions) || ownersArchived(it)) return null;
	if (gitAllows(it) || inUse(rec.path, look)) return null;
	const lines = await scan(it);
	if (lines === null || lines.some((l) => !l.startsWith("?? ") && !l.startsWith("!! "))) return null;
	if (nestedRepoOrLinkOut(rec.path, { links: false })) return null;
	const force = lines.some((l) => l.startsWith("?? "));
	if (await inDefaultBranch(rec.path, repo.defaultBranch, execImpl)) return { remove: "its head is in the default branch, and space is low", force };
	if (rec.detached || !rec.branch || !gh) return null;
	if ((await openPrs(it)) !== 0) return null;
	const merged = await mergedPr(it);
	return merged.ok ? { remove: `merged in pull request ${merged.prNumber}, and space is low`, force } : null;
}

const onABranch = ({ rec, repo }) => (rec.detached || !rec.branch ? "detached HEAD" : repo.protectedBranches.has(rec.branch) ? "default branch" : null);
const cleanCopy = async (it) => filesThatKeep(await scan(it)) ?? nestedRepoOrLinkOut(it.rec.path);

async function noOpenPr(it) {
	if (!it.gh) return "gh unavailable";
	const n = await openPrs(it);
	return n === null ? "gh failed" : n > 0 ? "an open pull request" : null;
}

/** The ways a `.claude/worktrees/` copy's work is safe elsewhere. */
async function workLanded(it) {
	const { rec, look, execImpl } = it;
	const carried = await mergedPr(it);
	if (carried.ok) return { remove: `merged in pull request ${carried.prNumber}` };
	if (carried.reason === "gh failed") return "gh failed";
	const owners = ownersOf(it);
	if (owners.length) {
		return (await commitsMissingFromLiveRemote(rec.path, execImpl)) === 0
			? { remove: "its session is archived and the live remote has every commit" }
			: "its session is archived, but the live remote lacks commits or could not be read";
	}
	if (carried.count !== 0) return carried.reason;
	if ((await commitsMissingFromLiveRemote(rec.path, execImpl)) !== 0) return "no merged pull request, and the live remote lacks commits or could not be read";
	if (!look.lowSpace) return "no merged pull request, and space is not low";
	return { remove: "pushed, and space is low" };
}

// A linked worktree outside `.claude/worktrees/`: a person may have made it by
// hand, so it must also have been idle for 30 days, and no low-space rule eases
// any check or forces the removal.
function isLinked({ real }) {
	try {
		return lstatSync(join(real, ".git")).isFile() ? null : "not a linked worktree";
	} catch {
		return "not a linked worktree";
	}
}
// A session working in a folder inside the worktree names it too.
function noSessionInside({ rec, look }) {
	const keys = pathKeys(rec.path);
	return look.sessions.some((s) => !s.archived && s.paths.some((p) => pathKeys(p).some((x) => keys.some((k) => within(x, k))))) ? "an unarchived app session names it" : null;
}
const outsideIdle = async ({ real, now, execImpl }) => ((await idleLongEnough(real, now, execImpl)) ? null : `changed in the last ${OUTSIDE_IDLE_DAYS} days, or that could not be checked`);
const pushed = async ({ rec, real, execImpl }) => ((await commitsMissingFromLiveRemote(rec.path, execImpl, { doomed: real })) === 0 ? null : "the live remote lacks commits or could not be read");
// A detached HEAD has no branch to ask about.
async function noOpenPrOnBranch(it) {
	if (!it.gh || !it.rec.branch) return null;
	return noOpenPr(it);
}

// ── scratch ─────────────────────────────────────────────────────────────────

/** The folder name Claude derives from a working directory. */
export const claudeScratchName = (p) => String(p).replace(/[^a-zA-Z0-9]/g, "-");

/** The app session records that name the copy a scratch folder belongs to. */
export const sessionsNaming = (look, name) => look.sessions.filter((s) => s.paths.some((p) => platform.pathKey(claudeScratchName(p)) === name));

const historyReadable = ({ look }) => (look.history ? null : "Claude history unreadable");
function sessionOver({ name, look }) {
	const named = sessionsNaming(look, name);
	if (named.some((s) => !s.archived)) return "an unarchived app session names it";
	return !named.length && look.history.has(name) ? "its session can still resume" : null;
}
async function copiesSaved({ path, execImpl }) {
	for (const copy of gitCopiesIn(path)) {
		const files = filesThatKeep(await statusLines(copy, execImpl));
		if (files) return files === DIRTY_REASON ? "a git copy inside has a local change" : `a git copy inside has ${files}`;
		// Every branch and the stash go with the folder, not only HEAD.
		if ((await commitsMissingFromLiveRemote(copy, execImpl, { revs: ["--all"], doomed: dirname(path) })) !== 0) return "a git copy inside has commits its live remote lacks";
	}
	return null;
}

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
	for (const dir of checkouts) {
		if (realpathSync(await git(["-C", dir, "rev-parse", "--show-toplevel"], run)) !== realpathSync(dir)) return UNCHECKED;
		const files = filesThatKeep(await readStatus(dir, run));
		if (files) return files === DIRTY_REASON ? "a git checkout with local changes" : `a git checkout with ${files}`;
		if (!(await git(["-C", dir, "remote"], run))) return "a git checkout with no remote";
		const [gitDir, commonDir] = (await git(["-C", dir, "rev-parse", "--git-dir", "--git-common-dir"], run)).split("\n").map((p) => realpathSync(resolve(dir, p)));
		const linked = gitDir !== commonDir && lstatSync(join(dir, ".git")).isFile();
		if (linked) worktrees.push({ dir, commonDir });
		else if (await worktreeOutside(dir, entry, run)) return "a git checkout with a worktree outside it";
		// A linked worktree's branch stays; a clone takes every branch and stash with it.
		// A remote anywhere in the temp folder may go in the same pass, so it holds nothing.
		const missing = await commitsMissingFromLiveRemote(dir, run, { revs: linked ? ["HEAD"] : ["--all", "HEAD"], doomed: realRoot });
		if (missing !== 0) return "a git checkout with commits its live remote lacks, or an unread remote";
	}
	for (const dir of bares) {
		if (realpathSync(await git(["-C", dir, "rev-parse", "--absolute-git-dir"], run)) !== realpathSync(dir)) return UNCHECKED;
		if (!(await git(["-C", dir, "remote"], run))) return "a git checkout with no remote";
		if (await worktreeOutside(dir, entry, run)) return "a git checkout with a worktree outside it";
		if ((await commitsMissingFromLiveRemote(dir, run, { revs: ["--all", "HEAD"], doomed: realRoot })) !== 0) return "a git checkout with commits its live remote lacks, or an unread remote";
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
	sessionCopy: [lowSpaceMerged, notListed, sessionsReadable, ownersArchived, gitAllows, copyNotInUse, onABranch, cleanCopy, noOpenPr, workLanded],
	outsideCopy: [isLinked, notListed, sessionsReadable, noSessionInside, gitAllows, copyNotInUse, outsideIdle, cleanCopy, pushed, noOpenPrOnBranch, () => ({ remove: `idle for ${OUTSIDE_IDLE_DAYS} days, clean, and the live remote has every commit` })],
	scratch: [sessionsReadable, historyReadable, sessionOver, notInUse, copiesSaved],
	listedTemp: [listedOld, listedNotHeld],
	temp: [notAnAppName, looseAndFree, checkoutsSaved, stillLooseAfterGit],
};
