/**
 * src/worktree-liveness.mjs — "is any live process standing inside this
 * worktree?", asked the one way that sees every session, harness, and shell.
 *
 * WHY THIS EXISTS. A worktree lock is a signal a session has to remember to
 * set; a Claude app session never sets one, and a merged-branch prune has
 * deleted a live session's worktree that way. The kernel already knows which
 * processes have their working directory inside a folder; asking it needs no
 * cooperation from the session. Every deleter checks this before the delete.
 *
 * FAIL CLOSED. `lsof` failing, timing out, or exiting non-zero returns
 * `null` ("could not verify"), and every caller treats `null` exactly like
 * "in use" — an instrument failure is never permission to delete.
 */

import { execFile, execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

// Every process's current working directory, in lsof's machine-readable
// field form (`p<pid>` / `fcwd` / `n<path>` records). -n/-P skip DNS and port
// lookups, -w drops warnings; a clean run exits 0 in ~0.2s.
export const LSOF_ARGS = ["-n", "-P", "-w", "-d", "cwd", "-F", "pn"];
// Absolute, because scheduled jobs run with a PATH that has no /usr/sbin: by
// bare name the lookup failed there and every pass read "could not verify".
export const LSOF_BIN = "/usr/sbin/lsof";
const LSOF_OPTS = { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 };

/** Pure: the cwd paths in lsof `-F pn` output. */
export function parseLsofCwds(stdout) {
	return String(stdout ?? "")
		.split("\n")
		.filter((l) => l.startsWith("n") && l.length > 1)
		.map((l) => l.slice(1));
}

/** Every live process's cwd, or `null` when lsof could not be run cleanly. */
export async function liveCwds({ execImpl = execFileP } = {}) {
	try {
		const { stdout } = await execImpl(LSOF_BIN, LSOF_ARGS, LSOF_OPTS);
		return parseLsofCwds(stdout);
	} catch {
		return null;
	}
}

/** Synchronous twin of liveCwds, for synchronous callers. */
export function liveCwdsSync({ execFileSyncImpl = execFileSync } = {}) {
	try {
		return parseLsofCwds(execFileSyncImpl(LSOF_BIN, LSOF_ARGS, { ...LSOF_OPTS, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
	} catch {
		return null;
	}
}

/**
 * Pure: `true` when any cwd is `dir` or inside it, `false` when none is,
 * `null` when the cwd list itself is unknown. Compares against both the path
 * as given and its resolved form, since lsof reports resolved paths.
 */
export function dirHasLiveCwd(cwds, dir, { realpathImpl = realpathSync } = {}) {
	if (!Array.isArray(cwds)) return null;
	const roots = new Set([dir.replace(/\/+$/, "")]);
	try {
		roots.add(realpathImpl(dir).replace(/\/+$/, ""));
	} catch {
		// the folder is gone or unreadable — the literal path is still checked
	}
	for (const cwd of cwds) {
		for (const root of roots) {
			if (cwd === root || cwd.startsWith(`${root}/`)) return true;
		}
	}
	return false;
}
