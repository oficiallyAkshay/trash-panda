/**
 * src/platform/linux.mjs — the Linux part of the platform module, with the same
 * names as src/platform/darwin.mjs. It reads /proc directly (no lsof, no ps
 * output), sizes folders with a walk in Node, and runs the background job as a
 * systemd user service and timer.
 *
 * FAIL CLOSED. /proc that cannot be read gives null ("could not verify"), and
 * every caller treats null like "in use". A process whose working folder or
 * open files this user may not read (another user's, or one that blocks
 * reading) is in use for each folder it may be in (`unreadableMayBeIn`): each
 * folder another user can reach; and when one of our readable processes
 * started it (sudo, an agent that hides its files), also any folder when it
 * has a terminal (a person there may change folder), else the folder our
 * process was in. One with no readable process of ours above it (the
 * `systemd --user` manager, a system service) is placed like another user's.
 */

import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

// The POSIX calls are the same as on macOS.
export { diskSpace, globalModulesDir, killGroup, npmCommand, removeTree, userId } from "./darwin.mjs";
import { userId } from "./darwin.mjs";

export const supported = true;
export const systemName = "Linux";

// macOS tools with no Linux use: the folder and process reads are /proc's.
export const LSOF_BIN = null;
export const PS_BIN = null;
export const TOP_BIN = null;

/** The reasons a rule gives when the open-file list or the process list could not be read. */
export const OPEN_FILES_FAILED = "open files could not be read from /proc";
export const PROCESSES_FAILED = "processes could not be read from /proc";

// ── folders ─────────────────────────────────────────────────────────────────

/** The per-user config folder, where the Claude desktop app keeps its data (Electron's userData). */
const configDir = (home = homedir()) => (home === homedir() && process.env.XDG_CONFIG_HOME) || join(home, ".config");
export const appSupportDir = configDir();
const appDir = (home) => join(configDir(home), "Claude");
/** The Claude desktop app's worktree registry under `home`; null when the app is not installed. */
export const worktreeRegistryPath = (home = homedir()) => (existsSync(appDir(home)) ? join(appDir(home), "git-worktrees.json") : null);
export const appSessionsDir = join(appDir(), "claude-code-sessions");
export const historyDir = join(homedir(), ".claude/projects");
export const headlessSessionsDir = join(homedir(), ".claude/sessions");
const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
export const playwrightRoot = browsersPath && browsersPath !== "0" ? browsersPath : join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ms-playwright");
const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
/** Go's module cache: GOMODCACHE, else `pkg/mod` in the first GOPATH folder, else in ~/go. */
export const goModCacheDir = (env = process.env) => env.GOMODCACHE || join(String(env.GOPATH ?? "").split(delimiter)[0] || join(homedir(), "go"), "pkg", "mod");
/** Caches that download or build again (the developer-cache rule); Linux has no Xcode. */
export const devCacheDirs = [
	join(homedir(), ".npm/_cacache"),
	join(homedir(), ".npm/_npx"),
	process.env.PRE_COMMIT_HOME || join(cacheHome, "pre-commit"),
	join(cacheHome, "gh"),
	join(cacheHome, "go-build"),
	goModCacheDir(),
	join(cacheHome, "org.swift.swiftpm"),
];
/** The Mac menu bar app has no Linux build. */
export const appDirs = () => [];
/** Claude's scratch root for this user: `claude-<uid>` in CLAUDE_CODE_TMPDIR, else in the temp folder. */
export const scratchRoot = (env = process.env) => join(env.CLAUDE_CODE_TMPDIR || tmpdir(), `claude-${userId()}`);
// Folders the system or npx empties; a job that points into one stops when it is cleaned.
export const tempRoots = () => ["/tmp", "/var/tmp", "/dev/shm"];

// Chrome makes its code-sign copies on macOS only, and there is no per-user temp folder to sweep.
const NEVER = /(?!)/;
export const CHROME_ROOT_RE = NEVER;
export const TEMP_ROOT_RE = NEVER;
/** The temp folder every user shares; its entries of this user are swept. */
export const sharedTempDir = () => "/tmp";
export const SHARED_TEMP_RE = /^\/tmp$/;
export const FSEVENTSD = false;
/** null: the Chrome-copy rule reports "not on this system". */
export const chromeCopyRoots = () => null;
export const userTempDir = () => null;
export const fseventsdMb = async () => null;
export const osVersion = () => null;

