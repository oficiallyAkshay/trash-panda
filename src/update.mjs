/**
 * src/update.mjs — the update notice, `trash-panda update`, and the opt-in
 * automatic update.
 *
 * The notice comes from update.json, shown last and only in a terminal; it
 * starts at most one background check a day, never waited for. `update` installs the
 * new version beside the old one, checks it (its version, how it reads the
 * settings, one report-only run) before it takes the run lock, then swaps the
 * two folders under the run lock and runs the new version's `setup` with the
 * saved Node. Any failure puts the old folder, job and hook back.
 *
 * A copy inside another package's node_modules never checks or updates: that
 * package does. A copy npm did not install says how to update by hand.
 *
 * `<dir>/update.json` holds the last check and the last update; the update
 * never writes settings.json.
 *
 * Network: `npm view` (the daily check and `update`) and
 * `npm install --global` reach one host, the npm registry registry.npmjs.org
 * (or the registry the person's npm config names).
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { styleText } from "node:util";
import { readSettings, settingsPath, trashPandaDir } from "./settings.mjs";
import { acquireRunLock, lockHolder, releaseRunLock } from "./triggers.mjs";

export const DAY_MS = 24 * 60 * 60 * 1000;
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
// Commands that a person does not run in a terminal, or whose output a script reads.
const QUIET = new Set(["tick", "session-start", "--session-start", "watch", "_cleanup", "_check", "_latest", "_metrics", "update", "--version"]);
const BUSY = new Error("busy");
const RECORD = { checkedAt: null, current: null, latest: null, lastResult: "none", lastAt: null, lastFrom: null, lastTo: null, lastError: null, autoAt: null };

const firstLine = (text) => String(text ?? "").trim().split("\n")[0];
export const readPackage = (root = packageRoot) => JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const scriptOf = (root) => join(root, readPackage(root).bin["trash-panda"]);

/** True when version `a` is newer than `b` (major, minor, patch). */
export function isNewer(a, b) {
	const [x, y] = [a, b].map((v) => v.split(/[-+]/)[0].split(".").map(Number));
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
	return false;
}

/**
 * How this copy was installed: "global" by npm, "nested" inside another
 * package's node_modules, "manual" otherwise. A global prefix's node_modules
 * has no package.json beside it; a package's node_modules has one.
 */
export function installKind(root = packageRoot) {
	let parent = dirname(root);
	if (basename(parent).startsWith("@")) parent = dirname(parent); // a scoped package sits one folder deeper
	if (basename(parent) !== "node_modules") return "manual";
	return existsSync(join(dirname(parent), "package.json")) ? "nested" : "global";
}

/** npm run by the given Node when npm sits beside it, so a job with a bare PATH finds it. */
export function npmCommand(nodePath) {
	const cli = join(dirname(dirname(nodePath)), "lib", "node_modules", "npm", "bin", "npm-cli.js");
	return existsSync(cli) ? [nodePath, cli] : ["npm"];
}

