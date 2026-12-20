/**
 * src/claude-leftovers.mjs — removes what Claude sessions leave behind on
 * disk, and nothing else.
 *
 * WHY THIS EXISTS. Coding-agent sessions leave gigabytes on a developer's
 * disk: copies of Chrome that a crashed or killed Chrome left in the macOS
 * temporary folder (about 1.4 GB each), finished repo copies whose every
 * commit is safe elsewhere, and the scratch folders of sessions that are over.
 *
 * PROOF, NOT AGE ALONE. An item goes only when the judge (src/judge.mjs) proves
 * it is finished; a probe that fails or answers unclearly keeps it, and a record
 * source that cannot be read keeps every item it could name. What is proven
 * finished goes at once; what nothing can prove or attribute goes after the next
 * restart or `idleDays` idle days, whichever is sooner. A leftover
 * kept is a few GB; a live copy deleted is a session's work. Just before each
 * delete, every check for that item runs again; anything but a clean yes keeps
 * it. Nothing here asks a hosting service anything.
 *
 *   - Chrome copies: `code_sign_clone.*` directories directly inside the
 *     user's `X/com.google.Chrome.code_sign_clone` or
 *     `X/org.chromium.Chromium.code_sign_clone`. One goes only when no process
 *     has a file open inside it and no running Chrome started before the copy
 *     was made (a long-running Chrome runs from a copy made after its start).
 *   - Worktrees: every linked worktree (never the main checkout) of the
 *     repositories the desktop app's registry names and of those under each
 *     settings `repoRoots` folder; outside `.claude/worktrees/` only with
 *     `worktreesAnywhere`. No readable registry turns both off. One goes when
 *     no owner reader (src/owners/) says its session is not over, or, known to
 *     none, nothing in it changed since the last restart or for `idleDays` days; git does not lock it; it is not
 *     on the default branch; a ref holds a detached HEAD; no git operation is
 *     half done; nothing uses it; and it has no changed, untracked or unknown
 *     ignored file, nested repository or link out. `git worktree remove` only,
 *     never forced; the branch stays, so no network is needed.
 *   - Scratch: each session's folder in Claude's scratch root (`claude-<uid>`),
 *     when its session is over, or nothing inside changed since the last
 *     restart or for `idleDays` days, nothing uses it and no git checkout inside holds
 *     unsaved work (a full clone: every commit on its remote, by plain git).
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
 *   - uv cache: `uv cache prune` (never forced); while anything holds the
 *     cache lock, only under the low mark, the archive entries no process uses.
 *   - Old Playwright builds: browser builds no installed playwright names.
 *   - Stale worktree records: `git worktree prune` of records whose folder is gone,
 *     only when every such record is a session copy under `.claude/worktrees/`.
 *   - Temp entries: old entries of the user temp folder whose names start with a
 *     listed prefix, in small batches; nothing is listed by default.
 *   - Claude VM images: `vm_bundles/claudevm.bundle` in each Claude desktop app
 *     data folder (`Claude`, `Claude-*`), when no process is inside, has a file
 *     open inside or names it. The app downloads it again when it needs it.
 *   - Developer caches (setting `devCaches`): only under the low mark, the npm,
 *     npx, pre-commit, gh, Go build, Go module, SwiftPM and Xcode DerivedData
 *     caches the platform module names (the Go module cache through `go clean -modcache`),
 *     when no process is inside, has a file open inside or names it.
 *
 * Preview (src/settings.mjs, on by default) turns every delete into a report.
 */

import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { findUv, isAlive, pruneUvCache, pruneWorktreeRecords, sweepModuleCaches, sweepPlaywright, sweepRebuildables, sweepTestFolders } from "./rebuildables.mjs";
import { openCache } from "./cache.mjs";
import { measureLeft } from "./largest.mjs";
import { DIRTY_REASON, beginTally, checkFailed, guardedGit, judge, mustGo, protectedBranches, stillRemovable } from "./judge.mjs";
import { loadOwners, newAnswers } from "./owners/index.mjs";
import { readWorktreeRegistry as readRegistry, registryListed } from "./owners/desktop.mjs";
import { claudeScratchName } from "./owners/transcripts.mjs";
import { DATA_VOLUME, commitsMissingFromLiveRemote, diskSpace, duBytes, git, openFilePaths, pathKeys, removeDirectChild, stillGoes } from "./probes.mjs";
import { DEFAULTS, readSettings, trashPandaDir } from "./settings.mjs";
import { mergeTemp, sweepTempEntries, tempReport } from "./temp-entries.mjs";
import { parseWorktreePorcelain } from "./worktree-git.mjs";
import { liveCwds } from "./worktree-liveness.mjs";
import { isInside, platform } from "./platform/index.mjs";

