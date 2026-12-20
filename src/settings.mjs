/**
 * src/settings.mjs — the one settings file, `~/.trash-panda/settings.json`,
 * which only the person writes (`config`, its use by the Mac app's panel, and
 * setup's question save the person's own answer in it). Nothing in trash-panda
 * turns preview off by itself.
 *
 * Every key has a default. A missing file gives the defaults. An unknown key or
 * a bad value is refused by name and its default stays; a file that cannot be
 * read or parsed is a problem too, and any problem turns preview on, so a broken
 * file never deletes anything. Nothing is listed by default, so a fresh install
 * touches only what the built-in rules name. docs/reference.md lists every key.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const DEFAULTS = Object.freeze({
	// In preview every start only reports what it would remove.
	preview: true,
	// Free space, in percent of the volume, below which space is low.
	lowMarkPct: 20,
	criticalMarkPct: 10,
	triggers: {
		lowDisk: { on: true },
		schedule: { on: true, everySec: 900 },
		sessionStart: { on: true },
		sessionEnd: { on: true },
	},
	tickSec: 300,
	onCritical: null,
	onCriticalTimeoutSec: 60,
	// Folders whose repositories are searched for worktrees and whose folders
	// with no git link are judged as plain copies, beside the repositories the
	// app's registry names. Full paths only. null: the parent folders of the
	// known repositories; [] turns the search off.
	repoRoots: null,
	// Judge linked worktrees outside .claude/worktrees too.
	worktreesAnywhere: true,
	// What nothing proves or attributes goes after the next restart or this many idle days, whichever is sooner.
	idleDays: 7,
	// Under the low mark, remove caches that download or build again.
	devCaches: true,
	// Folders whose `<pid>-*` children are test folders. Full paths only.
	testDirs: [],
	// Folders whose hash-named children are shared package caches. Full paths only.
	moduleCacheDirs: [],
	// Starts of the names in the macOS user temp folder that old entries may have.
	tempPrefixes: [],
	// Also remove other old entries there that nothing uses and no app owns by name.
	tempUnlisted: true,
	// Entries in one batch, the seconds between batches and the batches in one run.
	tempBatchSize: 2000,
	tempBatchPauseSec: 30,
	tempMaxBatches: 20,
	// A pass stops when the file-event service uses more memory than this.
	tempStopFseventsdMb: 300,
	// Update by itself once a day. Only the person turns it on.
	autoUpdate: false,
	// Share anonymous metrics (src/metrics.mjs). Only the person turns it on.
	metrics: false,
	// Show a notification when a cleanup leaves space low.
	notify: true,
	// Commands that say whether an item's session is over (src/owners/command.mjs).
	ownerCommands: [],
});

/** The trash-panda folder, read at call time so a changed HOME is honoured. */
export const trashPandaDir = () => join(homedir(), ".trash-panda");
export const settingsPath = (dir = trashPandaDir()) => join(dir, "settings.json");

const isPct = (v) => typeof v === "number" && v > 0 && v < 100;
const isInt = (lo, hi) => (v) => Number.isInteger(v) && v >= lo && v <= hi;
const isBool = (v) => typeof v === "boolean";
const isCommand = (v) => v === null || (Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && s !== "") && isAbsolute(v[0]));
const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");

// Each leaf key: its check and what a good value looks like, for the problem line.
const LEAVES = {
	preview: [isBool, "true or false"],
	lowMarkPct: [isPct, "a percent between 0 and 100"],
	criticalMarkPct: [isPct, "a percent between 0 and 100, under lowMarkPct"],
	"triggers.lowDisk.on": [isBool, "true or false"],
	"triggers.schedule.on": [isBool, "true or false"],
	"triggers.schedule.everySec": [isInt(60, 604800), "whole seconds from 60 to 604800"],
	"triggers.sessionStart.on": [isBool, "true or false"],
	"triggers.sessionEnd.on": [isBool, "true or false"],
	tickSec: [isInt(60, 86400), "whole seconds from 60 to 86400"],
	onCritical: [isCommand, "null or a list of strings that starts with a full path"],
	onCriticalTimeoutSec: [isInt(1, 3600), "whole seconds from 1 to 3600"],
	repoRoots: [(v) => v === null || (isStringArray(v) && v.every((p) => isAbsolute(p))), "null or a list of full paths"],
	worktreesAnywhere: [isBool, "true or false"],
	idleDays: [isInt(1, 3650), "whole days from 1 to 3650"],
	devCaches: [isBool, "true or false"],
	// Each path is checked by name when a run reads it, so one bad entry is refused alone.
	testDirs: [isStringArray, "a list of paths"],
	moduleCacheDirs: [isStringArray, "a list of paths"],
	// An empty prefix would match everything, and one with a slash could leave the folder.
	tempPrefixes: [(v) => isStringArray(v) && v.every((p) => p !== "" && !p.includes("/")), "a list of name starts, none empty and none with a slash"],
	tempUnlisted: [isBool, "true or false"],
	tempBatchSize: [isInt(1, 100000), "a whole number from 1 to 100000"],
	tempBatchPauseSec: [isInt(1, 3600), "whole seconds from 1 to 3600"],
	tempMaxBatches: [isInt(1, 1000), "a whole number from 1 to 1000"],
	tempStopFseventsdMb: [isInt(1, 100000), "whole MB from 1 to 100000"],
	autoUpdate: [isBool, "true or false"],
	metrics: [isBool, "true or false"],
	notify: [isBool, "true or false"],
	ownerCommands: [(v) => Array.isArray(v) && v.every((c) => c !== null && isCommand(c)), "a list of commands, each a list of strings that starts with a full path"],
};

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Keys an older version wrote: ignored, so they never turn preview on.
const RETIRED = new Set(["spotlightCheck", "tempMinAgeHours", "tempUnlistedAgeHours"]);

