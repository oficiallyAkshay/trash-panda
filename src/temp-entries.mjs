/**
 * src/temp-entries.mjs — old test entries left in the macOS user temp folder,
 * a small batch at a time.
 *
 * An entry is a candidate only when its name starts with a prefix the person
 * lists (`tempPrefixes`, empty by default) and the birth and last change of it
 * and of everything inside it are older than `tempMinAgeHours`. A name cannot prove who made an entry,
 * so age is one more guard here, on a list the person writes. An entry stays
 * while a process has a file open in it or it holds a `<pid>-*` child of a
 * running process.
 *
 * Each removed entry makes file events, so a pass goes in batches with a pause
 * between them, and stops when the file-event service (fseventsd) uses too much
 * memory. A probe that fails stops the pass and keeps the batch. The run lock is
 * held for the whole pass, so a pass also ends after `tempMaxBatches` batches
 * and the next run goes on.
 *
 * Counts only: no size is read and no entry is listed.
 */

import { execFile } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleepMs } from "node:timers/promises";
import { promisify } from "node:util";
import { openFilePaths, removeDirectChild } from "./claude-leftovers.mjs";
import { isAlive } from "./rebuildables.mjs";

const execFileP = promisify(execFile);
const HOUR_MS = 3_600_000;
const MB_IN = { B: 1 / 1024 ** 2, K: 1 / 1024, M: 1, G: 1024 };

export const TOP_BIN = "/usr/bin/top";
// The only shape the swept folder may resolve to.
export const TEMP_ROOT_RE = /^\/private\/var\/folders\/[^/]{2}\/[^/]+\/T$/;

/** fseventsd's memory in MB, or null when it cannot be read. top counts compressed pages; ps does not. */
export async function fseventsdMb({ execImpl = execFileP } = {}) {
	try {
		const { stdout } = await execImpl(TOP_BIN, ["-l", "1", "-stats", "command,mem"], { maxBuffer: 16 * 1024 * 1024, timeout: 60_000 });
		const m = /^fseventsd\s+([\d.]+)([BKMG])[+-]?\s*$/m.exec(String(stdout));
		return m ? Math.round(Number(m[1]) * MB_IN[m[2]]) : null;
	} catch {
		return null;
	}
}

/**
 * True when the birth and last change of the entry, and of everything inside it,
 * are all before `cutoff`: a write deep in a folder does not touch the folder's
 * own times. No link is followed; a folder that cannot be read throws.
 */
function isOld(path, cutoff) {
	const st = lstatSync(path);
	if (Math.max(st.birthtimeMs, st.ctimeMs, st.mtimeMs) >= cutoff) return false;
	return !st.isDirectory() || readdirSync(path).every((n) => isOld(join(path, n), cutoff));
}

/** True when a folder holds a `<pid>-*` child of a running process. */
const holdsLiveChild = (path, alive) =>
	readdirSync(path).some((n) => {
		const m = /^(\d+)-./.exec(n);
		return m !== null && alive(Number(m[1]));
	});

/** The names directly inside `root` that a process has a file open in. */
function namesInUse(openPaths, root) {
	const names = new Set();
	for (const p of openPaths) if (p.startsWith(`${root}/`)) names.add(p.slice(root.length + 1).split("/")[0]);
	return names;
}

export async function sweepTempEntries({ root, rootRe = TEMP_ROOT_RE, settings, apply = false, now = Date.now(), alive = isAlive, sleep = sleepMs, uid = process.getuid(), execImpl = execFileP }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null, removedCount: 0, inUse: 0, fseventsdMb: [] };
	const prefixes = settings.tempPrefixes;
	if (!prefixes.length) return out;
	if (!root) return { ...out, skipped: "no user temp folder" };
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
	const matches = [];
	for (const name of names) {
		const prefix = prefixes.find((p) => name.startsWith(p));
		if (prefix === undefined) continue;
		out.byPrefix[prefix].matched += 1;
		matches.push({ path: join(realRoot, name), name, prefix });
	}
	const cutoff = now - settings.tempMinAgeHours * HOUR_MS;
	// A preview shows what one run would take, in one look and with no pause.
	const [size, batches] = apply ? [settings.tempBatchSize, settings.tempMaxBatches] : [settings.tempBatchSize * settings.tempMaxBatches, 1];
	let next = 0;
	for (let n = 0; n < batches; n++) {
		const batch = [];
		while (batch.length < size && next < matches.length) {
			const entry = matches[next++];
			try {
				if (isOld(entry.path, cutoff)) batch.push(entry);
			} catch {
				// gone since the listing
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
		for (const { path, name, prefix } of batch) {
			try {
				// Every check again: the pause may have changed it.
				if (!isOld(path, cutoff)) continue;
				const isDir = lstatSync(path).isDirectory();
				if (used.has(name) || (isDir && holdsLiveChild(path, alive))) {
					out.inUse += 1;
					continue;
				}
				if (apply) await (isDir ? removeDirectChild(path, realRoot) : unlink(path));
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
	return `. Old temp entries: ${verb} ${t.removedCount} (${counts}), ${t.inUse} in use, ${t.errors} failed; temp folder entries: ${t.startEntries} at the start, ${t.endEntries} at the end; fseventsd MB before each batch: ${memory}`;
}
