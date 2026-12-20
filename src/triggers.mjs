/**
 * src/triggers.mjs — when a cleanup starts, and the state around it.
 *
 * Three triggers start a cleanup: low disk, a schedule, and the start of a
 * Claude session. Each can be switched off in `~/.trash-panda/settings.json`.
 * Whichever one fires, the start goes through `startRun`, so there is one lock,
 * one set of exit codes and one child process that outlives its starter.
 *
 * Files in the folder (default `~/.trash-panda`, read at call time):
 *   settings.json   the person's settings (src/settings.mjs)
 *   state.json      internal: last full start, critical flag, lines, last run
 *   lock/owner.json the run lock: { pid, startedAt }; held while that pid lives
 *   live.json       public: what is happening now, replaced atomically
 *   history.jsonl   public: one line per finished run (src/records.mjs)
 *   events.jsonl    public: one line each time free space crosses a mark (src/records.mjs)
 *   errors.jsonl    one line per failed command (src/records.mjs)
 *   in-charge.json  written only by another tool; this package only reads it
 *   setup.json      written only by setup and remove: the saved command
 *
 * Exit codes of a start: 0 started, 3 one is already running, 4 an automatic
 * start waits for the tool in charge, 1 could not start.
 */

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLASSES, CLEANUP_RULES, diskSpace, formatGb, GB, formatSize, isCriticalSpace, isLowSpace, runLeftoversCleanup, summaryLine } from "./claude-leftovers.mjs";
import { afterRun } from "./metrics.mjs";
import { isAlive as isProcessAlive } from "./rebuildables.mjs";
import { appendRecord, readRecords, recordCrossings, recordError, runDetails, skippedRules } from "./records.mjs";
import { endCost, explainRun, itemsSeen, recheckItems, runWarnings, startCost, updateRemovals, usualCaps, warningNote } from "./run-log.mjs";
import { DEFAULTS, readSettings, settingsPath, trashPandaDir } from "./settings.mjs";
import { isInside, platform } from "./platform/index.mjs";

export { trashPandaDir };

/** The cleanup script a start runs, next to this package's other scripts. */
export const defaultScriptPath = fileURLToPath(new URL("../scripts/claude-leftovers-cleanup.mjs", import.meta.url));
/** The triggers that start a cleanup by themselves; a tool in charge holds these back. */
const AUTOMATIC = ["lowDisk", "schedule", "sessionStart", "sessionEnd"];
/** Carries the session's name from the hook to the cleanup child. */
export const SESSION_ENV = "TRASH_PANDA_SESSION";
const BY_RE = /^[A-Za-z0-9._-]{1,64}$/;
const STALE_WAIT_MS = 15_000;
// The largest folders are sized, and a low stretch is told again, at most this often.
const DAY_MS = 86_400_000;

const print = (line) => process.stdout.write(`${line}\n`);
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const statePath = (dir) => join(dir, "state.json");
const lockPath = (dir) => join(dir, "lock");
// One list (removed or kept) across every cleanup rule, in rule order.
const acrossRules = (result, list) => CLEANUP_RULES.flatMap(({ key }) => result[key][list]);
const loadSettings = (dir) => readSettings(settingsPath(dir)).settings;

/** Write `path` whole or not at all: a temp file beside it, then a rename. */
function writeAtomic(path, text) {
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, text);
	renameSync(tmp, path);
}

const folderSize = (f) => `${f.partial ? "at least " : ""}${formatGb(f.bytes)}`;

// ── the alert ───────────────────────────────────────────────────────────────

/** `TRASH_PANDA_NOTIFY=off` shows nothing: the test suite sets it. */
const defaultNotify = async (note) => process.env.TRASH_PANDA_NOTIFY !== "off" && platform.notify(note);

