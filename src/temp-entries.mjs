/**
 * src/temp-entries.mjs — old leftovers in the user temp folder, a small batch
 * at a time.
 *
 * An entry is a candidate only when its name starts with a prefix the person
 * lists (`tempPrefixes`, empty by default) and the birth and last change of it
 * and of everything inside it are older than `tempMinAgeHours`. A name cannot prove who made an entry,
 * so age is one more guard here, on a list the person writes. An entry stays
 * while a process has a file open in it or it holds a `<pid>-*` child of a
 * running process.
 *
 * With `tempUnlisted`, every other entry may go too, after
 * `tempUnlistedAgeHours`, when nothing says it is an app's own or in use, and no
 * git checkout or bare repository anywhere inside holds unsaved work. Every
 * check is the judge's (src/judge.mjs); one that fails keeps the entry.
 *
 * Each removed entry makes file events, so a pass goes in batches with a pause
 * between them, and stops when the file-event service (fseventsd) uses too much
 * memory. A probe that fails stops the pass and keeps the batch. The run lock is
 * held for the whole pass, so a pass also ends after `tempMaxBatches` batches
 * and the next run goes on.
 *
 * Counts only: no size is read and no entry is listed; no path is in a reason.
 */

import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleepMs } from "node:timers/promises";
import { promisify } from "node:util";
import { HELD_OPEN, guardedGit, inspect, isAppName, isOld, judge } from "./judge.mjs";
import { git, openFilePaths, removeDirectChild } from "./probes.mjs";
import { isAlive } from "./rebuildables.mjs";
import { isInside, platform } from "./platform/index.mjs";

const execFileP = promisify(execFile);

const HOUR_MS = 3_600_000;
// The memory probe and the one shape the swept folder may resolve to are the platform's.
export const { TEMP_ROOT_RE, TOP_BIN, fseventsdMb } = platform;

/** The names directly inside `root` that a process has a file open in. */
function namesInUse(openPaths, root) {
	const names = new Set();
	for (const p of openPaths) if (isInside(p, root)) names.add(p.slice(root.length + 1).split(/[\\/]/)[0]);
	return names;
}

