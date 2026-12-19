/**
 * src/owners/transcripts.mjs — Claude names a session's scratch folder after the
 * working directory and the session id, or, in the short form `s/<number>`,
 * after a number only its transcript records. This finds that number in the
 * head of the transcript, and remembers it.
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

const HEAD_BYTES = 512 * 1024;
const SHORT_RE = /"scratchpadDirectory":"[^"]*?[/\\]s[/\\]+(\d+)[/\\]+scratchpad"/;

/** The folder name Claude derives from a working directory. */
export const claudeScratchName = (p) => String(p).replace(/[^a-zA-Z0-9]/g, "-");

/** The short scratch number of session `id` started in `cwd`, or "" when its transcript names none. */
export function shortScratchOf({ historyDir, cache }, id, cwd) {
	const hit = cache.data.short[id];
	// A transcript still shorter than the head may name it later.
	if (hit && (hit.n || hit.full)) return hit.n;
	let fd;
	try {
		fd = openSync(join(historyDir, claudeScratchName(cwd), `${id}.jsonl`), "r");
		const buf = Buffer.alloc(Math.min(fstatSync(fd).size, HEAD_BYTES));
		const read = readSync(fd, buf, 0, buf.length, 0);
		const n = SHORT_RE.exec(buf.toString("utf8", 0, read))?.[1] ?? "";
		cache.data.short[id] = { n, full: read === HEAD_BYTES };
		return n;
	} catch {
		return "";
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