/** The notification for a run that ended low. */
export function lowSpaceNote({ disk, freedBytes, preview, largest, home = homedir() }) {
	const freed = preview ? "Preview is on, so nothing was deleted." : `Cleanup freed only ${formatSize(freedBytes)}.`;
	const left = largest.slice(0, 3).map((f) => `${shortName(f.path, home)} ${folderSize(f)}`).join(", ");
	return {
		title: `Low disk: ${formatGb(disk.freeBytes)} free (${disk.freePct}%)`,
		body: `${freed}${left ? ` Biggest folders left: ${left}.` : ""}`,
	};
}

// A folder name loses its control characters, and the home folder's path is `~`.
const shortName = (p, home) => (isInside(p, home) ? `~${p.slice(home.length)}` : p).replace(/\p{Cc}+/gu, " ").slice(-60);

// ── state ───────────────────────────────────────────────────────────────────

export function readState(dir = trashPandaDir()) {
	try {
		return JSON.parse(readFileSync(statePath(dir), "utf8"));
	} catch {
		return {};
	}
}

function writeState(dir, state) {
	mkdirSync(dir, { recursive: true });
	writeAtomic(statePath(dir), JSON.stringify(state, null, 2));
}

/** True when no full run has started yet, or `everySec` seconds have passed since the last one started. */
export function isDue(state, now, everySec) {
	const last = Date.parse(state.lastFullStartAt);
	return !Number.isFinite(last) || now >= last + everySec * 1000;
}

/** Housekeeping on every tick: space back over the critical mark re-arms the script. */
export function housekeeping(state, disk, { criticalMarkPct }) {
	const next = { ...state };
	if (disk?.freePct != null && disk.freePct >= criticalMarkPct) next.criticalFired = false;
	return next;
}

/**
 * The next state from a finished run: its summary line, the low-space line (on
 * every run under the low mark, naming the largest folders, with one recovery
 * line when it clears) and a plain line while space is critical. The largest
 * folders are measured at most once a day and kept in the state while space is
 * low; a run that did not measure them (`largest: null`) reuses them.
 */
export function nextState(prev, result, startedAt, { disk = result.disk, lowMarkPct = DEFAULTS.lowMarkPct, criticalMarkPct = DEFAULTS.criticalMarkPct } = {}) {
	const low = isLowSpace(disk, lowMarkPct);
	const lowStreak = low ? (prev.lowStreak ?? 0) + 1 : 0;
	const largest = low ? (result.largest ?? prev.largest ?? []) : [];
	const lines = [summaryLine(result)];
	// Unreadable free space prints as "null GB".
	const freeGb = disk?.freeBytes == null ? "null GB" : formatGb(disk.freeBytes);
	if (low) {
		const biggest = largest.map((f) => `${f.path} ${folderSize(f)}`).join(", ");
		lines.push(`Low disk: ${freeGb} free (${disk.freePct}%), under the ${lowMarkPct}% mark${lowStreak > 1 ? ` for ${lowStreak} cleanup runs in a row` : ""}${biggest ? `. Largest folders: ${biggest}` : ""}.`);
	} else if ((prev.lowStreak ?? 0) >= 1) lines.push(`Disk recovered: ${freeGb} free.`);
	if (isCriticalSpace(disk, criticalMarkPct)) lines.push(`Space is still critical: ${freeGb} free (${disk.freePct}%), under the ${criticalMarkPct}% mark.`);
	return {
		startedAt,
		finishedAt: result.at,
		lines,
		duBytes: result.duBytes,
		dfDeltaBytes: result.dfDeltaBytes,
		freeBytesAfter: result.freeBytesAfter,
		lowStreak,
		largest,
		removed: acrossRules(result, "removed").map(({ path, reason, bytes }) => ({ path, reason, bytes })),
		kept: acrossRules(result, "kept"),
		skipped: skippedRules(result),
	};
}

// ── the run lock ────────────────────────────────────────────────────────────

/** `{ pid, startedAt }` read from `file` when that process is alive, else null. */
function liveOwner(file, alive) {
	try {
		const owner = JSON.parse(readFileSync(file, "utf8"));
		return Number.isInteger(owner.pid) && owner.pid > 0 && alive(owner.pid) ? owner : null;
	} catch {
		return null;
	}
}

