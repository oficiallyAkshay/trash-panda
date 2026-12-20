#!/usr/bin/env node
/**
 * scripts/claude-leftovers-cleanup.mjs — the command line for the cleanup of
 * what Claude sessions leave on disk. The rules live in
 * src/claude-leftovers.mjs and the start logic in src/triggers.mjs; this file
 * only reads the command.
 *
 *   node scripts/claude-leftovers-cleanup.mjs                  report only
 *   node scripts/claude-leftovers-cleanup.mjs run              start one cleanup now, by hand
 *   node scripts/claude-leftovers-cleanup.mjs run --only <class>  one class of CLASSES (src/claude-leftovers.mjs)
 *   node scripts/claude-leftovers-cleanup.mjs run --by <tool>  name who asked (saved in the history)
 *   node scripts/claude-leftovers-cleanup.mjs run --limit <n>  remove at most n test folders in this run
 *   node scripts/claude-leftovers-cleanup.mjs tick             look once; start a cleanup if a trigger says so
 *   node scripts/claude-leftovers-cleanup.mjs session-start    the SessionStart hook
 *   node scripts/claude-leftovers-cleanup.mjs session-end      the SessionEnd hook (returns at once)
 *   node scripts/claude-leftovers-cleanup.mjs setup            install the scheduled tick and the hook
 *   node scripts/claude-leftovers-cleanup.mjs remove           take both out again
 *   node scripts/claude-leftovers-cleanup.mjs config metrics [on|off]  anonymous metrics (src/metrics.mjs)
 *   node scripts/claude-leftovers-cleanup.mjs config <key> [value]     show or set one setting (src/settings.mjs)
 *   node scripts/claude-leftovers-cleanup.mjs app on|off       add or remove only the Mac app's login item (src/setup.mjs)
 *   node scripts/claude-leftovers-cleanup.mjs watch            the live screen (src/tui/watch.mjs); reads only
 *   node scripts/claude-leftovers-cleanup.mjs watch --demo <idle|running|critical|in-charge|preview|empty>
 *   node scripts/claude-leftovers-cleanup.mjs stats [--since 7d] [--json] | stats --removed [--json]  what the records add up to (src/records.mjs)
 *   node scripts/claude-leftovers-cleanup.mjs diagnose [--json]  errors, checks with no answer, the job and the hook
 *   node scripts/claude-leftovers-cleanup.mjs update         install the newest version (src/update.mjs)
 *   node scripts/claude-leftovers-cleanup.mjs --version        print this version
 *
 * After a command a person runs in a terminal, a notice names a newer version
 * when there is one. `update` exits 0 when done or already the newest, 1 when
 * it failed, and 3 when a cleanup or another update runs. `_check` is the
 * internal command an update runs on the new copy before it swaps, and
 * `_latest` the notice's daily version check in its own process.
 *
 * Preview is on by default: every start, --apply included, only reports what
 * it would remove until ~/.trash-panda/settings.json holds `"preview": false`
 * (src/settings.mjs). Only the person sets it.
 *
 * `run` exits 0 when a cleanup started, 3 when one is already running, 4 when
 * an automatic trigger waits for the tool in charge, 1 when it could not start,
 * and 2 for a bad --limit. `--apply` and `--session-start` are the old spellings
 * of `run` and `session-start`. `tick` and `session-start` always exit 0: a
 * cleanup never delays or fails a session. The internal `_metrics` command
 * sends one opt-in event in its own process. The internal `_cleanup` command is
 * the child that `run` starts in its own process session, so it outlives
 * whoever started it.
 */

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { CLASSES } from "../src/claude-leftovers.mjs";
import { askMetrics, maybeSendDaily, metricsStatus, send, setMetrics, shouldAsk } from "../src/metrics.mjs";
import { buildDiagnosis, buildStats, diagnosisLines, parseSince, readHookInput, recordError, sessionName, statsLines } from "../src/records.mjs";
import { addOverhead, endCost, readRemovals, removedLines, startCost } from "../src/run-log.mjs";
import { getSetting, readSettings, setSetting, settingsPath, trashPandaDir } from "../src/settings.mjs";
import { SESSION_ENV, defaultScriptPath, endingSessionPid, reportOnly, runOnce, sessionEnd, sessionEndWait, sessionStart, startRun, tick } from "../src/triggers.mjs";
import { checkUpdate, maybeAutoUpdate, readPackage, showNotice, update } from "../src/update.mjs";
import { platform, refusal } from "../src/platform/index.mjs";

