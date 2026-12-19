/**
 * src/largest.mjs — the once-a-day look that only reads, at low priority and
 * with a time limit: what is left on a low disk (the largest folders the cleanup
 * did not remove). It changes no system setting.
 */

import { realpathSync } from "node:fs";
import { platform } from "./platform/index.mjs";

/** The longest one folder is sized for; what was counted by then is kept. */
const SIZE_LIMIT_MS = 120_000;

/**
 * `{ path, bytes }`, largest first: the three largest folders directly under
 * the `repoRoots`, and each of `folders` as a whole (one that is not there is
 * left out). A folder with no total (its sizing hit the time limit) has
 * `partial: true` and the bytes counted by then. One folder at a time, so the
 * disk is not flooded.
 */
export async function measureLeft({ repoRoots, folders, largestFolders, execImpl, timeoutMs = SIZE_LIMIT_MS }) {
	const sizing = { execImpl, timeoutMs, lowPriority: true };
	const repos = [];
	for (const root of repoRoots) repos.push(...(await largestFolders(root, sizing)));
	const out = repos.sort((a, b) => b.bytes - a.bytes).slice(0, 3);
	for (const folder of folders) {
		let path;
		try {
			path = realpathSync(folder);
		} catch {
			continue;
		}
		const rows = await platform.childSizes(path, sizing);
		const total = rows.find((r) => r.path === path);
		if (total) out.push(total);
		else if (rows.length) out.push({ path, bytes: rows.reduce((n, r) => n + r.bytes, 0), partial: true });
	}
	return out.sort((a, b) => b.bytes - a.bytes);
}
