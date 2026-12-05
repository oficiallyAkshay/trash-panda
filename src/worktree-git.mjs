/**
 * src/worktree-git.mjs — the git and gh reads the worktree deleter uses:
 * porcelain parsing, clean check, merged-PR lookup, commits beyond the merged
 * head. Node built-ins only, so a script run from a session copy with no
 * installed packages (the session-start leftovers cleanup) can import it.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/**
 * The row with the newest usable `mergedAt`, or null when no row has one. A
 * list of pull requests comes newest-created first, which is not newest-merged.
 */
function pickNewestMerged(rows) {
	let best = null;
	let bestMs = Number.NEGATIVE_INFINITY;
	for (const row of rows) {
		const ms = Date.parse(row?.mergedAt);
		if (Number.isFinite(ms) && ms > bestMs) {
			best = row;
			bestMs = ms;
		}
	}
	return best;
}

/**
 * Parse `git worktree list --porcelain` into records. Pure — no I/O — so the
 * shape can be pinned against real git output without a subprocess.
 * @param {string} text
 * @returns {Array<{path:string, headSha:string|null, branch:string|null, detached:boolean, prunable:boolean, locked:boolean}>}
 */
export function parseWorktreePorcelain(text) {
	const records = [];
	let cur = null;
	for (const rawLine of String(text ?? "").split("\n")) {
		const line = rawLine.trimEnd();
		if (line.startsWith("worktree ")) {
			if (cur) records.push(cur);
			cur = { path: line.slice("worktree ".length), headSha: null, branch: null, detached: false, prunable: false, locked: false };
		} else if (!cur) {
			// Preamble before the first `worktree ` line — nothing to attach it to.
		} else if (line.startsWith("HEAD ")) {
			cur.headSha = line.slice("HEAD ".length);
		} else if (line.startsWith("branch ")) {
			cur.branch = line.slice("branch refs/heads/".length);
		} else if (line === "detached") {
			cur.detached = true;
		} else if (line.startsWith("prunable")) {
			cur.prunable = true;
		} else if (line === "locked" || line.startsWith("locked ")) {
			cur.locked = true;
		}
	}
	if (cur) records.push(cur);
	return records;
}

/** `true`/`false`/`null` (could not determine — treated as dirty upstream). */
export async function worktreeIsClean(path, { execImpl = execFileP } = {}) {
	try {
		const { stdout } = await execImpl("git", ["-C", path, "status", "--porcelain"]);
		return String(stdout ?? "").trim().length === 0;
	} catch {
		return null;
	}
}

/**
 * Merge status via `gh pr list --head <branch> --state merged`, plus the
 * merged head SHA the unpushed-commit check measures from. `null` means "could not determine" (a `gh`
 * transport/auth failure) — every caller treats that identically to
 * "not merged": fail safe, never destructive. `count` is how many merged rows
 * the reply held.
 * @returns {Promise<{merged:boolean, count:number, prNumber?:number, mergedAt?:string, headRefOid?:string}|null>}
 */
export async function mergedPrInfo(branch, { execGh = execFileP } = {}) {
	let stdout;
	try {
		({ stdout } = await execGh("gh", [
			"pr",
			"list",
			"--head",
			branch,
			"--state",
			"merged",
			"--json",
			"number,mergedAt,headRefOid",
		]));
	} catch {
		return null;
	}
	let parsed;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed)) return null;
	if (parsed.length === 0) return { merged: false, count: 0 };
	// Newest-MERGED, not parsed[0] (newest-CREATED) — see pickNewestMerged
	// above. A row with no usable mergedAt is skipped by
	// the selector rather than won by default, so `best` can be null here even
	// though PRs exist; the caller's `mergedPr?.mergedAt` check already falls
	// back to the branch's last commit date in that case.
	const best = pickNewestMerged(parsed) || {};
	return { merged: true, count: parsed.length, prNumber: best.number, mergedAt: best.mergedAt, headRefOid: best.headRefOid };
}

/**
 * How many open pull requests have `branch` as their head, or `null` when gh
 * could not say (every caller keeps the worktree then).
 * @returns {Promise<number|null>}
 */
export async function openPrCount(branch, { execGh = execFileP } = {}) {
	try {
		const { stdout } = await execGh("gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "number"]);
		const parsed = JSON.parse(stdout);
		return Array.isArray(parsed) ? parsed.length : null;
	} catch {
		return null;
	}
}

/**
 * How many commits `branch` holds beyond the head its merged PR carried —
 * work made after the merge, or never pushed, that `git branch -D` would
 * destroy. `null` when it cannot be proven (no PR head SHA, the SHA is not
 * in the local object store, any git failure); every caller reads `null` as
 * "has unpushed work".
 * @returns {Promise<number|null>}
 */
export async function commitsBeyondMergedHead(branch, headRefOid, { execImpl = execFileP, repoRoot } = {}) {
	if (typeof headRefOid !== "string" || !/^[0-9a-f]{7,64}$/i.test(headRefOid)) return null;
	try {
		const { stdout } = await execImpl("git", ["-C", repoRoot, "rev-list", "--count", `${headRefOid}..${branch}`]);
		const n = Number.parseInt(String(stdout ?? "").trim(), 10);
		return Number.isInteger(n) && n >= 0 ? n : null;
	} catch {
		return null;
	}
}