// ── user, paths, binaries ───────────────────────────────────────────────────

// ext4 and most Linux file systems tell case apart: a path is its own key.
export const pathKey = (p) => String(p);

/** The first of `name` in PATH, then in `extra` folders, that exists; null when none does. */
function findBin(name, extra, { existsSyncImpl = existsSync, env = process.env } = {}) {
	const dirs = [...String(env.PATH ?? "").split(delimiter).filter((d) => d.startsWith("/")), ...extra];
	return dirs.map((d) => join(d, name)).find((p) => existsSyncImpl(p)) ?? null;
}

export const findUv = (opts) => findBin("uv", [join(homedir(), ".local/bin"), join(homedir(), ".cargo/bin"), "/usr/local/bin", "/usr/bin"], opts);
export const findGo = (opts) => findBin("go", ["/usr/local/go/bin", "/usr/local/bin", "/usr/bin"], opts);

// The body may be read as markup by the notification server.
const markup = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Show one notification with notify-send; false when there is none or it failed. */
export async function notify({ title, body }, { execImpl = promisify(execFile), ...find } = {}) {
	const bin = findBin("notify-send", ["/usr/local/bin", "/usr/bin"], find);
	if (!bin) return false;
	try {
		await execImpl(bin, ["--", title, markup(body)], { timeout: 10_000 });
		return true;
	} catch {
		return false;
	}
}

// ── /proc ───────────────────────────────────────────────────────────────────

const PROC = "/proc";
// USER_HZ: the clock ticks per second /proc/<pid>/stat counts in, 100 on every Linux ABI Node runs on.
const TICKS_PER_SEC = 100;
const gone = (e) => e?.code === "ENOENT" || e?.code === "ESRCH";
const denied = (e) => e?.code === "EACCES" || e?.code === "EPERM";

/** `{ ppid, comm, tty, startTicks }` from one /proc/<pid>/stat text (tty 0: no terminal); throws when it does not parse. */
export function parseStat(text) {
	const open = text.indexOf("(");
	const close = text.lastIndexOf(")");
	const fields = text.slice(close + 2).split(" ");
	const ppid = Number(fields[1]);
	const tty = Number(fields[4]);
	const startTicks = Number(fields[19]);
	if (open < 0 || close < open || !Number.isInteger(ppid) || !Number.isInteger(tty) || !Number.isInteger(startTicks)) throw new Error("unreadable stat");
	return { ppid, comm: text.slice(open + 1, close), tty, startTicks };
}

/** True when another user cannot reach `dir`: a folder on its path is ours and shut to others (our own group aside). */
export function isPrivate(dir, { uid = userId(), gid = process.getgid(), statImpl = statSync } = {}) {
	let p = resolve(dir);
	try {
		p = realpathSync(p);
	} catch {
		// gone; the path as given is checked
	}
	for (;;) {
		try {
			const st = statImpl(p);
			if (st.uid === uid && (st.mode & 0o001) === 0 && ((st.mode & 0o010) === 0 || st.gid === gid)) return true;
		} catch {
			// a missing part shuts nobody out
		}
		const up = dirname(p);
		if (up === p) return false;
		p = up;
	}
}

/**
 * One pass over /proc: `read(dir, pid)` for each process gives its paths. A
 * process gone since the listing is skipped; one whose paths may not be read is
 * set aside. Returns the paths with `unreadableMayBeIn(dir)` on them, or null
 * when /proc itself could not be read.
 */
