/**
 * src/rebuildables.mjs — the cleanup kinds beyond Chrome copies, repo copies and
 * scratch. Each kind and what proves a folder safe to remove:
 *
 *   - rebuildable folders: a linked worktree's ignored `node_modules` or Swift
 *     `.build`, with no process or open file inside, no unfinished work, git
 *     tracking nothing in it, and the package file plus lockfile committed and
 *     unchanged. A worktree no app session owns goes only when space is low.
 *   - test folders: `<pid>-<name>` folders directly inside a listed directory,
 *     once that pid is gone and no file is open inside.
 *   - module caches: hash-named folders inside a listed directory that no
 *     repository links to, no lockfile hash names and no process uses. The
 *     folder is renamed aside and checked again before it is deleted.
 *   - uv cache: `uv cache prune` (never forced) when nothing holds the cache lock.
 *   - old Playwright builds: builds no installed playwright's browsers.json names.
 *   - stale worktree records: `git worktree prune` of records whose folder is gone,
 *     only when every such record points under `.claude/worktrees/`.
 *
 * A listed folder or a folder inside it is never followed through a link. Any
 * failed probe means keep. Every sweep returns
 * `{ removed, kept, errors, bytes, skipped }`; `apply: false` deletes nothing.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { duBytes, freeBytes, openFilePaths, removeDirectChild, stillGoes } from "./claude-leftovers.mjs";
import { LSOF_BIN, dirHasLiveCwd, liveCwds } from "./worktree-liveness.mjs";

const execFileP = promisify(execFile);

const empty = () => ({ removed: [], kept: [], errors: 0, bytes: 0, skipped: null });
const inside = (p, root) => p === root || p.startsWith(`${root}/`);
const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"];
const ASIDE = ".trash-panda-aside-";

export const UV_CANDIDATES = [join(homedir(), ".local/bin/uv"), join(homedir(), ".cargo/bin/uv"), "/opt/homebrew/bin/uv", "/usr/local/bin/uv"];
export const PLAYWRIGHT_ROOT = join(homedir(), "Library/Caches/ms-playwright");

export function findUv({ existsSyncImpl = existsSync } = {}) {
	return UV_CANDIDATES.find((p) => existsSyncImpl(p)) ?? null;
}

/** True while `pid` is a running process (a process we may not signal still counts). */
export function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === "EPERM";
	}
}

async function git(args, execImpl) {
	const { stdout } = await execImpl("git", args, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
	return String(stdout ?? "").trim();
}

// Paths compared case-insensitively: APFS is, so two spellings are one folder.
function pathKeys(p) {
	const keys = [String(p).replace(/\/+$/, "").toLowerCase()];
	try {
		keys.push(realpathSync(p).toLowerCase());
	} catch {
		// gone — the literal path still counts
	}
	return keys;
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

async function rebuildVerdict({ wt, name, rec, owned, lowSpace, cwds, open, execImpl }) {
	if (!Array.isArray(cwds) || !Array.isArray(open)) return "lsof failed";
	const folder = join(wt, name);
	const st = lstatSync(folder);
	if (st.isSymbolicLink()) return "a link";
	if (!st.isDirectory()) return "not a directory";
	if (rec.locked) return "locked";
	if (rec.prunable) return "registration only";
	if (dirHasLiveCwd(cwds, wt) !== false || open.some((o) => inside(o, wt))) return "in use";
	try {
		if (await git(["-C", wt, "status", "--porcelain", "--untracked-files=all"], execImpl)) return "unfinished: local changes";
	} catch {
		return "unfinished: local changes";
	}
	try {
		if ((await git(["-C", wt, "rev-list", "--count", "HEAD", "--not", "--remotes"], execImpl)) !== "0") return "unfinished: commits on no remote";
	} catch {
		return "unfinished: commits on no remote";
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
			if (await git(["-C", wt, "status", "--porcelain", "--", f], execImpl)) throw new Error("changed");
		} catch {
			return "package file or lockfile not committed and unchanged";
		}
	}
	if (!lowSpace && !isOwned(wt, owned)) return "no owner and space is not low";
	return true;
}

export async function sweepRebuildables({ repos, listedPaths = [], cwds, openPaths, lowSpace = false, apply = false, execImpl = execFileP }) {
	const out = empty();
	if (!Array.isArray(cwds) || !Array.isArray(openPaths)) {
		out.skipped = "lsof failed";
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
				const verdict = (c, o) => rebuildVerdict({ wt, name, rec, owned, lowSpace, cwds: c, open: o, execImpl });
				const first = await verdict(cwds, openPaths);
				if (first !== true) {
					out.kept.push({ path, reason: first, repo: repo.realRepo });
					continue;
				}
				const check = async () => verdict(await liveCwds({ execImpl }), await openFilePaths({ execImpl }));
				const reason = `can be rebuilt from its committed lockfile, and ${isOwned(wt, owned) ? "the app owns its worktree" : "space is low"}`;
				await take(out, { path, check, reason }, { realRoot: wt, apply, execImpl, repo: repo.realRepo });
			}
		}
	}
	return out;
}

