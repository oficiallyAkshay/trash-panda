/**
 * src/run-log.mjs — each run explained, its own cost, and the warnings when a
 * run looks odd. Everything here stays in the trash-panda folder; the opt-in
 * metrics (src/metrics.mjs) take only counts and durations from it.
 *
 *   history.jsonl   the run's line gains `cost`, `finders`, `judged`, `owners`,
 *                   `cacheHits`, `checksFailed` and `warnings`
 *   removals.jsonl  one line per removed item, kept 30 days: path, kind, size,
 *                   reason, the owner reader that decided, and `wrongAt` once
 *                   its session shows as running again
 *   overhead.json   the always-on part's cost (ticks, hooks, the waiter) per day
 *
 * A warning is a Mac alert and one line in `trash-panda stats`. A run warns when
 * it errors, a rule that found items in the preview before it removes none,
 * it takes over twice its usual time, a rule reaches 3 times its usual count
 * (the judge stops that rule there until the next run), an owner reader cannot
 * read its records, free space falls by over 1 GB, or a removed item's session
 * shows as running.
 */

import { cpus, totalmem } from "node:os";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLEANUP_RULES, GB, formatSize } from "./claude-leftovers.mjs";
import { plainReason, readRecords } from "./records.mjs";

export const REMOVALS_DAYS = 30;
const DAY_MS = 86_400_000;
// Runs a usual value is taken from, and the fewest that make one.
const USUAL_RUNS = 20;
const USUAL_MIN = 5;
// A fall smaller than this is other programs writing, not the run.
const FALL_BYTES = GB;
const OVERHEAD_DAYS = 14;

const median = (xs) => {
	const s = [...xs].sort((a, b) => a - b);
	return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};
const ms = (n) => Math.round(n);

// ── cost ────────────────────────────────────────────────────────────────────

/** The process's counters now, to measure what follows. */
export function startCost() {
	return { at: performance.now(), cpu: process.cpuUsage(), ru: process.resourceUsage() };
}

/**
 * What this process cost since `start`: wall and CPU time, peak memory, disk
 * reads and writes (file system operations), and the child processes the run
 * started with their time until they ended. Node cannot read a child's CPU.
 */
export function endCost(start, { children = { count: 0, wallMs: 0 }, items = 0 } = {}) {
	const cpu = process.cpuUsage(start.cpu);
	const ru = process.resourceUsage();
	const wallMs = ms(performance.now() - start.at);
	return {
		wallMs,
		cpuUserMs: ms(cpu.user / 1000),
		cpuSystemMs: ms(cpu.system / 1000),
		// maxRSS is in kilobytes, and is the peak of the whole process.
		peakRssBytes: ru.maxRSS * 1024,
		fsReads: ru.fsRead - start.ru.fsRead,
		fsWrites: ru.fsWrite - start.ru.fsWrite,
		children: children.count,
		childWallMs: children.wallMs,
		itemsSeen: items,
		itemsPerSec: wallMs > 0 ? Math.round((items * 1000) / wallMs) : 0,
	};
}

/** The machine class installs are compared by. */
export const machine = () => ({ cores: cpus().length, memoryBytes: totalmem() });

// ── one run explained ───────────────────────────────────────────────────────

/** The run's history keys beyond `runDetails` (src/records.mjs), from its result. */
export function explainRun(result) {
	const w = result.watch ?? {};
	const judged = {};
	for (const { key, kind, label } of CLEANUP_RULES) {
		const r = result[key];
		const row = (judged[kind] ??= { found: 0, kept: 0, removed: 0, keptBy: {} });
		const removed = r.removedCount ?? r.removed.length;
		row.removed += removed;
		row.kept += r.kept.length;
		row.found += removed + r.kept.length;
		for (const k of r.kept) {
			const why = plainReason(k.reason);
			row.keptBy[why] = (row.keptBy[why] ?? 0) + 1;
		}
		if (r.skipped && r.skipped !== "not in --only") row.skipped = `${label}: ${plainReason(r.skipped)}`;
	}
	const checksFailed = { ...(w.checksFailed ?? {}) };
	// A rule that could not run is a check that could not run, under the rule's name.
	for (const { key, label } of CLEANUP_RULES) if (result[key].skipped && result[key].skipped !== "not in --only" && result[key].skipped !== "not on this system") checksFailed[label] = (checksFailed[label] ?? 0) + 1;
	return {
		finders: w.finders ?? {},
		judged,
		owners: w.owners ?? { readers: {}, unreadable: [] },
		cacheHits: w.cacheHits ?? {},
		checksFailed,
		...(w.capped && Object.keys(w.capped).length ? { capped: w.capped } : {}),
	};
}

