/**
 * src/tui/format.mjs — what the watch screen shows, as plain data.
 *
 * `buildFrame` turns a view (what src/tui/watch.mjs read from live.json,
 * history.jsonl, the settings file and in-charge.json) into rows of pieces,
 * each piece a text, a colour and a weight. It reads no file, clock or
 * terminal. Four colours only: red for a problem, yellow for work, green for
 * good and grey for the rest.
 */

import { formatGb, formatTotalGb, GB } from "../claude-leftovers.mjs";
import { DEFAULTS } from "../settings.mjs";

export const COLOUR = Object.freeze({ problem: "red", work: "yellow", good: "green", rest: "gray" });
export const BAR_WIDTH = 24;
const TICK = "┃";
const NARROW = 40;
const LABEL = 9;
const TRIGGERS = [
	["lowDisk", "low disk"],
	["schedule", "schedule"],
	["sessionStart", "session start"],
	["sessionEnd", "session end"],
];
// Who started a run, in words; "hand" and a tool's own name read as they are.
const BY = Object.fromEntries(TRIGGERS);

const piece = (text, colour = null, bold = false) => ({ text, colour, bold });
const clock = (iso) => new Date(iso).toTimeString().slice(0, 5);

/** The disk bar: free space filled, a tick at each mark. Two marks that round to one cell stay two ticks. */
export function bar(freePct, { lowPct, criticalPct }, width = BAR_WIDTH) {
	const cell = (pct) => Math.min(width - 1, Math.round((pct / 100) * width));
	const critical = cell(criticalPct);
	const low = Math.min(width - 1, Math.max(cell(lowPct), critical + 1));
	const filled = freePct === null ? 0 : Math.round((freePct / 100) * width);
	let out = "";
	for (let i = 0; i < width; i++) out += i === low || i === critical ? TICK : i < filled ? "█" : "░";
	return out;
}

/** The status word and its colour, which the status box border takes too. */
function status({ live, old, inCharge }, running, critical) {
	if (!live) return { text: "no data", tone: COLOUR.rest };
	if (old) return { text: `old data, last written ${clock(live.at)}`, tone: COLOUR.problem };
	if (running) return { text: "cleaning", tone: COLOUR.work };
	if (critical) return { text: "space critical", tone: COLOUR.problem };
	if (inCharge) return { text: "waiting for the tool in charge", tone: COLOUR.rest };
	return { text: "idle", tone: COLOUR.good };
}

/** One finished run: a row with its time, one coloured icon and short text, then an indented grey detail row. */
function historyRows(run) {
	const [icon, colour] = run.critical ? ["✗", COLOUR.problem] : run.preview ? ["○", COLOUR.work] : ["✓", COLOUR.good];
	const what = run.preview ? `preview, would remove ${run.removed ?? 0}` : `freed ${formatGb(run.freedBytes ?? 0)}, removed ${run.removed ?? 0}`;
	const detail = [`by ${BY[run.by] ?? run.by}`, run.only && `only ${run.only}`, run.critical && "space still critical"].filter(Boolean).join(", ");
	return [
		[piece(clock(run.finishedAt), COLOUR.rest), piece(" "), piece(icon, colour, true), piece(` ${what}`)],
		[piece(`      ↳ ${detail}`, COLOUR.rest)],
	];
}

/**
 * The frame for `view` in a terminal of `width` by `height`, with the history
 * scrolled down by `scroll` runs (newest first). A short terminal drops every
 * row but the status, the bar and the marks; the warning always stays.
 * `keys` adds the key hint line of a live terminal.
 */
