/**
 * src/rebuildables.mjs — the cleanup kinds beyond Chrome copies, repo copies and
 * scratch. Each kind and what proves a folder safe to remove:
 *
 *   - rebuildable folders: a linked worktree's ignored `node_modules` or Swift
 *     `.build`, with no process or open file inside, no unfinished work, git
 *     tracking nothing in it, and the package file plus lockfile committed and
 *     unchanged. A worktree no app session owns goes only when space is low.
 *     A checkout unchanged since the last restart or for `idleDays` days loses
 *     the folder even with unsaved work, while its package file and lockfile
 *     exist; its own files are never touched.
 *   - test folders: `<pid>-<name>` folders directly inside a listed directory,
 *     once that pid is gone and no file is open inside.
 *   - module caches: hash-named folders inside a listed directory that no
 *     repository links to, no lockfile hash names and no process uses. The
 *     folder is renamed aside and checked again before it is deleted.
 *   - uv cache: `uv cache prune` (never forced) when nothing holds the cache lock.
 *     While a uv process holds it, and only under the low mark, each archive
 *     entry no process is inside, has a file open in or names (itself or through
 *     an environment link) and that is a day old goes; uv downloads it again.
 *   - old Playwright builds: builds no installed playwright's browsers.json names.
 *   - stale worktree records: `git worktree prune` of records whose folder is gone,
 *     only when every such record is a session copy under `.claude/worktrees/`.
 *
 * A listed folder or a folder inside it is never followed through a link. Any
 * failed probe means keep. Every sweep returns
 * `{ removed, kept, errors, bytes, skipped }`; `apply: false` deletes nothing.
 */

import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse } from "node:path";
import { promisify } from "node:util";
import { LOCKFILES, judge, mustGo, stillRemovable } from "./judge.mjs";
import { diskSpace, duBytes, openFilePaths, pathKeys, removeDirectChild, stillGoes } from "./probes.mjs";
import { liveCwds } from "./worktree-liveness.mjs";
import { platform } from "./platform/index.mjs";

const execFileP = promisify(execFile);

const empty = () => ({ removed: [], kept: [], errors: 0, bytes: 0, skipped: null });
export { LOCKFILES };
const ASIDE = ".trash-panda-aside-";

export const { findUv } = platform;
const { OPEN_FILES_FAILED } = platform;

/** True while `pid` is a running process (a process we may not signal still counts). */
export function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === "EPERM";
	}
}

/** Why a listed folder is refused, or null: it must be an absolute, existing, real directory. */
function refuseListed(dir) {
	if (typeof dir !== "string" || !isAbsolute(dir)) return "not an absolute path";
	let st;
	try {
		st = lstatSync(dir);
	} catch {
		return "missing";
	}
	if (st.isSymbolicLink()) return "a link";
	return st.isDirectory() ? null : "not a directory";
}

const refuseChild = (ent) => (ent.isSymbolicLink() ? "a link" : ent.isDirectory() ? null : "not a directory");

/**
 * Size a candidate, and on apply re-check it and delete it. `item.reason` says
 * why it goes; a reason to stay goes to `kept`, never a throw.
 */
async function take(out, item, { realRoot, apply, execImpl, ...extra }) {
	try {
		const bytes = await duBytes(item.path, { execImpl });
		if (apply) {
			if (!(await stillGoes(item))) {
				out.kept.push({ path: item.path, reason: "changed before delete", ...extra });
				return;
			}
			await removeDirectChild(item.path, realRoot);
		}
		out.removed.push({ path: item.path, bytes, reason: item.reason, ...extra });
		out.bytes += bytes;
	} catch (e) {
		out.kept.push({ path: item.path, reason: e.message, ...extra });
		out.errors += 1;
	}
}

// ── rebuildable folders ─────────────────────────────────────────────────────

const isOwned = (wt, owned) => pathKeys(wt).some((k) => owned.has(k));

async function rebuildVerdict(item) {
	const v = await judge("rebuildable", item);
	return v.keep ?? (v.idle ? "idle" : true);
}

