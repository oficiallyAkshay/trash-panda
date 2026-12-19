/**
 * src/platform/win32.mjs — the Windows part of the platform module, with the
 * same names as src/platform/darwin.mjs. Windows has no cheap read of another
 * process's working folder or open files, so a folder is in use when Windows
 * refuses to rename it (a process with its working folder or an open file
 * inside); the background job is a per-user Task Scheduler task; folders are
 * sized with a walk in Node.
 *
 * FAIL CLOSED. A rename refused for any reason means "in use"; a process list
 * that cannot be read is null; a file's holders cannot be read, so the uv
 * cache prune is skipped ("lock check not available").
 */

import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, parse, win32 } from "node:path";
import { promisify } from "node:util";
import { sizeWalk } from "./linux.mjs";

const execFileP = promisify(execFile);

// statfs works on Windows when given a folder (libuv).
export { diskSpace } from "./darwin.mjs";

export const supported = true;
export const systemName = "Windows";

// macOS tools with no Windows use.
export const LSOF_BIN = null;
export const PS_BIN = null;
export const TOP_BIN = null;

/** The reasons a rule gives when the in-use check or the process list could not be read. */
export const OPEN_FILES_FAILED = "the in-use check could not run";
export const PROCESSES_FAILED = "processes could not be read (PowerShell)";