/** Items the run looked at: every item kept or removed. */
export const itemsSeen = (result) => CLEANUP_RULES.reduce((n, { key }) => n + result[key].kept.length + (result[key].removedCount ?? result[key].removed.length), 0);

// ── usual values ────────────────────────────────────────────────────────────

const fullRuns = (history) => history.filter((r) => r.only === null || r.only === undefined);

/**
 * Removals each history kind may make in the next live run: 3 times the mean
 * of the last live runs, never under 3; none until enough runs are recorded.
 */
export function usualCaps(history) {
	const runs = fullRuns(history).filter((r) => r.preview === false && r.kinds && typeof r.kinds === "object").slice(-USUAL_RUNS);
	if (runs.length < USUAL_MIN) return {};
	const kinds = new Set(runs.flatMap((r) => Object.keys(r.kinds)));
	return Object.fromEntries([...kinds].map((k) => [k, Math.max(3, Math.ceil((3 * runs.reduce((n, r) => n + (r.kinds[k]?.items ?? 0), 0)) / runs.length))]));
}

/** The median wall time of the last full runs, or null when too few are recorded. */
export function usualWallMs(history) {
	const times = fullRuns(history).map((r) => r.cost?.wallMs).filter(Number.isFinite).slice(-USUAL_RUNS);
	return times.length < USUAL_MIN ? null : median(times);
}

// ── warnings ────────────────────────────────────────────────────────────────

/** The warnings of a finished run's history line, against the lines before it: `[{ code, text }]`. */
export function runWarnings(line, history) {
	const out = [];
	const add = (code, text) => out.push({ code, text });
	const failed = Object.entries(line.checksFailed ?? {});
	if (line.errors > 0 || failed.length) {
		const parts = [...(line.errors > 0 ? [`${line.errors} removals failed`] : []), ...failed.map(([name, n]) => `${name} failed ${n} times`)];
		add("error", `The run had errors: ${parts.join(", ")}.`);
	}
	const prev = history.at(-1);
	if (prev?.preview === true && line.preview === false && prev.kinds && line.kinds) {
		const none = Object.entries(prev.kinds).filter(([k, v]) => v?.items > 0 && (line.kinds[k]?.items ?? 0) === 0);
		for (const [k, v] of none) add("previewNotReal", `${k}: the preview found ${v.items} to remove, the real run removed none.`);
	}
	const usual = line.only === null ? usualWallMs(history) : null;
	if (usual !== null && line.cost?.wallMs > 2 * usual) add("slow", `The run took ${Math.round(line.cost.wallMs / 1000)} s, over twice its usual ${Math.round(usual / 1000)} s.`);
	for (const [k, n] of Object.entries(line.capped ?? {})) add("many", `${k}: over 3 times the usual count; ${n} more items kept until the next run.`);
	for (const name of line.owners?.unreadable ?? []) add("ownerUnreadable", `The ${name} owner reader could not read its records; every item it could name was kept.`);
	if (Number.isFinite(line.freeBefore) && Number.isFinite(line.freeAfter) && line.freeAfter < line.freeBefore - FALL_BYTES) add("spaceFell", `Free space fell by ${formatSize(line.freeBefore - line.freeAfter)} during the run.`);
	for (const path of line.wrongRemovals ?? []) add("wrongRemoval", `A wrong removal: the session of ${path} shows as running.`);
	return out;
}

/** The notification for a run with warnings. */
export const warningNote = (warnings) => ({
	title: `Trash Panda: ${warnings.length} ${warnings.length === 1 ? "warning" : "warnings"}`,
	body: `${warnings.map((w) => w.text).join(" ")} Run: trash-panda stats`.slice(0, 400),
});

// ── removals ────────────────────────────────────────────────────────────────

const removalsPath = (dir) => join(dir, "removals.jsonl");

