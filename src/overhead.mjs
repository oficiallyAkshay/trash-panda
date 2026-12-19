/**
 * src/overhead.mjs — the machine class installs are compared by, and the
 * always-on part's cost (ticks, hooks, the waiter) per day in overhead.json.
 * A leaf module: it imports only node built-ins, so both run-log.mjs and
 * metrics.mjs can use it without an import cycle.
 */

import { cpus, totalmem } from "node:os";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OVERHEAD_DAYS = 14;

/** The machine class installs are compared by. */
export const machine = () => ({ cores: cpus().length, memoryBytes: totalmem() });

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