export async function sweepRebuildables({ repos, listedPaths = [], cwds, openPaths, lowSpace = false, apply = false, now, idleDays, bootMs, execImpl = execFileP }) {
	const out = empty();
	if (!Array.isArray(cwds) || !Array.isArray(openPaths)) {
		out.skipped = OPEN_FILES_FAILED;
		return out;
	}
	const owned = new Set(listedPaths.flatMap(pathKeys));
	for (const repo of new Map(repos.map((r) => [r.realRepo, r])).values()) {
		for (const rec of repo.records) {
			let wt;
			try {
				wt = realpathSync(rec.path);
			} catch {
				continue;
			}
			if (wt === repo.realRepo) continue;
			for (const name of ["node_modules", ".build"]) {
				const path = join(wt, name);
				try {
					lstatSync(path);
				} catch {
					continue;
				}
				const verdict = (c, o) => rebuildVerdict({ path, wt, name, rec, owned: isOwned(wt, owned), lowSpace, cwds: c, open: o, now, idleDays, bootMs, execImpl });
				const first = await verdict(cwds, openPaths);
				if (first !== true && first !== "idle") {
					out.kept.push({ path, reason: first, repo: repo.realRepo });
					continue;
				}
				const check = async () => [true, "idle"].includes(await verdict(await liveCwds({ execImpl }), await openFilePaths({ execImpl })));
				const reason =
					first === "idle"
						? "can be rebuilt from its package file and lockfile, and its checkout was unchanged since the last restart or for the idle days"
						: `can be rebuilt from its committed lockfile, and ${isOwned(wt, owned) ? "the app owns its worktree" : "space is low"}`;
				await take(out, { path, check, reason }, { realRoot: wt, apply, execImpl, repo: repo.realRepo });
			}
		}
	}
	return out;
}

// ── test folders ────────────────────────────────────────────────────────────

async function testVerdict(path, pid, alive, open) {
	const v = await judge("testFolder", { path, pid, alive, open });
	return v.keep ?? true;
}

export async function sweepTestFolders({ dirs, openPaths, apply = false, limit = Number.POSITIVE_INFINITY, alive = isAlive, execImpl = execFileP }) {
	const out = empty();
	if (!dirs?.length) return out;
	if (!Array.isArray(openPaths)) {
		out.skipped = OPEN_FILES_FAILED;
		return out;
	}
	for (const dir of dirs) {
		const refused = refuseListed(dir);
		if (refused) {
			out.kept.push({ path: dir, reason: refused });
			continue;
		}
		const realDir = realpathSync(dir);
		for (const ent of readdirSync(realDir, { withFileTypes: true })) {
			const m = /^(\d+)-./.exec(ent.name);
			if (!m) continue;
			const path = join(realDir, ent.name);
			const pid = Number(m[1]);
			const verdict = refuseChild(ent) ?? (await testVerdict(path, pid, alive, openPaths));
			if (verdict !== true) {
				out.kept.push({ path, reason: verdict });
			} else if (out.removed.length >= limit) {
				out.kept.push({ path, reason: "over this run's limit" });
			} else {
				const check = async () => testVerdict(path, pid, alive, await openFilePaths({ execImpl }));
				await take(out, { path, check, reason: `process ${pid} is gone, and no process has a file open inside` }, { realRoot: realDir, apply, execImpl });
			}
		}
	}
	return out;
}

// ── module caches ───────────────────────────────────────────────────────────

/** True when the judge lets one module cache go, else why it stays. */
async function cacheVerdict(name, orig, cur, repoPaths, cwds, open) {
	const v = await judge("moduleCache", { name, orig, path: cur, repoPaths, cwds, open });
	return v.keep ?? true;
}