/** The live owner `{ pid, startedAt }` of the run lock, or null when nobody alive holds it. */
export function lockHolder(dir, { alive = isProcessAlive } = {}) {
	return liveOwner(join(lockPath(dir), "owner.json"), alive);
}

/**
 * Move a dead owner's lock aside, one taker at a time: each must first link its
 * claim inside the lock folder, then see again that no live process holds it.
 * False when this taker must give way.
 */
function removeStaleLock(dir, mine, aside, alive) {
	const claim = join(lockPath(dir), "reclaim");
	try {
		linkSync(mine, claim);
	} catch {
		// another taker is removing it; the claim of one that died is cleared for the next try
		if (!liveOwner(claim, alive)) rmSync(claim, { force: true });
		return false;
	}
	if (lockHolder(dir, { alive })) {
		// someone took the lock since it was read as dead
		rmSync(claim, { force: true });
		return false;
	}
	renameSync(lockPath(dir), aside);
	rmSync(aside, { recursive: true, force: true });
	return true;
}

/**
 * Take the run lock, or return false when a live process holds it. The owner
 * file is built in a folder of its own and renamed into place, so the lock
 * never exists half written. A dead pid, or an owner file that cannot be read,
 * is moved aside and the take retried once. No age ever makes a live lock stale.
 */
