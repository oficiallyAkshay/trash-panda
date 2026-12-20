/**
 * src/temp-entries.mjs — old leftovers in the user temp folder, a small batch
 * at a time.
 *
 * An entry is a candidate when its name starts with a prefix the person lists
 * (`tempPrefixes`, empty by default), or, with `tempUnlisted`, when it is not an
 * app's own by name. A name cannot prove who made an entry, so the same proof
 * serves both: its session is over, or the birth and last change of it and of
 * everything inside it are before the last restart or `idleDays` days old,
 * whichever is sooner. It stays while a process has a
 * file open in it, names it, or holds a `<pid>-*` child of a running process, and
 * while any git checkout or bare repository anywhere inside holds unsaved work.
 * Every check is the judge's (src/judge.mjs); one that fails keeps the entry.
 * Before a batch of deletes the open files, processes and session records are
 * read again once, and every entry that goes is judged again on that look.
 *
 * Each removed entry makes file events, so a pass goes in batches with a pause
 * after each batch that removed entries, in proportion to how many it removed
 * (none removed, no pause), and stops when the file-event service (fseventsd)
 * uses too much memory. A probe that fails stops the pass and keeps the batch. The run lock is
 * held for the whole pass, so a pass also ends after `tempMaxBatches` batches
 * and the next run goes on.
 *
 * The shared temp folder (/tmp; `shared`) is swept the same way: it belongs to
 * the system, and an entry of another user stays, as does any entry that is or
 * holds Claude's scratch root (`skip`), which has its own rule.
 *
 * Counts only: no size is read and no entry is listed; no path is in a reason.
 * `phases` holds the ms of each part of the pass: pause, probe (fseventsd),
 * look, judge and remove.
 */

import { execFile } from "node:child_process";
import { uptime } from "node:os";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleepMs } from "node:timers/promises";
import { promisify } from "node:util";
import { IN_USE, checkFailed, guardedGit, isAppName, judge, systemProtectedMany } from "./judge.mjs";
import { git, openFilePaths, removeDirectChild } from "./probes.mjs";
import { isAlive } from "./rebuildables.mjs";
import { isInside, platform, within } from "./platform/index.mjs";

const execFileP = promisify(execFile);
const DAY_MS = 86_400_000;

// The memory probe and the one shape the swept folder may resolve to are the platform's.
export const { SHARED_TEMP_RE, TEMP_ROOT_RE, TOP_BIN, fseventsdMb } = platform;

/** The names directly inside `root` that a process has a file open in. */
function namesInUse(openPaths, root) {
	const names = new Set();
	for (const p of openPaths) if (isInside(p, root)) names.add(p.slice(root.length + 1).split(/[\\/]/)[0]);
	return names;
}