export function buildFrame(view, { width = 80, height = 24, scroll = 0, keys = false } = {}) {
	const { live, old, settings, inCharge, history } = view;
	const marks = { lowPct: settings.lowMarkPct, criticalPct: settings.criticalMarkPct };
	const freePct = live ? live.disk.freePct : null;
	const running = Boolean(live && !old && live.state === "running" && live.run);
	const critical = freePct !== null && freePct < marks.criticalPct;
	const narrow = width < NARROW;
	// Labels line up in a column, except in a narrow terminal, where each takes only its own width.
	const label = (text) => piece(narrow ? `${text} ` : text.padEnd(LABEL), COLOUR.rest);
	const st = status(view, running, critical);
	const diskTone = freePct === null ? COLOUR.rest : critical ? COLOUR.problem : freePct < marks.lowPct ? COLOUR.work : COLOUR.good;
	const last = history.at(-1);
	const total = history.reduce((sum, run) => sum + (run.freedBytes ?? 0), 0);

	const title = [piece("trash-panda", null, true), piece(" · ", COLOUR.rest), piece(st.text, st.tone, true)];
	if (settings.preview) title.push(piece(narrow ? " PREVIEW" : "  PREVIEW: nothing is deleted", COLOUR.work, true));
	const disk = [label("disk"), piece(bar(freePct, marks, narrow ? 10 : BAR_WIDTH), diskTone), piece(" ")];
	if (freePct === null) disk.push(piece("no data", COLOUR.rest));
	else disk.push(piece(narrow ? `${freePct}%` : `${freePct}% free`, diskTone, true));
	if (freePct !== null && !narrow) disk.push(piece(`  ${formatGb(live.disk.freeBytes)} of ${formatTotalGb(live.disk.totalBytes)}`, COLOUR.rest));
	const rows = [
		{ keep: true, row: title },
		{ keep: true, row: disk },
		{ keep: true, row: [label("marks"), piece(`low ${marks.lowPct}%`, COLOUR.work), piece(narrow ? " " : "  "), piece(`critical ${marks.criticalPct}%`, COLOUR.problem)] },
	];
	if (running) rows.push({ row: [label("now"), piece(`cleaning ${live.run.item ?? "..."}`, COLOUR.work), piece(`, ${formatGb(live.run.freedBytes ?? 0)} freed this run`, COLOUR.rest)] });
	rows.push(
		{ row: last ? [label("freed"), piece(formatGb(last.freedBytes ?? 0)), piece(" last run, ", COLOUR.rest), piece(formatGb(total)), piece(" in total", COLOUR.rest)] : [label("freed"), piece("no runs yet")] },
		{ row: [label("next run"), piece(!live ? "no data" : settings.triggers.schedule.on && live.nextRunAt ? clock(live.nextRunAt) : "schedule off")] },
		{ row: [label("starts"), inCharge ? piece(`${inCharge}, the tool in charge`, COLOUR.work) : piece("its own triggers")] },
		{
			row: [
				label("triggers"),
				...TRIGGERS.flatMap(([key, name], i) => {
					const on = settings.triggers[key].on;
					return [piece(`${i ? "  " : ""}${name} `), piece(on ? "on" : "off", on ? COLOUR.good : COLOUR.rest, true)];
				}),
			],
		},
	);

	const stillCritical = Boolean(live?.last?.critical) && critical;
	const warning = stillCritical ? [piece(narrow ? `Space still critical: ${freePct}%` : `Space is still critical after the last cleanup: ${formatGb(live.disk.freeBytes)} free (${freePct}%), under the ${marks.criticalPct}% mark.`, COLOUR.problem, true)] : null;
	const hint = keys ? [piece("↑ ↓ scroll the history   q quit", COLOUR.rest)] : null;

	// Rows outside the box: its two border lines, the warning and the hint.
	const fixed = 2 + (warning ? 1 : 0) + (hint ? 1 : 0);
	const box = rows.length + fixed <= height ? rows : rows.filter((r) => r.keep);
	const newestFirst = history.slice().reverse();
	const fits = Math.max(0, Math.floor((height - fixed - box.length - 1) / 2));
	const maxScroll = Math.max(0, newestFirst.length - fits);
	const top = Math.min(Math.max(0, scroll), maxScroll);
	const shown = newestFirst.slice(top, top + fits);
	const head = [label("history"), piece(shown.length ? ` ${top + 1}-${top + shown.length} of ${newestFirst.length}` : " none yet", COLOUR.rest)];
	return {
		tone: st.tone,
		box: box.map((r) => r.row),
		warning,
		history: fits ? [head, ...shown.flatMap(historyRows)] : [],
		hint,
		scroll: top,
		maxScroll,
	};
}

// ── demo data: made-up, for `trash-panda watch --demo <state>` ───────────────

const MIN = 60_000;
const iso = (t) => new Date(t).toISOString();

function demoHistory(now, over = {}) {
	return [5, 4, 3, 2, 1].map((h, i) => ({ by: ["schedule", "sessionStart", "hand", "lowDisk", "schedule"][i], only: i === 2 ? "chrome" : null, startedAt: iso(now - h * 60 * MIN - 2 * MIN), finishedAt: iso(now - h * 60 * MIN), preview: false, removed: 3 + i * 4, freedBytes: (0.6 + i * 1.3) * GB, critical: false, ...over }));
}

function demo(now, { live = {}, settings = {}, history = demoHistory(now), inCharge = null } = {}) {
	const s = { ...structuredClone(DEFAULTS), preview: false, ...settings };
	return {
		live: {
			format: 1,
			at: iso(now),
			state: "idle",
			disk: { freeBytes: 182 * GB, totalBytes: 494 * GB, freePct: 36.8 },
			run: null,
			last: history.at(-1) ?? null,
			nextRunAt: iso(now + 41 * MIN),
			inCharge,
			...live,
		},
		old: false,
		settings: s,
		inCharge,
		history,
	};
}

/** The demo states, each a function of the time now that gives a view. */
export const DEMOS = Object.freeze({
	idle: (now) => demo(now),
	running: (now) => demo(now, { live: { state: "running", disk: { freeBytes: 104 * GB, totalBytes: 494 * GB, freePct: 21.1 }, run: { by: "schedule", only: null, startedAt: iso(now - MIN), item: "~/.claude/worktrees/fix-login-form", freedBytes: 2.4 * GB } } }),
	critical: (now) => {
		const history = [...demoHistory(now).slice(0, 4), { by: "lowDisk", only: null, startedAt: iso(now - 7 * MIN), finishedAt: iso(now - 4 * MIN), preview: false, removed: 2, freedBytes: 0.3 * GB, critical: true }];
		return demo(now, { history, live: { disk: { freeBytes: 30 * GB, totalBytes: 494 * GB, freePct: 6.1 } } });
	},
	"in-charge": (now) => demo(now, { inCharge: "disk-agent" }),
	preview: (now) => demo(now, { settings: { preview: true }, history: demoHistory(now, { preview: true, freedBytes: 0 }) }),
	empty: () => ({ live: null, old: false, settings: structuredClone(DEFAULTS), inCharge: null, history: [] }),
});

export const demoView = (name, now) => DEMOS[name](now);