const systemRoot = (env = process.env) => env.SystemRoot || "C:\\Windows";
const POWERSHELL = () => join(systemRoot(), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const SCHTASKS = () => join(systemRoot(), "System32", "schtasks.exe");
const CONHOST = () => join(systemRoot(), "System32", "conhost.exe");
const TASKKILL = () => join(systemRoot(), "System32", "taskkill.exe");

// ── folders ─────────────────────────────────────────────────────────────────

// The roaming and local app-data folders of `home` (APPDATA and LOCALAPPDATA for this user).
const roaming = (home = homedir()) => (home === homedir() && process.env.APPDATA) || join(home, "AppData", "Roaming");
const local = (home = homedir()) => (home === homedir() && process.env.LOCALAPPDATA) || join(home, "AppData", "Local");
export const appSupportDir = roaming();
// The Claude desktop app keeps its data in Electron's userData folder, %APPDATA%\Claude.
const appDir = (home) => join(roaming(home), "Claude");
/** The Claude desktop app's worktree registry under `home`; null when the app is not installed. */
export const worktreeRegistryPath = (home = homedir()) => (existsSync(appDir(home)) ? join(appDir(home), "git-worktrees.json") : null);
export const appSessionsDir = join(appDir(), "claude-code-sessions");
export const historyDir = join(homedir(), ".claude", "projects");
const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
export const playwrightRoot = browsersPath && browsersPath !== "0" ? browsersPath : join(local(), "ms-playwright");
/** Caches that download or build again (the developer-cache rule): npm's and Go's. */
export const devCacheDirs = [join(local(), "npm-cache", "_cacache"), join(local(), "go-build")];
/** The Mac menu bar app has no Windows build. */
export const appDirs = () => [];
/**
 * Claude's scratch root: `claude-<uid>` in CLAUDE_CODE_TMPDIR, else in `/tmp`,
 * as Claude Code names it on every system; on Windows it has no uid, so the
 * name is `claude-0`, and `/tmp` is the home drive's `\tmp`.
 */
export const scratchRoot = (env = process.env) => join(env.CLAUDE_CODE_TMPDIR || join(parse(homedir()).root, "tmp"), "claude-0");
// Folders the system or npx empties; a job that points into one stops when it is cleaned.
export const tempRoots = (env = process.env) => [env.TEMP, env.TMP, join(systemRoot(env), "Temp")].filter(Boolean);

// Chrome makes its code-sign copies on macOS only, and the temp-entries rule sweeps the macOS user temp folder only.
const NEVER = /(?!)/;
export const CHROME_ROOT_RE = NEVER;
export const TEMP_ROOT_RE = NEVER;
/** null: the Chrome-copy rule reports "not on this system". */
export const chromeCopyRoots = () => null;
export const userTempDir = () => null;
export const fseventsdMb = async () => null;
export const osVersion = () => null;
/** Spotlight is macOS only. */
export const indexedCodeFiles = async () => null;
/** Windows shows no notification. */
export const notify = async () => false;

/** Claude Code is not confirmed to make a junction for a linked folder on Windows, and a plain link needs Developer Mode or admin. */
export const sharedPackagesSkip = "not on Windows: Claude Code is not confirmed to link folders with a junction, and a symbolic link needs Developer Mode or admin";

// ── user, paths, binaries ───────────────────────────────────────────────────

/** No uid on Windows: the user name stands in for it. */
export const userId = () => userInfo().username;

// NTFS compares names case-insensitively; either separator and a trailing one are the same folder.
export const pathKey = (p) => String(p).replaceAll("/", "\\").replace(/(?<!^[A-Za-z]:)\\+$/, "").toLowerCase();

/** End the process `pid` and every process it started; `execImpl` is only swapped by a test. */
export function killGroup(pid, execImpl = execFileSync) {
	execImpl(TASKKILL(), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
}

/** The first `name` with a program extension of PATHEXT on PATH, then in `extra` folders; null when none. */
export function findBin(name, extra, { existsSyncImpl = existsSync, env = process.env } = {}) {
	// A .cmd or .bat needs a shell to start (Node refuses it since CVE-2024-27980), so only programs count.
	const exts = String(env.PATHEXT || ".COM;.EXE").split(";").filter((e) => /^\.(exe|com)$/i.test(e));
	const dirs = [...String(env.PATH ?? env.Path ?? "").split(";").filter((d) => win32.isAbsolute(d)), ...extra];
	for (const d of dirs) for (const e of exts) if (existsSyncImpl(win32.join(d, `${name}${e.toLowerCase()}`))) return win32.join(d, `${name}${e.toLowerCase()}`);
	return null;
}

const userBin = () => join(homedir(), ".local", "bin");
export const findGh = (opts) => findBin("gh", [userBin(), join(process.env.ProgramFiles || "C:\\Program Files", "GitHub CLI")], opts);
export const findUv = (opts) => findBin("uv", [userBin(), join(homedir(), ".cargo", "bin")], opts);

/** The folder `npm install --global --prefix <prefix>` puts packages in: no lib folder on Windows. */
export const globalModulesDir = (prefix) => join(prefix, "node_modules");

/**
 * npm as `node npm-cli.js`: Node refuses to start npm.cmd with no shell. npm
 * sits beside node.exe in a Node install, else beside the npm.cmd on PATH.
 */
export function npmCommand(nodePath, { existsSyncImpl = existsSync, env = process.env } = {}) {
	const cli = (dir) => win32.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
	const dirs = [win32.dirname(nodePath), ...String(env.PATH ?? env.Path ?? "").split(";").filter((d) => win32.isAbsolute(d))];
	const found = dirs.map(cli).find((p) => existsSyncImpl(p));
	return found ? [nodePath, found] : ["npm"];
}

// ── in use: the rename probe ────────────────────────────────────────────────

const ASIDE = ".trash-panda-probe-";
// Each retry of the rename back waits this long; the folder must come back.
const BACK_TRIES = 20;
const BACK_WAIT_MS = 100;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * True when `dir` is in use: Windows refuses to rename a folder while a
 * process has its working folder or an open file inside. The folder is
 * renamed to a name beside it and back at once. Any refusal is "in use"; a
 * folder that is gone is not. One that cannot be renamed back is in use too.
 */
export function folderInUse(dir, { renameImpl = renameSync, wait = pause } = {}) {
	const aside = join(dirname(dir), `${ASIDE}${process.pid}-${basename(dir)}`);
	try {
		renameImpl(dir, aside);
	} catch (e) {
		return e?.code !== "ENOENT";
	}
	for (let i = 0; i < BACK_TRIES; i++) {
		try {
			renameImpl(aside, dir);
			return false;
		} catch {
			wait(BACK_WAIT_MS);
		}
	}
	return true;
}

/** An empty list whose `unreadableMayBeIn(dir)` is the rename probe: what callers ask of a list nobody could read. */
function probed(opts) {
	return Object.defineProperty([], "unreadableMayBeIn", { value: (dir) => folderInUse(dir, opts) });
}

/** The working folders of live processes cannot be read: each folder is asked with the rename probe. */
export async function liveCwds(opts = {}) {
	return probed(opts);
}

/** The open files of live processes cannot be read: each folder is asked with the rename probe. */
export async function openFilePaths(opts = {}) {
	return probed(opts);
}

/** null: a file's holders cannot be read without Restart Manager, so the uv cache prune is skipped. */
export async function fileHolders() {
	return null;
}

// One PowerShell call: every process's start (ms since 1970) and command line.
const PROCESS_SCRIPT =
	"$ErrorActionPreference='Stop'; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; s = if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { $null }; a = $_.CommandLine } })";

/** The `{ startMs, args }` of each process in PowerShell's JSON; throws on any entry that does not read. */
export function parseProcesses(stdout) {
	const list = JSON.parse(String(stdout));
	if (!Array.isArray(list)) throw new Error("not a list");
	return list.map((p) => {
		if (!Number.isInteger(p?.p)) throw new Error("no process id");
		// A process with no start time (the system ones) started before anything this tool checks.
		return { startMs: Number.isFinite(p.s) ? p.s : 0, args: typeof p.a === "string" ? p.a : "" };
	});
}

/** Every process's start time and command line, or null when PowerShell failed or gave an unreadable answer. */
export async function processList({ execImpl = execFileP } = {}) {
	try {
		const { stdout } = await execImpl(POWERSHELL(), ["-NoProfile", "-NonInteractive", "-Command", PROCESS_SCRIPT], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000, windowsHide: true });
		return parseProcesses(stdout);
	} catch {
		return null;
	}
}

// ── sizes and deletes ───────────────────────────────────────────────────────

// The free-space figure is the home folder's drive.
export const DATA_VOLUME = parse(homedir()).root;

// Windows gives no block count: a file's size is its listed size, each hard link once.
export const { duBytes, childSizes } = sizeWalk((st) => Number(st.size));

/** Clear the read-only bit of every file under `path` (git makes its packs read-only); no link is followed. */
export function clearReadOnly(path, { lstat = lstatSync, chmod = chmodSync } = {}) {
	const st = lstat(path);
	if (st.isSymbolicLink()) return;
	if (st.isDirectory()) for (const n of readdirSync(path)) clearReadOnly(join(path, n), { lstat, chmod });
	else if (!(st.mode & 0o200)) chmod(path, 0o666);
}

const IN_USE_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

/**
 * Delete one folder: read-only bits cleared, retried while Windows holds a
 * file. A file still held at the end keeps what is left: "in use, kept".
 */
export async function removeTree(path, { rmImpl = rm, clear = clearReadOnly } = {}) {
	try {
		clear(path);
		await rmImpl(path, { recursive: true, force: false, maxRetries: 5, retryDelay: 200 });
	} catch (e) {
		if (IN_USE_CODES.has(e?.code)) throw new Error("in use, kept");
		throw e;
	}
}

// ── the background job: a per-user Task Scheduler task ──────────────────────

export const LABEL = "trash-panda-tick";
// The Mac app's login item has no Windows form.
export const APP_LABEL = null;
export const appPlistPath = () => null;
export const appPlist = () => null;
// The task definition setup registers, kept beside the settings.
export const plistPath = (home) => join(home, ".trash-panda", `${LABEL}.xml`);

const xml = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
// cmd.exe strips the outer quotes of /s /c "…"; each path inside keeps its own.
const cmdArgs = ({ nodePath, scriptPath, dir }) => `/d /s /c ""${nodePath}" "${scriptPath}" tick >> "${join(dir, "tick.log")}" 2>&1"`;

/**
 * The task: one tick every `tickSec` (whole minutes, 1 at least) while the
 * user is logged on, with no window (conhost --headless), no admin rights, and
 * a new run skipped while the last one still runs. Output goes to tick.log.
 */
export function jobPlist({ nodePath, scriptPath, tickSec, dir }) {
	const minutes = Math.max(1, Math.ceil(tickSec / 60));
	return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>trash-panda cleanup tick, every ${minutes} min</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <StartBoundary>2000-01-01T00:00:00</StartBoundary>
      <Repetition>
        <Interval>PT${minutes}M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(CONHOST())}</Command>
      <Arguments>${xml(`--headless ${join(systemRoot(), "System32", "cmd.exe")} ${cmdArgs({ nodePath, scriptPath, dir })}`)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

// schtasks reads a task file as UTF-16 with a byte order mark.
const BOM = "\ufeff";

/** The task file's text as setup wrote it, or null when it is missing. */
export function readJob(file) {
	try {
		return readFileSync(file, "utf16le").replace(BOM, "");
	} catch {
		return null;
	}
}

function writeJob(file, text) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${BOM}${text}`, "utf16le");
}

/** Delete the task file. */
export const removeJob = (file) => rmSync(file, { force: true });

/** The real schtasks; `execImpl` is only swapped by a test. Returns its output. */
export function defaultSchtasks(args, execImpl = execFileSync) {
	return execImpl(SCHTASKS(), args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, windowsHide: true });
}

/** The options a test may pass to replace schtasks. */
export const JOB_SEAMS = ["schtasks"];
const st = (o) => o.schtasks ?? defaultSchtasks;

/** Delete the task `label`; a task not there is no error. */
export async function stopJob(label, opts = {}) {
	try {
		await st(opts)(["/delete", "/tn", label, "/f"]);
	} catch {
		// not there
	}
}

/**
 * Write the task file and register it (replacing an older one). `old` is the
 * earlier text (null: none); on a failed register it is put back and registered
 * again. Returns null, or the problem.
 */
export async function startJob({ file, text, old, ...opts }) {
	const schtasks = st(opts);
	writeJob(file, text);
	try {
		await schtasks(["/create", "/tn", LABEL, "/xml", file, "/f"]);
	} catch (e) {
		if (old === null) removeJob(file);
		else {
			writeJob(file, old);
			try {
				await schtasks(["/create", "/tn", LABEL, "/xml", file, "/f"]);
			} catch {
				// the problem below is the one to report
			}
		}
		return `schtasks failed: ${String(e.stderr || e.message).trim()}`;
	}
	return null;
}

/** True when the task is registered. Reads only. */
export function jobLoaded(opts = {}) {
	try {
		st(opts)(["/query", "/tn", LABEL]);
		return true;
	} catch {
		return false;
	}
}

/**
 * The user's other scheduled tasks, as `{ label, text }` (each task's XML, which
 * holds its command line); Windows' own tasks and ours are left out; [] when
 * they cannot be read.
 */
export function otherJobs(opts = {}) {
	let out = "";
	try {
		out = String(st(opts)(["/query", "/xml", "ONE"]));
	} catch {
		return [];
	}
	// Each task's XML follows a comment that names it: <!-- \Folder\Name -->.
	const parts = out.split(/<!--\s*(\\[^>]*?)\s*-->/);
	const jobs = [];
	for (let i = 1; i < parts.length; i += 2) {
		const name = parts[i];
		if (name === `\\${LABEL}` || name.startsWith("\\Microsoft\\")) continue;
		jobs.push({ label: `a scheduled task (${name})`, text: parts[i + 1] ?? "" });
	}
	return jobs;
}