function scanProc(read, { procRoot = PROC, uid = userId(), gid = process.getgid(), statImpl = statSync } = {}) {
	const procs = new Map();
	const unreadable = [];
	const out = [];
	try {
		for (const pid of readdirSync(procRoot).filter((n) => /^\d+$/.test(n))) {
			const dir = join(procRoot, pid);
			try {
				const { ppid, tty } = parseStat(readFileSync(join(dir, "stat"), "utf8"));
				const info = { uid: statImpl(dir).uid, ppid: String(ppid), tty, readable: false, cwd: null };
				procs.set(pid, info);
				out.push(...read(dir, pid));
				info.readable = true;
				info.cwd = link(join(dir, "cwd"));
			} catch (e) {
				if (gone(e)) continue;
				if (!denied(e)) return null;
				unreadable.push(pid);
			}
		}
	} catch {
		return null;
	}
	// Where each unreadable process may be beyond the folders others reach: "any",
	// the working folder of the readable process of ours that started it, or nowhere more.
	const places = unreadable.map((pid) => {
		let terminal = false;
		for (let p = pid, n = 0; procs.has(p) && n < 1000; p = procs.get(p).ppid, n++) {
			const info = procs.get(p);
			if (info.readable) return info.uid !== uid ? null : terminal || !info.cwd ? "any" : info.cwd;
			terminal ||= info.tty !== 0;
		}
		return null;
	});
	const anywhere = places.includes("any");
	const starts = places.filter((c) => c && c !== "any");
	const inside = (c, d) => c === d || c.startsWith(d.endsWith("/") ? d : `${d}/`);
	const mayBeIn = (d) => {
		if (unreadable.length === 0) return false;
		if (anywhere || !isPrivate(d, { uid, gid, statImpl })) return true;
		const real = realOr(resolve(d));
		return starts.some((c) => inside(c, real) || inside(c, resolve(d)));
	};
	return Object.defineProperty(out, "unreadableMayBeIn", { value: mayBeIn });
}

