/**
 * src/tui/watch.mjs — `trash-panda watch`: the live screen.
 *
 * It reads ~/.trash-panda/live.json, settings.json and in-charge.json again
 * every two seconds, history.jsonl only when live.json names a newer finished
 * run, and draws the frame that
 * src/tui/format.mjs builds. It measures nothing, writes nothing and starts no
 * cleanup. A file that is missing, broken or the wrong shape is "no data"; a
 * live.json older than three ticks is shown as old. With no terminal it prints
 * one plain frame and ends.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Box, render, renderToString, Text, useApp, useInput, useWindowSize } from "ink";
import { createElement as h, useEffect, useState } from "react";
import { readRecords } from "../records.mjs";
import { readSettings, settingsPath, trashPandaDir } from "../settings.mjs";
import { inChargeFresh, readInCharge } from "../triggers.mjs";
import { buildFrame, DEMOS, demoView } from "./format.mjs";

const USAGE = `Usage: trash-panda watch [--demo ${Object.keys(DEMOS).join("|")}]`;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const readText = (path) => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
};
const parse = (text) => {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
};

/** live.json when it is the shape this screen knows, else null. */
function readLive(dir) {
	const live = parse(readText(join(dir, "live.json")));
	return isObject(live) && live.format === 1 && Number.isFinite(Date.parse(live.at)) && isObject(live.disk) ? live : null;
}

/**
 * Everything the screen shows, read from `dir` at `now`. Reads only. With the
 * view before it, `prev`, history is read again only when live.json's last run
 * has changed: history changes only when a run finishes.
 */
export function readView(dir, { now, prev = null }) {
	const { settings } = readSettings(settingsPath(dir));
	const live = readLive(dir);
	const sig = readInCharge(dir);
	return {
		live,
		old: live !== null && now - Date.parse(live.at) > 3 * settings.tickSec * 1000,
		settings,
		inCharge: inChargeFresh(sig, { now }) ? sig.tool : null,
		history: prev && prev.live?.last?.finishedAt === live?.last?.finishedAt ? prev.history : readRecords(dir, "history.jsonl", "finishedAt"),
	};
}

const Row = ({ row }) =>
	h(
		Text,
		null,
		row.map((p, i) => h(Text, { key: i, color: p.colour ?? undefined, bold: p.bold }, p.text)),
	);

/** The status box with a round border in the colour of the state, then the warning, the history and the hint. */
function Screen({ frame }) {
	const rows = (list, key) => list.map((row, i) => h(Row, { key: `${key}${i}`, row }));
	return h(
		Box,
		{ flexDirection: "column" },
		h(Box, { borderStyle: "round", borderColor: frame.tone, flexDirection: "column", paddingX: 1 }, rows(frame.box, "b")),
		rows([frame.warning, ...frame.history, frame.hint].filter(Boolean), "r"),
	);
}

/** One frame as plain text, for a terminal-less run and for tests. */
export function frameText(view, { width = 80, height = 24 }) {
	return stripVTControlCharacters(renderToString(h(Screen, { frame: buildFrame(view, { width, height }) }), { columns: width })).trimEnd();
}

/** The live screen: arrow keys scroll the history, q or Escape ends it. */
function WatchApp({ dir, demo, now, refreshMs }) {
	const { exit } = useApp();
	const { columns, rows } = useWindowSize();
	const [view, setView] = useState(() => (demo ? demoView(demo, now()) : readView(dir, { now: now() })));
	const [scroll, setScroll] = useState(0);
	useEffect(() => {
		if (demo) return undefined;
		const timer = setInterval(() => setView((prev) => readView(dir, { now: now(), prev })), refreshMs);
		return () => clearInterval(timer);
	}, []);
	const frame = buildFrame(view, { width: columns, height: rows, scroll, keys: true });
	useInput((input, key) => {
		if (key.downArrow) setScroll(Math.min(frame.scroll + 1, frame.maxScroll));
		else if (key.upArrow) setScroll(Math.max(frame.scroll - 1, 0));
		else if (input === "q" || key.escape) exit();
	});
	return h(Screen, { frame });
}

/** `trash-panda watch [--demo <state>]`; returns the exit code. */
export async function watch(args, { dir = trashPandaDir(), stdout = process.stdout, stdin = process.stdin, err = (l) => process.stderr.write(`${l}\n`), now = Date.now, refreshMs = 2000 } = {}) {
	const demo = args.length === 2 && args[0] === "--demo" ? args[1] : null;
	if (args.length !== (demo === null ? 0 : 2) || (demo !== null && !Object.hasOwn(DEMOS, demo))) {
		err(USAGE);
		return 1;
	}
	if (!stdout.isTTY) {
		const view = demo ? demoView(demo, now()) : readView(dir, { now: now() });
		stdout.write(`${frameText(view, { width: stdout.columns ?? 80, height: stdout.rows ?? 24 })}\n`);
		return 0;
	}
	const app = render(h(WatchApp, { dir, demo, now, refreshMs }), { stdout, stdin, interactive: true, patchConsole: false });
	await app.waitUntilExit();
	return 0;
}