export { acquireRunLock, isDue, nextState, readState, releaseRunLock, runOnce, sessionEnd, sessionEndWait, sessionStart } from "../src/triggers.mjs";

const USAGE = `Usage: claude-leftovers-cleanup.mjs [run [--only ${Object.keys(CLASSES).join("|")}] [--by tool] [--limit n] | tick | session-start | session-end | setup | remove | config metrics [on|off] | config <key> [value] | app on|off | watch [--demo state] | stats [--since 7d] [--json] | stats --removed [--json] | diagnose [--json] | update | --version]`;
const STOPPED = { 1: "Could not start a cleanup.", 3: "A cleanup is already running.", 4: "Another tool is in charge; not starting." };
const ALWAYS_ON = new Set(["tick", "session-start", "session-end", "session-end-wait"]);
const OLD_SPELLINGS = { "--apply": "run", "--session-start": "session-start" };
const BAD_LIMIT = "bad limit";

/** The background job's test seams in `d` (the platform names them), passed on as they are. */
const jobDeps = (d) => Object.fromEntries((platform.JOB_SEAMS ?? []).map((k) => [k, d[k]]));

/**
 * `{ by, only, limit }` from `--by <x>`, `--only <x>` and `--limit <n>` pairs;
 * null when anything else is there, BAD_LIMIT when the limit is not a positive whole number.
 */
function parseOptions(args) {
	const out = { by: null, only: null, limit: null };
	for (let i = 0; i < args.length; i += 2) {
		const key = { "--by": "by", "--only": "only", "--limit": "limit" }[args[i]];
		if (key === "limit") {
			if (!/^[1-9]\d*$/.test(args[i + 1] ?? "")) return BAD_LIMIT;
			out.limit = Number(args[i + 1]);
			continue;
		}
		if (!key || args[i + 1] === undefined) return null;
		out[key] = args[i + 1];
	}
	return out;
}

/** The cleanup child must say nothing after its first line: its starter may be gone. */
function goQuiet() {
	process.on("SIGHUP", () => {});
	process.stdout.on("error", () => {});
}

/** Save the metrics choice and say it; returns the exit code. */
function saveMetrics(on, d) {
	try {
		setMetrics(d.dir, on);
	} catch (e) {
		d.err(e.message);
		return 1;
	}
	d.log(metricsStatus(d.dir));
	return 0;
}

/**
 * Run the command in `argv`, then the update notice; returns the exit code. `deps` replaces any piece, for tests.
 * On a system the platform module does not support, every command only prints the refusal and exits 78.
 */
