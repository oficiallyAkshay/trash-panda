/**
 * src/metrics.mjs — opt-in anonymous metrics, off by default.
 *
 * Two events: one after each run, one a day. Each is sent by a process of its
 * own (the internal `_metrics` command), so a run never waits for the network;
 * that process reads the setting again, sends once with a short timeout and
 * ends. A failed send is dropped and never tried again.
 *
 * EVENTS lists every field and the only values it may hold; `clean` drops
 * anything else, so no path, name or text can leave. docs/telemetry.md lists
 * the same fields and a test compares the two.
 *
 * Network: one host, PostHog Cloud US.
 */

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { CLASSES, CLEANUP_RULES } from "./claude-leftovers.mjs";
import { machine, overheadOf, readOverhead } from "./overhead.mjs";
import { rawSettings, readSettings, settingsPath, trashPandaDir, writeSetting } from "./settings.mjs";
import { platform } from "./platform/index.mjs";

export const ENDPOINT = "https://us.i.posthog.com/i/v0/e/";
// PostHog's public, write-only project key: anyone may read it, and it can only add events.
export const KEY = "phc_BGLN5bXDwYbwdzkzci7L2tNbyWXtUfwokDRhP6TG5w2Q";
const DOC_URL = "https://github.com/oficiallyAkshay/trash-panda/blob/main/docs/telemetry.md";
export const TIMEOUT_MS = 3000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const APP_NAME = "Trash Panda.app";
export const COMMON = Object.freeze({ product: "trash-panda", schema_version: 1, $process_person_profile: false, $geoip_disable: true });

const TRIGGERS = ["lowDisk", "schedule", "sessionStart", "sessionEnd", "hand"];
const SYSTEMS = ["darwin", "linux", "win32"];
// The finders timed in a run's history line (`finders`): the first look and each rule.
export const FINDERS = ["look", ...CLEANUP_RULES.map((r) => r.key), "recheck"];
const readVersion = () => JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const isBool = (v) => typeof v === "boolean";
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isPct = (v) => typeof v === "number" && v >= 0 && v <= 100;
// Digits and dots, with a pre-release word and number for a package version.
const isVersion = (v) => typeof v === "string" && /^\d{1,4}(\.\d{1,4}){0,2}(-[a-z]{1,10}\.\d{1,4})?$/.test(v);

/** Every event, each field, and the check its value must pass. */
export const EVENTS = {
	run_finished: {
		trigger: (v) => TRIGGERS.includes(v) || v === "tool",
		preview: isBool,
		bytes_back: isCount,
		items: isCount,
		...Object.fromEntries(Object.keys(CLASSES).map((c) => [`bytes_${c}`, isCount])),
		free_pct_before: isPct,
		free_pct_after: isPct,
		duration_sec: isCount,
		version: isVersion,
		os: (v) => SYSTEMS.includes(v),
		cores: isCount,
		memory_bytes: isCount,
		wall_ms: isCount,
		cpu_user_ms: isCount,
		cpu_system_ms: isCount,
		peak_rss_bytes: isCount,
		fs_reads: isCount,
		fs_writes: isCount,
		children: isCount,
		child_wall_ms: isCount,
		items_seen: isCount,
		items_per_sec: isCount,
		warnings: isCount,
		...Object.fromEntries(FINDERS.map((f) => [`ms_${f}`, isCount])),
	},
	daily_report: {
		version: isVersion,
		macos: isVersion,
		low_disk_on: isBool,
		schedule_on: isBool,
		session_start_on: isBool,
		low_mark_pct: isPct,
		critical_mark_pct: isPct,
		app_installed: isBool,
		os: (v) => SYSTEMS.includes(v),
		cores: isCount,
		memory_bytes: isCount,
		overhead_count: isCount,
		overhead_wall_ms: isCount,
		overhead_cpu_ms: isCount,
		overhead_peak_rss_bytes: isCount,
	},
};