export { claudeScratchName, commitsMissingFromLiveRemote, diskSpace, removeDirectChild, stillGoes };

const execFileP = promisify(execFile);

// The system's own parts: the Chrome-copy roots and the one shape they may
// resolve to, the process list and the user temp folder.
export const { CHROME_ROOT_RE, PS_BIN, chromeCopyRoots, userTempDir } = platform;
const { OPEN_FILES_FAILED, PROCESSES_FAILED } = platform;
const CHROME_COPY_PREFIX = "code_sign_clone.";
const CLAUDE_WORKTREE_REGISTRY = platform.worktreeRegistryPath?.();
const CLAUDE_APP_DIR_RE = /^Claude(-.+)?$/;
const VM_BUNDLE = "claudevm.bundle";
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
const RECHECK_REASON = "changed before the delete";
// Scratch folders are judged again on one fresh look for each group this size.
const RECHECK_GROUP = 100;
// ── probes: one fresh look at the machine ───────────────────────────────────

/** One fresh look: working folders, open files, processes, owner readers and free space. */
async function lookAround({ execImpl, owners, volume, statfsImpl, lowMarkPct }) {
	const [cwds, openPaths, procs] = await Promise.all([liveCwds({ execImpl }), openFilePaths({ execImpl }), platform.processList({ execImpl })]);
	const disk = diskSpace(volume, { statfsImpl });
	return { cwds, openPaths, procs, owners: loadOwners({ ...owners, execImpl }), lowSpace: isLowSpace(disk, lowMarkPct), freePct: disk.freePct };
}

// ── Chrome copies ───────────────────────────────────────────────────────────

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
				await mustGo("chrome", { path, look: first });
				const bytes = await duBytes(path, { execImpl });
				if (apply) {
					if (!(await stillGoes({ check: async () => stillRemovable("chrome", { path, look: await probe() }) }))) throw new Error(RECHECK_REASON);
					await removeDirectChild(path, realRoot);
				}
				out.removed.push({ path, bytes, reason: "no process has a file open inside, and no Chrome started before it is running" });
				out.bytes += bytes;
			} catch (e) {
				out.kept.push({ path, reason: e.message });
				if (e.code && !checkFailed(e)) out.errors += 1;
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
 * uses it, checked again with a fresh look just before the delete.
 */
async function sweepVmImages({ roots, look, probe, apply = false, uid = platform.userId(), execImpl = execFileP }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null };
	for (const root of roots) {
		const path = join(root, VM_BUNDLE);
		if (!existsSync(path)) continue;
		try {
			const realRoot = realpathSync(root);
			if (statSync(realRoot).uid !== uid) throw new Error("root not owned by this user");
			await mustGo("vm", { path, look });
			const bytes = await duBytes(path, { execImpl });
			if (apply) {
				if (!(await stillGoes({ check: async () => stillRemovable("vm", { path, look: await probe() }) }))) throw new Error(RECHECK_REASON);
				await removeDirectChild(path, realRoot);
			}
			out.removed.push({ path, bytes, reason: "no process is inside, has a file open inside or names it; the app downloads it again" });
			if (typeof bytes === "number") out.bytes += bytes;
		} catch (e) {
			out.kept.push({ path, reason: e.message });
			if (e.code && !checkFailed(e)) out.errors += 1;
		}
	}
	return out;
}

// ── developer caches ────────────────────────────────────────────────────────

/**
 * The developer-cache rule: under the low mark only, each folder of `dirs` (a
 * cache that downloads or builds again) goes when nothing uses it, checked again
 * with a fresh look, free space included, just before the delete.
 */
