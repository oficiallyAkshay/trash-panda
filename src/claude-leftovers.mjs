/**
 * src/claude-leftovers.mjs — removes what Claude sessions leave behind on
 * disk, and nothing else.
 *
 * WHY THIS EXISTS. Coding-agent sessions leave gigabytes on a developer's
 * disk: copies of Chrome that a crashed or killed Chrome left in the macOS
 * temporary folder (about 1.4 GB each), finished repo copies whose every
 * commit is safe elsewhere, and the scratch folders of sessions that are over.
 *
 * PROOF, NEVER AGE. No rule waits on how old something is, with two exceptions,
 * where time is one more guard: the temp entries rule, on a list of names the
 * person writes (src/temp-entries.mjs), and worktrees outside
 * `.claude/worktrees/`, which a person may have made by hand. An item goes only
 * when a check proves it is finished; a probe that fails or answers unclearly
 * keeps it, and a record source that is missing or unreadable keeps every item
 * it could name. A leftover kept is a few GB; a live copy deleted is a
 * session's work. Just before each delete, `stillGoes(item)` runs every check
 * for that item again, GitHub included; anything but a clean yes keeps it.
 *
 *   - Chrome copies: `code_sign_clone.*` directories directly inside the
 *     user's `X/com.google.Chrome.code_sign_clone` or
 *     `X/org.chromium.Chromium.code_sign_clone`. One goes only when no process
 *     has a file open inside it and no running Chrome started before the copy
 *     was made (a long-running Chrome runs from a copy made after its start).
 *   - Worktrees: in the repositories the Claude desktop app's registry names
 *     (schemaVersion 2), and in those under each settings `repoRoots` folder;
 *     no readable registry turns both off. A copy under
 *     `<repo>/.claude/worktrees/` stays when the registry, a live process or an
 *     unarchived app session names it; git locks it; a process works in it or
 *     has a file in it open; it is detached or on the default branch; it has a
 *     changed, untracked or unknown ignored file, a nested repository or a link
 *     out; or it has an open pull request (gh, read only; no answer keeps it).
 *     Otherwise it goes when one merged pull request carries every commit, or
 *     when an owner record says its session is archived and the live remote
 *     has every commit; a copy with no owner and no merged pull request, every
 *     commit on the live remote, goes only when free space is below
 *     `lowMarkPct`. Below `lowMarkPct`, a copy whose HEAD is in the default
 *     branch or whose one merged pull request carries every commit goes even
 *     when the registry names it, it is detached or it has untracked files, as
 *     long as no unarchived session names it, git does not lock it, nothing
 *     uses it and it has no tracked change and no nested repository.
 *     `git worktree remove` only: never a branch delete or an unlock, and
 *     forced only to drop the untracked files of such a low-space copy.
 *   - Worktrees elsewhere (setting `worktreesAnywhere`): every other linked
 *     worktree `git worktree list` names in those repositories, never the main
 *     checkout. One goes only when nothing inside it changed for 30 days, the
 *     registry and no unarchived app session names it, git does not lock it,
 *     nothing uses it, it has no changed, untracked or unknown ignored file, no
 *     nested repository or link out, the live remote has every commit (a
 *     detached HEAD too) and, with gh, it has no open pull request. `git
 *     worktree remove` only, never forced; the branch stays.
 *   - Scratch: folders in Claude's scratch root (`claude-<uid>`) named (every
 *     non-alphanumeric character becomes `-`) after a worktree that no longer
 *     exists. An ended session can resume, so one goes only once its app
 *     session is archived or its Claude history is gone, and nothing uses it:
 *     no process inside, no open file, no git copy inside with a local change,
 *     an ignored file outside the caches, or a commit on any ref that its live
 *     remote lacks.
 *
 *   - Rebuildable folders: a `node_modules` or Swift `.build` in a linked
 *     worktree, only when git ignores it, the worktree has no unfinished work,
 *     nothing is using it and its package file and lockfile are committed and
 *     unchanged (an unowned worktree only when space is low).
 *   - Test folders: `<pid>-<name>` folders in the user's listed test
 *     directories whose process is gone and with no file open inside.
 *   - Module caches: hash-named cache folders in the user's listed cache
 *     directories that no repository links to or needs by lockfile hash, set
 *     aside by rename and re-checked before the delete.
 *   - uv cache: `uv cache prune` (never forced), skipped while anything holds
 *     the cache lock.
 *   - Old Playwright builds: browser builds no installed playwright names.
 *   - Stale worktree records: `git worktree prune` of records whose folder is gone,
 *     only when every such record is a session copy under `.claude/worktrees/`.
 *   - Temp entries: old entries of the user temp folder whose names start with a
 *     listed prefix, in small batches; nothing is listed by default.
 *   - Claude VM images: `vm_bundles/claudevm.bundle` in each Claude desktop app
 *     data folder (`Claude`, `Claude-*`), when no process is inside, has a file
 *     open inside or names it. The app downloads it again when it needs it.
 *   - Developer caches (setting `devCaches`): only under the low mark, the npm,
 *     Go build, SwiftPM and Xcode DerivedData caches the platform module names,
 *     when no process is inside, has a file open inside or names it.
 *
 * Preview (src/settings.mjs, on by default) turns every delete into a report.
 */

import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { findUv, pruneUvCache, pruneWorktreeRecords, sweepModuleCaches, sweepPlaywright, sweepRebuildables, sweepTestFolders } from "./rebuildables.mjs";
import { measureLeft } from "./largest.mjs";
import { DATA_VOLUME, commitsMissingFromLiveRemote, diskSpace, duBytes, git, openFilePaths, pathKeys, removeDirectChild, stillGoes } from "./probes.mjs";
import { DEFAULTS, readSettings } from "./settings.mjs";
import { sweepTempEntries, tempReport } from "./temp-entries.mjs";
import { commitsBeyondMergedHead, mergedPrInfo, openPrCount, parseWorktreePorcelain } from "./worktree-git.mjs";
import { dirHasLiveCwd, liveCwds } from "./worktree-liveness.mjs";
import { isInside, platform, within } from "./platform/index.mjs";

export { commitsMissingFromLiveRemote, diskSpace, removeDirectChild, stillGoes };

const execFileP = promisify(execFile);