export async function sweepModuleCaches({ dirs, repos, cwds, openPaths, apply = false, execImpl = execFileP }) {
	const out = empty();
	if (!dirs?.length) return out;
	if (!repos.length) {
		out.skipped = "no repositories visited, so any cache could still be in use";
		return out;
	}
	if (!Array.isArray(cwds) || !Array.isArray(openPaths)) {
		out.skipped = OPEN_FILES_FAILED;
		return out;
	}
	const paths = [...new Set(repos.flatMap((r) => r.records.map((x) => x.path)))];
	for (const dir of dirs) {
		const refused = refuseListed(dir);
		if (refused) {
			out.kept.push({ path: dir, reason: refused });
			continue;
		}
		const realDir = realpathSync(dir);
		const itemFor = (name, orig, cur) => ({
			path: cur,
			reason: "no repository links to it, no lockfile hash needs it, and nothing uses it",
			check: async () => cacheVerdict(name, orig, cur, paths, await liveCwds({ execImpl }), await openFilePaths({ execImpl })),
		});
		// A stopped run may have left a cache aside: put it back, or finish removing it.
		for (const ent of readdirSync(realDir, { withFileTypes: true })) {
			const hash = ent.name.startsWith(ASIDE) ? ent.name.slice(ASIDE.length) : "";
			const m = /^[0-9a-f]{8,}$/i.test(hash) ? [ent.name, hash] : null;
			if (!m) continue;
			const aside = join(realDir, ent.name);
			const orig = join(realDir, m[1]);
			const refusedChild = refuseChild(ent);
			if (refusedChild) {
				out.kept.push({ path: aside, reason: refusedChild });
			} else if ((await cacheVerdict(m[1], orig, aside, paths, cwds, openPaths)) === true) {
				await take(out, itemFor(m[1], orig, aside), { realRoot: realDir, apply, execImpl, restored: false });
			} else if (existsSync(orig)) {
				out.kept.push({ path: aside, reason: "a stopped run left it aside; its name is taken" });
			} else {
				if (apply) renameSync(aside, orig);
				out.kept.push({ path: orig, reason: apply ? "a stopped run left it aside; put back" : "a stopped run left it aside; would be put back" });
			}
		}
		for (const ent of readdirSync(realDir, { withFileTypes: true })) {
			if (!/^[0-9a-f]{8,}$/i.test(ent.name)) continue;
			const orig = join(realDir, ent.name);
			const refusedChild = refuseChild(ent);
			if (refusedChild) {
				out.kept.push({ path: orig, reason: refusedChild });
				continue;
			}
			try {
				if (!lstatSync(join(orig, "node_modules")).isDirectory()) continue;
			} catch {
				continue;
			}
			const verdict = await cacheVerdict(ent.name, orig, orig, paths, cwds, openPaths);
			if (verdict !== true) {
				out.kept.push({ path: orig, reason: verdict });
			} else if (!apply) {
				await take(out, itemFor(ent.name, orig, orig), { realRoot: realDir, apply, execImpl });
			} else {
				await removeAside(out, ent.name, orig, realDir, itemFor, execImpl);
			}
		}
	}
	return out;
}

/** Rename a cache aside, check it again, then delete it; put it back when the check fails. */
async function removeAside(out, name, orig, realDir, itemFor, execImpl) {
	const aside = join(realDir, `${ASIDE}${name}`);
	try {
		const bytes = await duBytes(orig, { execImpl });
		renameSync(orig, aside);
		const item = itemFor(name, orig, aside);
		if (!(await stillGoes(item))) {
			renameSync(aside, orig);
			out.kept.push({ path: orig, reason: "changed during the delete, put back" });
			return;
		}
		await removeDirectChild(aside, realDir);
		out.removed.push({ path: orig, bytes, reason: item.reason });
		out.bytes += bytes;
	} catch (e) {
		out.kept.push({ path: orig, reason: e.message });
		out.errors += 1;
	}
}

// ── uv cache ────────────────────────────────────────────────────────────────

/**
 * uv runs from the root folder, not the caller's: a run a hook starts is in the
 * session's folder, which may be gone by then or hold a pyproject.toml or uv.toml
 * this uv refuses, and either fails `uv cache dir`. The user's own uv settings
 * still apply.
 */
export const UV_CWD = parse(homedir()).root;

/**
 * `look` and `probe` (one fresh look) are given by the cleanup run; without them a
 * held lock only skips. A skip that is a normal state, not a fault (no uv, a held
 * lock), is marked `quietSkip`, so the run does not count it as a failed check.
 */
