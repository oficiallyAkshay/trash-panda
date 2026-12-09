/**
 * src/records.mjs — trash-panda's own records and what they add up to.
 *
 *   history.jsonl  one line per finished run
 *   events.jsonl   one line each time free space goes under a mark or comes back
 *   errors.jsonl   one line each time a command of trash-panda failed
 *
 * Every record stays in the trash-panda folder: nothing here reaches a network.
 * Each file is capped: when it is full it becomes `<name>.1` (which replaces
 * the older one) and a new file starts. Readers read both, oldest first, and
 * skip a line they cannot read, so a line from an older version still counts.
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { CLEANUP_RULES, formatSize } from "./claude-leftovers.mjs";
import { readSettings, settingsPath } from "./settings.mjs";
import { LABEL, defaultLaunchctl, scriptProblem, wiring } from "./setup.mjs";

/** A record file this big is rotated before its next line. */
const RECORD_MAX_BYTES = 1024 * 1024;
// Reasons kept per run, and lines shown by a summary.
const TOP = 10;
const TAIL_LINES = 20;
const SINCE_MS = { h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };
const MARKS = ["low", "critical"];
// The kinds of a history line, each as the rules it adds up.
export const KINDS = {
	worktrees: ["repos", "codeFolder"],
	records: ["records"],
	rebuildables: ["rebuild"],
	caches: ["caches"],
	scratch: ["scratch"],
	tests: ["tests"],
	chrome: ["chrome"],
	uv: ["uv"],
	playwright: ["playwright"],
	temp: ["temp"],
	vm: ["vm"],
};
const KIND_LABELS = { worktrees: "worktrees", records: "worktree records", rebuildables: "rebuildable folders", caches: "module caches", scratch: "scratch folders", tests: "test folders", chrome: "Chrome copies", uv: "uv cache", playwright: "old Playwright builds", temp: "old temp entries", vm: "Claude VM images" };
// A keep reason that means a check got no answer, not that the item is in use.
const NO_ANSWER_RE = /unreadable|unresolvable|unavailable|unknown|failed|could not|no readable|not found/i;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const stamp = (ms) => new Date(ms).toISOString();
const readText = (path) => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
};

// ── files ───────────────────────────────────────────────────────────────────

/** Add one line to the record file `name`; a full file is rotated first. */
export function appendRecord(dir, name, line, { maxBytes = RECORD_MAX_BYTES } = {}) {
	const path = join(dir, name);
	let size = 0;
	try {
		size = statSync(path).size;
	} catch {
		// the first line
	}
	if (size >= maxBytes) renameSync(path, `${path}.1`);
	appendFileSync(path, `${JSON.stringify(line)}\n`);
}

/** The record lines of `name` whose `timeKey` is a time, oldest first, the rotated file included. */
export function readRecords(dir, name, timeKey = "at") {
	const path = join(dir, name);
	const out = [];
	for (const line of [...readText(`${path}.1`).split("\n"), ...readText(path).split("\n")]) {
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (isObject(parsed) && Number.isFinite(Date.parse(parsed[timeKey]))) out.push(parsed);
	}
	return out;
}

/** Add one failure to errors.jsonl. Never throws: a record never stops a cleanup. */
export function recordError(dir, command, error, { now = Date.now } = {}) {
	try {
		mkdirSync(dir, { recursive: true });
		appendRecord(dir, "errors.jsonl", { at: stamp(now()), command, message: String(error?.message ?? error).split("\n")[0].slice(0, 300) });
	} catch {
		// nothing can be written
	}
}

// ── one run ─────────────────────────────────────────────────────────────────

/** A keep reason without what differs per item: numbers, paths and command lines. */
export function plainReason(reason) {
	return String(reason)
		.split("\n")[0]
		.replace(/^Command failed\b.*/, "Command failed")
		.replace(/'\/[^']*'/g, "<path>")
		.replace(/(^|[\s"(=])\/[^\s")]+/g, "$1<path>")
		.replace(/\d+/g, "N")
		.slice(0, 120);
}

