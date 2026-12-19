/**
 * src/setup.mjs — the one-time wiring: a scheduled job, a session-start hook and a session-end hook,
 * and shared dependency folders for repos that can safely use them; and,
 * apart from them, the Mac app's login item (`app on|off`).
 *
 * `setup` changes only what it names and writes down what it created in
 * `<dir>/setup.json`; `remove` puts back exactly that. Nothing here is run by
 * the cleanup itself, and every outside effect (the background job, the live
 * file) is injected so a test never touches the real machine. The job itself is
 * the platform's (src/platform/).
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readWorktreeRegistry } from "./claude-leftovers.mjs";
import { LOCKFILES } from "./rebuildables.mjs";
import { APP_NAME } from "./metrics.mjs";
import { readSettings, settingsPath } from "./settings.mjs";
import { dirHasLiveCwd, liveCwds } from "./worktree-liveness.mjs";
import { platform, within } from "./platform/index.mjs";

// The background job: its names, files and loader are the platform's.
export const { APP_LABEL, LABEL, appPlistPath, defaultLaunchctl, jobPlist, plistPath } = platform;
// The two hooks: Claude's event, our command, and the matcher (the end hook runs for every reason).
const HOOKS = [
	{ event: "SessionStart", command: "session-start", matcher: "startup", created: "sessionStart" },
	{ event: "SessionEnd", command: "session-end", matcher: undefined, created: "sessionEnd" },
];
const tailOf = (hook) => ` ${hook.command}; exit 0`;
const OUR_SCRIPT_RE = /claude-leftovers-cleanup\.mjs'$/;
const WANTED = ["node_modules"];

// Folders the system or npx empties; a job that points into one stops when it is cleaned.
const TEMP_ROOTS = [...(platform.tempRoots?.() ?? []), tmpdir()].map((r) => r.replace(/[\\/]+$/, ""));

/** Whether `path` (or the file it resolves to) is in a temporary folder or npx's cache. */
export function isTemporary(path) {
	const under = (p) => p.split(/[\\/]/).includes("_npx") || TEMP_ROOTS.some((r) => within(p, r));
	let real = path;
	try {
		real = realpathSync(path);
	} catch {
		// gone; the path as given is what counts
	}
	return under(path) || under(real);
}