export async function sweepTempEntries({ root, rootRe = TEMP_ROOT_RE, shared = false, skip = [], fsevents = platform.FSEVENTSD, settings, apply = false, now = Date.now(), alive = isAlive, sleep = sleepMs, uid = platform.userId(), execImpl = execFileP, loadOwners, bootMs = Date.now() - uptime() * 1000 }) {
	const phases = { pause: 0, probe: 0, look: 0, judge: 0, remove: 0 };
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null, removedCount: 0, inUse: 0, fseventsdMb: [], phases };
	const timed = async (phase, fn) => {
		const start = performance.now();
		try {
			return await fn();
		} finally {
			phases[phase] += Math.round(performance.now() - start);
		}
	};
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
		if (!shared && lstatSync(realRoot).uid !== uid) return { ...out, skipped: "the temp folder is not owned by this user" };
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
	// The scratch root as the listing spells it: /tmp is a link on macOS.
	const scratch = skip.filter(Boolean).map((p) => (existsSync(p) ? realpathSync(p) : resolve(p)));
	for (const name of names) {
		if (scratch.some((p) => within(p, join(realRoot, name)))) {
			if (unlisted) keep("Claude's scratch root, which has its own rule");
			continue;
		}
		const prefix = prefixes.find((p) => name.startsWith(p));
		if (prefix !== undefined) {
			out.byPrefix[prefix].matched += 1;
			matches.push({ path: join(realRoot, name), name, prefix });
		} else if (unlisted && isAppName(name)) keep("an app's own name");
		else if (unlisted) others.push({ path: join(realRoot, name), name });
	}
	// Listed entries first.
	for (const entry of others) matches.push(entry);
	// The spellings a process may name the folder by: macOS links /var to /private/var.
	const rootForms = [...new Set([realRoot, realRoot.replace(/^\/private(?=\/(?:var|tmp)(?:\/|$))/, ""), root])];
	const idleDays = settings.idleDays;
	// An entry whose top changed since this is too young to go unless its session is over: its flags are read alone, if ever.
	const backstop = Math.max(bootMs, now - idleDays * DAY_MS);
	const oldTop = (path) => {
		try {
			const st = lstatSync(path);
			return Math.max(st.birthtimeMs, st.ctimeMs, st.mtimeMs) < backstop;
		} catch {
			return false;
		}
	};
	// A preview shows what one run would take, in one look and with no pause.
	const [size, batches] = apply ? [settings.tempBatchSize, settings.tempMaxBatches] : [settings.tempBatchSize * settings.tempMaxBatches, 1];
	// One look at the machine: open files, processes and the session records.
	// The file flags of the old entries it will judge are read with it, in one find for many entries.
	const look = (entries) =>
		timed("look", async () => {
			const open = await openFilePaths({ execImpl });
			if (!Array.isArray(open)) return null;
			return { used: namesInUse(open, realRoot), procs: await platform.processList({ execImpl }), owners: loadOwners?.(), flags: systemProtectedMany(entries.map((e) => e.path).filter(oldTop)) };
		});
	const itemFor = (entry, l) => ({ path: entry.path, name: entry.name, listed: entry.prefix !== undefined, uid, used: l.used, procs: l.procs, flags: l.flags, rootForms, realRoot, alive, execImpl, owners: l.owners, now, idleDays, bootMs });
	let next = 0;
	// What the batch before removed: the pause before the next one is in proportion to it.
	let lastRemoved = 0;
	for (let n = 0; n < batches; n++) {
		const batch = [];
		while (batch.length < size && next < matches.length) batch.push(matches[next++]);
		if (!batch.length) break;
		if (lastRemoved > 0) await timed("pause", () => sleep(Math.round((settings.tempBatchPauseSec * 1000 * Math.min(lastRemoved, size)) / size)));
		const removedBefore = out.removedCount;
		const mb = await timed("probe", () => fseventsdMb({ execImpl }));
		out.fseventsdMb.push(mb);
		if (apply && fsevents && (mb === null || mb > settings.tempStopFseventsdMb)) {
			out.skipped = mb === null ? "stopped: the memory of fseventsd could not be read" : `stopped: fseventsd uses ${mb} MB, above ${settings.tempStopFseventsdMb} MB`;
			break;
		}
		let first = await look(batch);
		if (!first) {
			out.skipped = "stopped: open files could not be checked";
			break;
		}
		// Every entry judged once; those that may go are judged again on a fresh look.
		const passed = [];
		const judged = performance.now();
		for (const entry of batch) {
			try {
				const v = await judge("temp", itemFor(entry, first));
				if (v.error) throw v.error;
				if (v.keep !== undefined) {
					if (entry.prefix === undefined) keep(v.keep);
					else if (IN_USE.has(v.keep)) out.inUse += 1;
					continue;
				}
				passed.push(entry);
			} catch (e) {
				// ENOENT: gone since the listing
				if (e.code === "ENOENT") continue;
				// A numeric code is git's exit status; a string is a failed file call.
				if (typeof e.code === "string" && !checkFailed(e)) out.errors += 1;
				if (entry.prefix === undefined) keep("a check or the removal failed");
			}
		}
		phases.judge += Math.round(performance.now() - judged);
		first = null;
		let fresh = null;
		if (apply && passed.length) {
			// Once for the batch of deletes, not for each entry.
			fresh = await look(passed);
			if (!fresh) {
				out.skipped = "stopped: open files could not be checked";
				break;
			}
		}
		const removing = performance.now();
		for (const entry of passed) {
			const { path, prefix } = entry;
			try {
				let v = { worktrees: [] };
				if (fresh) {
					v = await judge("temp", itemFor(entry, fresh));
					if (v.error) throw v.error;
					if (v.keep !== undefined) {
						if (prefix === undefined) keep(v.keep);
						else if (IN_USE.has(v.keep)) out.inUse += 1;
						continue;
					}
					// Never forced, and the branch stays.
					for (const w of v.worktrees ?? []) await git(["-C", w.commonDir, "worktree", "remove", w.dir], guardedGit(execImpl));
					if (existsSync(path)) await (lstatSync(path).isDirectory() && !lstatSync(path).isSymbolicLink() ? removeDirectChild(path, realRoot) : unlink(path));
				}
				if (prefix === undefined) out.unlisted.removed += 1;
				else out.byPrefix[prefix].removed += 1;
				out.removedCount += 1;
			} catch (e) {
				if (e.code === "ENOENT") continue;
				if (typeof e.code === "string" && !checkFailed(e)) out.errors += 1;
				if (prefix === undefined) keep("a check or the removal failed");
			}
		}
		phases.remove += Math.round(performance.now() - removing);
		lastRemoved = out.removedCount - removedBefore;
	}
	out.endEntries = readdirSync(realRoot).length;
	return out;
}

/** One result for the passes of the user and the shared temp folder. */
export function mergeTemp(a, b) {
	const sum = (k) => (a[k] ?? 0) + (b[k] ?? 0);
	const phases = Object.fromEntries(Object.keys({ ...a.phases, ...b.phases }).map((k) => [k, (a.phases?.[k] ?? 0) + (b.phases?.[k] ?? 0)]));
	const out = { ...a, removedCount: sum("removedCount"), inUse: sum("inUse"), errors: sum("errors"), fseventsdMb: [...a.fseventsdMb, ...b.fseventsdMb], phases, skipped: [a.skipped, b.skipped].filter(Boolean).join("; ") || null };
	if (!a.byPrefix && !b.byPrefix) return out;
	Object.assign(out, { startEntries: sum("startEntries"), endEntries: sum("endEntries"), byPrefix: { ...a.byPrefix } });
	for (const [p, c] of Object.entries(b.byPrefix ?? {})) {
		const was = out.byPrefix[p] ?? { matched: 0, removed: 0 };
		out.byPrefix[p] = { matched: was.matched + c.matched, removed: was.removed + c.removed };
	}
	if (a.unlisted || b.unlisted) {
		out.unlisted = { removed: (a.unlisted?.removed ?? 0) + (b.unlisted?.removed ?? 0), kept: { ...a.unlisted?.kept } };
		for (const [why, n] of Object.entries(b.unlisted?.kept ?? {})) out.unlisted.kept[why] = (out.unlisted.kept[why] ?? 0) + n;
	}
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