// The system's own parts: the Chrome-copy roots and the one shape they may
// resolve to, the process list, the user temp folder and the gh lookup.
export const { CHROME_ROOT_RE, PS_BIN, chromeCopyRoots, findGh, userTempDir } = platform;
const { OPEN_FILES_FAILED, PROCESSES_FAILED } = platform;
const CHROME_COPY_PREFIX = "code_sign_clone.";
// The browser executable itself: the command up to its first option ends in
// the app's own binary name. An app that only names Chromium in its options
// (an Electron or CEF helper) is not a running Chrome.
const CHROME_EXEC_RE = /(?:^|\/)(?:Google Chrome|Chromium)$/;
const isChrome = (args) => CHROME_EXEC_RE.test(args.split(" -")[0].trimEnd());
// ps gives a start time to the second only: a Chrome this close to the copy's
// birth counts as started before it.
const PS_CLOCK_SLACK_MS = 5_000;

const CLAUDE_WORKTREE_REGISTRY = platform.worktreeRegistryPath?.();
const CLAUDE_APP_DIR_RE = /^Claude(-.+)?$/;
const VM_BUNDLE = "claudevm.bundle";
// Ignored paths a merged repo copy may still hold: dependencies, coverage and
// the code graph, which a fresh checkout rebuilds. Generic names (build, dist,
// .cache) are not here: a hand-placed file there, a secret included, keeps the
// copy. Any other ignored file keeps it too.
const CACHE_SEGMENTS = new Set(["node_modules", "coverage", ".nyc_output", "graphify-out", "__pycache__", ".pytest_cache"]);
const PROTECTED_BRANCHES = ["main", "master"];
const OUTSIDE_IDLE_DAYS = 30;
const OUTSIDE_IDLE_MS = OUTSIDE_IDLE_DAYS * 24 * 60 * 60 * 1000;
/** True when the free share of the disk is under the low mark (a percent). Unreadable space is not low. */
export const isLowSpace = (disk, lowMarkPct = DEFAULTS.lowMarkPct) => disk?.freePct != null && disk.freePct < lowMarkPct;
/** True when the free share of the disk is under the critical mark (a percent). Unreadable space is not critical. */
export const isCriticalSpace = (disk, criticalMarkPct) => isLowSpace(disk, criticalMarkPct);
/** Sizes are decimal (1 GB = 1,000,000,000 bytes), as the disk's own total and the Mac app's Format.swift are. */
export const GB = 1e9;
/** "28.3 GB": one decimal. */
export const formatGb = (b) => `${(b / GB).toFixed(1)} GB`;
/** "494 GB": a disk's total, no decimal, as the Mac app's Format.totalGB. */
export const formatTotalGb = (b) => `${Math.round(b / GB)} GB`;
/** One item's size, in the largest unit that fits; null is a size nothing measured. */
export function formatSize(b) {
	if (b === null) return "size not measured";
	if (b >= GB) return formatGb(b);
	return b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${(b / 1e3).toFixed(1)} KB`;
}
// The cleanup rules, the one list of them: each as its key in a run's result,
// the name the summary prints, the class a run may be limited to (--only) and
// the kind a history line adds it up under, with that kind's name.
export const CLEANUP_RULES = [
	{ key: "chrome", label: "Chrome copies", cls: "chrome", kind: "chrome", kindLabel: "Chrome copies" },
	{ key: "repos", label: "repo copies", cls: "worktrees", kind: "worktrees", kindLabel: "worktrees" },
	{ key: "codeFolder", label: "repo roots", cls: "worktrees", kind: "worktrees", kindLabel: "worktrees" },
	{ key: "scratch", label: "scratch", cls: "scratch", kind: "scratch", kindLabel: "scratch folders" },
	{ key: "rebuild", label: "rebuildable folders", cls: "rebuildables", kind: "rebuildables", kindLabel: "rebuildable folders" },
	{ key: "tests", label: "test folders", cls: "tests", kind: "tests", kindLabel: "test folders" },
	{ key: "caches", label: "module caches", cls: "caches", kind: "caches", kindLabel: "module caches" },
	{ key: "uv", label: "uv cache", cls: "uv", kind: "uv", kindLabel: "uv cache" },
	{ key: "playwright", label: "old Playwright builds", cls: "playwright", kind: "playwright", kindLabel: "old Playwright builds" },
	{ key: "records", label: "stale worktree records", cls: "worktrees", kind: "records", kindLabel: "worktree records" },
	{ key: "devCaches", label: "developer caches", cls: "devcaches", kind: "devcaches", kindLabel: "developer caches" },
	{ key: "temp", label: "old temp entries", cls: "temp", kind: "temp", kindLabel: "old temp entries" },
	{ key: "vm", label: "Claude VM images", cls: "vm", kind: "vm", kindLabel: "Claude VM images" },
];
/** `field` of each rule (its class or kind) as an object: that value to the keys of its rules, in list order. */
export const rulesBy = (field) => {
	const out = {};
	for (const r of CLEANUP_RULES) (out[r[field]] ??= []).push(r.key);
	return out;
};
// The classes a run may be limited to (--only), each as the rules it holds.
export const CLASSES = rulesBy("cls");
const DIRTY_REASON = "uncommitted or untracked files";
const RECHECK_REASON = "changed before the delete";

// ── small fs helpers ────────────────────────────────────────────────────────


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

// ── probes: one fresh look at the machine ───────────────────────────────────

function readJsonFiles(dir, depth) {
	const out = [];
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, ent.name);
		if (ent.isDirectory() && depth > 0) out.push(...readJsonFiles(p, depth - 1));
		else if (ent.isFile() && ent.name.endsWith(".json")) out.push(JSON.parse(readFileSync(p, "utf8")));
	}
	return out;
}

/**
 * The app's session records as `{ paths, archived }`, or null when the folder
 * or any record cannot be read. `archived` is true only for `isArchived: true`.
 */
function readSessionRecords(dir = platform.appSessionsDir) {
	try {
		return readJsonFiles(dir, 4)
			.filter((r) => r && typeof r === "object")
			.map((r) => ({ paths: [r.cwd, r.worktreePath, r.originCwd].filter((p) => typeof p === "string" && p), archived: r.isArchived === true }))
			.filter((r) => r.paths.length);
	} catch {
		return null;
	}
}

/** The path keys of Claude's history folder names, or null when the folder cannot be read. */
function historyNames(dir = platform.historyDir) {
	try {
		return new Set(readdirSync(dir).map(platform.pathKey));
	} catch {
		return null;
	}
}

/** One fresh look: working folders, open files, processes, session records, history and free space. */
async function lookAround({ execImpl, sessionsDir, historyDir, volume, statfsImpl, lowMarkPct }) {
	const [cwds, openPaths, procs] = await Promise.all([liveCwds({ execImpl }), openFilePaths({ execImpl }), platform.processList({ execImpl })]);
	const disk = diskSpace(volume, { statfsImpl });
	return { cwds, openPaths, procs, sessions: readSessionRecords(sessionsDir), history: historyNames(historyDir), lowSpace: isLowSpace(disk, lowMarkPct), freePct: disk.freePct };
}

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

// ── Chrome copies ───────────────────────────────────────────────────────────

/** Why one Chrome copy stays, or null when it may go. */
function chromeCopyKeeps(path, { openPaths, procs }) {
	if (!Array.isArray(openPaths)) return OPEN_FILES_FAILED;
	if (!Array.isArray(procs)) return PROCESSES_FAILED;
	const st = lstatSync(path);
	if (st.isSymbolicLink() || !st.isDirectory()) return "not a plain directory";
	if (openPaths.some((o) => within(o, path))) return "a process has a file open inside";
	// The later of birth and change time: a file system without birth times,
	// or a copy changed since, only makes more running Chromes count as older.
	const made = Math.max(st.birthtimeMs || 0, st.ctimeMs);
	if (procs.some((p) => isChrome(p.args) && p.startMs <= made + PS_CLOCK_SLACK_MS)) return "a Chrome started before it is running";
	return null;
}

/**
 * The Chrome-copy rule. `look` is the run's look (openPaths and procs), `probe`
 * takes a fresh one; a failed open-file or process list skips the whole rule. Never removes a
 * root itself.
 */
async function sweepChromeCopies({ roots, look: first, probe, apply = false, rootRe = CHROME_ROOT_RE, uid = platform.userId(), execImpl = execFileP }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null };
	// Chrome makes these copies on macOS only.
	if (roots === null) return { ...out, skipped: "not on this system" };
	if (!Array.isArray(first.openPaths) || !Array.isArray(first.procs)) {
		out.skipped = Array.isArray(first.openPaths) ? PROCESSES_FAILED : OPEN_FILES_FAILED;
		return out;
	}
	for (const root of roots) {
		if (!existsSync(root)) continue;
		let realRoot;
		try {
			realRoot = realpathSync(root);
			if (!rootRe.test(realRoot)) throw new Error("root outside the Chrome-copy pattern");
			if (statSync(realRoot).uid !== uid) throw new Error("root not owned by this user");
		} catch (e) {
			out.kept.push({ path: root, reason: e.message });
			continue;
		}
		for (const ent of readdirSync(realRoot, { withFileTypes: true })) {
			if (!ent.name.startsWith(CHROME_COPY_PREFIX)) continue;
			const path = join(realRoot, ent.name);
			try {
				const why = chromeCopyKeeps(path, first);
				if (why) throw new Error(why);
				const bytes = await duBytes(path, { execImpl });
				if (apply) {
					if (!(await stillGoes({ check: async () => chromeCopyKeeps(path, await probe()) === null }))) throw new Error(RECHECK_REASON);
					await removeDirectChild(path, realRoot);
				}
				out.removed.push({ path, bytes, reason: "no process has a file open inside, and no Chrome started before it is running" });
				out.bytes += bytes;
			} catch (e) {
				out.kept.push({ path, reason: e.message });
				if (e.code) out.errors += 1;
			}
		}
	}
	return out;
}

// ── Claude VM images ────────────────────────────────────────────────────────

/** The `vm_bundles` folder of each Claude desktop app data folder under `dir`, or [] when it cannot be read. */
export function vmBundleRoots(dir = platform.appSupportDir) {
	try {
		return readdirSync(dir)
			.filter((n) => CLAUDE_APP_DIR_RE.test(n))
			.map((n) => join(dir, n, "vm_bundles"));
	} catch {
		return [];
	}
}

/**
 * The Claude VM image rule: `claudevm.bundle` in each root goes when nothing
 * uses it (`inUse`), checked again with a fresh look just before the delete.
 */
async function sweepVmImages({ roots, look, probe, apply = false, uid = platform.userId(), execImpl = execFileP }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null };
	for (const root of roots) {
		const path = join(root, VM_BUNDLE);
		if (!existsSync(path)) continue;
		try {
			const realRoot = realpathSync(root);
			if (statSync(realRoot).uid !== uid) throw new Error("root not owned by this user");
			const why = inUse(path, look);
			if (why) throw new Error(why);
			const bytes = await duBytes(path, { execImpl });
			if (apply) {
				if (!(await stillGoes({ check: async () => inUse(path, await probe()) === null }))) throw new Error(RECHECK_REASON);
				await removeDirectChild(path, realRoot);
			}
			out.removed.push({ path, bytes, reason: "no process is inside, has a file open inside or names it; the app downloads it again" });
			if (typeof bytes === "number") out.bytes += bytes;
		} catch (e) {
			out.kept.push({ path, reason: e.message });
			if (e.code) out.errors += 1;
		}
	}
	return out;
}

// ── developer caches ────────────────────────────────────────────────────────

/** Why one developer cache stays, or null when it may go. */
function devCacheKeeps(path, look) {
	const st = lstatSync(path);
	if (st.isSymbolicLink() || !st.isDirectory()) return "not a plain directory";
	const used = inUse(path, look);
	if (used) return used;
	// A process whose open files could not be read may be inside (src/platform/linux.mjs).
	return look.openPaths.unreadableMayBeIn?.(path) ? "a process that could not be read may be inside" : null;
}

/**
 * The developer-cache rule: under the low mark only, each folder of `dirs` (a
 * cache that downloads or builds again) goes when nothing uses it, checked again
 * with a fresh look, free space included, just before the delete.
 */
async function sweepDevCaches({ dirs, look, probe, apply = false, uid = platform.userId(), execImpl = execFileP }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null };
	if (!look.lowSpace) return out;
	for (const path of dirs) {
		if (!existsSync(path)) continue;
		try {
			const realRoot = realpathSync(dirname(path));
			// Windows has no uid to compare.
			if (process.getuid && lstatSync(path).uid !== uid) throw new Error("not owned by this user");
			const why = devCacheKeeps(path, look);
			if (why) throw new Error(why);
			const bytes = await duBytes(path, { execImpl });
			if (apply) {
				const check = async () => {
					const fresh = await probe();
					return fresh.lowSpace && devCacheKeeps(path, fresh) === null;
				};
				if (!(await stillGoes({ check }))) throw new Error(RECHECK_REASON);
				await removeDirectChild(path, realRoot);
			}
			out.removed.push({ path, bytes, reason: "space is low, no process is inside, has a file open inside or names it, and it is made again when needed" });
			out.bytes += bytes;
		} catch (e) {
			out.kept.push({ path, reason: e.message });
			if (e.code) out.errors += 1;
		}
	}
	return out;
}

// ── worktrees ───────────────────────────────────────────────────────────────

/** The app's worktree registry entries, or `{ ok:false }` with why the rule is off. */
export function readWorktreeRegistry(path = CLAUDE_WORKTREE_REGISTRY) {
	// The platform names no registry when the app's data folder is not there.
	if (path === null) return { ok: false, reason: "app not installed" };
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return { ok: false, reason: "no readable app worktree registry" };
	}
	if (parsed?.schemaVersion !== 2 || !parsed.worktrees || typeof parsed.worktrees !== "object") {
		return { ok: false, reason: "unknown app worktree registry schema" };
	}
	return { ok: true, entries: Object.values(parsed.worktrees).filter((e) => e && typeof e === "object") };
}

/** The lowercased path keys of every copy the registry names, or null when it cannot be read. */
function registryListed(path) {
	const reg = readWorktreeRegistry(path);
	return reg.ok ? new Set(reg.entries.flatMap((e) => (typeof e.path === "string" ? pathKeys(e.path) : []))) : null;
}

/** One repository, resolved and checked, or null when it does not qualify. */
async function resolveRepo(baseRepo, { home, execImpl }) {
	try {
		const realRepo = realpathSync(baseRepo);
		if (!isInside(realRepo, realpathSync(home))) return null;
		const wtRoot = join(realRepo, ".claude", "worktrees");
		if (!lstatSync(wtRoot).isDirectory()) return null;
		await git(["-C", realRepo, "rev-parse", "--git-common-dir"], execImpl);
		let defaultBranch = null;
		try {
			defaultBranch = (await git(["-C", realRepo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], execImpl)).replace(/^origin\//, "");
		} catch {
			// no origin HEAD — main and master stay protected regardless
		}
		const records = parseWorktreePorcelain(await git(["-C", realRepo, "worktree", "list", "--porcelain"], execImpl));
		return { realRepo, realWtRoot: realpathSync(wtRoot), defaultBranch, protectedBranches: new Set([...PROTECTED_BRANCHES, defaultBranch].filter(Boolean)), records };
	} catch {
		return null;
	}
}

/**
 * One copy's status lines, or null when git could not say. One status scan with
 * both modes named, so the user's git config cannot hide a file; `matching`
 * lists an ignored folder as one line, never its contents. `-z` keeps git from
 * quoting a path with a space or a non-ASCII letter.
 */
async function statusLines(path, execImpl) {
	try {
		return (await git(["-C", path, "status", "--porcelain", "-z", "--ignored=matching", "--untracked-files=all"], execImpl)).split("\0").filter(Boolean);
	} catch {
		return null;
	}
}

/** Why one copy's status lines (from statusLines) keep it, or null when nothing does. */
function filesThatKeep(lines) {
	if (lines === null) return DIRTY_REASON;
	if (lines.some((l) => !l.startsWith("!! "))) return DIRTY_REASON;
	// The ignored entry itself must be a cache: a file only under a folder with such a name is not one.
	if (lines.some((l) => !CACHE_SEGMENTS.has(basename(l.slice(3))))) return "ignored files outside caches";
	return null;
}

/** `{ ok:true, prNumber }` when exactly one merged PR carries every commit on `branch`; `count` when gh answered. */
async function mergedCarriesAll(branch, { repo, gh, execImpl }) {
	const info = await mergedPrInfo(branch, { execGh: (_bin, args) => execImpl(gh, args, { cwd: repo, timeout: 60_000 }) });
	if (info === null) return { ok: false, reason: "gh failed" };
	if (info.count !== 1) return { ok: false, count: info.count, reason: `${info.count} merged pull requests` };
	const beyond = await commitsBeyondMergedHead(branch, info.headRefOid, { execImpl, repoRoot: repo });
	if (beyond !== 0) return { ok: false, count: 1, reason: "commits beyond the merged pull request" };
	return { ok: true, prNumber: info.prNumber };
}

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
 * `{ qualify, reason }` for a linked worktree outside `.claude/worktrees/`. A
 * person may have made it by hand, so it must also have been idle for 30 days,
 * and no low-space rule eases any check or forces the removal.
 */
async function evaluateOutsideCopy(rec, real, { repo, listed, look, gh, execImpl, now }) {
	const keep = (reason) => ({ qualify: false, reason });
	try {
		if (!lstatSync(join(real, ".git")).isFile()) return keep("not a linked worktree");
	} catch {
		return keep("not a linked worktree");
	}
	const keys = pathKeys(rec.path);
	if (keys.some((k) => listed.has(k))) return keep("the app's registry names it");
	if (!Array.isArray(look.sessions)) return keep("app session records unreadable");
	// A session working in a folder inside the worktree names it too.
	if (look.sessions.some((s) => !s.archived && s.paths.some((p) => pathKeys(p).some((x) => keys.some((k) => within(x, k)))))) return keep("an unarchived app session names it");
	if (rec.locked) return keep("locked");
	if (rec.prunable) return keep("registration only");
	const used = inUse(rec.path, look);
	if (used) return keep(used);
	if (!(await idleLongEnough(real, now, execImpl))) return keep(`changed in the last ${OUTSIDE_IDLE_DAYS} days, or that could not be checked`);
	const files = filesThatKeep(await statusLines(rec.path, execImpl)) ?? nestedRepoOrLinkOut(rec.path);
	if (files) return keep(files);
	if ((await commitsMissingFromLiveRemote(rec.path, execImpl, { doomed: real })) !== 0) return keep("the live remote lacks commits or could not be read");
	// A detached HEAD has no branch to ask about.
	if (gh && rec.branch) {
		const open = await openPrCount(rec.branch, { execGh: (_bin, args) => execImpl(gh, args, { cwd: repo.realRepo, timeout: 60_000 }) });
		if (open === null) return keep("gh failed");
		if (open > 0) return keep("an open pull request");
	}
	return { qualify: true, outside: true, reason: `idle for ${OUTSIDE_IDLE_DAYS} days, clean, and the live remote has every commit` };
}

/**
 * `{ qualify, reason }` for one listed worktree of a resolved repository,
 * every keep check of the rule first, then the three ways it may go. `look` is
 * one fresh lookAround(); `listed` the registry's path keys.
 */
async function evaluateRepoCopy(rec, { repo, listed, look, gh, execImpl, anywhere = false, now = Date.now() }) {
	let real;
	try {
		real = realpathSync(rec.path);
	} catch {
		return { qualify: false, reason: "path unresolvable" };
	}
	const notACopy = { qualify: false, reason: "not a session copy" };
	if (real === repo.realRepo) return notACopy;
	if (dirname(real) !== repo.realWtRoot) {
		// git lists the main checkout first; it is never judged, wherever the registry's repository path points.
		if (!anywhere || rec.path === repo.records[0]?.path) return notACopy;
		return evaluateOutsideCopy(rec, real, { repo, listed, look, gh, execImpl, now });
	}
	const keys = pathKeys(rec.path);
	let scanned;
	const scan = () => (scanned ??= statusLines(rec.path, execImpl));
	// Each pull request lookup runs at most once per copy, whichever check asks first.
	let open;
	let merged;
	const openPrs = () => (open ??= openPrCount(rec.branch, { execGh: (_bin, args) => execImpl(gh, args, { cwd: repo.realRepo, timeout: 60_000 }) }));
	const mergedPr = () => (merged ??= mergedCarriesAll(rec.branch, { repo: repo.realRepo, gh, execImpl }));
	if (look.lowSpace) {
		const low = await lowSpaceMerged(rec, keys, { repo, look, gh, execImpl, scan, openPrs, mergedPr });
		if (low) return low;
	}
	if (keys.some((k) => listed.has(k))) return { qualify: false, reason: "the app's registry names it" };
	if (!Array.isArray(look.sessions)) return { qualify: false, reason: "app session records unreadable" };
	const owners = look.sessions.filter((s) => s.paths.some((p) => pathKeys(p).some((k) => keys.includes(k))));
	if (owners.some((s) => !s.archived)) return { qualify: false, reason: "an unarchived app session names it" };
	if (rec.locked) return { qualify: false, reason: "locked" };
	if (rec.prunable) return { qualify: false, reason: "registration only" };
	const used = inUse(rec.path, look);
	if (used) return { qualify: false, reason: used };
	if (rec.detached || !rec.branch) return { qualify: false, reason: "detached HEAD" };
	if (repo.protectedBranches.has(rec.branch)) return { qualify: false, reason: "default branch" };
	const kept = filesThatKeep(await scan()) ?? nestedRepoOrLinkOut(rec.path);
	if (kept) return { qualify: false, reason: kept };
	if (!gh) return { qualify: false, reason: "gh unavailable" };
	const openCount = await openPrs();
	if (openCount === null) return { qualify: false, reason: "gh failed" };
	if (openCount > 0) return { qualify: false, reason: "an open pull request" };
	const carried = await mergedPr();
	if (carried.ok) return { qualify: true, reason: `merged in pull request ${carried.prNumber}` };
	if (carried.reason === "gh failed") return { qualify: false, reason: "gh failed" };
	if (owners.length) {
		return (await commitsMissingFromLiveRemote(rec.path, execImpl)) === 0
			? { qualify: true, reason: "its session is archived and the live remote has every commit" }
			: { qualify: false, reason: "its session is archived, but the live remote lacks commits or could not be read" };
	}
	if (carried.count !== 0) return { qualify: false, reason: carried.reason };
	if ((await commitsMissingFromLiveRemote(rec.path, execImpl)) !== 0) return { qualify: false, reason: "no merged pull request, and the live remote lacks commits or could not be read" };
	if (!look.lowSpace) return { qualify: false, reason: "no merged pull request, and space is not low" };
	return { qualify: true, reason: "pushed, and space is low" };
}

/** True when `rev` of the copy at `path` is in the local record of the remote's default branch. */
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
 * the usual rules decide.
 */
async function lowSpaceMerged(rec, keys, { repo, look, gh, execImpl, scan, openPrs, mergedPr }) {
	if (!Array.isArray(look.sessions)) return null;
	if (look.sessions.some((s) => !s.archived && s.paths.some((p) => pathKeys(p).some((k) => keys.includes(k))))) return null;
	if (rec.locked || rec.prunable || inUse(rec.path, look)) return null;
	const lines = await scan();
	if (lines === null || lines.some((l) => !l.startsWith("?? ") && !l.startsWith("!! "))) return null;
	if (nestedRepoOrLinkOut(rec.path, { links: false })) return null;
	const force = lines.some((l) => l.startsWith("?? "));
	if (await inDefaultBranch(rec.path, repo.defaultBranch, execImpl)) return { qualify: true, reason: "its head is in the default branch, and space is low", force };
	if (rec.detached || !rec.branch || !gh) return null;
	if ((await openPrs()) !== 0) return null;
	const merged = await mergedPr();
	return merged.ok ? { qualify: true, reason: `merged in pull request ${merged.prNumber}, and space is low`, force } : null;
}

/**
 * Remove one proven copy with `git worktree remove` (never unlocked, never its
 * branch; forced only when the low-space rule found untracked files and
 * nothing else); drop it from the repo's records.
 */
async function removeRepoCopy(rec, repo, execImpl, { force = false, outside = false } = {}) {
	if (!outside && dirname(realpathSync(rec.path)) !== repo.realWtRoot) throw new Error("escapes its root");
	await git(["-C", repo.realRepo, "worktree", "remove", ...(force ? ["--force"] : []), rec.path], execImpl);
	// Gone now, so its scratch folder can go in this same run.
	repo.records = repo.records.filter((r) => r !== rec);
}

/**
 * Every copy of one repository through evaluateRepoCopy; a proven copy is
 * checked again from scratch (registry, git's own list, a fresh look, gh)
 * just before its removal.
 */
async function sweepRepo(repo, out, { registryPath, listed, look, probe, apply, gh, home, execImpl, anywhere, now }) {
	for (const rec of repo.records) {
		const verdict = await evaluateRepoCopy(rec, { repo, listed, look, gh, execImpl, anywhere, now });
		if (!verdict.qualify) {
			if (verdict.reason !== "not a session copy") out.kept.push({ path: rec.path, reason: verdict.reason, repo: repo.realRepo });
			continue;
		}
		try {
			const bytes = await duBytes(rec.path, { execImpl });
			if (apply) {
				let force = false;
				let outside = false;
				const check = async () => {
					const fresh = await resolveRepo(repo.realRepo, { home, execImpl });
					const again = fresh?.records.find((r) => r.path === rec.path);
					const nowListed = registryListed(registryPath);
					if (!again || !nowListed) return false;
					const v = await evaluateRepoCopy(again, { repo: fresh, listed: nowListed, look: await probe(), gh, execImpl, anywhere, now });
					force = v.force === true;
					outside = v.outside === true;
					return v.qualify;
				};
				if (!(await stillGoes({ check }))) throw new Error(RECHECK_REASON);
				await removeRepoCopy(rec, repo, execImpl, { force, outside });
			}
			out.removed.push({ path: rec.path, bytes, branch: rec.branch, repo: repo.realRepo, reason: verdict.reason });
			out.bytes += bytes;
		} catch (e) {
			out.kept.push({ path: rec.path, reason: e.message, repo: repo.realRepo });
			if (e.message !== RECHECK_REASON) out.errors += 1;
		}
	}
}

/**
 * The worktree rule for the repositories the registry names. Off entirely
 * unless the registry reads with schemaVersion 2. Returns the resolved repos
 * and the listed paths so the repoRoots and scratch rules can use them.
 */
async function sweepRepoCopies({ registryPath = CLAUDE_WORKTREE_REGISTRY, look, probe, apply = false, gh = findGh(), home = homedir(), execImpl = execFileP, anywhere, now }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null, repos: [], listedPaths: [], registryOk: false };
	const reg = readWorktreeRegistry(registryPath);
	if (!reg.ok) {
		out.skipped = reg.reason;
		return out;
	}
	out.registryOk = true;
	if (!gh) out.skipped = "gh unavailable";
	const listed = new Set(reg.entries.flatMap((e) => (typeof e.path === "string" ? pathKeys(e.path) : [])));
	out.listedPaths = reg.entries.map((e) => e.path).filter((p) => typeof p === "string");
	const baseRepos = [...new Set(reg.entries.map((e) => e.baseRepo).filter((r) => typeof r === "string"))];
	for (const baseRepo of baseRepos) {
		const repo = await resolveRepo(baseRepo, { home, execImpl });
		if (!repo) continue;
		out.repos.push(repo);
		await sweepRepo(repo, out, { registryPath, listed, look, probe, apply, gh, home, execImpl, anywhere, now });
	}
	if (!out.skipped && out.kept.some((k) => k.reason === "gh failed")) out.skipped = "gh failed for some copies";
	return out;
}

// ── repoRoots ───────────────────────────────────────────────────────────────

/**
 * Git repositories (a `.git` directory, never a worktree's `.git` file) up to
 * two levels under each folder of `repoRoots`. A root that is missing or a
 * link is refused by name.
 */
function findCodeRepos(repoRoots = DEFAULTS.repoRoots) {
	const found = [];
	const refused = [];
	const walk = (dir, depth) => {
		let ents;
		try {
			ents = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const ent of ents) {
			if (!ent.isDirectory() || ent.name.startsWith(".") || ent.name === "node_modules") continue;
			const p = join(dir, ent.name);
			let isRepo = false;
			try {
				isRepo = lstatSync(join(p, ".git")).isDirectory();
			} catch {
				// not a repository
			}
			if (isRepo) found.push(p);
			else if (depth < 2) walk(p, depth + 1);
		}
	};
	for (const root of repoRoots) {
		let st;
		try {
			st = lstatSync(root);
		} catch {
			refused.push(`${root} (missing)`);
			continue;
		}
		if (st.isSymbolicLink()) refused.push(`${root} (a link)`);
		else if (!st.isDirectory()) refused.push(`${root} (not a folder)`);
		else walk(root, 1);
	}
	return { found, refused };
}

/**
 * The worktree rule for every repository under the settings' `repoRoots`,
 * with exactly the checks of the registry rule. A repository the registry
 * rule already visited is not visited twice. Off when the registry cannot be
 * read (it cannot tell which copies are leased).
 */
async function sweepCodeFolder({ repoRoots = DEFAULTS.repoRoots, registryPath = CLAUDE_WORKTREE_REGISTRY, registryOk, visited = [], look, probe, apply = false, gh = findGh(), home = homedir(), execImpl = execFileP, anywhere, now }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null, repos: [], refused: [] };
	if (!repoRoots.length) return out;
	if (!registryOk) {
		out.skipped = "no readable app worktree registry";
		return out;
	}
	const { found, refused } = findCodeRepos(repoRoots);
	out.refused = refused;
	if (refused.length) out.skipped = `refused ${refused.join(", ")}`;
	const listed = registryListed(registryPath) ?? new Set();
	const seen = new Set(visited);
	for (const repoPath of found) {
		const repo = await resolveRepo(repoPath, { home, execImpl });
		if (!repo || seen.has(repo.realRepo)) continue;
		seen.add(repo.realRepo);
		out.repos.push(repo);
		await sweepRepo(repo, out, { registryPath, listed, look, probe, apply, gh, home, execImpl, anywhere, now });
	}
	return out;
}

/** The `limit` largest folders directly under `dir`, from one size pass (partial output kept on timeout). */
export async function largestFolders(dir, { execImpl = execFileP, limit = 3, ...sizing } = {}) {
	const root = dir.replace(/\/+$/, "");
	return (await platform.childSizes(dir, { execImpl, ...sizing }))
		.filter((f) => f.path.replace(/\/+$/, "") !== root)
		.sort((a, b) => b.bytes - a.bytes)
		.slice(0, limit);
}

// ── scratch ─────────────────────────────────────────────────────────────────

/** The folder name Claude derives from a working directory. */
export const claudeScratchName = (p) => String(p).replace(/[^a-zA-Z0-9]/g, "-");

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

/** The app session records that name the copy a scratch folder belongs to. */
const sessionsNaming = (look, name) => look.sessions.filter((s) => s.paths.some((p) => platform.pathKey(claudeScratchName(p)) === name));

/** Why one scratch folder stays, or null when it may go. */
async function scratchKeeps(path, name, look, execImpl) {
	if (!Array.isArray(look.sessions)) return "app session records unreadable";
	if (!look.history) return "Claude history unreadable";
	const named = sessionsNaming(look, name);
	if (named.some((s) => !s.archived)) return "an unarchived app session names it";
	if (!named.length && look.history.has(name)) return "its session can still resume";
	const used = inUse(path, look);
	if (used) return used;
	for (const copy of gitCopiesIn(path)) {
		const files = filesThatKeep(await statusLines(copy, execImpl));
		if (files) return files === DIRTY_REASON ? "a git copy inside has a local change" : `a git copy inside has ${files}`;
		// Every branch and the stash go with the folder, not only HEAD.
		if ((await commitsMissingFromLiveRemote(copy, execImpl, { revs: ["--all"], doomed: dirname(path) })) !== 0) return "a git copy inside has commits its live remote lacks";
	}
	return null;
}

/**
 * The scratch rule. A folder is a candidate when its name is a session-copy
 * path of one of `repos` (forwarded through claudeScratchName) and no existing
 * or registered copy forwards to it or to a parent of it; scratchKeeps then
 * decides, and again just before the delete.
 */
export async function sweepScratch({ scratchRoot = platform.scratchRoot(), repos, listedPaths = [], look, probe, apply = false, execImpl = execFileP }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null };
	let realRoot;
	try {
		realRoot = realpathSync(scratchRoot);
	} catch {
		out.skipped = "no scratch folder";
		return out;
	}
	const live = new Set(listedPaths.map((p) => platform.pathKey(claudeScratchName(p))));
	const prefixes = [];
	for (const repo of repos) {
		prefixes.push(platform.pathKey(`${claudeScratchName(repo.realWtRoot)}-`));
		// Session copies only: the main checkout's own name prefixes every one.
		for (const r of repo.records) if (r.path !== repo.realRepo) live.add(platform.pathKey(claudeScratchName(r.path)));
		try {
			for (const n of readdirSync(repo.realWtRoot)) live.add(platform.pathKey(claudeScratchName(join(repo.realWtRoot, n))));
		} catch {
			// unreadable — no copy here can be proven gone
			return { ...out, skipped: "session-copy folder unreadable" };
		}
	}
	for (const ent of readdirSync(realRoot, { withFileTypes: true })) {
		const name = platform.pathKey(ent.name);
		const prefix = prefixes.find((p) => name.startsWith(p) && name.length > p.length);
		if (!prefix) continue;
		if ([...live].some((l) => name === l || name.startsWith(`${l}-`))) continue;
		const path = join(realRoot, ent.name);
		try {
			if (!ent.isDirectory()) throw new Error("not a plain directory");
			const why = await scratchKeeps(path, name, look, execImpl);
			if (why) throw new Error(why);
			const bytes = await duBytes(path, { execImpl });
			if (apply) {
				if (!(await stillGoes({ check: async () => (await scratchKeeps(path, name, await probe(), execImpl)) === null }))) throw new Error(RECHECK_REASON);
				await removeDirectChild(path, realRoot);
			}
			const reason = sessionsNaming(look, name).length ? "its worktree is gone, its app session is archived, and nothing uses it" : "its worktree and its Claude history are gone, and nothing uses it";
			out.removed.push({ path, bytes, reason });
			out.bytes += bytes;
		} catch (e) {
			out.kept.push({ path, reason: e.message });
			if (e.code) out.errors += 1;
		}
	}
	return out;
}

// ── one run ─────────────────────────────────────────────────────────────────

// The tests set TRASH_PANDA_NO_USER_TEMP, so none sweeps or sizes the real folder.
const ownTempDir = () => (process.env.TRASH_PANDA_NO_USER_TEMP ? null : userTempDir());

// A rule a run was not asked for (--only): nothing removed, nothing listed.
const notInOnly = (extra) => ({ removed: [], kept: [], errors: 0, bytes: 0, skipped: "not in --only", ...extra });

/**
 * Every rule once (or the rules of one class, `only`; see CLASSES), with free
 * space measured on the data volume before and after. It deletes only when
 * `apply` is asked for and the settings say `preview: false`; otherwise it
 * reports what it would remove. The repo rules are always read, never changed
 * outside their class, because the other rules name what is gone from them.
 */
export async function runLeftoversCleanup({ apply = false, only = null, limit = Number.POSITIVE_INFINITY, measureLargest = true, now = Date.now(), volume = DATA_VOLUME, deps = {} } = {}) {
	const execImpl = deps.execImpl ?? execFileP;
	const { settings, problems } = deps.settings ? { settings: { ...DEFAULTS, ...deps.settings }, problems: [] } : readSettings(deps.settingsPath);
	const deletes = apply && settings.preview === false;
	const allowed = only === null ? null : new Set(CLASSES[only]);
	const want = (key) => allowed === null || allowed.has(key);
	const statfsImpl = deps.statfsImpl;
	const probe = () => lookAround({ execImpl, sessionsDir: deps.sessionsDir, historyDir: deps.historyDir, volume, statfsImpl, lowMarkPct: settings.lowMarkPct });
	const before = diskSpace(volume, { statfsImpl }).freeBytes;
	const look = await probe();
	const gh = deps.gh === undefined ? findGh() : deps.gh;
	const common = { look, probe, gh, home: deps.home, execImpl };
	const worktrees = { ...common, anywhere: settings.worktreesAnywhere, now };
	const chrome = want("chrome") ? await sweepChromeCopies({ roots: deps.chromeRoots ?? chromeCopyRoots(), look, probe, apply: deletes, rootRe: deps.chromeRootRe, execImpl }) : notInOnly();
	const repoScan = await sweepRepoCopies({ registryPath: deps.registryPath, ...worktrees, apply: deletes && want("repos") });
	const codeScan = await sweepCodeFolder({ repoRoots: settings.repoRoots, registryPath: deps.registryPath, registryOk: repoScan.registryOk, visited: repoScan.repos.map((r) => r.realRepo), ...worktrees, apply: deletes && want("codeFolder") });
	const repos = want("repos") ? repoScan : notInOnly({ repos: repoScan.repos, listedPaths: repoScan.listedPaths, registryOk: repoScan.registryOk });
	const codeFolder = want("codeFolder") ? codeScan : notInOnly({ repos: codeScan.repos });
	const scratch = want("scratch") ? await sweepScratch({ scratchRoot: deps.scratchRoot, repos: [...repos.repos, ...codeFolder.repos], listedPaths: repos.listedPaths, look, probe, apply: deletes, execImpl }) : notInOnly();
	const visited = [...new Map([...repos.repos, ...codeFolder.repos].map((r) => [r.realRepo, r])).values()];
	const { cwds, openPaths, lowSpace } = look;
	const records = want("records") ? await pruneWorktreeRecords({ repos: visited, apply: deletes, execImpl }) : notInOnly();
	const playwright = want("playwright") ? await sweepPlaywright({ root: deps.playwrightRoot === undefined ? platform.playwrightRoot : deps.playwrightRoot, repos: visited, openPaths, apply: deletes, execImpl }) : notInOnly();
	const rebuild = want("rebuild") ? await sweepRebuildables({ repos: visited, listedPaths: repos.listedPaths, cwds, openPaths, lowSpace, apply: deletes, execImpl }) : notInOnly();
	const tests = want("tests") ? await sweepTestFolders({ dirs: settings.testDirs, openPaths, apply: deletes, limit, alive: deps.alive, execImpl }) : notInOnly();
	const caches = want("caches") ? await sweepModuleCaches({ dirs: settings.moduleCacheDirs, repos: visited, cwds, openPaths, apply: deletes, execImpl }) : notInOnly();
	const uv = want("uv") ? await pruneUvCache({ uvBin: deps.uvBin === undefined ? findUv() : deps.uvBin, apply: deletes, execImpl }) : notInOnly();
	const vm = want("vm") ? await sweepVmImages({ roots: deps.vmRoots ?? vmBundleRoots(), look, probe, apply: deletes, execImpl }) : notInOnly();
	const devCaches = !want("devCaches")
		? notInOnly()
		: await sweepDevCaches({ dirs: settings.devCaches ? (deps.devCacheDirs ?? platform.devCacheDirs) : [], look, probe, apply: deletes, execImpl });
	// Last: its pauses must not delay another rule.
	const temp = want("temp") ? await sweepTempEntries({ root: settings.tempPrefixes.length || settings.tempUnlisted ? (deps.tempRoot ?? ownTempDir()) : null, rootRe: deps.tempRootRe, settings, apply: deletes, now, alive: deps.alive, sleep: deps.sleep, execImpl }) : notInOnly();
	const diskAfter = diskSpace(volume, { statfsImpl });
	// The size scan runs here, only when space is low: a caller that already holds today's scan passes
	// `measureLargest: false` and gets null.
	const low = isLowSpace(diskAfter, settings.lowMarkPct);
	const largest = !low ? [] : measureLargest ? await measureLeft({ repoRoots: settings.repoRoots, folders: [deps.tempRoot ?? ownTempDir(), deps.historyDir ?? platform.historyDir, deps.scratchRoot ?? platform.scratchRoot()], largestFolders, execImpl }) : null;
	const rules = { chrome, repos, codeFolder, scratch, rebuild, tests, caches, uv, playwright, records, devCaches, temp, vm };
	return {
		at: new Date(now).toISOString(),
		apply: deletes,
		preview: settings.preview,
		settingsProblems: problems,
		...rules,
		duBytes: CLEANUP_RULES.reduce((n, { key }) => n + rules[key].bytes, 0),
		dfDeltaBytes: before === null || diskAfter.freeBytes === null ? null : diskAfter.freeBytes - before,
		freeBytesAfter: diskAfter.freeBytes,
		disk: diskAfter,
		largest,
	};
}

/**
 * Removed and kept copies per repository, both repo rules together. A copy the
 * first rule kept and the second removed counts once, as removed.
 */
function copiesPerRepo(r) {
	const byPath = new Map();
	for (const rule of [r.repos, r.codeFolder]) {
		for (const k of rule.kept) byPath.set(k.path, { ...k, removed: false });
		for (const x of rule.removed) byPath.set(x.path, { ...x, removed: true });
	}
	const perRepo = new Map();
	for (const c of byPath.values()) {
		const name = basename(c.repo);
		const row = perRepo.get(name) ?? { removed: 0, kept: 0, dirty: [] };
		if (c.removed) row.removed += 1;
		else row.kept += 1;
		if (!c.removed && c.reason === DIRTY_REASON) row.dirty.push(basename(c.path));
		perRepo.set(name, row);
	}
	return [...perRepo].sort(([a], [b]) => a.localeCompare(b));
}

/** The one line the session-start hook prints for a run. */
export function summaryLine(r) {
	const verb = r.apply ? "removed" : "would remove";
	const count = (n, what, bytes) => `${n} ${what}${bytes === undefined ? "" : ` (${formatGb(bytes)})`}`;
	const both = [r.repos, r.codeFolder];
	const parts = [
		count(r.chrome.removed.length, "Chrome copies", r.chrome.bytes),
		count(both.reduce((n, x) => n + x.removed.length, 0), "repo copies", both.reduce((n, x) => n + x.bytes, 0)),
		count(r.scratch.removed.length, "scratch folders", r.scratch.bytes),
		count(r.rebuild.removed.length, "rebuildable folders", r.rebuild.bytes),
		count(r.tests.removed.length, "test folders", r.tests.bytes),
		count(r.caches.removed.length, "module caches", r.caches.bytes),
		count(r.playwright.removed.length, "old Playwright builds", r.playwright.bytes),
		count(r.records.removed.length, "stale worktree records"),
		count(r.vm.removed.length, "Claude VM images", r.vm.bytes),
		count(r.devCaches.removed.length, "developer caches", r.devCaches.bytes),
	];
	const uvState = r.apply && r.uv.removed.length ? `pruned, ${formatGb(r.uv.bytes)} measured` : !r.apply && r.uv.wouldPrune ? "would be pruned" : "not pruned";
	let line = `Claude leftovers cleanup ${r.at}: ${verb} ${parts.join(", ")}, uv cache ${uvState}; up to ${formatGb(r.duBytes)} listed by size (copies can share disk space, so a delete can free less)`;
	if (r.apply && r.dfDeltaBytes !== null) line += `, ${formatGb(r.dfDeltaBytes)} of free space gained (measured)`;
	if (r.freeBytesAfter !== null) line += `, ${formatGb(r.freeBytesAfter)} free now`;
	const perRepo = copiesPerRepo(r).map(([name, c]) => `${name} ${c.removed} ${verb}, ${c.kept} kept${c.dirty.length ? ` (dirty: ${c.dirty.join(", ")})` : ""}`);
	if (perRepo.length) line += `. Worktrees: ${perRepo.join("; ")}`;
	line += tempReport(r.temp, verb);
	const skipped = CLEANUP_RULES.map(({ key, label }) => [label, r[key].skipped]).filter(([, why]) => why);
	if (skipped.length) line += `. Skipped: ${skipped.map(([what, why]) => `${what} (${why})`).join(", ")}`;
	if (r.preview !== false) line += ". Nothing was deleted: preview is on until settings.json sets preview to false";
	if (r.settingsProblems?.length) line += `. Settings problems: ${r.settingsProblems.join(", ")}`;
	return `${line}.`;
}
