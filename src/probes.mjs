/**
 * src/probes.mjs — the small helpers every cleanup rule shares: free space,
 * folder size, the open-file list, path keys, one git call, the last check
 * before a delete and the delete itself. It imports no other module of
 * trash-panda, so the rule modules can share it without importing each other.
 */

import { execFile } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, statfsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { LSOF_BIN, parseLsofCwds } from "./worktree-liveness.mjs";

const execFileP = promisify(execFile);

// The free-space figure lives on the data volume; `/` is the sealed system one.
export const DATA_VOLUME = "/System/Volumes/Data";

export async function duBytes(path, { execImpl = execFileP } = {}) {
	try {
		const { stdout } = await execImpl("/usr/bin/du", ["-sk", path], { timeout: 120_000 });
		const kb = Number.parseInt(String(stdout).split(/\s/)[0], 10);
		return Number.isFinite(kb) ? kb * 1024 : 0;
	} catch {
		return 0;
	}
}

/** Free bytes, total bytes and free percent (one decimal) of `volume`; all null when it cannot be read. */
export function diskSpace(volume = DATA_VOLUME, { statfsImpl = statfsSync } = {}) {
	try {
		const s = statfsImpl(volume);
		const free = Number(s.bavail) * Number(s.bsize);
		const total = Number(s.blocks) * Number(s.bsize);
		if (!(total > 0)) throw new Error("no size");
		return { freeBytes: free, totalBytes: total, freePct: Math.round((free / total) * 1000) / 10 };
	} catch {
		return { freeBytes: null, totalBytes: null, freePct: null };
	}
}

/** True when `dir` or a folder inside it is on another device than `dev`. No link is followed. */
function holdsOtherVolume(dir, dev, lstat) {
	if (lstat(dir).dev !== dev) return true;
	return readdirSync(dir, { withFileTypes: true }).some((e) => e.isDirectory() && holdsOtherVolume(join(dir, e.name), dev, lstat));
}

/**
 * Delete one directory: refuses a symlink or non-directory, and re-checks that
 * its resolved path is still directly inside `realRoot` right before the rm.
 * A folder with a volume mounted in it stays: the rm would empty that volume.
 */
export async function removeDirectChild(path, realRoot, { lstat = lstatSync } = {}) {
	const st = lstatSync(path);
	if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("not a plain directory");
	const real = realpathSync(path);
	if (dirname(real) !== realRoot) throw new Error("escapes its root");
	if (holdsOtherVolume(real, lstat(realRoot).dev, lstat)) throw new Error("holds another volume");
	await rm(real, { recursive: true, force: false });
}

/** Every open file path on the system from one lsof pass, or null when lsof failed. */
export async function openFilePaths({ execImpl = execFileP } = {}) {
	try {
		const { stdout } = await execImpl(LSOF_BIN, ["-n", "-P", "-w", "-F", "n"], { maxBuffer: 512 * 1024 * 1024, timeout: 120_000 });
		return parseLsofCwds(stdout);
	} catch {
		return null;
	}
}

/**
 * The last word before a delete: runs every check of `item` again
 * (`item.check()`); only a plain `true` lets it go, anything else or a throw keeps it.
 */
export async function stillGoes(item) {
	try {
		return (await item.check()) === true;
	} catch {
		return false;
	}
}

// Paths compared case-insensitively: APFS is, so two spellings are one folder.
export function pathKeys(p) {
	const keys = [String(p).replace(/\/+$/, "").toLowerCase()];
	try {
		keys.push(realpathSync(p).toLowerCase());
	} catch {
		// gone — the literal path still counts as listed
	}
	return keys;
}

export async function git(args, execImpl) {
	const { stdout } = await execImpl("git", args, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
	return String(stdout ?? "").trim();
}