/** Why the job's script cannot keep the job running ("is missing", "is in a temporary folder"), or null. */
export function scriptProblem(path) {
	if (!existsSync(path)) return "is missing";
	return isTemporary(path) ? "is in a temporary folder" : null;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const quote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
const jsonText = (v) => `${JSON.stringify(v, null, 2)}\n`;

function readText(path) {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

/** Write `text` to `path` (parent folders made) unless it is already there; true when it changed. */
function writeIfDifferent(path, text) {
	if (readText(path) === text) return false;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return true;
}

/** A hook command (the session-start one by default); ends quietly (exit 0) when node or the script is gone. */
export const hookCommand = (nodePath, scriptPath, hook = HOOKS[0]) => `[ -x ${quote(nodePath)} ] && [ -f ${quote(scriptPath)} ] && ${quote(nodePath)} ${quote(scriptPath)}${tailOf(hook)}`;

const isOurs = (h, hook = HOOKS[0]) => isObject(h) && typeof h.command === "string" && h.command.endsWith(tailOf(hook)) && OUR_SCRIPT_RE.test(h.command.slice(0, -tailOf(hook).length));
const hooksOf = (obj, hook) => (obj?.hooks?.[hook.event] ?? []).flatMap((entry) => (isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks : []));

/** Rebuild the live file through src/triggers.mjs; a failure there never fails setup. */
export async function defaultRefreshLive(opts, importImpl = () => import("./triggers.mjs")) {
	try {
		const { refreshLive } = await importImpl();
		await refreshLive(opts);
	} catch {
		// the live file is a convenience; the next tick rebuilds it
	}
}

/** `{ obj, problem }` for Claude's settings file: obj null when missing, problem when it is not safe to edit. */
function readClaude(path) {
	const text = readText(path);
	if (text === null) return { obj: null };
	let obj;
	try {
		obj = JSON.parse(text);
	} catch {
		return { problem: `${path} is not valid JSON; left alone` };
	}
	if (!isObject(obj) || (obj.hooks !== undefined && !isObject(obj.hooks)) || HOOKS.some((h) => obj.hooks?.[h.event] !== undefined && !Array.isArray(obj.hooks[h.event]))) {
		return { problem: `${path} has an unexpected shape; left alone` };
	}
	return { obj };
}

/** Add or refresh our entry for each hook in `obj`; `{ changed, created }` says what was made. */
function addHook(obj, nodePath, scriptPath) {
	const created = { hooks: false, sessionStart: false, sessionEnd: false };
	let changed = false;
	if (obj.hooks === undefined) {
		obj.hooks = {};
		created.hooks = true;
	}
	for (const hook of HOOKS) {
		const command = hookCommand(nodePath, scriptPath, hook);
		if (obj.hooks[hook.event] === undefined) {
			obj.hooks[hook.event] = [];
			created[hook.created] = true;
		}
		const list = obj.hooks[hook.event];
		const ours = hooksOf(obj, hook).filter((h) => isOurs(h, hook));
		if (!ours.length) {
			list.push({ ...(hook.matcher ? { matcher: hook.matcher } : {}), hooks: [{ type: "command", command }] });
			changed = true;
			continue;
		}
		const stale = ours.filter((h) => h.command !== command);
		for (const h of stale) h.command = command;
		// An entry an older version wrote has no matcher. One that also holds the person's hook is left as it is.
		const open = hook.matcher ? list.filter((entry) => isObject(entry) && entry.matcher === undefined && Array.isArray(entry.hooks) && entry.hooks.length && entry.hooks.every((h) => isOurs(h, hook))) : [];
		for (const entry of open) entry.matcher = hook.matcher;
		changed ||= stale.length + open.length > 0;
	}
	return { changed, created };
}

/** Take our entries out of `obj`, and the keys setup made when now empty; true when anything went. */
function removeHook(obj, created) {
	let changed = false;
	for (const hook of HOOKS) {
		const list = obj.hooks?.[hook.event];
		if (!Array.isArray(list)) continue;
		let here = false;
		for (let i = list.length - 1; i >= 0; i--) {
			const entry = list[i];
			if (!isObject(entry) || !Array.isArray(entry.hooks)) continue;
			const keep = entry.hooks.filter((h) => !isOurs(h, hook));
			if (keep.length === entry.hooks.length) continue;
			here = true;
			if (keep.length) entry.hooks = keep;
			else list.splice(i, 1);
		}
		if (here && !list.length && created[hook.created]) delete obj.hooks[hook.event];
		changed ||= here;
	}
	if (changed && !Object.keys(obj.hooks).length && created.hooks) delete obj.hooks;
	return changed;
}

/** The reason a repo may not share node_modules, or null when every check passes. */
function repoReason(repo, { cwds, jobs, execImpl }) {
	let real;
	try {
		real = realpathSync(repo);
	} catch {
		return "repo folder is missing";
	}
	const tracked = (names) => {
		try {
			return execImpl("git", ["ls-files", "--", ...names], { cwd: real, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n");
		} catch {
			return [];
		}
	};
	if (!tracked(["package.json"]).includes("package.json")) return "package.json is not committed";
	if (!tracked(LOCKFILES).some((f) => LOCKFILES.includes(f))) return "no lockfile is committed";
	let modulesOk = false;
	try {
		modulesOk = lstatSync(join(real, "node_modules")).isDirectory();
	} catch {
		// no folder
	}
	if (!modulesOk) return "node_modules is not a real folder";
	let ignore = "";
	try {
		ignore = execImpl("git", ["show", "HEAD:.gitignore"], { cwd: real, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		// no committed .gitignore
	}
	if (!ignore.split("\n").some((l) => l.trim() === "node_modules" || l.trim() === "/node_modules")) return "the committed .gitignore has no node_modules line that ignores a link";
	if (!Array.isArray(cwds)) return "cannot tell which sessions are open";
	const worktrees = [join(repo, ".claude", "worktrees"), join(real, ".claude", "worktrees")];
	const outside = cwds.filter((c) => !worktrees.some((w) => within(c, w)));
	if (dirHasLiveCwd(outside, repo) || dirHasLiveCwd(outside, real)) return "a session is open in the main checkout";
	for (const job of jobs) {
		if (job.text.includes(repo) || job.text.includes(real)) return `${job.label} names this repo`;
	}
	return null;
}

/**
 * Link node_modules for each repo that passes every check. Returns
 * `{ set: [{ repo, createdFile, createdWorktree }], skipped: [{ repo, reason }] }`.
 */
export async function sharedPackages({ home, repos = [], cwds, launchAgentsDir, execImpl = execFileSync }) {
	const reg = readWorktreeRegistry(platform.worktreeRegistryPath(home));
	const fromRegistry = reg.ok ? reg.entries.map((e) => e.baseRepo).filter((r) => typeof r === "string") : [];
	const all = [...new Set([...fromRegistry, ...repos])];
	if (platform.sharedPackagesSkip) return { set: [], skipped: all.map((repo) => ({ repo, reason: platform.sharedPackagesSkip })) };
	const live = cwds !== undefined ? cwds : all.length ? await liveCwds() : null;
	const out = { set: [], skipped: [] };
	const jobs = all.length ? platform.otherJobs({ home, launchAgentsDir }) : [];
	for (const repo of all) {
		const skip = (reason) => out.skipped.push({ repo, reason });
		const reason = repoReason(repo, { cwds: live, jobs, execImpl });
		if (reason) {
			skip(reason);
			continue;
		}
		const file = join(realpathSync(repo), ".claude", "settings.local.json");
		const text = readText(file);
		let obj = {};
		if (text !== null) {
			try {
				obj = JSON.parse(text);
			} catch {
				obj = null;
			}
			if (!isObject(obj)) {
				skip(`${file} is not valid JSON; left alone`);
				continue;
			}
		}
		if (obj.worktree !== undefined && !isObject(obj.worktree)) {
			skip(`worktree in ${file} is not an object; left alone`);
			continue;
		}
		if (Object.hasOwn(obj.worktree ?? {}, "symlinkDirectories")) {
			skip("symlinkDirectories is already set; left alone");
			continue;
		}
		const createdWorktree = obj.worktree === undefined;
		obj.worktree = { ...obj.worktree, symlinkDirectories: [...WANTED] };
		writeIfDifferent(file, jsonText(obj));
		out.set.push({ repo, createdFile: text === null, createdWorktree });
	}
	return out;
}

/** Put back what setup set in each repo: only the key, only while it is still ["node_modules"]. */
function undoShared(records) {
	let changed = false;
	for (const rec of records) {
		const file = join(rec.repo, ".claude", "settings.local.json");
		let obj;
		try {
			obj = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		if (JSON.stringify(obj?.worktree?.symlinkDirectories) !== JSON.stringify(WANTED)) continue;
		delete obj.worktree.symlinkDirectories;
		if (rec.createdWorktree && !Object.keys(obj.worktree).length) delete obj.worktree;
		if (rec.createdFile && !Object.keys(obj).length) rmSync(file);
		else writeFileSync(file, jsonText(obj));
		changed = true;
	}
	return changed;
}

const refuse = (problems) => ({ ok: false, changed: false, problems });

/** Wire the job, the hook and the shared packages; `{ ok, changed, problems }`. */
export async function setup({ home, dir, nodePath = process.execPath, scriptPath, tickSec, refreshLiveImpl = defaultRefreshLive, repos, cwds, execImpl, launchAgentsDir, ...job }) {
	const claudePath = join(home, ".claude", "settings.json");
	const claude = readClaude(claudePath);
	if (claude.problem) return refuse([claude.problem]);
	const plist = plistPath(home);
	const want = jobPlist({ nodePath, scriptPath, tickSec: tickSec ?? readSettings(settingsPath(dir)).settings.tickSec, dir });
	const old = platform.readJob(plist);
	let changed = false;
	if (old !== want) {
		const problem = await platform.startJob({ file: plist, text: want, old, ...job });
		if (problem) return refuse([problem]);
		changed = true;
	}
	// Start in preview; an existing settings file is never touched.
	if (!existsSync(settingsPath(dir))) changed = writeIfDifferent(settingsPath(dir), '{"preview": true}\n') || changed;

	const obj = claude.obj ?? {};
	const hook = addHook(obj, nodePath, scriptPath);
	if (hook.changed) {
		writeIfDifferent(claudePath, jsonText(obj));
		changed = true;
	}

	const shared = await sharedPackages({ home, repos, cwds, launchAgentsDir, execImpl });
	const setupFile = join(dir, "setup.json");
	const prevRaw = readJson(setupFile);
	const prev = isObject(prevRaw) ? prevRaw : {};
	const was = isObject(prev.created) ? prev.created : {};
	const kept = Array.isArray(prev.sharedPackages) ? prev.sharedPackages : [];
	const record = {
		format: 1,
		command: [nodePath, scriptPath],
		plist,
		created: {
			file: Boolean(was.file) || claude.obj === null,
			hooks: Boolean(was.hooks) || hook.created.hooks,
			sessionStart: Boolean(was.sessionStart) || hook.created.sessionStart,
			sessionEnd: Boolean(was.sessionEnd) || hook.created.sessionEnd,
		},
		sharedPackages: [...kept, ...shared.set.filter((s) => !kept.some((k) => k.repo === s.repo))],
	};
	if (writeIfDifferent(setupFile, jsonText(record))) changed = true;
	if (changed) await refreshLiveImpl({ dir });
	// Linux says whether lingering keeps the job running after logout.
	return { ok: true, changed, problems: [], ...(platform.jobNotes ? { notes: platform.jobNotes(job) } : {}) };
}

/** Run `setup` again with the saved command, so a new `tickSec` reaches the job; nothing when not set up. */
export async function resetup({ dir, ...options }) {
	const command = readJson(join(dir, "setup.json"))?.command;
	if (!Array.isArray(command)) return { ok: true, changed: false, problems: [] };
	return setup({ ...options, dir, nodePath: command[0], scriptPath: command[1] });
}

/** Whether the job and the hooks are there: `{ job: { installed, loaded }, hook: { installed }, endHook: { installed } }`. Reads only. */
export function wiring({ home, ...job }) {
	const loaded = platform.jobLoaded(job);
	const { obj } = readClaude(join(home, ".claude", "settings.json"));
	const has = (hook) => hooksOf(obj, hook).some((h) => isOurs(h, hook));
	return { job: { installed: existsSync(plistPath(home)), loaded }, hook: { installed: has(HOOKS[0]) }, endHook: { installed: has(HOOKS[1]) } };
}

/**
 * Add (`on`) or remove (`off`) the Mac app's login item, a LaunchAgents file
 * that opens the app at login; `{ ok, changed, problems }`. The engine's job,
 * hook and settings are never touched, so the engine runs with the app off.
 */
export async function appLogin({ on, home, appDirs = platform.appDirs(home), ...job }) {
	const item = appPlistPath(home);
	if (item === null) return on ? refuse([`The app is for macOS only; there is none for ${platform.systemName}`]) : { ok: true, changed: false, problems: [] };
	if (!on) {
		if (!existsSync(item)) return { ok: true, changed: false, problems: [] };
		await platform.stopJob(APP_LABEL, job);
		rmSync(item);
		return { ok: true, changed: true, problems: [] };
	}
	const app = appDirs.map((d) => join(d, APP_NAME)).find((p) => existsSync(p));
	if (!app) return refuse([`The app is not installed: no ${APP_NAME} in ${appDirs.join(" or ")}`]);
	const text = platform.appPlist(app);
	return { ok: true, changed: writeIfDifferent(item, text), problems: [] };
}

/** Undo `setup`: the job, our hook entry, what setup created, the shared packages, setup.json. */
export async function remove({ home, dir, refreshLiveImpl = defaultRefreshLive, ...job }) {
	const claudePath = join(home, ".claude", "settings.json");
	const claude = readClaude(claudePath);
	if (claude.problem) return refuse([claude.problem]);
	const setupFile = join(dir, "setup.json");
	const saved = readJson(setupFile);
	const created = isObject(saved?.created) ? saved.created : {};
	let changed = false;
	const plist = plistPath(home);
	if (existsSync(plist)) {
		await platform.stopJob(LABEL, job);
		platform.removeJob(plist);
		changed = true;
	}
	if (claude.obj && removeHook(claude.obj, created)) {
		if (created.file && !Object.keys(claude.obj).length) rmSync(claudePath);
		else writeFileSync(claudePath, jsonText(claude.obj));
		changed = true;
	}
	if (undoShared(Array.isArray(saved?.sharedPackages) ? saved.sharedPackages : [])) changed = true;
	if (existsSync(setupFile)) {
		rmSync(setupFile);
		changed = true;
	}
	if (changed) await refreshLiveImpl({ dir });
	return { ok: true, changed, problems: [] };
}