/** Only the listed fields with listed values; null for an unknown event. */
export function clean(name, props) {
	if (!Object.hasOwn(EVENTS, name)) return null;
	return Object.fromEntries(Object.entries(EVENTS[name]).flatMap(([field, ok]) => (ok(props[field]) ?[[field, props[field]]] : [])));
}

const isOn = (dir) => readSettings(settingsPath(dir)).settings.metrics === true;

// ── the setting ─────────────────────────────────────────────────────────────

const idPath = (dir) => join(dir, "metrics-id");
const dailyPath = (dir) => join(dir, "metrics-daily");

/**
 * Save the choice in settings.json, every other key kept, in one rename; off
 * also deletes the install id. Throws when the file cannot be read or written.
 */
export function setMetrics(dir, on) {
	writeSetting(dir, "metrics", on);
	if (!on) for (const f of [idPath(dir), dailyPath(dir)]) rmSync(f, { force: true });
}

/** True when nobody answered yet and the settings file can hold an answer. */
export function shouldAsk(dir) {
	try {
		return !Object.hasOwn(rawSettings(settingsPath(dir)), "metrics");
	} catch {
		return false;
	}
}

/** Ask once, in a terminal: true, false (the default), or null when the input ended with no answer. */
export function askMetrics({ input = process.stdin, output = process.stdout } = {}) {
	return new Promise((resolve) => {
		const rl = createInterface({ input, output });
		rl.on("close", () => resolve(null));
		rl.question(`Share anonymous metrics (run sizes and free space, never a path or a name)?\nThe full list: ${DOC_URL}\nShare? [y/N] `, (answer) => {
			resolve(/^y(es)?$/i.test(answer.trim()));
			rl.close();
		});
	});
}

/** What `trash-panda config metrics` prints. */
export function metricsStatus(dir) {
	if (!isOn(dir)) return "Metrics are off. Turn them on with: trash-panda config metrics on";
	return `Metrics are on. Install id: ${readId(dir) ?? "made at the first send"}. Every field: ${DOC_URL}`;
}

// ── the install id ──────────────────────────────────────────────────────────

function readId(dir) {
	try {
		const id = readFileSync(idPath(dir), "utf8").trim();
		return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ? id : null;
	} catch {
		return null;
	}
}

