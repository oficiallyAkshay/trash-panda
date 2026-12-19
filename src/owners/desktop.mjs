/**
 * src/owners/desktop.mjs — the reader for the Claude desktop app: its session
 * records and its worktree registry.
 *
 *   no        an unarchived record names the item (a session with no process is
 *             paused, not over), or only the app's registry names it
 *   yes       every record that names it is archived or deleted
 *   not mine  nothing names it
 *
 * The records hold whole conversations (hundreds of MB together), so each is
 * cut to its paths, ids and archived flag as it is read, kept in the cache and
 * read again only when its time or size changes. A record that is gone while
 * its folder is still there was deleted, and is remembered as archived. A
 * record or registry that cannot be read throws, which keeps every item.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathKeys } from "../probes.mjs";
import { shortScratchOf } from "./transcripts.mjs";

/** The app's worktree registry entries, or `{ ok:false }` with why the rule is off. */
export function readWorktreeRegistry(path) {
	// The platform names no registry when the app's data folder is not there.
	if (path === null) return { ok: false, reason: "app not installed" };
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (e) {
		return { ok: false, reason: "no readable app worktree registry", missing: e.code === "ENOENT" };
	}
	if (parsed?.schemaVersion !== 2 || !parsed.worktrees || typeof parsed.worktrees !== "object") {
		return { ok: false, reason: "unknown app worktree registry schema" };
	}
	return { ok: true, entries: Object.values(parsed.worktrees).filter((e) => e && typeof e === "object") };
}

/** The path keys of every copy the registry names, or null when it cannot be read. */
export function registryListed(path) {
	const reg = readWorktreeRegistry(path);
	return reg.ok ? new Set(reg.entries.flatMap((e) => (typeof e.path === "string" ? pathKeys(e.path) : []))) : null;
}

// A fresh copy of each string, so the parsed file is not held by one.
const text = (v) => (typeof v === "string" && v ? Buffer.from(v).toString() : null);

function cutRecord(file) {
	const r = JSON.parse(readFileSync(file, "utf8"));
	return {
		paths: [r?.cwd, r?.worktreePath, r?.originCwd].map(text).filter(Boolean),
		ids: [r?.sessionId, r?.cliSessionId].map(text).filter(Boolean),
		cli: text(r?.cliSessionId),
		cwd: text(r?.cwd),
		archived: r?.isArchived === true,
	};
}

/** Every record under `dir`, through the cache; a deleted one stays as archived. */
function readRecords(dir, cache) {
	const { records, gone } = cache.data;
	const seen = new Set();
	const walk = (d, depth) => {
		for (const ent of readdirSync(d, { withFileTypes: true })) {
			const p = join(d, ent.name);
			if (ent.isDirectory() && depth > 0) walk(p, depth - 1);
			else if (ent.isFile() && ent.name.endsWith(".json")) {
				const { mtimeMs, size } = statSync(p);
				const key = `${mtimeMs}:${size}`;
				if (records[p]?.key !== key) records[p] = { key, ...cutRecord(p) };
				seen.add(p);
				delete gone[p];
			}
		}
	};
	// No folder: the app holds no session here, and nothing is taken as deleted.
	if (existsSync(dir)) walk(dir, 4);
	for (const [file, rec] of Object.entries(records)) {
		if (seen.has(file) || !file.startsWith(dir)) continue;
		// A whole account folder that went (a sign-out) deletes nothing.
		if (seen.size && existsSync(dirname(file))) gone[file] = { ...rec, archived: true };
		delete records[file];
	}
	return [...[...seen].map((p) => records[p]), ...Object.values(gone)];
}

/** `path` and each folder above it. */
function* withParents(path) {
	for (let p = path; ; p = dirname(p)) {
		yield p;
		if (dirname(p) === p) return;
	}
}

export function desktopOwner({ sessionsDir, registryPath, historyDir, cache }) {
	const all = readRecords(sessionsDir, cache);
	const reg = readWorktreeRegistry(registryPath);
	if (!reg.ok && registryPath !== null && !reg.missing) throw new Error(reg.reason);
	const listed = registryListed(registryPath) ?? new Set();
	// true: an unarchived record names it; false: only archived ones do.
	const byId = new Map();
	const byPath = new Map();
	const note = (map, key, open) => map.set(key, open || map.get(key) === true);
	for (const r of all) {
		for (const id of r.ids) note(byId, id, !r.archived);
		// A session working in a folder inside an item names the item too.
		for (const path of r.paths) for (const key of pathKeys(path)) for (const p of withParents(key)) note(byPath, p, !r.archived);
	}
	let short = null;
	const byShort = (n) => {
		if (!short) {
			short = new Map();
			for (const r of all) {
				const found = r.cli && r.cwd ? shortScratchOf({ historyDir, cache }, r.cli, r.cwd) : "";
				if (found) note(short, found, !r.archived);
			}
		}
		return short.get(n);
	};
	return (item) => {
		const keys = pathKeys(item.path);
		const found = [byId.get(item.id), ...keys.map((k) => byPath.get(k)), item.shortScratch ? byShort(item.shortScratch) : undefined];
		if (found.includes(true)) return ["no", "an unarchived app session names it"];
		if (found.includes(false)) return "yes";
		return keys.some((k) => listed.has(k)) ? ["no", "the app's registry names it"] : "not mine";
	};
}