/** The real path of `p`, or `p` when it is gone. */
function realOr(p) {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

/** The target of the link at `p`, or null when it is gone. */
function link(p) {
	try {
		return readlinkSync(p);
	} catch (e) {
		if (gone(e)) return null;
		throw e;
	}
}

const DELETED = " (deleted)";

/** The file paths one process holds: its working folder, program, open files and mapped files. */
function heldPaths(dir) {
	const paths = [];
	for (const fd of readdirSync(join(dir, "fd"))) paths.push(link(join(dir, "fd", fd)));
	paths.push(link(join(dir, "cwd")), link(join(dir, "exe")));
	for (const line of readFileSync(join(dir, "maps"), "utf8").split("\n")) {
		const at = line.indexOf(" /");
		if (at >= 0) paths.push(line.slice(at + 1));
	}
	return [...new Set(paths.filter((p) => p?.startsWith("/")).map((p) => (p.endsWith(DELETED) ? p.slice(0, -DELETED.length) : p)))];
}

/** Every live process's working folder, or null when /proc could not be read. */
export async function liveCwds(opts = {}) {
	return scanProc((dir) => [link(join(dir, "cwd"))].filter(Boolean), opts);
}

/** Every path a process holds open, from one pass over /proc, or null when /proc could not be read. */
export async function openFilePaths(opts = {}) {
	return scanProc(heldPaths, opts);
}

/** The processes (`{ pid, command }`) that hold `file` open; one that could not be read counts when it may. */
export async function fileHolders(file, opts = {}) {
	const comm = (dir) => parseStat(readFileSync(join(dir, "stat"), "utf8")).comm;
	const holders = scanProc((dir, pid) => (readdirSync(join(dir, "fd")).some((fd) => link(join(dir, "fd", fd)) === file) ? [{ pid, command: comm(dir) }] : []), opts);
	if (holders === null) return [{ pid: "?", command: PROCESSES_FAILED }];
	return holders.unreadableMayBeIn(dirname(file)) ? [...holders, { pid: "?", command: "a process that could not be read" }] : holders;
}

/** Every process's start time and command line, or null when /proc could not be read. */
export async function processList({ procRoot = PROC } = {}) {
	try {
		const boot = /^btime (\d+)$/m.exec(readFileSync(join(procRoot, "stat"), "utf8"));
		if (!boot) return null;
		const procs = [];
		for (const pid of readdirSync(procRoot).filter((n) => /^\d+$/.test(n))) {
			try {
				const { startTicks } = parseStat(readFileSync(join(procRoot, pid, "stat"), "utf8"));
				const args = readFileSync(join(procRoot, pid, "cmdline"), "utf8").split("\0").filter(Boolean).join(" ");
				procs.push({ startMs: Number(boot[1]) * 1000 + (startTicks * 1000) / TICKS_PER_SEC, args });
			} catch (e) {
				if (!gone(e)) return null;
			}
		}
		return procs;
	} catch {
		return null;
	}
}

// ── sizes ───────────────────────────────────────────────────────────────────

// The free-space figure is the home folder's file system.
export const DATA_VOLUME = homedir();

/**
 * The folder walk both Linux and Windows size with: `bytesOf(stat)` is a
 * file's bytes (its blocks on Linux, its size on Windows, which gives no
 * blocks). Each hard link counts once (by device and inode); a part that
 * cannot be read counts 0.
 */
export function sizeWalk(bytesOf) {
	async function walkBytes(path, seen, deadline = Number.POSITIVE_INFINITY) {
		if (Date.now() >= deadline) return 0;
		let st;
		try {
			st = await lstat(path, { bigint: true });
		} catch {
			return 0;
		}
		const key = `${st.dev}:${st.ino}`;
		if (seen.has(key)) return 0;
		seen.add(key);
		let bytes = bytesOf(st);
		if (st.isDirectory()) {
			let names = [];
			try {
				names = await readdir(path);
			} catch {
				// unreadable: its own bytes only
			}
			for (const n of names) bytes += await walkBytes(join(path, n), seen, deadline);
		}
		return bytes;
	}
	return {
		/** The listed size of `path` in bytes; 0 when it cannot be read. */
		duBytes: async (path) => walkBytes(path, new Set()),
		/** `{ path, bytes }` for `dir` and each folder directly under it, from one walk; [] when `dir` cannot be read. */
		async childSizes(dir, { timeoutMs = Number.POSITIVE_INFINITY } = {}) {
			const deadline = Date.now() + timeoutMs;
			let ents;
			let total;
			try {
				total = bytesOf(await lstat(dir, { bigint: true }));
				ents = await readdir(dir, { withFileTypes: true });
			} catch {
				return [];
			}
			const seen = new Set();
			const out = [];
			for (const e of ents) {
				const bytes = await walkBytes(join(dir, e.name), seen, deadline);
				total += bytes;
				if (e.isDirectory()) out.push({ path: join(dir, e.name), bytes });
			}
			// Past the time limit there is no total, as with a du that was stopped.
			return Date.now() >= deadline ? out : [...out, { path: dir, bytes: total }];
		},
	};
}

export const { duBytes, childSizes } = sizeWalk((st) => Number(st.blocks) * 512);

// ── the background job: a systemd user service and timer ────────────────────

export const LABEL = "trash-panda-tick";
// The Mac app's login item has no Linux form.
export const APP_LABEL = null;
export const appPlistPath = () => null;
export const appPlist = () => null;
const TIMER = `${LABEL}.timer`;
// The two units travel as one text, the service first; this line parts them.
const PART = "\n# ---- the timer ----\n";
// Runs with $0 = node and $1 = script; when either is gone it logs one line to tick.log and stops.
const JOB_SCRIPT = 'm=; [ -x "$0" ] || m="$0"; [ -f "$1" ] || m="$1"; [ -z "$m" ] || { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) trash-panda job: $m is missing; run setup again from the installed copy" >&2; exit 0; }; exec "$0" "$1" tick';
const JOB_PATH = "/usr/local/bin:/usr/bin:/bin";

const unitDir = (home) => join(home, ".config", "systemd", "user");
export const plistPath = (home) => join(unitDir(home), `${LABEL}.service`);
const timerOf = (file) => join(dirname(file), TIMER);
// systemd reads `$` and `%` itself, and a quoted word keeps C escapes.
const unitWord = (s) => `"${String(s).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "$$$$").replaceAll("%", "%%")}"`;

/** The service and timer text: one tick every `tickSec`, a fixed PATH, its output appended to tick.log. */
export function jobPlist({ nodePath, scriptPath, tickSec, dir }) {
	const log = unitWord(`append:${join(dir, "tick.log")}`).slice(1, -1);
	const service = `[Unit]
Description=trash-panda cleanup tick

[Service]
Type=oneshot
ExecStart=/bin/sh -c ${[JOB_SCRIPT, nodePath, scriptPath].map(unitWord).join(" ")}
Environment=PATH=${JOB_PATH}
StandardOutput=${log}
StandardError=${log}
`;
	const timer = `[Unit]
Description=trash-panda cleanup tick, every ${tickSec} s

[Timer]
OnActiveSec=${tickSec}s
OnUnitActiveSec=${tickSec}s
AccuracySec=1s

[Install]
WantedBy=timers.target
`;
	return `${service}${PART}${timer}`;
}

/** The job's text as setup wrote it (both units), or null when the service file is missing. */
export function readJob(file) {
	try {
		const service = readFileSync(file, "utf8");
		let timer = "";
		try {
			timer = readFileSync(timerOf(file), "utf8");
		} catch {
			// a missing timer makes the text differ, so setup writes it again
		}
		return `${service}${PART}${timer}`;
	} catch {
		return null;
	}
}

function writeJob(file, text) {
	const at = text.indexOf(PART);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, at < 0 ? text : text.slice(0, at));
	writeFileSync(timerOf(file), at < 0 ? "" : text.slice(at + PART.length));
}

