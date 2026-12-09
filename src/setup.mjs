/**
 * src/setup.mjs — the one-time wiring: a scheduled job, a session-start hook,
 * and shared dependency folders for repos that can safely use them; and,
 * apart from them, the Mac app's login item (`app on|off`).
 *
 * `setup` changes only what it names and writes down what it created in
 * `<dir>/setup.json`; `remove` puts back exactly that. Nothing here is run by
 * the cleanup itself, and every outside effect (launchctl, the live file) is
 * injected so a test never touches the real machine.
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

export const LABEL = "io.github.trash-panda.tick";
const JOB_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
// Runs with $0 = node and $1 = script; when either is gone it logs one line to tick.log and stops.
const JOB_SCRIPT = 'm=; [ -x "$0" ] || m="$0"; [ -f "$1" ] || m="$1"; [ -z "$m" ] || { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) trash-panda job: $m is missing; run setup again from the installed copy" >&2; exit 0; }; exec "$0" "$1" tick';
const HOOK_TAIL = " session-start; exit 0";
const OUR_SCRIPT_RE = /claude-leftovers-cleanup\.mjs'$/;
const REGISTRY_REL = "Library/Application Support/Claude/git-worktrees.json";
const WANTED = ["node_modules"];

// Folders the system or npx empties; a job that points into one stops when it is cleaned.
const TEMP_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", tmpdir()].map((r) => r.replace(/\/+$/, ""));

/** Whether `path` (or the file it resolves to) is in a temporary folder or npx's cache. */
export function isTemporary(path) {
	const under = (p) => p.split("/").includes("_npx") || TEMP_ROOTS.some((r) => p === r || p.startsWith(`${r}/`));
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
const xml = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const jsonText = (v) => `${JSON.stringify(v, null, 2)}\n`;
export const plistPath = (home) => join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
// The Mac app's login item: its own file, apart from the engine's job.
export const APP_LABEL = "io.github.trash-panda.app";
export const appPlistPath = (home) => join(home, "Library", "LaunchAgents", `${APP_LABEL}.plist`);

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

/** The job plist text: one tick every `tickSec`, launchd's own PATH, never kept alive. */
export function jobPlist({ nodePath, scriptPath, tickSec, dir }) {
	const args = ["/bin/sh", "-c", JOB_SCRIPT, nodePath, scriptPath].map((a) => `\t\t<string>${xml(a)}</string>`).join("\n");
	return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
${args}
	</array>
	<key>StartInterval</key>
	<integer>${tickSec}</integer>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>${JOB_PATH}</string>
	</dict>
	<key>ProcessType</key>
	<string>Background</string>
	<key>StandardOutPath</key>
	<string>${xml(join(dir, "tick.log"))}</string>
	<key>StandardErrorPath</key>
	<string>${xml(join(dir, "tick.log"))}</string>
</dict>
</plist>
`;
}

/** The session-start hook command; ends quietly (exit 0) when node or the script is gone. */
export const hookCommand = (nodePath, scriptPath) => `[ -x ${quote(nodePath)} ] && [ -f ${quote(scriptPath)} ] && ${quote(nodePath)} ${quote(scriptPath)}${HOOK_TAIL}`;

const isOurs = (h) => isObject(h) && typeof h.command === "string" && h.command.endsWith(HOOK_TAIL) && OUR_SCRIPT_RE.test(h.command.slice(0, -HOOK_TAIL.length));

/** The real launchctl; `execImpl` is only swapped by a test. */
export function defaultLaunchctl(args, execImpl = execFileSync) {
	execImpl("/bin/launchctl", args, { stdio: "ignore" });
}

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
	if (!isObject(obj) || (obj.hooks !== undefined && !isObject(obj.hooks)) || (obj.hooks?.SessionStart !== undefined && !Array.isArray(obj.hooks.SessionStart))) {
		return { problem: `${path} has an unexpected shape; left alone` };
	}
	return { obj };
}

/** Add or refresh our SessionStart entry in `obj`, for new sessions only; `{ changed, created }` says what was made. */
function addHook(obj, command) {
	const created = { hooks: false, sessionStart: false };
	if (obj.hooks === undefined) {
		obj.hooks = {};
		created.hooks = true;
	}
	if (obj.hooks.SessionStart === undefined) {
		obj.hooks.SessionStart = [];
		created.sessionStart = true;
	}
	const ours = obj.hooks.SessionStart.flatMap((entry) => (isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks : [])).filter(isOurs);
	if (!ours.length) {
		obj.hooks.SessionStart.push({ matcher: "startup", hooks: [{ type: "command", command }] });
		return { changed: true, created };
	}
	const stale = ours.filter((h) => h.command !== command);
	for (const h of stale) h.command = command;
	// An entry an older version wrote has no matcher. One that also holds the person's hook is left as it is.
	const open = obj.hooks.SessionStart.filter((entry) => isObject(entry) && entry.matcher === undefined && Array.isArray(entry.hooks) && entry.hooks.length && entry.hooks.every(isOurs));
	for (const entry of open) entry.matcher = "startup";
	return { changed: stale.length + open.length > 0, created };
}

/** Take our entry out of `obj`, and the keys setup made when now empty; true when anything went. */
function removeHook(obj, created) {
	const list = obj.hooks?.SessionStart;
	if (!Array.isArray(list)) return false;
	let changed = false;
	for (let i = list.length - 1; i >= 0; i--) {
		const entry = list[i];
		if (!isObject(entry) || !Array.isArray(entry.hooks)) continue;
		const keep = entry.hooks.filter((h) => !isOurs(h));
		if (keep.length === entry.hooks.length) continue;
		changed = true;
		if (keep.length) entry.hooks = keep;
		else list.splice(i, 1);
	}
	if (changed && !list.length && created.sessionStart) delete obj.hooks.SessionStart;
	if (changed && !Object.keys(obj.hooks).length && created.hooks) delete obj.hooks;
	return changed;
}

/** The reason a repo may not share node_modules, or null when every check passes. */
function repoReason(repo, { cwds, launchAgentsDir, execImpl }) {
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
	const outside = cwds.filter((c) => !worktrees.some((w) => c === w || c.startsWith(`${w}/`)));
	if (dirHasLiveCwd(outside, repo) || dirHasLiveCwd(outside, real)) return "a session is open in the main checkout";
	let agents = [];
	try {
		agents = readdirSync(launchAgentsDir).filter((f) => f !== `${LABEL}.plist`);
	} catch {
		// no LaunchAgents folder
	}
	for (const f of agents) {
		const text = readText(join(launchAgentsDir, f)) ?? "";
		if (text.includes(repo) || text.includes(real)) return `a LaunchAgents file (${f}) names this repo`;
	}
	return null;
}

/**
 * Link node_modules for each repo that passes every check. Returns
 * `{ set: [{ repo, createdFile, createdWorktree }], skipped: [{ repo, reason }] }`.
 */
export async function sharedPackages({ home, repos = [], cwds, launchAgentsDir = join(home, "Library", "LaunchAgents"), execImpl = execFileSync }) {
	const reg = readWorktreeRegistry(join(home, REGISTRY_REL));
	const fromRegistry = reg.ok ? reg.entries.map((e) => e.baseRepo).filter((r) => typeof r === "string") : [];
	const all = [...new Set([...fromRegistry, ...repos])];
	const live = cwds !== undefined ? cwds : all.length ? await liveCwds() : null;
	const out = { set: [], skipped: [] };
	for (const repo of all) {
		const skip = (reason) => out.skipped.push({ repo, reason });
		const reason = repoReason(repo, { cwds: live, launchAgentsDir, execImpl });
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
export async function setup({ home, dir, nodePath = process.execPath, scriptPath, uid = process.getuid(), launchctl = defaultLaunchctl, tickSec, refreshLiveImpl = defaultRefreshLive, repos, cwds, execImpl, launchAgentsDir }) {
	const claudePath = join(home, ".claude", "settings.json");
	const claude = readClaude(claudePath);
	if (claude.problem) return refuse([claude.problem]);
	const plist = plistPath(home);
	const want = jobPlist({ nodePath, scriptPath, tickSec: tickSec ?? readSettings(settingsPath(dir)).settings.tickSec, dir });
	const old = readText(plist);
	let changed = false;
	if (old !== want) {
		mkdirSync(dirname(plist), { recursive: true });
		writeFileSync(plist, want);
		try {
			await launchctl(["bootout", `gui/${uid}/${LABEL}`]);
		} catch {
			// not loaded yet
		}
		try {
			await launchctl(["bootstrap", `gui/${uid}`, plist]);
		} catch (e) {
			if (old === null) rmSync(plist);
			else {
				writeFileSync(plist, old);
				// The older job was booted out above; without this the cleanup would stop.
				try {
					await launchctl(["bootstrap", `gui/${uid}`, plist]);
				} catch {
					// the problem below is the one to report
				}
			}
			return refuse([`launchctl bootstrap failed: ${e.message}`]);
		}
		changed = true;
	}
	// Start in preview; an existing settings file is never touched.
	if (!existsSync(settingsPath(dir))) changed = writeIfDifferent(settingsPath(dir), '{"preview": true}\n') || changed;

	const obj = claude.obj ?? {};
	const hook = addHook(obj, hookCommand(nodePath, scriptPath));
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
		},
		sharedPackages: [...kept, ...shared.set.filter((s) => !kept.some((k) => k.repo === s.repo))],
	};
	if (writeIfDifferent(setupFile, jsonText(record))) changed = true;
	if (changed) await refreshLiveImpl({ dir });
	return { ok: true, changed, problems: [] };
}

/** Run `setup` again with the saved command, so a new `tickSec` reaches the job; nothing when not set up. */
export async function resetup({ dir, ...options }) {
	const command = readJson(join(dir, "setup.json"))?.command;
	if (!Array.isArray(command)) return { ok: true, changed: false, problems: [] };
	return setup({ ...options, dir, nodePath: command[0], scriptPath: command[1] });
}

/** Whether the job and the hook are there: `{ job: { installed, loaded }, hook: { installed } }`. Reads only. */
export function wiring({ home, uid, launchctl }) {
	let loaded = true;
	try {
		launchctl(["print", `gui/${uid}/${LABEL}`]);
	} catch {
		loaded = false;
	}
	const { obj } = readClaude(join(home, ".claude", "settings.json"));
	const entries = (obj?.hooks?.SessionStart ?? []).flatMap((entry) => (isObject(entry) && Array.isArray(entry.hooks) ? entry.hooks : []));
	return { job: { installed: existsSync(plistPath(home)), loaded }, hook: { installed: entries.some(isOurs) } };
}

/**
 * Add (`on`) or remove (`off`) the Mac app's login item, a LaunchAgents file
 * that opens the app at login; `{ ok, changed, problems }`. The engine's job,
 * hook and settings are never touched, so the engine runs with the app off.
 */
export async function appLogin({ on, home, uid = process.getuid(), launchctl = defaultLaunchctl, appDirs = ["/Applications", join(home, "Applications")] }) {
	const item = appPlistPath(home);
	if (!on) {
		if (!existsSync(item)) return { ok: true, changed: false, problems: [] };
		try {
			await launchctl(["bootout", `gui/${uid}/${APP_LABEL}`]);
		} catch {
			// not loaded
		}
		rmSync(item);
		return { ok: true, changed: true, problems: [] };
	}
	const app = appDirs.map((d) => join(d, APP_NAME)).find((p) => existsSync(p));
	if (!app) return refuse([`The app is not installed: no ${APP_NAME} in ${appDirs.join(" or ")}`]);
	const args = ["/usr/bin/open", "-a", app].map((a) => `\t\t<string>${xml(a)}</string>`).join("\n");
	const text = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${APP_LABEL}</string>
	<key>ProgramArguments</key>
	<array>
${args}
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>ProcessType</key>
	<string>Interactive</string>
</dict>
</plist>
`;
	return { ok: true, changed: writeIfDifferent(item, text), problems: [] };
}

/** Undo `setup`: the job, our hook entry, what setup created, the shared packages, setup.json. */
export async function remove({ home, dir, uid = process.getuid(), launchctl = defaultLaunchctl, refreshLiveImpl = defaultRefreshLive }) {
	const claudePath = join(home, ".claude", "settings.json");
	const claude = readClaude(claudePath);
	if (claude.problem) return refuse([claude.problem]);
	const setupFile = join(dir, "setup.json");
	const saved = readJson(setupFile);
	const created = isObject(saved?.created) ? saved.created : {};
	let changed = false;
	const plist = plistPath(home);
	if (existsSync(plist)) {
		try {
			await launchctl(["bootout", `gui/${uid}/${LABEL}`]);
		} catch {
			// not loaded
		}
		rmSync(plist);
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