export async function pruneUvCache({ uvBin, apply = false, execImpl = execFileP, fileHolders = platform.fileHolders, look = null, probe = null, now = Date.now() }) {
	const out = empty();
	if (!uvBin) {
		out.skipped = "uv not found";
		out.quietSkip = true;
		return out;
	}
	let cacheDir;
	try {
		cacheDir = String((await execImpl(uvBin, ["cache", "dir"], { timeout: 60_000, cwd: UV_CWD })).stdout).trim();
		if (!cacheDir) throw new Error("empty");
	} catch {
		out.skipped = "uv cache dir failed";
		return out;
	}
	const holders = await fileHolders(join(cacheDir, ".lock"), { execImpl });
	// Windows has no cheap read of a file's holders (src/platform/win32.mjs).
	if (holders === null) {
		out.skipped = "lock check not available";
		out.quietSkip = true;
		return out;
	}
	if (holders.length) {
		out.holders = holders;
		if (look?.lowSpace) return sweepUvEntries({ out, cacheDir, look, probe, apply, now, execImpl });
		out.skipped = `cache lock held by ${holders.map((h) => `${h.pid} ${h.command}`).join(", ")}; a long-running server installed with uv tool install holds no cache lock`;
		out.quietSkip = true;
		return out;
	}
	const reason = "unused downloads are pruned, and no process holds the cache lock";
	if (!apply) {
		out.wouldPrune = true;
		// Only a prune measures it.
		out.removed.push({ path: cacheDir, bytes: null, reason });
		return out;
	}
	const before = diskSpace(cacheDir).freeBytes;
	try {
		await execImpl(uvBin, ["cache", "prune"], { timeout: 600_000, cwd: UV_CWD });
	} catch {
		out.kept.push({ path: cacheDir, reason: "uv cache prune failed" });
		out.errors += 1;
		return out;
	}
	const after = diskSpace(cacheDir).freeBytes;
	const gain = before === null || after === null ? 0 : Math.max(after - before, 0);
	out.removed.push({ path: cacheDir, bytes: gain, reason, measured: true });
	out.bytes += gain;
	return out;
}

const UV_ARCHIVE = "archive-v0";

/** The links in the cache's `environments-v*` folders, by the archive entry each points to. */
function uvEnvLinks(cacheDir) {
	const links = new Map();
	for (const bucket of readdirSync(cacheDir).filter((n) => /^environments-v\d+$/.test(n))) {
		for (const name of readdirSync(join(cacheDir, bucket))) {
			const link = join(cacheDir, bucket, name);
			try {
				const target = realpathSync(link);
				links.set(target, [...(links.get(target) ?? []), link]);
			} catch {
				// a dangling link names no entry
			}
		}
	}
	return links;
}

/**
 * While a uv process holds the cache lock: each archive entry that no process
 * uses goes, checked again with a fresh look just before the delete. No prune runs.
 */
async function sweepUvEntries({ out, cacheDir, look, probe, apply, now, execImpl }) {
	let archive, names, links;
	try {
		archive = realpathSync(join(cacheDir, UV_ARCHIVE));
		names = readdirSync(archive);
		links = uvEnvLinks(cacheDir);
	} catch {
		out.skipped = "uv cache could not be read";
		return out;
	}
	const reason = "space is low, and no process is inside, has a file open inside or names it; uv downloads it again";
	for (const name of names) {
		const path = join(archive, name);
		const item = (l) => ({ path, look: l, now, links: links.get(path) ?? [] });
		try {
			await mustGo("uvEntry", item(look));
			const bytes = await duBytes(path, { execImpl });
			if (apply) {
				if (!(await stillGoes({ check: async () => stillRemovable("uvEntry", item(await probe())) }))) throw new Error("changed before the delete");
				await removeDirectChild(path, archive);
			}
			out.removed.push({ path, bytes, reason });
			out.bytes += bytes;
		} catch (e) {
			out.kept.push({ path, reason: e.message });
			if (e.code) out.errors += 1;
		}
	}
	return out;
}

// ── old Playwright builds ───────────────────────────────────────────────────