/** The removal log, newer than 30 days. */
export function readRemovals(dir, now) {
	return readRecords(dir, "removals.jsonl").filter((r) => now - Date.parse(r.at) < REMOVALS_DAYS * DAY_MS);
}

/** The items removed in the last 30 days that a session could own, as owner items, not yet flagged. */
export function recheckItems(dir, now) {
	return readRemovals(dir, now)
		.filter((r) => (r.kind === "scratch" || r.kind === "worktrees") && !r.wrongAt)
		.map((r) => ({ path: r.path, ...(r.session ? { id: r.session } : {}) }));
}

/**
 * Write the removal log again: what is older than 30 days goes, the removals of
 * this run are added, and each path in `wrong` gets `wrongAt`. Atomic.
 */
export function updateRemovals(dir, { result, now, wrong = [] }) {
	const at = new Date(now).toISOString();
	const decided = result?.watch?.decided ?? new Map();
	const added = !result?.apply
		? []
		: CLEANUP_RULES.flatMap(({ key, kind }) =>
				result[key].removed.map((x) => {
					const d = decided.get(x.path);
					return { at, path: x.path, kind, bytes: x.bytes ?? null, reason: x.reason ?? null, reader: d?.reader ?? null, ...(d?.session ? { session: d.session } : {}) };
				}),
			);
	const flag = new Set(wrong);
	const lines = [...readRemovals(dir, now).map((r) => (flag.has(r.path) && !r.wrongAt ? { ...r, wrongAt: at } : r)), ...added];
	const tmp = `${removalsPath(dir)}.tmp-${process.pid}`;
	writeFileSync(tmp, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
	renameSync(tmp, removalsPath(dir));
	return added.length;
}

/** The lines `trash-panda stats --removed` prints. */
export function removedLines(removals) {
	if (!removals.length) return [`No removals in the last ${REMOVALS_DAYS} days.`];
	const wrong = removals.filter((r) => r.wrongAt).length;
	return [
		`Removals in the last ${REMOVALS_DAYS} days: ${removals.length}${wrong ? `, ${wrong} wrong` : ""}`,
		...removals.map((r) => `  ${r.at} ${r.kind} ${r.bytes === null ? "size not measured" : formatSize(r.bytes)} ${r.path}: ${r.reason ?? "no reason recorded"}${r.reader ? ` (decided by ${r.reader})` : ""}${r.wrongAt ? `. WRONG REMOVAL: its session showed as running at ${r.wrongAt}` : ""}`),
	];
}

// ── the always-on part ──────────────────────────────────────────────────────

const overheadPath = (dir) => join(dir, "overhead.json");

/** Each day's cost of the scheduled tick, the hooks and the waiter: `{ "YYYY-MM-DD": { part: { count, wallMs, cpuMs, peakRssBytes } } }`. */
export function readOverhead(dir) {
	try {
		const parsed = JSON.parse(readFileSync(overheadPath(dir), "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

/** Add one always-on process's cost to today's row; the last 14 days are kept. Never throws. */
export function addOverhead(dir, part, cost, now = Date.now()) {
	try {
		const days = readOverhead(dir);
		const day = new Date(now).toISOString().slice(0, 10);
		const row = ((days[day] ??= {})[part] ??= { count: 0, wallMs: 0, cpuMs: 0, peakRssBytes: 0 });
		row.count += 1;
		row.wallMs += cost.wallMs;
		row.cpuMs += cost.cpuUserMs + cost.cpuSystemMs;
		row.peakRssBytes = Math.max(row.peakRssBytes, cost.peakRssBytes);
		const kept = Object.fromEntries(Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).slice(-OVERHEAD_DAYS));
		const tmp = `${overheadPath(dir)}.tmp-${process.pid}`;
		writeFileSync(tmp, JSON.stringify(kept));
		renameSync(tmp, overheadPath(dir));
	} catch {
		// a record never stops a tick or a hook
	}
}

/** One day's totals over every always-on part, or null when nothing ran that day. */
export function overheadOf(days, day) {
	const parts = Object.values(days[day] ?? {});
	if (!parts.length) return null;
	return { count: parts.reduce((n, p) => n + p.count, 0), wallMs: parts.reduce((n, p) => n + p.wallMs, 0), cpuMs: parts.reduce((n, p) => n + p.cpuMs, 0), peakRssBytes: Math.max(...parts.map((p) => p.peakRssBytes)) };
}