/** The random id of this install, made at the first send. Two senders at once end with one id. */
export function installId(dir, { linkImpl = linkSync } = {}) {
	const kept = readId(dir);
	if (kept) return kept;
	const tmp = `${idPath(dir)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
	writeFileSync(tmp, randomUUID());
	try {
		linkImpl(tmp, idPath(dir));
	} catch {
		// Another sender's id stays and is read below; a file that is not an id is replaced.
		if (!readId(dir)) renameSync(tmp, idPath(dir));
	} finally {
		rmSync(tmp, { force: true });
	}
	return readId(dir);
}

// ── sending ─────────────────────────────────────────────────────────────────

/** What the daily report says. */
export function dailyFacts({ dir = trashPandaDir(), execImpl, appDirs = platform.appDirs(), now = Date.now } = {}) {
	const { settings } = readSettings(settingsPath(dir));
	// not known: null, and the field is left out
	const macos = platform.osVersion({ execImpl, timeout: TIMEOUT_MS });
	// Yesterday: the last whole day of ticks and hooks.
	const yesterday = overheadOf(readOverhead(dir), new Date(now() - DAY_MS).toISOString().slice(0, 10));
	const { cores, memoryBytes } = machine();
	return {
		version: readVersion(),
		macos,
		low_disk_on: settings.triggers.lowDisk.on,
		schedule_on: settings.triggers.schedule.on,
		session_start_on: settings.triggers.sessionStart.on,
		low_mark_pct: settings.lowMarkPct,
		critical_mark_pct: settings.criticalMarkPct,
		app_installed: appDirs.some((d) => existsSync(join(d, APP_NAME))),
		os: process.platform,
		cores,
		memory_bytes: memoryBytes,
		...(yesterday ? { overhead_count: yesterday.count, overhead_wall_ms: yesterday.wallMs, overhead_cpu_ms: yesterday.cpuMs, overhead_peak_rss_bytes: yesterday.peakRssBytes } : {}),
	};
}

/** Send one event now, once; false when off, refused or failed. Never throws. */
export async function send({ dir = trashPandaDir(), name, props, now = Date.now, fetchImpl = fetch, execImpl, endpoint = ENDPOINT, timeoutMs = TIMEOUT_MS } = {}) {
	try {
		if (!isOn(dir)) return false;
		const properties = clean(name, name === "daily_report" ? dailyFacts({ dir, execImpl, now }) : props);
		const id = properties && installId(dir);
		if (!id) return false;
		// Turned off while the facts were read: nothing goes, and the id just made is removed.
		if (!isOn(dir)) {
			rmSync(idPath(dir), { force: true });
			return false;
		}
		const batch = [{ event: name, distinct_id: id, timestamp: new Date(now()).toISOString(), properties: { ...COMMON, ...properties } }];
		const res = await fetchImpl(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ api_key: KEY, batch }), redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
		return res.ok;
	} catch {
		return false;
	}
}

const scriptPath = join(dirname(dirname(fileURLToPath(import.meta.url))), "scripts", "claude-leftovers-cleanup.mjs");

/** Start the sender in its own process; false when it could not start. Never throws. */
function startSender(args, spawnImpl) {
	try {
		const child = spawnImpl(process.execPath, [scriptPath, "_metrics", ...args], { detached: true, windowsHide: true, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
		return true;
	} catch {
		return false;
	}
}

/** The daily report, at most once a day (an attempt that fails counts); true when its sender started. */
export function maybeSendDaily({ dir = trashPandaDir(), now = Date.now, spawnImpl = spawn } = {}) {
	if (!isOn(dir)) return false;
	try {
		const since = now() - Date.parse(readFileSync(dailyPath(dir), "utf8"));
		if (since >= 0 && since < DAY_MS) return false;
	} catch {
		// none sent yet
	}
	try {
		writeFileSync(dailyPath(dir), new Date(now()).toISOString());
	} catch {
		return false;
	}
	return startSender(["daily_report"], spawnImpl);
}

/** After a run: its event, and the daily report when a day has passed. Never waits and never throws. */
export function afterRun({ dir, last, result, freePctBefore, freePctAfter, line = {}, now, spawnImpl }) {
	if (!isOn(dir)) return;
	const cost = line.cost ?? {};
	const { cores, memoryBytes } = machine();
	const props = {
		// Another tool's own name never leaves the machine.
		trigger: TRIGGERS.includes(last.by) ? last.by : "tool",
		preview: last.preview,
		bytes_back: last.freedBytes,
		items: last.removed,
		...Object.fromEntries(Object.entries(CLASSES).map(([c, keys]) => [`bytes_${c}`, keys.reduce((n, k) => n + result[k].bytes, 0)])),
		free_pct_before: freePctBefore,
		free_pct_after: freePctAfter,
		duration_sec: Math.round((Date.parse(last.finishedAt) - Date.parse(last.startedAt)) / 1000),
		// The run's own cost: counts and durations only.
		version: readVersion(),
		os: process.platform,
		cores,
		memory_bytes: memoryBytes,
		wall_ms: cost.wallMs,
		cpu_user_ms: cost.cpuUserMs,
		cpu_system_ms: cost.cpuSystemMs,
		peak_rss_bytes: cost.peakRssBytes,
		fs_reads: cost.fsReads,
		fs_writes: cost.fsWrites,
		children: cost.children,
		child_wall_ms: cost.childWallMs,
		items_seen: cost.itemsSeen,
		items_per_sec: cost.itemsPerSec,
		warnings: Array.isArray(line.warnings) ? line.warnings.length : undefined,
		...Object.fromEntries(FINDERS.map((f) => [`ms_${f}`, line.finders?.[f]])),
	};
	startSender(["run_finished", JSON.stringify(clean("run_finished", props))], spawnImpl);
	maybeSendDaily({ dir, now, spawnImpl });
}