/** Run a program; never throws. `{ code, stdout, stderr }`. */
export function execRun(cmd, args) {
	const env = { ...process.env, NO_UPDATE_NOTIFIER: "1", PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` };
	return new Promise((resolve) => {
		execFile(cmd, args, { env, maxBuffer: 64 * 1024 * 1024 }, (e, stdout, stderr) => {
			resolve({ code: e ? (Number.isInteger(e.code) ? e.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
		});
	});
}

// ── update.json ─────────────────────────────────────────────────────────────

const updateJsonPath = (dir) => join(dir, "update.json");

/** The saved record, every key present; missing or broken is the empty record. */
export function readUpdateJson(dir = trashPandaDir()) {
	const out = { ...RECORD };
	try {
		const saved = JSON.parse(readFileSync(updateJsonPath(dir), "utf8"));
		for (const k of Object.keys(RECORD)) if (Object.hasOwn(saved, k)) out[k] = saved[k];
	} catch {
		// none yet, or not an object: the empty record
	}
	return out;
}

/** Merge `patch` into update.json, written whole in one rename; returns the new record. */
export function writeUpdateJson(dir, patch) {
	const next = { ...readUpdateJson(dir), ...patch };
	mkdirSync(dir, { recursive: true });
	const tmp = `${updateJsonPath(dir)}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
	renameSync(tmp, updateJsonPath(dir));
	return next;
}

// ── the notice ──────────────────────────────────────────────────────────────

/** A notice only in a terminal, for an npm install, after a command a person runs, and not when switched off. */
export function noticeAllowed({ argv, env, isTTY, kind }) {
	return Boolean(isTTY) && kind === "global" && !QUIET.has(argv[0]) && !argv.includes("--json") && !("NO_UPDATE_NOTIFIER" in env) && !("CI" in env);
}

/** The notice's lines. */
export function noticeText({ current, latest, record }) {
	const lines = [`A new trash-panda is out: ${current} → ${latest}`, "Run trash-panda update to install it."];
	if (record.lastResult === "failed") lines.push(`The last update to ${record.lastTo} failed: ${record.lastError}`);
	return lines.join("\n");
}

/** The notice in a round border, centred; plain when the terminal is too narrow for it, so a path stays whole. */
function boxed(message, columns = 80) {
	const lines = message.split("\n");
	const width = Math.max(...lines.map((l) => l.length)) + 6;
	if (width + 3 > columns) return `\n${message}\n`;
	const side = styleText("yellow", "│");
	const row = (l) => {
		const left = Math.floor((width - l.length) / 2);
		return ` ${side}${" ".repeat(left)}${l}${" ".repeat(width - left - l.length)}${side}`;
	};
	const edge = (a, b) => ` ${styleText("yellow", `${a}${"─".repeat(width)}${b}`)}`;
	return ["", edge("╭", "╮"), ...["", ...lines, ""].map(row), edge("╰", "╯"), ""].join("\n");
}

/** Read the newest version with npm and save the check; `{ latest }`, or `{ error }` when there is no answer. */
export async function checkUpdate({ dir = trashPandaDir(), root = packageRoot, exec = execRun, now = Date.now } = {}) {
	const { name, version: current } = readPackage(root);
	const [npm, ...npmArgs] = npmCommand(savedNode(dir) ?? process.execPath);
	const view = await exec(npm, [...npmArgs, "view", `${name}@latest`, "version"]);
	const latest = view.stdout.trim();
	const ok = view.code === 0 && VERSION_RE.test(latest);
	writeUpdateJson(dir, { checkedAt: new Date(now()).toISOString(), current, ...(ok ? { latest } : {}) });
	return ok ? { latest } : { error: firstLine(view.stderr) || "no answer" };
}

/**
 * Print the bordered notice when the last check found a newer version; start at
 * most one new check a day in its own process, never waited for. Returns the
 * text shown, or null. Any failure prints nothing.
 */
export function showNotice({ argv = [], root = packageRoot, dir = trashPandaDir(), env = process.env, isTTY = process.stdout.isTTY, columns = process.stdout.columns, spawnImpl = spawn, print = console.error, now = Date.now } = {}) {
	try {
		if (!noticeAllowed({ argv, env, isTTY, kind: installKind(root) })) return null;
		const { version } = readPackage(root);
		const record = readUpdateJson(dir);
		if (!(now() - Date.parse(record.checkedAt) < DAY_MS)) {
			// Stamped before the start, so a check with no answer also counts for the day.
			writeUpdateJson(dir, { checkedAt: new Date(now()).toISOString() });
			spawnImpl(process.execPath, [scriptOf(root), "_latest"], { detached: true, stdio: "ignore" }).unref();
		}
		if (!VERSION_RE.test(record.latest) || !isNewer(record.latest, version)) return null;
		const message = noticeText({ current: version, latest: record.latest, record });
		print(boxed(message, columns));
		return message;
	} catch {
		return null;
	}
}

// ── the update ──────────────────────────────────────────────────────────────

/** The Node that setup saved for the job and the hook, or null. */
function savedNode(dir) {
	try {
		const node = JSON.parse(readFileSync(join(dir, "setup.json"), "utf8")).command[0];
		return typeof node === "string" && isAbsolute(node) ? node : null;
	} catch {
		return null;
	}
}

/**
 * `trash-panda update`. Exit codes: 0 updated or already the newest, 1 failed
 * or not possible for this copy, 3 a cleanup or another update is running
 * (nothing changed). `auto` marks the automatic run, which tries again at the
 * next tick when a cleanup was running.
 */
export async function update({ dir = trashPandaDir(), root = packageRoot, auto = false, exec = execRun, alive, now = Date.now, log = console.log, err = console.error } = {}) {
	const kind = installKind(root);
	if (kind === "nested") {
		err("This copy of trash-panda belongs to another package; update that package.");
		return 1;
	}
	if (kind === "manual") {
		err(`This copy of trash-panda was not installed by npm. To update it by hand, run: npm install --global ${readPackage(root).name}@latest`);
		return 1;
	}
	const updateLock = join(dir, "update");
	if (!acquireRunLock(updateLock, { alive })) {
		err("An update is already running.");
		return 3;
	}
	try {
		return await updateLocked({ dir, root, auto, exec, alive, now, log, err });
	} finally {
		releaseRunLock(updateLock);
	}
}

async function updateLocked({ dir, root, auto, exec, alive, now, log, err }) {
	const stamp = () => new Date(now()).toISOString();
	const busy = () => {
		err("A cleanup is running; nothing was changed.");
		if (auto) writeUpdateJson(dir, { autoAt: null });
		return 3;
	};
	if (lockHolder(dir, { alive })) return busy();
	const { name, version: current } = readPackage(root);
	const nodePath = savedNode(dir) ?? process.execPath;
	const [npm, ...npmArgs] = npmCommand(nodePath);
	const { latest, error } = await checkUpdate({ dir, root, exec, now });
	if (error) {
		err(`Could not read the newest version: ${error}`);
		return 1;
	}
	if (!isNewer(latest, current)) {
		log(`trash-panda ${current} is the newest version.`);
		return 0;
	}

	const staging = mkdtempSync(join(dirname(root), `.${basename(root)}-update-`));
	const old = join(staging, "old");
	const step = (r, what) => {
		if (r.code !== 0) throw new Error(`${what}: ${firstLine(r.stderr) || `exit ${r.code}`}`);
		return r;
	};
	let locked = false;
	let moved = false; // the installed copy sits in staging
	let swapped = false;
	let setupRan = false;
	let keepStaging = false; // staging holds the only installed copy
	try {
		step(await exec(npm, [...npmArgs, "install", "--global", "--prefix", staging, "--ignore-scripts", "--no-audit", "--no-fund", `${name}@${latest}`]), "install");
		const fresh = join(staging, "lib", "node_modules", name);
		const freshScript = scriptOf(fresh);
		const check = JSON.parse(step(await exec(nodePath, [freshScript, "_check"]), "check").stdout);
		if (check.version !== latest) throw new Error(`the new copy says it is ${check.version}`);
		const known = new Set(readSettings(settingsPath(dir)).problems);
		const added = check.problems.filter((p) => !known.has(p));
		if (added.length) throw new Error(`the new version reads the settings differently: ${added.join("; ")}`);
		// The report only: it removes nothing whatever the settings say, and takes no lock.
		step(await exec(nodePath, [freshScript]), "preview run");
		if (!acquireRunLock(dir, { alive })) throw BUSY;
		locked = true;
		renameSync(root, old);
		moved = true;
		renameSync(fresh, root);
		swapped = true;
		if (check.setup && existsSync(join(dir, "setup.json"))) {
			setupRan = true;
			step(await exec(nodePath, [scriptOf(root), "setup"]), "setup");
		}
		writeUpdateJson(dir, { current: latest, lastResult: "ok", lastAt: stamp(), lastFrom: current, lastTo: latest, lastError: null });
		log(`trash-panda updated: ${current} → ${latest}.`);
		return 0;
	} catch (e) {
		if (e === BUSY) return busy();
		const problems = [e.message];
		if (moved) {
			try {
				if (swapped) renameSync(root, join(staging, "failed"));
				renameSync(old, root);
			} catch (back) {
				keepStaging = true;
				problems.push(`putting the old copy back: ${firstLine(back.message)}`);
			}
			if (setupRan && !keepStaging) {
				const back = await exec(nodePath, [scriptOf(root), "setup"]);
				if (back.code !== 0) problems.push(`putting the old job and hook back: ${firstLine(back.stderr) || `exit ${back.code}`}`);
			}
		}
		const where = keepStaging ? `trash-panda ${current} is kept in ${old}; move it back to ${root}` : `trash-panda ${current} is still in place`;
		// The automatic update has no terminal: the record is the only place that names the kept folder.
		writeUpdateJson(dir, { lastResult: "failed", lastAt: stamp(), lastFrom: current, lastTo: latest, lastError: [...problems, ...(keepStaging ? [where] : [])].join("; ") });
		err(`The update to ${latest} failed: ${problems.join("; ")}. ${where}.`);
		return 1;
	} finally {
		if (locked) releaseRunLock(dir);
		if (!keepStaging) rmSync(staging, { recursive: true, force: true });
	}
}

// ── the automatic update ────────────────────────────────────────────────────

/**
 * From the tick: start `update --auto` in its own process when `autoUpdate` is
 * on, no cleanup runs, and no automatic attempt started in the last day (a
 * failed one counts). True when it started one.
 */
export function maybeAutoUpdate({ dir = trashPandaDir(), root = packageRoot, now = Date.now, spawnImpl = spawn, alive, scriptPath, nodePath = process.execPath } = {}) {
	if (installKind(root) !== "global") return false;
	if (!readSettings(settingsPath(dir)).settings.autoUpdate) return false;
	if (lockHolder(dir, { alive })) return false;
	const last = Date.parse(readUpdateJson(dir).autoAt);
	if (now() - last < DAY_MS) return false;
	writeUpdateJson(dir, { autoAt: new Date(now()).toISOString() });
	spawnImpl(nodePath, [scriptPath, "update", "--auto"], { detached: true, stdio: "ignore" }).unref();
	return true;
}