export async function sweepPlaywright({ root, repos = [], openPaths, apply = false, execImpl = execFileP }) {
	const out = empty();
	if (!root || !existsSync(root)) return out;
	const realRoot = realpathSync(root);
	const needed = new Set();
	const named = new Set();
	let found = 0;
	// false when the file exists but cannot be read
	const addBrowsers = (file) => {
		if (!existsSync(file)) return true;
		try {
			for (const b of JSON.parse(readFileSync(file, "utf8")).browsers) {
				const prefix = String(b.name).replace(/-/g, "_");
				named.add(prefix);
				needed.add(`${prefix}-${b.revision}`);
			}
		} catch {
			return false;
		}
		found += 1;
		return true;
	};
	let links = [];
	try {
		links = readdirSync(join(realRoot, ".links")).map((f) => readFileSync(join(realRoot, ".links", f), "utf8").trim());
	} catch {
		// no links folder
	}
	const folders = [...links.filter((p) => existsSync(p)), ...repos.flatMap((r) => r.records.map((x) => join(x.path, "node_modules", "playwright-core")))];
	for (const folder of folders) {
		if (!addBrowsers(join(folder, "browsers.json"))) {
			out.skipped = "an installed playwright could not be read";
			return out;
		}
	}
	if (!found) {
		out.skipped = "no installed playwright found";
		return out;
	}
	if (!Array.isArray(openPaths)) {
		out.skipped = OPEN_FILES_FAILED;
		return out;
	}
	for (const ent of readdirSync(realRoot, { withFileTypes: true })) {
		const m = !ent.name.startsWith(".") && ent.isDirectory() ? /^([a-z_]+)-(\d+)$/.exec(ent.name) : null;
		if (!m || !named.has(m[1])) continue;
		const path = join(realRoot, ent.name);
		const first = await judge("playwright", { path, name: ent.name, needed, open: openPaths });
		if (first.keep !== undefined) {
			out.kept.push({ path, reason: first.keep });
			continue;
		}
		const check = async () => stillRemovable("playwright", { path, name: ent.name, needed, open: await openFilePaths({ execImpl }) });
		await take(out, { path, check, reason: "no installed Playwright needs it, and no process has a file open inside" }, { realRoot, apply, execImpl });
	}
	return out;
}

// ── stale worktree records ──────────────────────────────────────────────────

// The session copy a dead record points at: its folder sat right under
// `.claude/worktrees/`. A hand-made worktree that was moved, or sits on an
// unmounted disk, is not one, and pruning its record breaks it.
function sessionCopyRecord(realRepo, realWtRoot, name) {
	try {
		const parent = dirname(dirname(readFileSync(join(realRepo, ".git/worktrees", name, "gitdir"), "utf8").trim()));
		let real = parent;
		try {
			real = realpathSync(parent);
		} catch {
			// parent gone too — the literal path decides
		}
		return Boolean(realWtRoot) && platform.pathKey(real) === platform.pathKey(realWtRoot);
	} catch {
		return false;
	}
}

export async function pruneWorktreeRecords({ repos, apply = false, execImpl = execFileP }) {
	const out = empty();
	for (const { realRepo, realWtRoot } of new Map(repos.map((r) => [r.realRepo, r])).values()) {
		try {
			// git prints the verbose lines on stderr
			const prune = async (dry) => {
				const { stdout, stderr } = await execImpl("git", ["-C", realRepo, "worktree", "prune", ...(dry ? ["--dry-run"] : []), "--verbose"], { timeout: 60_000 });
				return [...`${stdout ?? ""}\n${stderr ?? ""}`.matchAll(/^Removing worktrees\/([^:\n]+): *(.*)/gm)];
			};
			let found = await prune(true);
			// git prunes every dead record at once: one outside the session copies keeps the repository
			const outside = found.find((m) => !sessionCopyRecord(realRepo, realWtRoot, m[1]));
			if (outside) {
				out.kept.push({ path: join(realRepo, ".git/worktrees", outside[1]), reason: "a dead record outside .claude/worktrees/ keeps this repository unpruned", repo: realRepo });
				continue;
			}
			if (apply && found.length) found = await prune(false);
			for (const m of found) {
				// git's own reason; nothing measures a record
				out.removed.push({ path: join(realRepo, ".git/worktrees", m[1]), bytes: null, reason: m[2], repo: realRepo });
			}
		} catch {
			out.kept.push({ path: realRepo, reason: "git worktree prune failed", repo: realRepo });
			out.errors += 1;
		}
	}
	return out;
}