// ── test folders ────────────────────────────────────────────────────────────

function testVerdict(path, pid, alive, open) {
	if (!Array.isArray(open)) return "lsof failed";
	if (alive(pid)) return `process ${pid} is running`;
	return open.some((o) => inside(o, path)) ? "a process has a file open inside" : true;
}

export async function sweepTestFolders({ dirs, openPaths, apply = false, limit = Number.POSITIVE_INFINITY, alive = isAlive, execImpl = execFileP }) {
	const out = empty();
	if (!dirs?.length) return out;
	if (!Array.isArray(openPaths)) {
		out.skipped = "lsof failed";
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
			const verdict = refuseChild(ent) ?? testVerdict(path, pid, alive, openPaths);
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

function cacheVerdict(name, orig, cur, paths, cwds, open) {
	if (!Array.isArray(cwds) || !Array.isArray(open)) return "lsof failed";
	for (const p of paths) {
		const link = join(p, "node_modules");
		try {
			if (lstatSync(link).isSymbolicLink() && inside(resolve(dirname(link), readlinkSync(link)), orig)) return "a repository links to it";
		} catch {
			// no node_modules there
		}
	}
	for (const p of paths) {
		for (const f of LOCKFILES) {
			try {
				if (createHash("sha256").update(readFileSync(join(p, f))).digest("hex").startsWith(name.toLowerCase())) return "a repository's lockfile hash needs it";
			} catch {
				// no such lockfile
			}
		}
	}
	return dirHasLiveCwd(cwds, cur) !== false || open.some((o) => inside(o, cur)) ? "in use, or an install runs in it" : true;
}

export async function sweepModuleCaches({ dirs, repos, cwds, openPaths, apply = false, execImpl = execFileP }) {
	const out = empty();
	if (!dirs?.length) return out;
	if (!repos.length) {
		out.skipped = "no repositories visited, so any cache could still be in use";
		return out;
	}
	if (!Array.isArray(cwds) || !Array.isArray(openPaths)) {
		out.skipped = "lsof failed";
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
			} else if (cacheVerdict(m[1], orig, aside, paths, cwds, openPaths) === true) {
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
			const verdict = cacheVerdict(ent.name, orig, orig, paths, cwds, openPaths);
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

function parseLockHolders(stdout) {
	const holders = [];
	for (const line of String(stdout ?? "").split("\n")) {
		if (line.startsWith("p")) holders.push({ pid: line.slice(1), command: "" });
		else if (line.startsWith("c") && holders.length) holders.at(-1).command = line.slice(1);
	}
	return holders;
}

export async function pruneUvCache({ uvBin, apply = false, execImpl = execFileP }) {
	const out = empty();
	if (!uvBin) {
		out.skipped = "uv not found";
		return out;
	}
	let cacheDir;
	try {
		cacheDir = String((await execImpl(uvBin, ["cache", "dir"], { timeout: 60_000 })).stdout).trim();
		if (!cacheDir) throw new Error("empty");
	} catch {
		out.skipped = "uv cache dir failed";
		return out;
	}
	let lsofOut;
	try {
		lsofOut = (await execImpl(LSOF_BIN, ["-n", "-P", "-w", "-F", "pc", join(cacheDir, ".lock")], { timeout: 30_000 })).stdout;
	} catch (e) {
		// lsof exits 1 with no output when nobody holds the file
		lsofOut = e?.stdout;
	}
	const holders = parseLockHolders(lsofOut);
	if (holders.length) {
		out.holders = holders;
		out.skipped = `cache lock held by ${holders.map((h) => `${h.pid} ${h.command}`).join(", ")}; a long-running server installed with uv tool install holds no cache lock`;
		return out;
	}
	const reason = "unused downloads are pruned, and no process holds the cache lock";
	if (!apply) {
		out.wouldPrune = true;
		// Only a prune measures it.
		out.removed.push({ path: cacheDir, bytes: null, reason });
		return out;
	}
	const before = freeBytes(cacheDir);
	try {
		await execImpl(uvBin, ["cache", "prune"], { timeout: 600_000 });
	} catch {
		out.kept.push({ path: cacheDir, reason: "uv cache prune failed" });
		out.errors += 1;
		return out;
	}
	const after = freeBytes(cacheDir);
	const gain = before === null || after === null ? 0 : Math.max(after - before, 0);
	out.removed.push({ path: cacheDir, bytes: gain, reason, measured: true });
	out.bytes += gain;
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
		out.skipped = "lsof failed";
		return out;
	}
	const verdict = (path, name, open) => {
		if (!Array.isArray(open)) return "lsof failed";
		if (needed.has(name)) return "needed by an installed playwright";
		return open.some((o) => inside(o, path)) ? "in use" : true;
	};
	for (const ent of readdirSync(realRoot, { withFileTypes: true })) {
		const m = !ent.name.startsWith(".") && ent.isDirectory() ? /^([a-z_]+)-(\d+)$/.exec(ent.name) : null;
		if (!m || !named.has(m[1])) continue;
		const path = join(realRoot, ent.name);
		const first = verdict(path, ent.name, openPaths);
		if (first !== true) {
			out.kept.push({ path, reason: first });
			continue;
		}
		const check = async () => verdict(path, ent.name, await openFilePaths({ execImpl }));
		await take(out, { path, check, reason: "no installed Playwright needs it, and no process has a file open inside" }, { realRoot, apply, execImpl });
	}
	return out;
}

// ── stale worktree records ──────────────────────────────────────────────────

/** Whether a worktree record's `gitdir` file points under `<repo>/.claude/worktrees/`. */
function isClaudeCopyRecord(realRepo, name) {
	const record = join(realRepo, ".git/worktrees", name);
	let target;
	try {
		target = resolve(record, readFileSync(join(record, "gitdir"), "utf8").trim());
	} catch {
		return false;
	}
	return dirname(target).startsWith(`${join(realRepo, ".claude", "worktrees")}/`);
}

export async function pruneWorktreeRecords({ repos, apply = false, execImpl = execFileP }) {
	const out = empty();
	const prune = async (realRepo, dryRun) => {
		// git prints the verbose lines on stderr
		const { stdout, stderr } = await execImpl("git", ["-C", realRepo, "worktree", "prune", ...(dryRun ? ["--dry-run"] : []), "--verbose"], { timeout: 60_000 });
		return [...`${stdout ?? ""}\n${stderr ?? ""}`.matchAll(/^Removing worktrees\/([^:\n]+): *(.*)/gm)].map((m) => ({ name: m[1], reason: m[2] }));
	};
	for (const { realRepo } of new Map(repos.map((r) => [r.realRepo, r])).values()) {
		try {
			// A record git would drop must point under .claude/worktrees/: a hand-made
			// worktree that was moved or sits on an unmounted disk keeps its record.
			const stale = await prune(realRepo, true);
			const outside = stale.find(({ name }) => !isClaudeCopyRecord(realRepo, name));
			if (outside) {
				out.kept.push({ path: realRepo, reason: `the record ${outside.name} points outside .claude/worktrees/`, repo: realRepo });
				continue;
			}
			for (const { name, reason } of stale.length && apply ? await prune(realRepo, false) : stale) {
				// git's own reason; nothing measures a record
				out.removed.push({ path: join(realRepo, ".git/worktrees", name), bytes: null, reason, repo: realRepo });
			}
		} catch {
			out.kept.push({ path: realRepo, reason: "git worktree prune failed", repo: realRepo });
			out.errors += 1;
		}
	}
	return out;
}