/** Delete both unit files. */
export function removeJob(file) {
	rmSync(file, { force: true });
	rmSync(timerOf(file), { force: true });
}

/** The real `systemctl --user` and `loginctl`, found on PATH; `execImpl` is only swapped by a test. */
export function defaultSystemctl(args, execImpl = execFileSync) {
	return execImpl("systemctl", ["--user", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
}

export function defaultLoginctl(args, execImpl = execFileSync) {
	return execImpl("loginctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
}

/** The options a test may pass to replace systemctl and loginctl. */
export const JOB_SEAMS = ["systemctl", "loginctl"];
const sc = (o) => o.systemctl ?? defaultSystemctl;

/** Stop and disable the job `label`; a job not there is no error. */
export async function stopJob(label, opts = {}) {
	try {
		await sc(opts)(["disable", "--now", `${label}.timer`]);
	} catch {
		// not there
	}
}

/**
 * Write both unit files and start the timer. `old` is the earlier text (null:
 * none); on a failed start it is put back and started again. Returns null, or the problem.
 */
export async function startJob({ file, text, old, ...opts }) {
	const systemctl = sc(opts);
	writeJob(file, text);
	try {
		await systemctl(["daemon-reload"]);
		await systemctl(["enable", TIMER]);
		await systemctl(["restart", TIMER]);
	} catch (e) {
		if (old === null) removeJob(file);
		else writeJob(file, old);
		try {
			await systemctl(["daemon-reload"]);
			if (old !== null) await systemctl(["restart", TIMER]);
		} catch {
			// the problem below is the one to report
		}
		return `systemctl --user failed: ${String(e.stderr || e.message).trim()}`;
	}
	return null;
}

/** True when the timer runs. Reads only. */
export function jobLoaded(opts = {}) {
	try {
		sc(opts)(["is-active", "--quiet", TIMER]);
		return true;
	} catch {
		return false;
	}
}

/** What setup says about the job: whether lingering keeps it running after logout. */
export function jobNotes(opts = {}) {
	let out = "";
	try {
		out = String((opts.loginctl ?? defaultLoginctl)(["show-user", String(userId()), "--property=Linger"]));
	} catch {
		// read as unknown below
	}
	if (/^Linger=yes$/m.test(out)) return ["Lingering is on, so the job keeps running after you log out."];
	const why = /^Linger=no$/m.test(out) ? "Lingering is off" : "Lingering could not be read (loginctl)";
	return [`${why}, so the job stops when you log out. To keep it running, run: loginctl enable-linger`];
}

/** The other systemd user units, as `{ label, text }`; [] when there are none to read. */
export function otherJobs({ home, launchAgentsDir = unitDir(home) }) {
	let files = [];
	try {
		files = readdirSync(launchAgentsDir, { withFileTypes: true })
			.filter((e) => e.isFile() && e.name !== `${LABEL}.service` && e.name !== TIMER)
			.map((e) => e.name);
	} catch {
		// no unit folder
	}
	return files.map((f) => {
		let text = "";
		try {
			text = readFileSync(join(launchAgentsDir, f), "utf8");
		} catch {
			// unreadable: names nothing
		}
		return { label: `a systemd user unit (${f})`, text };
	});
}