function countReasons(items) {
	const counts = new Map();
	for (const [reason, count] of items) counts.set(reason, (counts.get(reason) ?? 0) + count);
	return [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

/** The keys a history line has beyond `last`: free space, kinds, keep reasons and errors. */
export function runDetails(result, { before, after, deleted }) {
	const kinds = {};
	for (const [kind, rules] of Object.entries(KINDS)) {
		// Temp entries are counted, never listed.
		const items = rules.reduce((n, key) => n + (result[key].removedCount ?? result[key].removed.length), 0);
		kinds[kind] = { items, freedBytes: deleted ? rules.reduce((n, key) => n + result[key].bytes, 0) : 0 };
	}
	const kept = countReasons(CLEANUP_RULES.flatMap(({ key }) => result[key].kept.map((k) => [plainReason(k.reason), 1])));
	return {
		freeBefore: before?.freeBytes ?? null,
		freeAfter: after?.freeBytes ?? null,
		kinds,
		kept: kept.slice(0, TOP),
		errors: CLEANUP_RULES.reduce((n, { key }) => n + result[key].errors, 0),
	};
}

/** The rules a run left out because a check got no answer, as `{ rule, reason }`. */
export const skippedRules = (result) => CLEANUP_RULES.filter(({ key }) => result[key].skipped && result[key].skipped !== "not in --only").map(({ key, label }) => ({ rule: label, reason: result[key].skipped }));

// ── the session that started a run ──────────────────────────────────────────

/** The session's custom title from the hook input, else its folder's name, else null. */
export function sessionName(input) {
	for (const value of [input?.session_title, typeof input?.cwd === "string" ? basename(input.cwd) : null]) {
		const name = typeof value === "string" ? value.replace(/\p{Cc}+/gu, " ").trim().slice(0, 200) : "";
		if (name) return name;
	}
	return null;
}

/**
 * The hook input as an object, or null when there is none. A terminal has none,
 * and input that does not end within `waitMs` is not waited for.
 */
export function readHookInput(stdin = process.stdin, { waitMs = 300 } = {}) {
	if (stdin.isTTY) return Promise.resolve(null);
	return new Promise((resolve) => {
		let text = "";
		const done = () => {
			clearTimeout(timer);
			stdin.destroy();
			try {
				resolve(JSON.parse(text));
			} catch {
				resolve(null);
			}
		};
		const timer = setTimeout(done, waitMs);
		stdin.setEncoding("utf8");
		stdin.on("data", (chunk) => {
			text += chunk;
		});
		stdin.on("end", done);
		stdin.on("error", done);
	});
}

// ── falls ───────────────────────────────────────────────────────────────────

/**
 * One line in events.jsonl for each mark that free space crossed since the last
 * line of that mark. The file is the memory, so any process may look. Unknown
 * free space crosses nothing, and a failed write never stops a run.
 */
export function recordCrossings(dir, { disk, settings, now }) {
	if (disk?.freePct == null) return;
	try {
		const events = readRecords(dir, "events.jsonl");
		for (const mark of MARKS) {
			const markPct = mark === "low" ? settings.lowMarkPct : settings.criticalMarkPct;
			const last = events.findLast((e) => e.mark === mark);
			const to = disk.freePct < markPct ? "under" : "back";
			// The first look above a mark is no crossing.
			if (to === (last?.to ?? "back")) continue;
			const line = { at: stamp(now), mark, to, markPct, freeBytes: disk.freeBytes, freePct: disk.freePct };
			if (to === "back") line.underSec = Math.max(0, Math.round((now - Date.parse(last.at)) / 1000));
			appendRecord(dir, "events.jsonl", line);
		}
	} catch (e) {
		recordError(dir, "events", e);
	}
}

/** Falls under one mark in [from, to], and the seconds spent under it there. */
function fallsUnder(events, mark, from, to) {
	let start = null;
	let falls = 0;
	let underMs = 0;
	const add = (a, b) => {
		underMs += Math.max(0, Math.min(b, to) - Math.max(a, from));
	};
	for (const e of events) {
		const at = Date.parse(e.at);
		if (e.mark !== mark || at > to) continue;
		if (e.to === "under" && start === null) {
			start = at;
			if (at >= from) falls += 1;
		} else if (e.to === "back" && start !== null) {
			add(start, at);
			start = null;
		}
	}
	if (start !== null) add(start, to);
	return { falls, underSec: Math.round(underMs / 1000), underNow: start !== null };
}

// ── stats ───────────────────────────────────────────────────────────────────

/** `7d`, `12h` or `2w` in ms, or null. */
export function parseSince(text) {
	const m = /^([1-9]\d{0,3})([hdw])$/.exec(text);
	return m ? Number(m[1]) * SINCE_MS[m[2]] : null;
}

/** What the records add up to over the last `sinceMs`. Reads only. */
export function buildStats(dir, { sinceMs, now }) {
	const from = now - sinceMs;
	const events = readRecords(dir, "events.jsonl");
	const runs = readRecords(dir, "history.jsonl", "finishedAt").filter((r) => Date.parse(r.finishedAt) >= from && Date.parse(r.finishedAt) <= now);
	const cleanups = runs.filter((r) => !r.preview);
	const byTrigger = {};
	for (const r of runs) byTrigger[r.by] = (byTrigger[r.by] ?? 0) + 1;
	const kinds = {};
	for (const kind of Object.keys(KINDS)) {
		const rows = cleanups.map((r) => r.kinds?.[kind]).filter(isObject);
		kinds[kind] = { items: rows.reduce((n, k) => n + (k.items ?? 0), 0), freedBytes: rows.reduce((n, k) => n + (k.freedBytes ?? 0), 0) };
	}
	const freed = cleanups.filter((r) => r.freedBytes > 0);
	return {
		format: 1,
		since: stamp(from),
		until: stamp(now),
		falls: Object.fromEntries(MARKS.map((mark) => [mark, fallsUnder(events, mark, from, now)])),
		runs: { total: runs.length, byTrigger, preview: runs.length - cleanups.length, freedNothing: cleanups.length - freed.length, withoutKinds: cleanups.filter((r) => !isObject(r.kinds)).length },
		freedBytes: freed.reduce((n, r) => n + r.freedBytes, 0),
		kinds,
		kept: countReasons(runs.flatMap((r) => (Array.isArray(r.kept) ? r.kept.map((k) => [k.reason, k.count]) : []))).slice(0, TOP),
		recoveries: freed.map((r) => ({ at: r.finishedAt, by: r.by, session: r.session ?? null, freedBytes: r.freedBytes, freeBefore: r.freeBefore ?? null, freeAfter: r.freeAfter ?? null })),
	};
}

const duration = (sec) => (sec >= 3600 ? `${Math.floor(sec / 3600)} h ${Math.floor((sec % 3600) / 60)} min` : sec >= 60 ? `${Math.floor(sec / 60)} min` : `${sec} s`);

/** The lines `trash-panda stats` prints. */
export function statsLines(s) {
	const lines = [`From ${s.since} to ${s.until}`];
	for (const mark of MARKS) {
		const f = s.falls[mark];
		lines.push(`Falls under the ${mark} mark: ${f.falls}, ${duration(f.underSec)} under it${f.underNow ? ", under it now" : ""}`);
	}
	const triggers = Object.entries(s.runs.byTrigger).map(([by, n]) => `${by} ${n}`);
	lines.push(`Runs: ${s.runs.total}${triggers.length ? ` (${triggers.join(", ")})` : ""}, ${s.runs.preview} in preview, ${s.runs.freedNothing} freed nothing`);
	lines.push(`Recovered: ${formatSize(s.freedBytes)}`);
	for (const [kind, k] of Object.entries(s.kinds)) if (k.items) lines.push(`  ${KIND_LABELS[kind]}: ${k.items}, ${formatSize(k.freedBytes)}`);
	if (s.runs.withoutKinds) lines.push(`  ${s.runs.withoutKinds} older runs did not record their kinds`);
	if (s.recoveries.length) lines.push("Latest runs that freed space:");
	for (const r of s.recoveries.slice(-TOP)) {
		const free = r.freeBefore === null || r.freeAfter === null ? "" : `, free ${formatSize(r.freeBefore)} to ${formatSize(r.freeAfter)}`;
		lines.push(`  ${r.at} ${r.by}${r.session ? ` (${r.session})` : ""}: ${formatSize(r.freedBytes)}${free}`);
	}
	if (s.kept.length) lines.push("Why items were kept (counted on each run):");
	for (const k of s.kept) lines.push(`  ${k.count} ${k.reason}`);
	return lines;
}

// ── diagnose ────────────────────────────────────────────────────────────────

/** What is wrong, from the records and the wiring. Reads only. */
export function buildDiagnosis({ dir, home, uid, now, launchctl = defaultLaunchctl }) {
	let state = {};
	try {
		state = JSON.parse(readText(join(dir, "state.json")));
	} catch {
		// no run yet
	}
	const kept = Array.isArray(state.kept) ? state.kept.map((k) => plainReason(k.reason)).filter((r) => NO_ANSWER_RE.test(r)) : [];
	const tick = readText(join(dir, "tick.log")).split("\n").filter(Boolean);
	let lookedAt = null;
	try {
		lookedAt = JSON.parse(readText(join(dir, "live.json"))).at ?? null;
	} catch {
		// no look yet
	}
	let script = null;
	try {
		const path = JSON.parse(readText(join(dir, "setup.json"))).command[1];
		if (typeof path === "string") script = { path, problem: scriptProblem(path) };
	} catch {
		// not set up
	}
	return {
		format: 1,
		at: stamp(now),
		lastLookAt: lookedAt,
		lastRunAt: state.finishedAt ?? null,
		settingsProblems: readSettings(settingsPath(dir)).problems,
		errors: readRecords(dir, "errors.jsonl").slice(-TOP),
		unreadable: countReasons(kept.map((r) => [r, 1])),
		skipped: Array.isArray(state.skipped) ? state.skipped : [],
		...wiring({ home, uid, launchctl }),
		script,
		tickLog: tick.slice(-TAIL_LINES),
	};
}

/** The lines `trash-panda diagnose` prints. */
export function diagnosisLines(d) {
	const list = (title, rows) => (rows.length ? [`${title}:`, ...rows.map((r) => `  ${r}`)] : [`${title}: none`]);
	return [
		`Last look: ${d.lastLookAt ?? "never"}. Last finished run: ${d.lastRunAt ?? "never"}.`,
		`Job ${LABEL}: ${d.job.installed ? "installed" : "not installed"}, ${d.job.loaded ? "loaded" : "not loaded"}`,
		`Session-start hook: ${d.hook.installed ? "installed" : "not installed"}`,
		...(d.script ? [`Job script: ${d.script.path}${d.script.problem ? ` ${d.script.problem}; run setup again from the installed copy` : ""}`] : []),
		...list("Settings problems", d.settingsProblems),
		...list("Last errors", d.errors.map((e) => `${e.at} ${e.command}: ${e.message}`)),
		...list("Items the last run kept because a check got no answer", d.unreadable.map((u) => `${u.count} ${u.reason}`)),
		...list("Rules the last run skipped", d.skipped.map((s) => `${s.rule}: ${s.reason}`)),
		...list("Tick log, last lines", d.tickLog),
	];
}