/** Copy each known key of `from` into `into`, refusing unknown keys and bad values by name. */
function merge(from, into, prefix, problems) {
	for (const [key, value] of Object.entries(from)) {
		const name = prefix ? `${prefix}.${key}` : key;
		if (RETIRED.has(name)) continue;
		if (Object.hasOwn(LEAVES, name)) {
			const [ok, want] = LEAVES[name];
			if (ok(value)) into[key] = Array.isArray(value) ? [...value] : value;
			else problems.push(`${name}: bad value ${JSON.stringify(value)}, needs ${want}`);
		} else if (Object.hasOwn(into, key) && isObject(into[key])) {
			if (isObject(value)) merge(value, into[key], name, problems);
			else problems.push(`${name}: bad value ${JSON.stringify(value)}, needs an object`);
		} else problems.push(`${name}: unknown key`);
	}
}

/** `{ settings, problems }` for the settings file at `path`; a missing file is every default. */
export function readSettings(path = settingsPath()) {
	const problems = [];
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (e) {
		if (e.code !== "ENOENT") problems.push(`settings file unreadable: ${e.code}`);
	}
	let parsed;
	if (text !== undefined) {
		try {
			parsed = JSON.parse(text);
		} catch {
			problems.push("settings file is not valid JSON");
		}
		if (parsed !== undefined && !isObject(parsed)) problems.push("settings file must hold one JSON object");
	}
	return settingsFrom(isObject(parsed) ? parsed : {}, problems);
}

/** `{ settings, problems }` for the object `raw`, after the file's own `problems`. */
function settingsFrom(raw, problems = []) {
	const settings = structuredClone(DEFAULTS);
	merge(raw, settings, "", problems);
	if (settings.criticalMarkPct >= settings.lowMarkPct) {
		problems.push(`criticalMarkPct: ${settings.criticalMarkPct} must be under lowMarkPct ${settings.lowMarkPct}`);
		settings.criticalMarkPct = DEFAULTS.criticalMarkPct < settings.lowMarkPct ? DEFAULTS.criticalMarkPct : settings.lowMarkPct / 2;
	}
	if (problems.length) settings.preview = true;
	return { settings, problems };
}

/** The settings object as the person wrote it, `{}` when there is none; throws when it is not one JSON object. */
export function rawSettings(path) {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (e) {
		if (e.code === "ENOENT") return {};
		throw new Error(`${path} cannot be read (${e.code}); left alone`);
	}
	let raw = null;
	try {
		raw = JSON.parse(text);
	} catch {
		// said below
	}
	if (!isObject(raw)) throw new Error(`${path} is not one JSON object; left alone`);
	return raw;
}

/** The kind of a setting `config` may set by name: "boolean", "number", or undefined for a list, a command or no such key. */
const kindOf = (name) => (Object.hasOwn(LEAVES, name) ? ["boolean", "number"].find((t) => typeof name.split(".").reduce((o, k) => o[k], DEFAULTS) === t) : undefined);

/** The value the engine uses for the setting `name`; throws when `config` cannot set it. */
export function getSetting(dir, name) {
	if (!kindOf(name)) throw new Error(`${name}: not a setting config can change`);
	return name.split(".").reduce((o, k) => o[k], readSettings(settingsPath(dir)).settings);
}

/**
 * Save `text` (on, off, true, false or a number) as the setting `name` in
 * settings.json, every other key kept, in one rename. Throws, and leaves the
 * file alone, for a bad value, a value that crosses the marks, or a file that
 * cannot be read or written. The person's command: preview is set only by it.
 */
export function setSetting(dir, name, text) {
	const kind = kindOf(name);
	if (!kind) throw new Error(`${name}: not a setting config can change`);
	const value = kind === "boolean" ? { on: true, true: true, off: false, false: false }[text] : /^\d+(\.\d+)?$/.test(text) ? Number(text) : undefined;
	if (value === undefined) throw new Error(`${name}: bad value ${JSON.stringify(text)}, needs ${kind === "boolean" ? "on or off" : "a number"}`);
	writeSetting(dir, name, value);
	return value;
}

/** Save `value` as the setting `name`, every other key kept; throws when it adds a problem or the file cannot be read or written. */
export function writeSetting(dir, name, value) {
	const path = settingsPath(dir);
	const raw = rawSettings(path);
	const next = structuredClone(raw);
	const keys = name.split(".");
	let at = next;
	for (const k of keys.slice(0, -1)) at = isObject(at[k]) ? at[k] : (at[k] = {});
	at[keys.at(-1)] = value;
	const had = new Set(settingsFrom(raw).problems);
	const added = settingsFrom(next).problems.filter((p) => !had.has(p));
	if (added.length) throw new Error(`${added.join("; ")}; left alone`);
	mkdirSync(dir, { recursive: true });
	// A linked settings file stays a link, and the file keeps its mode.
	const real = existsSync(path) ? realpathSync(path) : path;
	const mode = existsSync(real) ? statSync(real).mode & 0o777 : 0o644;
	const tmp = `${real}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode });
	renameSync(tmp, real);
}
