/**
 * src/owners/headless.mjs — the reader for Claude's per-process session files,
 * `~/.claude/sessions/<pid>.json`.
 *
 *   no        a running process's session names the item
 *   yes       a headless session (started by a program) whose process is gone,
 *             or one seen before whose file is gone
 *   not mine  anything else: a session a person started can be resumed, and the
 *             desktop app's own records say when its sessions are over
 *
 * A file that cannot be read throws, which keeps every item.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathKeys } from "../probes.mjs";
import { within } from "../platform/index.mjs";
import { shortScratchOf } from "./transcripts.mjs";

const isHeadless = (entrypoint) => typeof entrypoint === "string" && entrypoint.startsWith("sdk");

export function headlessOwner({ headlessDir, historyDir, cache, alive }) {
	const running = [];
	const over = new Map();
	const files = existsSync(headlessDir) ? readdirSync(headlessDir).filter((n) => n.endsWith(".json")) : [];
	const present = new Set();
	for (const name of files) {
		let r;
		try {
			r = JSON.parse(readFileSync(join(headlessDir, name), "utf8"));
		} catch (e) {
			// removed since the listing: its session ended
			if (e.code === "ENOENT") continue;
			throw e;
		}
		if (!Number.isInteger(r?.pid) || typeof r.sessionId !== "string") continue;
		const s = { id: r.sessionId, cwd: typeof r.cwd === "string" ? r.cwd : null };
		present.add(s.id);
		if (isHeadless(r.entrypoint)) cache.data.seen[s.id] = { cwd: s.cwd };
		if (alive(r.pid)) running.push(s);
		else if (isHeadless(r.entrypoint)) over.set(s.id, s);
	}
	for (const [id, { cwd }] of Object.entries(cache.data.seen)) if (!present.has(id)) over.set(id, { id, cwd });

	const index = (list) => {
		const paths = list.flatMap((s) => (s.cwd ? pathKeys(s.cwd) : []));
		const ids = new Set(list.map((s) => s.id));
		let short = null;
		return (item, keys) => {
			if (ids.has(item.id) || paths.some((p) => keys.some((k) => within(p, k)))) return true;
			if (!item.shortScratch) return false;
			short ??= new Set(list.map((s) => (s.cwd ? shortScratchOf({ historyDir, cache }, s.id, s.cwd) : "")));
			return short.has(item.shortScratch);
		};
	};
	const isRunning = index(running);
	const isOver = index([...over.values()]);
	return (item) => {
		const keys = pathKeys(item.path);
		if (isRunning(item, keys)) return ["no", "its session's process is running"];
		return isOver(item, keys) ? "yes" : "not mine";
	};
}