export function acquireRunLock(dir, { pid = process.pid, startedAt = new Date().toISOString(), alive = isProcessAlive } = {}) {
	const lock = lockPath(dir);
	const rand = randomBytes(4).toString("hex");
	const tmp = join(dir, `lock.tmp-${pid}-${rand}`);
	try {
		mkdirSync(dir, { recursive: true });
		mkdirSync(tmp);
		writeFileSync(join(tmp, "owner.json"), JSON.stringify({ pid, startedAt }));
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				renameSync(tmp, lock);
				return true;
			} catch {
				// the lock folder exists: see who holds it
			}
			if (attempt === 1 || lockHolder(dir, { alive })) return false;
			if (!removeStaleLock(dir, join(tmp, "owner.json"), `${lock}.stale-${pid}-${rand}`, alive)) return false;
		}
	} catch {
		// the folder cannot be written, or the stale lock could not be moved aside: no lock taken
		return false;
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

export function releaseRunLock(dir = trashPandaDir()) {
	rmSync(lockPath(dir), { recursive: true, force: true });
}

// ── the tool in charge ──────────────────────────────────────────────────────

/** `{ tool, pid, at, ttlSec }` from in-charge.json, or null when absent or not exactly that shape. */
export function readInCharge(dir, { readImpl = readFileSync } = {}) {
	try {
		const s = JSON.parse(readImpl(join(dir, "in-charge.json"), "utf8"));
		const ok = s?.format === 1 && typeof s.tool === "string" && s.tool !== "" && Number.isInteger(s.pid) && s.pid > 0 && typeof s.at === "string" && Number.isFinite(Date.parse(s.at)) && Number.isInteger(s.ttlSec) && s.ttlSec >= 10 && s.ttlSec <= 3600;
		return ok ? { tool: s.tool, pid: s.pid, at: s.at, ttlSec: s.ttlSec } : null;
	} catch {
		return null;
	}
}

/** True when the signal's process is alive and it was written within its ttl. */
export function inChargeFresh(sig, { now, alive = isProcessAlive }) {
	return Boolean(sig) && alive(sig.pid) && now - Date.parse(sig.at) <= sig.ttlSec * 1000;
}

/**
 * The tool in charge, or null. A signal whose process is dead is none. A stale
 * signal with a live process may only mean the machine slept: wait 15 s, read
 * it again, and only a refreshed one counts.
 */
export async function whoIsInCharge({ dir = trashPandaDir(), now = Date.now, alive = isProcessAlive, sleep = sleepMs, readImpl } = {}) {
	const sig = readInCharge(dir, { readImpl });
	if (!sig || !alive(sig.pid)) return null;
	if (inChargeFresh(sig, { now: now(), alive })) return sig.tool;
	await sleep(STALE_WAIT_MS);
	const again = readInCharge(dir, { readImpl });
	return inChargeFresh(again, { now: now(), alive }) ? again.tool : null;
}

// ── the decision ────────────────────────────────────────────────────────────

/**
 * Which trigger starts a cleanup now: "lowDisk", "schedule" or null. Pure.
 * Low disk starts one on every tick under the mark, whatever the last run freed.
 */
export function decideStart({ settings, state, disk, inCharge, now }) {
	if (inCharge) return null;
	const { lowDisk, schedule } = settings.triggers;
	if (lowDisk.on && isLowSpace(disk, settings.lowMarkPct)) return "lowDisk";
	if (schedule.on && isDue(state, now, schedule.everySec)) return "schedule";
	return null;
}

// ── starting a run ──────────────────────────────────────────────────────────

/** The first line the child prints, or "" when it ends or fails without one. */
const firstLine = (child) =>
	new Promise((resolve) => {
		let buf = "";
		child.stdout.on("data", (d) => {
			buf += d;
			const i = buf.indexOf("\n");
			if (i >= 0) resolve(buf.slice(0, i).trim());
		});
		child.on("error", () => resolve(""));
		child.on("close", () => resolve(buf.trim()));
	});

const CHILD_SAYS = { started: 0, busy: 3, waits: 4 };

/**
 * The one way every start happens. Spawns the cleanup as a child in its own
 * process session and returns once it has said whether it began, so the child
 * keeps going when this process ends. Exit codes: 0 started, 3 one is already
 * running (nothing is kept for later), 4 an automatic start waits for the tool
 * in charge, 1 could not start.
 */
export async function startRun({ dir = trashPandaDir(), by = "hand", only = null, limit = null, scriptPath = defaultScriptPath, spawnImpl = spawn, whoIsInChargeImpl = whoIsInCharge, alive = isProcessAlive } = {}) {
	if ((only !== null && !Object.hasOwn(CLASSES, only)) || !BY_RE.test(by) || (limit !== null && !(Number.isInteger(limit) && limit > 0))) return 1;
	if (AUTOMATIC.includes(by) && (await whoIsInChargeImpl({ dir }))) return 4;
	if (lockHolder(dir, { alive })) return 3;
	let child;
	try {
		child = spawnImpl(process.execPath, [scriptPath, "_cleanup", "--by", by, ...(only === null ? [] : ["--only", only]), ...(limit === null ? [] : ["--limit", String(limit)])], { detached: true, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return 1;
	}
	const said = await firstLine(child);
	child.unref();
	child.stdout.destroy();
	return CHILD_SAYS[said] ?? 1;
}

// ── the critical script ─────────────────────────────────────────────────────

/**
 * Run the person's critical script in its own process group; after `timeoutSec`
 * kill the whole group. Resolves `{ code, timedOut }` and never throws: a script
 * that cannot start has code null.
 */
export function runCritical(cmd, { timeoutSec, freeGb, freePct, spawnImpl = spawn, killImpl }) {
	return new Promise((resolve) => {
		let timedOut = false;
		let timer;
		const done = (code) => {
			clearTimeout(timer);
			resolve({ code, timedOut });
		};
		let child;
		try {
			child = spawnImpl(cmd[0], cmd.slice(1), { detached: true, windowsHide: true, stdio: "ignore", env: { ...process.env, TRASH_PANDA_FREE_GB: String(freeGb), TRASH_PANDA_FREE_PCT: String(freePct) } });
		} catch {
			resolve({ code: null, timedOut });
			return;
		}
		child.on("error", () => done(null));
		child.on("close", (code) => done(code));
		timer = setTimeout(() => {
			timedOut = true;
			try {
				platform.killGroup(child.pid, killImpl);
			} catch {
				// the group is already gone
			}
		}, timeoutSec * 1000);
	});
}

/** Why the critical script failed, from its `{ code, timedOut }`, or null when it exited 0. */
export function criticalFailure(ran, timeoutSec) {
	if (!ran) return null;
	if (ran.timedOut) return `the onCritical script ran past its ${timeoutSec}-second limit and was stopped`;
	if (ran.code === 0) return null;
	if (ran.code === null || ran.code === undefined) return "the onCritical script could not start";
	return `the onCritical script exited with code ${ran.code}`;
}

// ── live.json ───────────────────────────────────────────────────────────────

/** The saved command from setup.json, or null. Only setup and remove write that file. */
function readSavedCommand(dir) {
	try {
		const s = JSON.parse(readFileSync(join(dir, "setup.json"), "utf8"));
		const ok = s?.format === 1 && Array.isArray(s.command) && s.command.length === 2 && s.command.every((c) => typeof c === "string" && c !== "");
		return ok ? s.command : null;
	} catch {
		return null;
	}
}

/** The live.json content. Pure. */
export function buildLive({ now, settings, disk, state, holder, inCharge, command }) {
	const { lowDisk, schedule, sessionStart: session, sessionEnd: end } = settings.triggers;
	const lastMs = Date.parse(state.lastFullStartAt);
	const hasLast = Number.isFinite(lastMs);
	const running = Boolean(holder && state.run);
	return {
		format: 1,
		at: new Date(now).toISOString(),
		preview: settings.preview,
		state: running ? "running" : "idle",
		disk: { freeBytes: disk.freeBytes, totalBytes: disk.totalBytes, freePct: disk.freePct },
		marks: { lowPct: settings.lowMarkPct, criticalPct: settings.criticalMarkPct },
		triggers: { lowDisk: lowDisk.on, schedule: schedule.on, sessionStart: session.on, sessionEnd: end.on },
		everySec: schedule.everySec,
		tickSec: settings.tickSec,
		autoUpdate: settings.autoUpdate,
		metrics: settings.metrics,
		run: running ? { by: state.run.by, only: state.run.only, startedAt: state.run.startedAt, item: state.run.item, freedBytes: state.run.freedBytes } : null,
		last: state.last ?? null,
		...(state.largest?.length ? { largest: state.largest } : {}),
		lastFullStartAt: hasLast ? state.lastFullStartAt : null,
		nextRunAt: schedule.on ? new Date(hasLast ? lastMs + schedule.everySec * 1000 : now).toISOString() : null,
		inCharge,
		command,
	};
}

/** Rebuild live.json from the folder and write it atomically; returns what it wrote. */
export function refreshLive({ dir = trashPandaDir(), now = Date.now, diskImpl = diskSpace, alive = isProcessAlive } = {}) {
	mkdirSync(dir, { recursive: true });
	const t = now();
	const sig = readInCharge(dir);
	const live = buildLive({
		now: t,
		settings: loadSettings(dir),
		disk: diskImpl(),
		state: readState(dir),
		holder: lockHolder(dir, { alive }),
		inCharge: inChargeFresh(sig, { now: t, alive }) ? sig.tool : null,
		command: readSavedCommand(dir),
	});
	writeAtomic(join(dir, "live.json"), `${JSON.stringify(live, null, 2)}\n`);
	return live;
}

/** Add one finished run to history.jsonl. */
export function appendHistory(dir, line) {
	appendRecord(dir, "history.jsonl", line);
}

// ── one cleanup (the child) ─────────────────────────────────────────────────

/**
 * The cleanup child. Takes the lock, tells the starter through `report`
 * ("busy", "waits" or "started") and then never reports again, runs the rules,
 * writes state, history and live.json, runs the critical script once per fall
 * and lets the lock go, then starts the opt-in metrics sender (src/metrics.mjs)
 * without waiting for it. `now` is a clock function; `session` names the
 * session behind a session-start run.
 */
export async function runOnce({ dir = trashPandaDir(), by = "hand", only = null, limit = null, session = null, report, runImpl = runLeftoversCleanup, now = Date.now, alive = isProcessAlive, diskImpl = diskSpace, criticalImpl = runCritical, spawnImpl = spawn, notifyImpl = defaultNotify } = {}) {
	mkdirSync(dir, { recursive: true });
	if (!acquireRunLock(dir, { alive })) {
		report?.("busy");
		return;
	}
	let waits = false;
	let done = null;
	try {
		waits = AUTOMATIC.includes(by) && inChargeFresh(readInCharge(dir), { now: now(), alive });
		if (!waits) done = await runLocked({ dir, by, only, limit, session, report, runImpl, now, alive, diskImpl, criticalImpl, notifyImpl });
	} catch (e) {
		// A run that throws warns too: its error is in errors.jsonl (the command records it).
		const note = warningNote([{ code: "error", text: `The cleanup failed: ${String(e?.message ?? e).split("\n")[0].slice(0, 200)}.` }]);
		if (loadSettings(dir).notify) await Promise.resolve(note).then(notifyImpl).catch(() => {});
		throw e;
	} finally {
		releaseRunLock(dir);
	}
	if (waits) {
		report?.("waits");
		refreshLive({ dir, now, alive, diskImpl });
	} else afterRun({ dir, ...done, now, spawnImpl });
}

// `limit` (test folders per run) goes to the rules only when it is set.
const withLimit = (opts, limit) => (limit === null || limit === undefined ? opts : { ...opts, limit });

async function runLocked({ dir, by, only, limit, session, report, runImpl, now, alive, diskImpl, criticalImpl, notifyImpl }) {
	const startedAt = new Date(now()).toISOString();
	report?.("started");
	const settings = loadSettings(dir);
	const marks = { lowMarkPct: settings.lowMarkPct, criticalMarkPct: settings.criticalMarkPct };
	let state = { ...readState(dir), run: { by, only, startedAt, item: null, freedBytes: 0 } };
	// A run limited to one class never moves the schedule.
	if (only === null) state.lastFullStartAt = startedAt;
	writeState(dir, state);
	const freePctBefore = refreshLive({ dir, now, alive, diskImpl }).disk.freePct;

	const apply = !settings.preview;
	const before = diskImpl();
	recordCrossings(dir, { disk: before, settings, now: now() });
	// The largest folders are sized at most once a day; the last sizes outlive a recovery.
	const { sized } = state;
	const measureLargest = !(Array.isArray(sized?.folders) && now() - Date.parse(sized.at) < DAY_MS);
	const history = readRecords(dir, "history.jsonl", "finishedAt");
	const cost = startCost();
	const result = await runImpl(withLimit({ apply, only, lowMarkPct: settings.lowMarkPct, measureLargest, caps: apply ? usualCaps(history) : {}, recheck: recheckItems(dir, now()) }, limit));
	const runCost = endCost(cost, { children: result.watch?.children, items: itemsSeen(result) });
	const disk = diskImpl();
	recordCrossings(dir, { disk, settings, now: now() });
	const critical = isCriticalSpace(disk, settings.criticalMarkPct);
	if (critical && !state.criticalFired && settings.onCritical) {
		const ran = await criticalImpl(settings.onCritical, { timeoutSec: settings.onCriticalTimeoutSec, freeGb: (disk.freeBytes / GB).toFixed(1), freePct: disk.freePct });
		const failure = criticalFailure(ran, settings.onCriticalTimeoutSec);
		if (failure) recordError(dir, "onCritical", failure, { now });
	}
	// Temp entries are counted, never listed.
	const removed = acrossRules(result, "removed").length + (result.temp.removedCount ?? 0);
	const last = { by, only, startedAt, finishedAt: new Date(now()).toISOString(), preview: settings.preview, removed, freedBytes: apply ? result.duBytes : 0, critical };
	const low = isLowSpace(disk, settings.lowMarkPct);
	if (!measureLargest) state.largest = sized.folders;
	else if (low && Array.isArray(result.largest)) state.sized = { at: startedAt, folders: result.largest };
	const largest = low ? (result.largest ?? state.largest ?? []) : [];
	// The session's name stays in this file: live.json and state.json, which other tools read, never hold it.
	const wrongRemovals = result.watch?.wrongRemovals ?? [];
	const line = { ...last, ...(by === "sessionStart" ? { session } : {}), ...runDetails(result, { before, after: disk, deleted: apply }), ...(largest.length ? { largest } : {}), cost: runCost, ...explainRun(result), ...(wrongRemovals.length ? { wrongRemovals } : {}) };
	line.warnings = runWarnings(line, history);
	appendHistory(dir, line);
	try {
		updateRemovals(dir, { result, now: now(), wrong: wrongRemovals });
	} catch (e) {
		recordError(dir, "removals", e, { now });
	}
	state = {
		...state,
		...nextState(state, result, startedAt, { disk, ...marks }),
		criticalFired: critical,
		last,
		run: null,
	};
	// One alert when a low stretch starts, then one a day while it lasts. A run limited to one class says nothing.
	if (!low) delete state.notifiedAt;
	const alert = low && only === null && settings.notify && !(now() - Date.parse(state.notifiedAt) < DAY_MS);
	if (alert) state.notifiedAt = new Date(now()).toISOString();
	writeState(dir, state);
	const notes = alert ? [lowSpaceNote({ disk, freedBytes: last.freedBytes, preview: settings.preview, largest })] : [];
	if (line.warnings.length && settings.notify) notes.push(warningNote(line.warnings));
	for (const note of notes) {
		try {
			await notifyImpl(note);
		} catch (e) {
			recordError(dir, "notify", e, { now });
		}
	}
	refreshLive({ dir, now, alive, diskImpl });
	return { last, result, freePctBefore, freePctAfter: disk.freePct, line };
}

/** The report-only run: what the cleanup would remove and what it keeps, each with why, printed. */
export async function reportOnly({ runImpl = runLeftoversCleanup, log = print, only = null, limit = null } = {}) {
	const result = await runImpl(withLimit(only === null ? { apply: false } : { apply: false, only }, limit));
	log(summaryLine(result));
	for (const k of acrossRules(result, "kept")) log(`  keep ${k.path}: ${k.reason}`);
	for (const r of acrossRules(result, "removed")) log(`  would remove ${r.path} (${formatSize(r.bytes)}): ${r.reason}`);
	for (const f of result.largest ?? []) log(`  large folder ${f.path}: ${folderSize(f)}`);
}

// ── the tick and the session-start hook ─────────────────────────────────────

/**
 * One look, from the scheduled job: housekeeping, a fresh live.json, and at
 * most one cleanup started when a trigger says so. A tick that starts no run
 * adds one line to tick.log with why. `now` is a clock function;
 * `startOptions` go to the start (tests give the script path there).
 */
export async function tick({ dir = trashPandaDir(), now = Date.now, diskImpl = diskSpace, alive = isProcessAlive, startImpl = startRun, startOptions } = {}) {
	mkdirSync(dir, { recursive: true });
	const t = now();
	const settings = loadSettings(dir);
	const disk = diskImpl();
	const state = housekeeping(readState(dir), disk, settings);
	writeState(dir, state);
	recordCrossings(dir, { disk, settings, now: t });
	const sig = readInCharge(dir);
	const inCharge = inChargeFresh(sig, { now: t, alive });
	refreshLive({ dir, now, diskImpl, alive });
	const by = decideStart({ settings, state, disk, inCharge, now: t });
	const code = by ? await startImpl({ dir, by, ...startOptions }) : null;
	const why = by ? TICK_SKIPS[code] : skipReason({ settings, state, inCharge: inCharge && sig.tool, now: t });
	if (why) appendRecord(dir, "tick.log", { at: new Date(t).toISOString(), skipped: why, ...(by ? { by } : {}), ...(code === 3 ? { holder: lockHolder(dir, { alive }) } : {}) });
	return { by, code };
}

// Why a start the tick asked for did not begin, by its exit code.
const TICK_SKIPS = { 1: "the cleanup could not start", 3: "a run already holds the lock", 4: "a tool is in charge" };

/** Why decideStart() started nothing, in a few words. Pure. */
export function skipReason({ settings, state, inCharge, now }) {
	if (inCharge) return `${inCharge} is in charge`;
	const { lowDisk, schedule } = settings.triggers;
	const low = lowDisk.on ? "space is not low" : "the low-disk trigger is off";
	if (!schedule.on) return `${low} and the schedule is off`;
	const sinceSec = Math.round((now - Date.parse(state.lastFullStartAt)) / 1000);
	return `${low} and the schedule is not due: the last full run started ${sinceSec} s ago, it runs every ${schedule.everySec} s`;
}

/**
 * The SessionStart hook: print the last lines, start a detached run whenever
 * that trigger is on (the run lock keeps it to one at a time), never fail.
 * The session's name goes in the environment, never in the arguments: a rule
 * that keeps what a process names reads arguments.
 */
export function sessionStart({ dir = trashPandaDir(), session = null, spawnImpl = spawn, log = print, scriptPath = defaultScriptPath } = {}) {
	try {
		const state = readState(dir);
		for (const line of state.lines ?? []) log(line);
		const settings = loadSettings(dir);
		if (settings.triggers.sessionStart.on) {
			const env = session === null ? {} : { env: { ...process.env, [SESSION_ENV]: session } };
			spawnImpl(process.execPath, [scriptPath, "run", "--by", "sessionStart"], { detached: true, windowsHide: true, stdio: "ignore", ...env }).unref();
		}
	} catch {
		// a cleanup never blocks a session
	}
}

// ── the session-end hook ────────────────────────────────────────────────────

/** The longest the waiter watches a session's process. */
export const SESSION_END_MAX_WAIT_MS = 180_000;
const WAIT_STEP_MS = 1000;

/** `ps -o <field>= -p <pid>`, or "" when it cannot be read. */
function psField(field, pid, run = execFileSync) {
	try {
		return String(run(platform.PS_BIN ?? "ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] })).trim();
	} catch {
		return "";
	}
}

/**
 * The process of the session that is ending: the hook input's `pid` when it
 * has one; else the parent of this hook process, or its parent when that is
 * only the shell that ran the hook command. 0 when it cannot be told.
 */
export function endingSessionPid({ input = null, ppid = process.ppid, run = execFileSync } = {}) {
	if (Number.isInteger(input?.pid) && input.pid > 1) return input.pid;
	if (!Number.isInteger(ppid) || ppid <= 1) return 0;
	if (process.platform === "win32") return ppid;
	if (!/(^|\/)(sh|bash|zsh|dash|fish)$/.test(psField("comm", ppid, run))) return ppid;
	const up = Number.parseInt(psField("ppid", ppid, run), 10);
	return Number.isInteger(up) && up > 1 ? up : ppid;
}

/**
 * The SessionEnd hook: returns at once. It starts one detached waiter, which
 * waits for the ending session's process to exit and then starts one normal
 * run; the run lock turns several ends into one run. Never fails or slows an exit.
 */
export function sessionEnd({ dir = trashPandaDir(), pid = 0, spawnImpl = spawn, scriptPath = defaultScriptPath } = {}) {
	try {
		if (!loadSettings(dir).triggers.sessionEnd.on) return;
		spawnImpl(process.execPath, [scriptPath, "session-end-wait", String(pid)], { detached: true, windowsHide: true, stdio: "ignore" }).unref();
	} catch {
		// a cleanup never blocks a session
	}
}

/** The waiter: until `pid` has exited (at most `maxMs`), then one run by `sessionEnd`; its code. */
export async function sessionEndWait({ dir = trashPandaDir(), pid = 0, alive = isProcessAlive, startImpl = startRun, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)), maxMs = SESSION_END_MAX_WAIT_MS, scriptPath = defaultScriptPath } = {}) {
	if (Number.isInteger(pid) && pid > 1) {
		for (let waited = 0; alive(pid) && waited < maxMs; waited += WAIT_STEP_MS) await sleepImpl(WAIT_STEP_MS);
	}
	return startImpl({ dir, by: "sessionEnd", scriptPath });
}