export async function main(argv, deps = {}) {
	const refused = refusal(deps.platform ?? platform);
	if (refused) {
		(deps.err ?? ((l) => process.stderr.write(`${l}\n`)))(refused.line);
		return refused.code;
	}
	const d = { log: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`), out: (l) => process.stdout.write(`${l}\n`), stdin: process.stdin, stdout: process.stdout, scriptPath: defaultScriptPath, dir: trashPandaDir(), startRun, tick, sessionStart, sessionEnd, sessionEndWait, endingSessionPid, runOnce, reportOnly, update, checkUpdate, autoUpdate: maybeAutoUpdate, notice: showNotice, readHookInput, askMetrics, dailyMetrics: maybeSendDaily, sendMetrics: send, ...deps };
	// The always-on part (the scheduled tick, the hooks, the waiter) records what it costs each day.
	const part = ALWAYS_ON.has(OLD_SPELLINGS[argv[0]] ?? argv[0]) ? (OLD_SPELLINGS[argv[0]] ?? argv[0]) : null;
	const cost = part && startCost();
	const code = await runCommand(argv, d);
	if (part) addOverhead(d.dir, part, endCost(cost));
	await d.notice({ argv, dir: d.dir });
	return code;
}

async function runCommand(argv, d) {
	if (argv.length === 1 && argv[0] === "--version") {
		d.log(readPackage().version);
		return 0;
	}
	let [command, ...rest] = argv;
	// Options with no command first (`--limit 3`) are the report's options.
	if (command?.startsWith("--") && !OLD_SPELLINGS[command]) {
		rest = argv;
		command = undefined;
	}
	command = OLD_SPELLINGS[command] ?? command;
	const usage = () => {
		d.err(USAGE);
		return 1;
	};
	const options = () => {
		const opts = parseOptions(rest);
		if (opts === BAD_LIMIT) d.err("--limit needs a positive whole number");
		return opts;
	};
	if (command === undefined || command === "run" || command === "_cleanup") {
		const opts = options();
		if (opts === BAD_LIMIT) return 2;
		if (!opts) return usage();
		if (command === undefined) {
			await d.reportOnly({ log: d.log, only: opts.only, limit: opts.limit });
			return 0;
		}
		if (command === "run") {
			const code = await d.startRun({ by: opts.by ?? "hand", only: opts.only, limit: opts.limit, scriptPath: d.scriptPath });
			if (code !== 0) d.err(STOPPED[code]);
			if (code === 1) recordError(d.dir, `run by ${opts.by ?? "hand"}`, STOPPED[1]);
			return code;
		}
		goQuiet();
		// Read once and dropped, so no script the cleanup starts sees the session's name.
		const session = process.env[SESSION_ENV] ?? null;
		delete process.env[SESSION_ENV];
		try {
			await d.runOnce({ by: opts.by ?? "hand", only: opts.only, limit: opts.limit, session, report: d.out });
			return 0;
		} catch (e) {
			recordError(d.dir, `cleanup by ${opts.by ?? "hand"}`, e);
			return 1;
		}
	}
	if (command === "session-start") {
		d.sessionStart({ log: d.log, session: sessionName(await d.readHookInput()), scriptPath: d.scriptPath });
		return 0;
	}
	if (command === "session-end") {
		d.sessionEnd({ pid: d.endingSessionPid({ input: await d.readHookInput() }), scriptPath: d.scriptPath });
		return 0;
	}
	if (command === "session-end-wait") {
		await d.sessionEndWait({ pid: Number.parseInt(rest[0], 10) || 0, scriptPath: d.scriptPath });
		return 0;
	}
	if (command === "stats" || command === "diagnose") {
		const json = rest.at(-1) === "--json";
		const args = json ? rest.slice(0, -1) : rest;
		let report;
		if (command === "stats" && args.length === 1 && args[0] === "--removed") {
			const removals = readRemovals(d.dir, Date.now());
			for (const line of json ? [JSON.stringify({ format: 1, removals }, null, 2)] : removedLines(removals)) d.log(line);
			return 0;
		}
		if (command === "diagnose") {
			if (args.length) return usage();
			report = buildDiagnosis({ ...jobDeps(d), dir: d.dir, home: d.home ?? homedir(), now: Date.now() });
		} else {
			const sinceMs = parseSince(args.length === 0 ? "7d" : args.length === 2 && args[0] === "--since" ? args[1] : "");
			if (sinceMs === null) return usage();
			report = buildStats(d.dir, { sinceMs, now: Date.now() });
		}
		for (const line of json ? [JSON.stringify(report, null, 2)] : command === "stats" ? statsLines(report) : diagnosisLines(report)) d.log(line);
		return 0;
	}
	if (command === "tick" && rest.length === 0) {
		try {
			d.dailyMetrics({ dir: d.dir });
			const ticked = await d.tick({ startOptions: { scriptPath: d.scriptPath } });
			// An automatic update never starts beside a cleanup.
			if (!ticked.by) d.autoUpdate({ dir: d.dir, scriptPath: d.scriptPath });
			if (ticked.code === 1) recordError(d.dir, `tick by ${ticked.by}`, STOPPED[1]);
		} catch (e) {
			// a tick never fails the scheduled job
			recordError(d.dir, "tick", e);
		}
		return 0;
	}
	if (command === "watch") {
		// Loaded here so the other commands never load the screen's packages.
		const { watch } = await import("../src/tui/watch.mjs");
		return watch(rest, { dir: d.dir, stdout: d.stdout, err: d.err });
	}
	if ((command === "setup" || command === "remove") && rest.length === 0) {
		if (command === "setup") {
			const { isTemporary } = await import("../src/setup.mjs");
			if (isTemporary(d.scriptPath)) {
				d.err(`Setup refused: ${d.scriptPath} is in a temporary folder, and the job would stop when it is cleaned. Install the package and run setup from the installed copy.`);
				return 1;
			}
		}
		const setup = d[command] ?? (await import("../src/setup.mjs"))[command];
		const result = await setup({ home: homedir(), dir: d.dir, scriptPath: d.scriptPath, tickSec: readSettings(settingsPath(d.dir)).settings.tickSec });
		for (const problem of result.problems) d.err(problem);
		for (const note of result.notes ?? []) d.log(note);
		// Asked once, only in a terminal; an update's setup and a headless one stay off.
		if (command === "setup" && result.ok && d.stdin.isTTY && d.stdout.isTTY && shouldAsk(d.dir)) {
			const answer = await d.askMetrics();
			if (answer !== null) saveMetrics(answer, d);
		}
		return result.ok ? 0 : 1;
	}
	if (command === "config" && rest[0] === "metrics" && rest.length <= 2) {
		if (rest.length === 1) {
			d.log(metricsStatus(d.dir));
			return 0;
		}
		if (rest[1] === "on" || rest[1] === "off") return saveMetrics(rest[1] === "on", d);
	}
	if (command === "app" && rest.length === 1 && (rest[0] === "on" || rest[0] === "off")) {
		const { appLogin } = await import("../src/setup.mjs");
		const result = await appLogin({ ...jobDeps(d), on: rest[0] === "on", home: d.home ?? homedir(), appDirs: d.appDirs });
		for (const problem of result.problems) d.err(problem);
		if (result.ok) d.log(rest[0] === "on" ? "The app opens at login." : "The app no longer opens at login. The engine keeps running.");
		return result.ok ? 0 : 1;
	}
	if (command === "config" && rest[0] !== "metrics" && (rest.length === 1 || rest.length === 2)) {
		const [name, text] = rest;
		try {
			d.log(`${name} ${JSON.stringify(text === undefined ? getSetting(d.dir, name) : setSetting(d.dir, name, text))}`);
			if (name !== "tickSec" || text === undefined) return 0;
			// The job holds its own copy of the interval.
			const { resetup } = await import("../src/setup.mjs");
			const result = await resetup({ ...jobDeps(d), home: d.home ?? homedir(), dir: d.dir });
			for (const problem of result.problems) d.err(problem);
			return result.ok ? 0 : 1;
		} catch (e) {
			d.err(e.message);
			return 1;
		}
	}
	if (command === "_metrics") {
		await d.sendMetrics({ dir: d.dir, name: rest[0], props: JSON.parse(rest[1] ?? "{}") });
		return 0;
	}
	if (command === "update" && (rest.length === 0 || (rest.length === 1 && rest[0] === "--auto"))) {
		return d.update({ dir: d.dir, auto: rest[0] === "--auto", log: d.log, err: d.err });
	}
	if (command === "_latest" && rest.length === 0) {
		await d.checkUpdate({ dir: d.dir });
		return 0;
	}
	if (command === "_check" && rest.length === 0) {
		d.log(JSON.stringify({ version: readPackage().version, problems: readSettings(settingsPath(d.dir)).problems, setup: true }));
		return 0;
	}
	return usage();
}

// realpath: npm install -g runs this file through a link in its bin folder,
// so argv[1] is the link's path, not this file's.
function isMain() {
	try {
		return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMain()) {
	// A hook starts this in the session's folder, which can be removed while a run works, and every
	// child the run starts would then fail to start: work from the home folder instead.
	process.chdir(homedir());
	// exitCode, not exit(): a long report written to a pipe is never cut short.
	process.exitCode = await main(process.argv.slice(2));
}