export async function sweepTempEntries({ root, rootRe = TEMP_ROOT_RE, settings, apply = false, now = Date.now(), alive = isAlive, sleep = sleepMs, uid = platform.userId(), execImpl = execFileP }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null, removedCount: 0, inUse: 0, fseventsdMb: [] };
	const prefixes = settings.tempPrefixes;
	const unlisted = settings.tempUnlisted;
	if (!prefixes.length && !unlisted) return out;
	// With nothing listed, a system with no user temp folder has nothing to say.
	if (!root) return prefixes.length ? { ...out, skipped: "no user temp folder" } : out;
	let realRoot;
	let names;
	try {
		realRoot = realpathSync(root);
		if (!rootRe.test(realRoot)) return { ...out, skipped: "not the user temp folder" };
		if (lstatSync(realRoot).uid !== uid) return { ...out, skipped: "the temp folder is not owned by this user" };
		names = readdirSync(realRoot);
	} catch (e) {
		return { ...out, skipped: `the temp folder is unreadable: ${e.code}` };
	}
	out.startEntries = names.length;
	out.byPrefix = Object.fromEntries(prefixes.map((p) => [p, { matched: 0, removed: 0 }]));
	if (unlisted) out.unlisted = { removed: 0, kept: {} };
	const keep = (reason) => {
		out.unlisted.kept[reason] = (out.unlisted.kept[reason] ?? 0) + 1;
	};
	const matches = [];
	const others = [];
	for (const name of names) {
		const prefix = prefixes.find((p) => name.startsWith(p));
		if (prefix !== undefined) {
			out.byPrefix[prefix].matched += 1;
			matches.push({ path: join(realRoot, name), name, prefix });
		} else if (unlisted && isAppName(name)) keep("an app's own name");
		else if (unlisted) others.push({ path: join(realRoot, name), name });
	}
	// Listed entries first.
	for (const entry of others) matches.push(entry);
	const unlistedCutoff = now - settings.tempUnlistedAgeHours * HOUR_MS;
	// The spellings a process may name the folder by: macOS links /var to /private/var.
	const rootForms = [...new Set([realRoot, realRoot.replace(/^\/private(?=\/var\/)/, ""), root])];
	const cutoff = now - settings.tempMinAgeHours * HOUR_MS;
	// A preview shows what one run would take, in one look and with no pause.
	const [size, batches] = apply ? [settings.tempBatchSize, settings.tempMaxBatches] : [settings.tempBatchSize * settings.tempMaxBatches, 1];
	let next = 0;
	for (let n = 0; n < batches; n++) {
		const batch = [];
		while (batch.length < size && next < matches.length) {
			const entry = matches[next++];
			try {
				if (entry.prefix !== undefined) {
					if (isOld(entry.path, cutoff)) batch.push(entry);
				} else {
					const seen = inspect(entry.path, unlistedCutoff, uid);
					if (seen.keep) keep(seen.keep);
					else batch.push(entry);
				}
			} catch (e) {
				// ENOENT: gone since the listing
				if (entry.prefix === undefined && e.code !== "ENOENT") keep("could not be checked");
			}
		}
		if (!batch.length) break;
		if (n > 0) await sleep(settings.tempBatchPauseSec * 1000);
		const mb = await fseventsdMb({ execImpl });
		out.fseventsdMb.push(mb);
		if (apply && (mb === null || mb > settings.tempStopFseventsdMb)) {
			out.skipped = mb === null ? "stopped: the memory of fseventsd could not be read" : `stopped: fseventsd uses ${mb} MB, above ${settings.tempStopFseventsdMb} MB`;
			break;
		}
		const open = await openFilePaths({ execImpl });
		if (!Array.isArray(open)) {
			out.skipped = "stopped: open files could not be checked";
			break;
		}
		const used = namesInUse(open, realRoot);
		const procs = batch.some((e) => e.prefix === undefined) ? await platform.processList({ execImpl }) : [];
		for (const { path, name, prefix } of batch) {
			if (prefix === undefined) {
				try {
					const item = { path, name, cutoff: unlistedCutoff, uid, used, procs, rootForms, realRoot, alive, execImpl };
					let v = await judge("temp", item);
					// Asked again just before the delete.
					if (apply && v.keep === undefined) v = await judge("temp", item);
					if (v.error) throw v.error;
					if (v.keep !== undefined) {
						keep(v.keep);
						continue;
					}
					if (apply) {
						// Never forced, and the branch stays.
						for (const w of v.worktrees) await git(["-C", w.commonDir, "worktree", "remove", w.dir], guardedGit(execImpl));
						if (existsSync(path)) await (v.isDir ? removeDirectChild(path, realRoot) : unlink(path));
					}
					out.unlisted.removed += 1;
					out.removedCount += 1;
				} catch (e) {
					if (e.code === "ENOENT") continue;
					// A numeric code is git's exit status; a string is a failed file call.
					if (typeof e.code === "string") out.errors += 1;
					keep("a check or the removal failed");
				}
				continue;
			}
			try {
				// Every check again: the pause may have changed it.
				const v = await judge("listedTemp", { path, name, cutoff, used, alive });
				if (v.error) throw v.error;
				if (v.keep !== undefined) {
					if (v.keep === HELD_OPEN) out.inUse += 1;
					continue;
				}
				if (apply) await (lstatSync(path).isDirectory() ? removeDirectChild(path, realRoot) : unlink(path));
				out.byPrefix[prefix].removed += 1;
				out.removedCount += 1;
			} catch (e) {
				if (e.code !== "ENOENT") out.errors += 1;
			}
		}
	}
	out.endEntries = readdirSync(realRoot).length;
	return out;
}

/** The report of one pass, or "" when nothing was looked at. */
export function tempReport(t, verb) {
	if (!t.byPrefix) return "";
	const counts = Object.entries(t.byPrefix).map(([p, c]) => `${p} ${c.removed} of ${c.matched}`).join(", ");
	const memory = t.fseventsdMb.map((mb) => mb ?? "unread").join(", ") || "not read";
	let others = "";
	if (t.unlisted) {
		const kept = Object.entries(t.unlisted.kept);
		const why = kept.map(([reason, n]) => `${reason}: ${n}`).join("; ");
		others = `, unlisted: ${t.unlisted.removed} ${verb === "removed" ? "removed" : "to remove"}, ${kept.reduce((s, [, n]) => s + n, 0)} kept${why ? ` (${why})` : ""}`;
	}
	return `. Old temp entries: ${verb} ${t.removedCount}${counts ? ` (${counts})` : ""}${others}, ${t.inUse} in use, ${t.errors} failed; temp folder entries: ${t.startEntries} at the start, ${t.endEntries} at the end; fseventsd MB before each batch: ${memory}`;
}