async function sweepDevCaches({ dirs, look, probe, apply = false, uid = platform.userId(), execImpl = execFileP, goBin }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null };
	const goModCache = platform.goModCacheDir?.();
	for (const path of dirs) {
		if (!existsSync(path)) continue;
		try {
			const realRoot = realpathSync(dirname(path));
			// Windows has no uid to compare.
			if (process.getuid && lstatSync(path).uid !== uid) throw new Error("not owned by this user");
			await mustGo("devCache", { path, look });
			// Go makes its module cache read-only, so only go clears it.
			const isGoMod = path === goModCache;
			if (isGoMod && !goBin) throw new Error("go not found");
			const bytes = await duBytes(path, { execImpl });
			if (apply) {
				const check = async () => stillRemovable("devCache", { path, look: await probe() });
				if (!(await stillGoes({ check }))) throw new Error(RECHECK_REASON);
				// GOMODCACHE pins the folder that was checked; GOTOOLCHAIN=local keeps go from downloading a toolchain.
				if (isGoMod) await execImpl(goBin, ["clean", "-modcache"], { timeout: 600_000, env: { ...process.env, GOMODCACHE: path, GOTOOLCHAIN: "local" } });
				else await removeDirectChild(path, realRoot);
			}
			out.removed.push({ path, bytes, reason: "space is low, no process is inside, has a file open inside or names it, and it is made again when needed" });
			out.bytes += bytes;
		} catch (e) {
			out.kept.push({ path, reason: e.message });
			if (e.code && !checkFailed(e)) out.errors += 1;
		}
	}
	return out;
}

// ── worktrees ───────────────────────────────────────────────────────────────

/** The app's worktree registry entries, or `{ ok:false }` with why the rule is off. */
export const readWorktreeRegistry = (path = CLAUDE_WORKTREE_REGISTRY) => readRegistry(path);

/** One repository, resolved and checked, or null when it does not qualify. */
async function resolveRepo(baseRepo, { home, execImpl }) {
	try {
		const realRepo = realpathSync(baseRepo);
		if (!isInside(realRepo, realpathSync(home))) return null;
		const wtRoot = join(realRepo, ".claude", "worktrees");
		// A repository with no session-copy folder still has its worktrees judged.
		const realWtRoot = existsSync(wtRoot) && lstatSync(wtRoot).isDirectory() ? realpathSync(wtRoot) : null;
		await git(["-C", realRepo, "rev-parse", "--git-common-dir"], execImpl);
		let defaultBranch = null;
		try {
			defaultBranch = (await git(["-C", realRepo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], execImpl)).replace(/^origin\//, "");
		} catch {
			// no origin HEAD — main and master stay protected regardless
		}
		const records = parseWorktreePorcelain(await git(["-C", realRepo, "worktree", "list", "--porcelain"], execImpl));
		return { realRepo, realWtRoot, defaultBranch, protectedBranches: protectedBranches(defaultBranch), records };
	} catch {
		return null;
	}
}

/**
 * `{ qualify, reason }` for one listed worktree of a resolved repository, as the
 * judge sees it (src/judge.mjs). `look` is one fresh lookAround(). `cache` is
 * passed only on the first look, never on the check before a delete.
 */
async function evaluateRepoCopy(rec, { repo, look, execImpl, anywhere = false, now = Date.now(), cache, idleDays, bootMs, scratchRoot }) {
	let real;
	try {
		real = realpathSync(rec.path);
	} catch {
		return { qualify: false, reason: "path unresolvable" };
	}
	const outside = dirname(real) !== repo.realWtRoot;
	// git lists the main checkout first; it is never judged, wherever the registry's repository path points.
	if (real === repo.realRepo || (outside && (!anywhere || rec.path === repo.records[0]?.path))) return { qualify: false, reason: "not a session copy" };
	const v = await judge("worktree", { path: rec.path, rec, repo, look, execImpl, now, cache, idleDays, bootMs, scratchRoot });
	return v.keep !== undefined ? { qualify: false, reason: v.keep } : { qualify: true, reason: v.remove, outside };
}

/**
 * Remove one proven copy with `git worktree remove` (never forced or unlocked,
 * never its branch); drop it from the repo's records.
 */
async function removeRepoCopy(rec, repo, execImpl, { outside = false } = {}) {
	if (!outside && dirname(realpathSync(rec.path)) !== repo.realWtRoot) throw new Error("escapes its root");
	await git(["-C", repo.realRepo, "worktree", "remove", rec.path], execImpl);
	// Gone now, so it is out of the repository's records for the rules after this one.
	repo.records = repo.records.filter((r) => r !== rec);
}

/**
 * Every copy of one repository through evaluateRepoCopy; a proven copy is
 * checked again from scratch (registry, git's own list, a fresh look) just
 * before its removal.
 */
async function sweepRepo(repo, out, { registryPath, look, probe, apply, home, execImpl, anywhere, now, cache, idleDays, bootMs, scratchRoot }) {
	for (const rec of repo.records) {
		const verdict = await evaluateRepoCopy(rec, { repo, look, execImpl, anywhere, now, cache, idleDays, bootMs, scratchRoot });
		if (!verdict.qualify) {
			if (verdict.reason !== "not a session copy") out.kept.push({ path: rec.path, reason: verdict.reason, repo: repo.realRepo });
			continue;
		}
		try {
			const bytes = await duBytes(rec.path, { execImpl });
			if (apply) {
				let outside = false;
				const check = async () => {
					const fresh = await resolveRepo(repo.realRepo, { home, execImpl });
					const again = fresh?.records.find((r) => r.path === rec.path);
					if (!again || !registryListed(registryPath)) return false;
					const v = await evaluateRepoCopy(again, { repo: fresh, look: await probe(), execImpl, anywhere, now, idleDays, bootMs, scratchRoot });
					outside = v.outside === true;
					return v.qualify;
				};
				if (!(await stillGoes({ check }))) throw new Error(RECHECK_REASON);
				await removeRepoCopy(rec, repo, execImpl, { outside });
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
 * and the listed paths so the repoRoots and rebuildable rules can use them.
 */
async function sweepRepoCopies({ registryPath = CLAUDE_WORKTREE_REGISTRY, look, probe, apply = false, home = homedir(), execImpl = execFileP, anywhere, now, cache, idleDays, bootMs, scratchRoot }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null, repos: [], listedPaths: [], registryOk: false };
	const reg = readWorktreeRegistry(registryPath);
	if (!reg.ok) {
		out.skipped = reg.reason;
		return out;
	}
	out.registryOk = true;
	out.listedPaths = reg.entries.map((e) => e.path).filter((p) => typeof p === "string");
	const baseRepos = [...new Set(reg.entries.map((e) => e.baseRepo).filter((r) => typeof r === "string"))];
	for (const baseRepo of baseRepos) {
		const repo = await resolveRepo(baseRepo, { home, execImpl });
		if (!repo) continue;
		out.repos.push(repo);
		await sweepRepo(repo, out, { registryPath, look, probe, apply, home, execImpl, anywhere, now, cache, idleDays, bootMs, scratchRoot });
	}
	return out;
}

// ── repoRoots ───────────────────────────────────────────────────────────────

/**
 * Git repositories (a `.git` directory, never a worktree's `.git` file) up to
 * two levels under each folder of `repoRoots`, and the folders there that hold
 * no `.git` and are inside no checkout (`plain`, each a possible plain copy).
 * A root that is missing or a link is refused by name.
 */
function findCodeRepos(repoRoots = []) {
	const found = [];
	const plain = [];
	const refused = [];
	const walk = (dir, depth, inCheckout = false) => {
		let ents;
		try {
			ents = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const ent of ents) {
			if (!ent.isDirectory() || ent.name.startsWith(".") || ent.name === "node_modules") continue;
			const p = join(dir, ent.name);
			let dotGit = null;
			try {
				dotGit = lstatSync(join(p, ".git"));
			} catch {
				// not a checkout
			}
			if (dotGit?.isDirectory()) found.push(p);
			else {
				if (!dotGit && !inCheckout) plain.push(p);
				if (depth < 2) walk(p, depth + 1, inCheckout || dotGit !== null);
			}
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
	return { found, plain, refused };
}

/**
 * The folders that hold the user's repositories when the settings name none
 * (`repoRoots` null): the parent folder of each known repository. The home
 * folder itself is never one: a walk of it reaches every private folder.
 */
export function defaultRepoRoots(repos, home = homedir()) {
	let realHome = home;
	try {
		realHome = realpathSync(home);
	} catch {
		// the literal path still counts
	}
	return [...new Set(repos.map((r) => dirname(r.realRepo)))].filter((d) => d !== realHome && isInside(d, realHome));
}

// The top-level names of a repository's remote default branch, read once per run.
async function remoteTopNames(repo, execImpl) {
	if (repo.topNames !== undefined) return repo.topNames;
	const run = guardedGit(execImpl);
	// No remote branch, or a git that fails: nothing is a copy of it.
	const ask = (args) => git(["-C", repo.realRepo, ...args], run).catch(() => "");
	const ref = (await ask(["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])) || (await ask(["for-each-ref", "--count=1", "--sort=-committerdate", "--format=%(refname)", "refs/remotes"]));
	repo.topNames = ref ? (await ask(["ls-tree", "--name-only", ref])).split("\n").filter(Boolean) : null;
	return repo.topNames;
}

/**
 * The known repository a folder with no `.git` is a copy of, or null: the
 * first whose remote default branch has every one of its top-level names in
 * the folder. A copy with changed files is still found, and judged.
 */
async function copyOf(dir, repos, execImpl) {
	let names;
	try {
		names = new Set(readdirSync(dir));
	} catch {
		return null;
	}
	for (const repo of repos) {
		const top = await remoteTopNames(repo, execImpl);
		if (top?.length && top.every((n) => names.has(n))) return repo;
	}
	return null;
}

/**
 * The plain-copy rule: a folder under the roots with no `.git` that is a copy
 * of a known repository goes when the judge proves its files are one pushed
 * commit and nothing in it changed since the last restart or for the idle days.
 */
async function sweepPlainCopies(dirs, repos, out, { look, probe, apply, execImpl, now, idleDays, bootMs, scratchRoot }) {
	const known = new Set(repos.map((r) => r.realRepo));
	for (const dir of dirs) {
		let real;
		try {
			real = realpathSync(dir);
		} catch {
			continue;
		}
		if (known.has(real)) continue;
		const repo = await copyOf(real, repos, execImpl);
		if (!repo) continue;
		const item = { path: real, id: basename(real), repo, execImpl, now, idleDays, bootMs, scratchRoot };
		try {
			const v = await mustGo("plainCopy", { ...item, look });
			const bytes = await duBytes(real, { execImpl });
			if (apply) {
				if (!(await stillGoes({ check: async () => stillRemovable("plainCopy", { ...item, look: await probe() }) }))) throw new Error(RECHECK_REASON);
				await removeDirectChild(real, dirname(real));
			}
			out.removed.push({ path: real, bytes, repo: repo.realRepo, reason: v.remove });
			out.bytes += bytes;
		} catch (e) {
			out.kept.push({ path: real, reason: e.message, repo: repo.realRepo });
			if (e.code && !checkFailed(e)) out.errors += 1;
		}
	}
}

/**
 * The worktree rule for every repository under `repoRoots` (the settings'
 * list, or the known repositories' parent folders), with exactly the checks of
 * the registry rule, then the plain-copy rule for the folders there with no
 * `.git`. A repository the registry rule already visited is not visited twice.
 * Off when the registry cannot be read (it cannot tell which copies are leased).
 */
async function sweepCodeFolder({ repoRoots = [], registryPath = CLAUDE_WORKTREE_REGISTRY, registryOk, known = [], look, probe, apply = false, home = homedir(), execImpl = execFileP, anywhere, now, cache, idleDays, bootMs, scratchRoot }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null, repos: [], refused: [] };
	if (!repoRoots.length) return out;
	if (!registryOk) {
		out.skipped = "no readable app worktree registry";
		return out;
	}
	const { found, plain, refused } = findCodeRepos(repoRoots);
	out.refused = refused;
	if (refused.length) out.skipped = `refused ${refused.join(", ")}`;
	const seen = new Set(known.map((r) => r.realRepo));
	for (const repoPath of found) {
		const repo = await resolveRepo(repoPath, { home, execImpl });
		if (!repo || seen.has(repo.realRepo)) continue;
		seen.add(repo.realRepo);
		out.repos.push(repo);
		await sweepRepo(repo, out, { registryPath, look, probe, apply, home, execImpl, anywhere, now, cache, idleDays, bootMs, scratchRoot });
	}
	await sweepPlainCopies(plain, [...known, ...out.repos], out, { look, probe, apply, execImpl, now, idleDays, bootMs, scratchRoot });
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

// The folders of the scratch root that group sessions: one per working directory
// (its path with `-` for every other character) and `s`, the short form. The
// root's other entries are not session folders.
const SCRATCH_GROUP_RE = /^(-|[A-Za-z]--|s$)/;

/** Every session scratch folder under the root, as `{ path, parent, name, shortScratch? }`. */
function scratchItems(realRoot) {
	const items = [];
	for (const top of readdirSync(realRoot, { withFileTypes: true })) {
		if (!top.isDirectory() || !SCRATCH_GROUP_RE.test(top.name)) continue;
		const parent = join(realRoot, top.name);
		let names;
		try {
			names = readdirSync(parent, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of names) if (e.isDirectory() || e.isSymbolicLink()) items.push({ path: join(parent, e.name), parent, name: e.name, ...(top.name === "s" ? { shortScratch: e.name } : {}) });
	}
	return items;
}

/**
 * The scratch rule: every session's scratch folder goes to the judge, with or
 * without a repository copy, and again just before the delete. A linked
 * worktree inside is removed through git first, so no record of it is left.
 */
export async function sweepScratch({ scratchRoot = platform.scratchRoot(), look, probe, apply = false, now = Date.now(), idleDays, bootMs, uid = platform.userId(), execImpl = execFileP }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null };
	let realRoot;
	try {
		realRoot = realpathSync(scratchRoot);
	} catch {
		out.skipped = "no scratch folder";
		return out;
	}
	const itemOf = ({ path, name, shortScratch }) => ({ path, id: name, shortScratch, realRoot, now, idleDays, bootMs, uid, execImpl });
	const kept = (path, e) => {
		out.kept.push({ path, reason: e.message });
		if (typeof e.code === "string" && !checkFailed(e)) out.errors += 1;
	};
	const passed = [];
	for (const entry of scratchItems(realRoot)) {
		try {
			// The judge's own walk sizes it.
			const v = await mustGo("scratch", { ...itemOf(entry), look });
			passed.push({ ...entry, v });
		} catch (e) {
			kept(entry.path, e);
		}
	}
	// A whole look takes a second or two: one fresh look serves each group of deletes.
	const step = apply ? RECHECK_GROUP : Math.max(passed.length, 1);
	for (let at = 0; at < passed.length; at += step) {
		const group = passed.slice(at, at + step);
		const fresh = apply ? await probe() : null;
		for (const entry of group) {
			const { path, parent, v } = entry;
			try {
				if (apply) {
					const again = await judge("scratch", { ...itemOf(entry), look: fresh });
					if (again.keep !== undefined) throw new Error(RECHECK_REASON);
					for (const w of again.worktrees) await git(["-C", w.commonDir, "worktree", "remove", w.dir], guardedGit(execImpl));
					if (existsSync(path)) await removeDirectChild(path, parent);
				}
				out.removed.push({ path, bytes: v.bytes, reason: v.remove });
				out.bytes += v.bytes;
			} catch (e) {
				kept(path, e);
			}
		}
	}
	return out;
}

// ── one run ─────────────────────────────────────────────────────────────────

// The tests set TRASH_PANDA_NO_USER_TEMP, so none sweeps or sizes the real folder.
const ownTempDir = () => (process.env.TRASH_PANDA_NO_USER_TEMP ? null : userTempDir());
const ownSharedTemp = () => (process.env.TRASH_PANDA_NO_USER_TEMP ? null : platform.sharedTempDir());
// Nor the real scratch root: a test names its own, here or with CLAUDE_CODE_TMPDIR.
const ownScratchRoot = () => (process.env.TRASH_PANDA_NO_USER_TEMP && !process.env.CLAUDE_CODE_TMPDIR ? null : platform.scratchRoot());

/** `exec` with each child process it starts counted in `children`, with the time until it ended. */
export function countingExec(exec, children) {
	return (...args) => {
		children.count += 1;
		const start = performance.now();
		const done = () => {
			children.wallMs += performance.now() - start;
		};
		try {
			const out = exec(...args);
			if (typeof out?.then === "function") return out.finally(done);
			done();
			return out;
		} catch (e) {
			done();
			throw e;
		}
	};
}

/** The removals of the last days (`{ path, id }`) whose session an owner reader now says is running or paused. */
export async function stillRunning(items, owners) {
	if (!items.length || !Array.isArray(owners)) return [];
	const out = [];
	for (const item of items) {
		for (const ask of owners) {
			try {
				if ([await ask(item)].flat()[0] === "no") {
					out.push(item.path);
					break;
				}
			} catch {
				// a reader that cannot answer flags nothing
			}
		}
	}
	return out;
}

// A rule a run was not asked for (--only): nothing removed, nothing listed.
const notInOnly = (extra) => ({ removed: [], kept: [], errors: 0, bytes: 0, skipped: "not in --only", ...extra });

/**
 * Every rule once (or the rules of one class, `only`; see CLASSES), with free
 * space measured on the data volume before and after. It deletes only when
 * `apply` is asked for and the settings say `preview: false`; otherwise it
 * reports what it would remove. The repo rules are always read, never changed
 * outside their class, because the other rules name what is gone from them.
 */
export async function runLeftoversCleanup({ apply = false, only = null, limit = Number.POSITIVE_INFINITY, measureLargest = true, now = Date.now(), volume = DATA_VOLUME, caps = {}, recheck = [], deps = {} } = {}) {
	const children = { count: 0, wallMs: 0 };
	const execImpl = countingExec(deps.execImpl ?? execFileP, children);
	const { settings, problems } = deps.settings ? { settings: { ...DEFAULTS, ...deps.settings }, problems: [] } : readSettings(deps.settingsPath);
	const deletes = apply && settings.preview === false;
	const allowed = only === null ? null : new Set(CLASSES[only]);
	const want = (key) => allowed === null || allowed.has(key);
	const statfsImpl = deps.statfsImpl;
	const cache = openCache(deps.cacheDir ?? trashPandaDir());
	// A rule's cap holds only where items are deleted: a preview shows all it would remove.
	const tally = beginTally(deletes ? caps : {});
	const answers = newAnswers();
	const finders = {};
	// Each finder's time, in ms, under its rule's key.
	const timed = async (key, fn) => {
		const start = performance.now();
		try {
			return await fn();
		} finally {
			finders[key] = (finders[key] ?? 0) + Math.round(performance.now() - start);
		}
	};
	const owners = {
		answers,
		sessionsDir: deps.sessionsDir ?? platform.appSessionsDir,
		headlessDir: deps.headlessDir ?? platform.headlessSessionsDir,
		historyDir: deps.historyDir ?? platform.historyDir,
		registryPath: deps.registryPath === undefined ? (CLAUDE_WORKTREE_REGISTRY ?? null) : deps.registryPath,
		commands: settings.ownerCommands,
		alive: deps.alive ?? isAlive,
		cache,
	};
	const scratchRoot = deps.scratchRoot === undefined ? ownScratchRoot() : deps.scratchRoot;
	const tempOn = settings.tempPrefixes.length > 0 || settings.tempUnlisted;
	const tempRoot = tempOn ? (deps.tempRoot ?? ownTempDir()) : null;
	const sharedTemp = !tempOn ? null : deps.sharedTempRoot === undefined ? ownSharedTemp() : deps.sharedTempRoot;
	// The last restart: nothing made before it can belong to a process that still runs.
	const bootMs = deps.bootMs ?? Date.now() - uptime() * 1000;
	const probe = () => lookAround({ execImpl, owners, volume, statfsImpl, lowMarkPct: settings.lowMarkPct });
	const before = diskSpace(volume, { statfsImpl }).freeBytes;
	const look = await timed("look", probe);
	const worktrees = { look, probe, home: deps.home, execImpl, anywhere: settings.worktreesAnywhere, now, cache, idleDays: settings.idleDays, bootMs, scratchRoot };
	const chrome = want("chrome") ? await timed("chrome", () => sweepChromeCopies({ roots: deps.chromeRoots ?? chromeCopyRoots(), look, probe, apply: deletes, rootRe: deps.chromeRootRe, execImpl })) : notInOnly();
	const repoScan = await timed("repos", () => sweepRepoCopies({ registryPath: deps.registryPath, ...worktrees, apply: deletes && want("repos") }));
	// No roots in the settings: the folders that hold the known repositories.
	const repoRoots = settings.repoRoots ?? defaultRepoRoots(repoScan.repos, deps.home);
	const codeScan = await timed("codeFolder", () => sweepCodeFolder({ repoRoots, registryPath: deps.registryPath, registryOk: repoScan.registryOk, known: repoScan.repos, ...worktrees, apply: deletes && want("codeFolder") }));
	const repos = want("repos") ? repoScan : notInOnly({ repos: repoScan.repos, listedPaths: repoScan.listedPaths, registryOk: repoScan.registryOk });
	const codeFolder = want("codeFolder") ? codeScan : notInOnly({ repos: codeScan.repos });
	const scratch = want("scratch") ? await timed("scratch", () => sweepScratch({ scratchRoot, look, probe, apply: deletes, now, idleDays: settings.idleDays, bootMs, execImpl })) : notInOnly();
	const visited = [...new Map([...repos.repos, ...codeFolder.repos].map((r) => [r.realRepo, r])).values()];
	const { cwds, openPaths, lowSpace } = look;
	const records = want("records") ? await timed("records", () => pruneWorktreeRecords({ repos: visited, apply: deletes, execImpl })) : notInOnly();
	const playwright = want("playwright") ? await timed("playwright", () => sweepPlaywright({ root: deps.playwrightRoot === undefined ? platform.playwrightRoot : deps.playwrightRoot, repos: visited, openPaths, apply: deletes, execImpl })) : notInOnly();
	const rebuild = want("rebuild") ? await timed("rebuild", () => sweepRebuildables({ repos: visited, listedPaths: repos.listedPaths, cwds, openPaths, lowSpace, apply: deletes, now, idleDays: settings.idleDays, bootMs, execImpl })) : notInOnly();
	const tests = want("tests") ? await timed("tests", () => sweepTestFolders({ dirs: settings.testDirs, openPaths, apply: deletes, limit, alive: deps.alive, execImpl })) : notInOnly();
	const caches = want("caches") ? await timed("caches", () => sweepModuleCaches({ dirs: settings.moduleCacheDirs, repos: visited, cwds, openPaths, apply: deletes, execImpl })) : notInOnly();
	const uv = want("uv") ? await timed("uv", () => pruneUvCache({ uvBin: deps.uvBin === undefined ? findUv() : deps.uvBin, apply: deletes, execImpl, look, probe, now })) : notInOnly();
	const vm = want("vm") ? await timed("vm", () => sweepVmImages({ roots: deps.vmRoots ?? vmBundleRoots(), look, probe, apply: deletes, execImpl })) : notInOnly();
	const devCaches = !want("devCaches")
		? notInOnly()
		: await timed("devCaches", () => sweepDevCaches({ dirs: settings.devCaches ? (deps.devCacheDirs ?? platform.devCacheDirs) : [], look, probe, apply: deletes, execImpl, goBin: deps.goBin === undefined ? platform.findGo?.() : deps.goBin }));
	// Last: its pauses must not delay another rule.
	const tempPass = (root, extra) => sweepTempEntries({ root, settings, apply: deletes, now, alive: deps.alive, sleep: deps.sleep, execImpl, bootMs, loadOwners: () => loadOwners({ ...owners, execImpl }), ...extra });
	let temp = want("temp") ? await timed("temp", () => tempPass(tempRoot, { rootRe: deps.tempRootRe })) : notInOnly();
	// The shared /tmp second, with the same rules: only this user's entries, never the scratch root.
	if (want("temp") && sharedTemp) temp = mergeTemp(temp, await timed("sharedTemp", () => tempPass(sharedTemp, { rootRe: deps.sharedTempRe ?? platform.SHARED_TEMP_RE, shared: true, skip: [scratchRoot, tempRoot] })));
	const diskAfter = diskSpace(volume, { statfsImpl });
	// The size scan runs here, only when space is low: a caller that already holds today's scan passes
	// `measureLargest: false` and gets null.
	const low = isLowSpace(diskAfter, settings.lowMarkPct);
	const sizing = performance.now();
	const largest = !low ? [] : measureLargest ? await measureLeft({ repoRoots, folders: [deps.tempRoot ?? ownTempDir(), deps.historyDir ?? platform.historyDir, deps.scratchRoot ?? ownScratchRoot()].filter(Boolean), largestFolders, execImpl }) : null;
	const sizedMs = Math.round(performance.now() - sizing);
	const wrongRemovals = await timed("recheck", async () => stillRunning(recheck, loadOwners({ ...owners, answers: newAnswers(), execImpl })));
	const saving = performance.now();
	cache.save(now);
	// The parts of the temp passes, and of the end of the run, in ms.
	const tempPhases = Object.fromEntries(Object.entries(temp.phases ?? {}).map(([k, v]) => [`temp${k[0].toUpperCase()}${k.slice(1)}`, v]));
	const phases = { ...tempPhases, largest: sizedMs, save: Math.round(performance.now() - saving) };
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
		// What the run's history line explains it with (src/run-log.mjs).
		watch: { finders, phases, owners: answers, cacheHits: cache.hits, checksFailed: tally.checksFailed, checkErrors: tally.checkErrors, capped: tally.capped, decided: tally.decided, children: { count: children.count, wallMs: Math.round(children.wallMs) }, wrongRemovals },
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
	const entries = r.uv.holders?.length && r.uv.removed.length ? `${r.uv.removed.length} unused entries ${r.apply ? "removed" : "would be removed"} (${formatGb(r.uv.bytes)}) while the lock is held` : null;
	const uvState = entries ?? (r.apply && r.uv.removed.length ? `pruned, ${formatGb(r.uv.bytes)} measured` : !r.apply && r.uv.wouldPrune ? "would be pruned" : "not pruned");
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
