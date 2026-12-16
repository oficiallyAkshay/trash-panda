/**
 * test/platform-win32.test.mjs — the Windows part of the platform module
 * (src/platform/win32.mjs). Two kinds of test:
 *
 *   - unit tests, on every system: path keys, the PATH search, the rename
 *     probe with a fake rename, PowerShell's process list, the task text and a
 *     fake schtasks;
 *   - contract tests, on Windows only: the real rename probe against a process
 *     that sits in a folder or holds a file open, PowerShell, statfs, npm with
 *     no shell, taskkill, the read-only delete and a real scheduled task.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isInside, within } from "../src/platform/index.mjs";
import * as win32 from "../src/platform/win32.mjs";
import { pruneUvCache } from "../src/rebuildables.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const onWindows = process.platform === "win32";
const REAL = { skip: !onWindows && "real calls need Windows" };
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "tp-win-")));
const err = (code) => Object.assign(new Error(code), { code });

// ── paths ───────────────────────────────────────────────────────────────────

test("win32-paths: a key is lowercase with one separator and no trailing one, the drive root kept", () => {
	assert.equal(win32.pathKey("C:/Users/Me/Repo/"), "c:\\users\\me\\repo");
	assert.equal(win32.pathKey("c:\\users\\me\\repo\\\\"), "c:\\users\\me\\repo");
	assert.equal(win32.pathKey("C:\\"), "c:\\");
	assert.equal(win32.pathKey("D:/"), "d:\\");
});

test("win32-paths: inside and within read both separators and any case on Windows, and only / elsewhere", () => {
	const windows = { windows: true };
	assert.equal(isInside("C:/Repo/.claude/worktrees/a", "c:\\repo", windows), true);
	assert.equal(isInside("C:\\Repo", "C:\\Repo", windows), false);
	assert.equal(isInside("C:\\Repository", "C:\\Repo", windows), false);
	assert.equal(within("C:\\Repo\\", "c:/repo", windows), true);
	assert.equal(within("C:\\Repo\\x", "C:\\Repo", windows), true);
	assert.equal(within("C:\\Other", "C:\\Repo", windows), false);
	const posix = { windows: false };
	assert.equal(isInside("/a/b", "/a", posix), true);
	assert.equal(isInside("/a\\b", "/a", posix), false);
	assert.equal(within("/a", "/a", posix), true);
	assert.equal(within("/A", "/a", posix), false);
});

test("win32-folders: scratch is claude-0 in CLAUDE_CODE_TMPDIR or the home drive's \\tmp; no app means no registry", () => {
	assert.equal(win32.scratchRoot({ CLAUDE_CODE_TMPDIR: join("x", "t") }), join("x", "t", "claude-0"));
	assert.match(win32.scratchRoot({}), /tmp[\\/]claude-0$/);
	const home = tmp();
	assert.equal(win32.worktreeRegistryPath(home), null, "no %APPDATA%\\Claude: the app is not installed");
	mkdirSync(join(home, "AppData", "Roaming", "Claude"), { recursive: true });
	assert.equal(win32.worktreeRegistryPath(home), join(home, "AppData", "Roaming", "Claude", "git-worktrees.json"));
	assert.deepEqual(win32.tempRoots({ TEMP: "C:\\T", TMP: "C:\\T2", SystemRoot: "C:\\Win" }), ["C:\\T", "C:\\T2", join("C:\\Win", "Temp")]);
	assert.deepEqual([win32.chromeCopyRoots(), win32.userTempDir(), win32.osVersion(), win32.appDirs(), win32.appPlistPath(), win32.appPlist()], [null, null, null, [], null, null]);
	assert.equal(win32.CHROME_ROOT_RE.test("anything"), false);
	assert.equal(typeof win32.userId(), "string");
	assert.equal(win32.globalModulesDir("P"), join("P", "node_modules"));
	assert.match(win32.sharedPackagesSkip, /junction/);
});

test("win32-binaries: PATH then the usual folders, programs only (a .cmd needs a shell)", () => {
	const have = new Set(["C:\\bin\\gh.cmd", "C:\\tools\\gh.exe", "C:\\Users\\me\\.local\\bin\\uv.exe"]);
	const existsSyncImpl = (p) => have.has(p);
	const env = { PATH: "C:\\bin;relative;C:\\tools", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
	assert.equal(win32.findBin("gh", [], { existsSyncImpl, env }), "C:\\tools\\gh.exe");
	assert.equal(win32.findBin("uv", ["C:\\Users\\me\\.local\\bin"], { existsSyncImpl, env }), "C:\\Users\\me\\.local\\bin\\uv.exe");
	assert.equal(win32.findBin("gh", [], { existsSyncImpl, env: { Path: "C:\\tools" } }), "C:\\tools\\gh.exe", "Path and no PATHEXT");
	assert.equal(win32.findGh({ existsSyncImpl: () => false, env: {} }), null);
	assert.equal(win32.findUv({ existsSyncImpl: () => false, env: {} }), null);
});

test("win32-npm: npm is node with npm-cli.js beside node.exe, else beside npm.cmd on PATH, never npm.cmd itself", () => {
	const cli = (d) => `${d}\\node_modules\\npm\\bin\\npm-cli.js`;
	const beside = new Set([cli("C:\\node")]);
	assert.deepEqual(win32.npmCommand("C:\\node\\node.exe", { existsSyncImpl: (p) => beside.has(p), env: {} }), ["C:\\node\\node.exe", cli("C:\\node")]);
	const onPath = new Set([cli("C:\\Users\\me\\AppData\\Roaming\\npm")]);
	assert.deepEqual(win32.npmCommand("C:\\n\\node.exe", { existsSyncImpl: (p) => onPath.has(p), env: { Path: "C:\\x;C:\\Users\\me\\AppData\\Roaming\\npm" } }), ["C:\\n\\node.exe", cli("C:\\Users\\me\\AppData\\Roaming\\npm")]);
	assert.deepEqual(win32.npmCommand("C:\\n\\node.exe", { existsSyncImpl: () => false, env: {} }), ["npm"]);
});

// ── in use: the rename probe ────────────────────────────────────────────────

test("win32-in-use: a refused rename is in use, a gone folder is not, and the folder is always put back", () => {
	const calls = [];
	const ok = (a, b) => calls.push([a, b]);
	assert.equal(win32.folderInUse(join("p", "wt"), { renameImpl: ok }), false);
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[1], [calls[0][1], calls[0][0]], "renamed back to its own name");
	assert.match(calls[0][1], /^p[\\/]\.trash-panda-probe-\d+-wt$/, "the aside name is in the same parent");
	for (const code of ["EBUSY", "EPERM", "EACCES", "EXDEV"]) {
		assert.equal(win32.folderInUse("x", { renameImpl: () => { throw err(code); } }), true, code);
	}
	assert.equal(win32.folderInUse("x", { renameImpl: () => { throw err("ENOENT"); } }), false);
	// The rename back is retried until it works; a folder that never comes back counts as in use.
	let n = 0;
	assert.equal(win32.folderInUse("x", { renameImpl: () => { if (n++ === 1) throw err("EBUSY"); } }), false, "real wait, then back");
	const waits = [];
	assert.equal(win32.folderInUse("x", { renameImpl: (a, b) => { if (b === "x") throw err("EBUSY"); }, wait: (ms) => waits.push(ms) }), true);
	assert.equal(waits.length, 20);
});

test("win32-in-use: the cwd and open-file lists are empty and ask each folder with the probe; holders cannot be read", async () => {
	const asked = [];
	const renameImpl = (a) => {
		asked.push(a);
		throw err("EBUSY");
	};
	const cwds = await win32.liveCwds({ renameImpl });
	const open = await win32.openFilePaths({ renameImpl });
	assert.deepEqual([[...cwds], [...open]], [[], []]);
	assert.equal(cwds.unreadableMayBeIn("D:\\wt"), true);
	assert.equal(open.unreadableMayBeIn("D:\\wt2"), true);
	assert.deepEqual(asked, ["D:\\wt", "D:\\wt2"]);
	assert.equal(await win32.fileHolders("x"), null);
});

test("win32-uv: with no holder reader the uv prune is skipped, and nothing is pruned", async () => {
	const calls = [];
	const execImpl = async (bin, args) => (calls.push(args.join(" ")), { stdout: "C:\\uv-cache\n" });
	const out = await pruneUvCache({ uvBin: "uv.exe", apply: true, execImpl, fileHolders: win32.fileHolders });
	assert.equal(out.skipped, "lock check not available");
	assert.deepEqual(calls, ["cache dir"]);
});

// ── processes ───────────────────────────────────────────────────────────────

test("win32-processes: one PowerShell call gives start times and command lines; a bad answer is null", async () => {
	const seen = [];
	const execImpl = async (bin, args, opts) => {
		seen.push({ bin, args, opts });
		return { stdout: JSON.stringify([{ p: 4, s: null, a: null }, { p: 99, s: 1_700_000_000_000, a: "node x.mjs" }]) };
	};
	assert.deepEqual(await win32.processList({ execImpl }), [
		{ startMs: 0, args: "" },
		{ startMs: 1_700_000_000_000, args: "node x.mjs" },
	]);
	assert.match(seen[0].bin, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
	assert.match(seen[0].args.at(-1), /Get-CimInstance Win32_Process/);
	assert.equal(seen[0].opts.windowsHide, true);
	assert.equal(await win32.processList({ execImpl: async () => ({ stdout: "{}" }) }), null, "not a list");
	assert.equal(await win32.processList({ execImpl: async () => ({ stdout: '[{"a":"x"}]' }) }), null, "no process id");
	assert.equal(await win32.processList({ execImpl: async () => { throw new Error("no powershell"); } }), null);
});

test("win32-kill: the critical script's tree ends with taskkill /T /F", () => {
	const calls = [];
	win32.killGroup(123, (bin, args, opts) => calls.push({ bin, args, opts }));
	assert.match(calls[0].bin, /taskkill\.exe$/);
	assert.deepEqual(calls[0].args, ["/pid", "123", "/T", "/F"]);
	assert.equal(calls[0].opts.windowsHide, true);
});

// ── sizes and deletes ───────────────────────────────────────────────────────

test("win32-sizes: the walk adds file sizes, a hard link once; a missing path is 0", async () => {
	const dir = tmp();
	mkdirSync(join(dir, "a"));
	writeFileSync(join(dir, "a", "f"), Buffer.alloc(3000, 1));
	linkSync(join(dir, "a", "f"), join(dir, "a", "same"));
	writeFileSync(join(dir, "g"), Buffer.alloc(500, 1));
	const dirBytes = (p) => Number(statSync(p, { bigint: true }).size);
	assert.equal(await win32.duBytes(dir), dirBytes(dir) + dirBytes(join(dir, "a")) + 3500);
	const sizes = await win32.childSizes(dir);
	assert.deepEqual(sizes.map((s) => s.path), [join(dir, "a"), dir]);
	assert.equal(sizes[0].bytes, dirBytes(join(dir, "a")) + 3000);
	assert.equal(await win32.duBytes(join(dir, "missing")), 0);
	assert.deepEqual(await win32.childSizes(join(dir, "missing")), []);
});

test("win32-delete: read-only files are made writable first; a file still held is 'in use, kept'", async () => {
	const dir = tmp();
	const pack = join(dir, "objects", "pack");
	mkdirSync(pack, { recursive: true });
	writeFileSync(join(pack, "p.pack"), "x");
	chmodSync(join(pack, "p.pack"), 0o444);
	win32.clearReadOnly(dir);
	assert.notEqual(statSync(join(pack, "p.pack")).mode & 0o200, 0);
	await win32.removeTree(dir);
	assert.equal(existsSync(dir), false);
	const opts = [];
	await assert.rejects(win32.removeTree("x", { clear: () => {}, rmImpl: async (p, o) => { opts.push(o); throw err("EBUSY"); } }), /^Error: in use, kept$/);
	assert.deepEqual(opts, [{ recursive: true, force: false, maxRetries: 5, retryDelay: 200 }]);
	await assert.rejects(win32.removeTree("x", { clear: () => { throw err("EPERM"); } }), /in use, kept/);
	await assert.rejects(win32.removeTree("x", { clear: () => {}, rmImpl: async () => { throw err("ENOTDIR"); } }), /ENOTDIR/);
});

// ── the scheduled task ──────────────────────────────────────────────────────

const JOB = { nodePath: "C:\\Program Files\\nodejs\\node.exe", scriptPath: "C:\\tp & co\\scripts\\claude-leftovers-cleanup.mjs", tickSec: 3600, dir: "C:\\Users\\me\\.trash-panda" };

test("win32-job-text: one tick every whole minute, no window, no admin, a run skipped while the last one runs", () => {
	const text = win32.jobPlist(JOB);
	assert.match(text, /<Interval>PT60M<\/Interval>/);
	assert.match(win32.jobPlist({ ...JOB, tickSec: 30 }), /<Interval>PT1M<\/Interval>/, "1 minute is the shortest");
	assert.match(win32.jobPlist({ ...JOB, tickSec: 61 }), /<Interval>PT2M<\/Interval>/);
	assert.match(text, /<LogonType>InteractiveToken<\/LogonType>/);
	assert.match(text, /<RunLevel>LeastPrivilege<\/RunLevel>/);
	assert.match(text, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
	assert.match(text, /<Command>[^<]*conhost\.exe<\/Command>/);
	assert.match(text, /<Arguments>--headless [^<]*cmd\.exe \/d \/s \/c &quot;&quot;C:\\Program Files\\nodejs\\node\.exe&quot; &quot;C:\\tp &amp; co\\scripts\\claude-leftovers-cleanup\.mjs&quot; tick &gt;&gt; &quot;C:\\Users\\me\\\.trash-panda[\\/]tick\.log&quot; 2&gt;&amp;1&quot;<\/Arguments>/);
	assert.equal(win32.plistPath("H"), join("H", ".trash-panda", "trash-panda-tick.xml"));
});

test("win32-job: start writes the task file as UTF-16 and registers it; a failed start puts the old one back", async () => {
	const home = tmp();
	const file = win32.plistPath(home);
	const calls = [];
	const schtasks = (args) => {
		calls.push(args.join(" "));
		return "";
	};
	const text = win32.jobPlist(JOB);
	assert.equal(await win32.startJob({ file, text, old: null, schtasks }), null);
	assert.deepEqual(calls, [`/create /tn trash-panda-tick /xml ${file} /f`]);
	assert.equal(readFileSync(file).subarray(0, 2).toString("hex"), "fffe", "UTF-16 LE with a byte order mark");
	assert.equal(win32.readJob(file), text);

	const failing = (args) => {
		calls.push(args.join(" "));
		throw Object.assign(new Error("x"), { stderr: "ERROR: Access is denied.\n" });
	};
	calls.length = 0;
	assert.equal(await win32.startJob({ file, text: "new", old: text, schtasks: failing }), "schtasks failed: ERROR: Access is denied.");
	assert.equal(win32.readJob(file), text, "the old task file is back");
	assert.equal(calls.length, 2, "and registered again");
	assert.equal(await win32.startJob({ file, text: "new", old: null, schtasks: failing }), "schtasks failed: ERROR: Access is denied.");
	assert.equal(existsSync(file), false, "no old file: none is left");
	assert.equal(win32.readJob(file), null);
	win32.removeJob(file);
});

test("win32-job: stop and status go through schtasks, and a failure is no error", async () => {
	const calls = [];
	await win32.stopJob(win32.LABEL, { schtasks: (a) => calls.push(a.join(" ")) });
	assert.equal(win32.jobLoaded({ schtasks: (a) => calls.push(a.join(" ")) }), true);
	assert.deepEqual(calls, ["/delete /tn trash-panda-tick /f", "/query /tn trash-panda-tick"]);
	const fail = () => {
		throw new Error("ERROR: The system cannot find the file specified.");
	};
	await win32.stopJob(win32.LABEL, { schtasks: fail });
	assert.equal(win32.jobLoaded({ schtasks: fail }), false);
	const seen = [];
	assert.equal(win32.defaultSchtasks(["/query"], (bin, args, opts) => (seen.push({ bin, args, opts }), "out")), "out");
	assert.match(seen[0].bin, /schtasks\.exe$/);
	assert.equal(seen[0].opts.windowsHide, true);
});

test("win32-other-jobs: the user's tasks are read for repository names; Windows' own and ours are left out", () => {
	const xml = (cmd) => `<?xml version="1.0" encoding="UTF-16"?>\r\n<Task><Actions><Exec><Command>${cmd}</Command></Exec></Actions></Task>\r\n`;
	const out = `<!-- \\Microsoft\\Windows\\Defrag\\ScheduledDefrag -->\r\n${xml("defrag.exe")}<!-- \\backup repo -->\r\n${xml("C:\\code\\app\\backup.cmd")}<!-- \\trash-panda-tick -->\r\n${xml("conhost.exe")}`;
	const jobs = win32.otherJobs({ schtasks: () => out });
	assert.deepEqual(jobs.map((j) => j.label), ["a scheduled task (\\backup repo)"]);
	assert.match(jobs[0].text, /C:\\code\\app\\backup\.cmd/);
	assert.deepEqual(win32.otherJobs({ schtasks: () => { throw new Error("denied"); } }), []);
});

// ── the shared code with the Windows part chosen ────────────────────────────

/** Run `code` (an ES module) with the Windows part chosen; its last output line is JSON. */
function asWindows(code, env = {}) {
	const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: ROOT, encoding: "utf8", timeout: 60_000, env: { ...process.env, TRASH_PANDA_PLATFORM: "win32", ...env } });
	assert.equal(r.status, 0, r.stderr);
	return JSON.parse(r.stdout.trim().split("\n").at(-1));
}

test("win32-setup: setup registers the task and shares no packages; remove deletes it; the Mac app is refused", () => {
	const home = tmp();
	const out = asWindows(
		`import { setup, remove, appLogin, sharedPackages } from "./src/setup.mjs";
		const calls = [];
		const job = { schtasks: (a) => calls.push(a.slice(0, 3).join(" ")) };
		const home = process.env.HOME;
		const dir = home + "/.trash-panda";
		const scriptPath = "C:/tp/scripts/claude-leftovers-cleanup.mjs";
		const first = await setup({ home, dir, scriptPath, tickSec: 900, repos: [], cwds: [], refreshLiveImpl: async () => {}, ...job });
		const fs = await import("node:fs");
		const again = await setup({ home, dir, scriptPath, tickSec: 900, repos: [], cwds: [], refreshLiveImpl: async () => {}, ...job });
		const shared = await sharedPackages({ home, repos: [home] });
		const on = await appLogin({ on: true, home });
		const gone = await remove({ home, dir, refreshLiveImpl: async () => {}, ...job });
		console.log(JSON.stringify({ first, again: again.changed, shared, on, gone, calls, left: fs.existsSync(dir + "/trash-panda-tick.xml") }));`,
		{ HOME: home, USERPROFILE: home },
	);
	assert.equal(out.first.ok, true, JSON.stringify(out.first));
	assert.equal(out.again, false, "a second setup with the same task changes nothing");
	assert.equal(out.shared.set.length, 0);
	assert.match(out.shared.skipped[0].reason, /^not on Windows: Claude Code is not confirmed to link folders with a junction/);
	assert.deepEqual(out.on, { ok: false, changed: false, problems: ["The app is for macOS only; there is none for Windows"] });
	assert.equal(out.gone.changed, true);
	assert.deepEqual(out.calls, ["/create /tn trash-panda-tick", "/delete /tn trash-panda-tick"]);
	assert.equal(out.left, false);
});

test("win32-rules: Chrome copies and temp entries are not on this system, and with no app the registry rules keep", () => {
	const home = tmp();
	const out = asWindows(
		`import { runLeftoversCleanup } from "./src/claude-leftovers.mjs";
		const r = await runLeftoversCleanup({ deps: { settings: {}, gh: null, uvBin: null, execImpl: async () => { throw new Error("no exec"); } } });
		console.log(JSON.stringify({ chrome: r.chrome.skipped, repos: r.repos.skipped }));`,
		{ HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming") },
	);
	assert.deepEqual(out, { chrome: "not on this system", repos: "app not installed" });
});

// ── contract tests: the real calls, on Windows only ─────────────────────────

/** A child process that sits in `cwd`, holding `file` open when one is given; resolves once it is ready. */
function sitter(cwd, file) {
	const code = `${file ? `require("node:fs").openSync(${JSON.stringify(file)}, "r");` : ""}console.log("ready");setInterval(() => {}, 1e6);`;
	const child = spawn(process.execPath, ["-e", code, "tp-contract-marker"], { cwd, stdio: ["ignore", "pipe", "ignore"] });
	return new Promise((res) => child.stdout.once("data", () => res(child)));
}

const stop = (child) => new Promise((res) => (child.once("exit", res), child.kill()));

test("win32-contract: Windows refuses the rename while a process sits in the folder or holds a file open in it", REAL, async () => {
	const base = tmp();
	const sitIn = join(base, "sit-in");
	const holds = join(base, "holds");
	const free = join(base, "free");
	for (const d of [sitIn, holds, free]) mkdirSync(join(d, "deep"), { recursive: true });
	writeFileSync(join(holds, "deep", "held.txt"), "x");
	const a = await sitter(join(sitIn, "deep"));
	const b = await sitter(base, join(holds, "deep", "held.txt"));
	try {
		assert.equal(win32.folderInUse(sitIn), true, "a working folder inside");
		assert.equal(win32.folderInUse(holds), true, "an open file inside");
		assert.equal(win32.folderInUse(free), false);
		assert.equal((await win32.liveCwds()).unreadableMayBeIn(sitIn), true);
	} finally {
		await stop(a);
		await stop(b);
	}
	assert.equal(win32.folderInUse(sitIn), false, "free once the process ends");
	assert.equal(win32.folderInUse(holds), false);
	assert.deepEqual(readdirSync(base).sort(), ["free", "holds", "sit-in"], "every folder is back under its own name");
	assert.equal(win32.folderInUse(join(base, "missing")), false);
});

test("win32-contract: PowerShell lists this test's child with its command line and a start time of about now", REAL, async () => {
	const child = await sitter(tmp());
	try {
		const procs = await win32.processList();
		const mine = procs.find((p) => p.args.includes("tp-contract-marker"));
		assert.ok(mine, "the child's command line is listed");
		assert.ok(Math.abs(mine.startMs - Date.now()) < 120_000, `start time ${new Date(mine.startMs).toISOString()} is about now`);
	} finally {
		await stop(child);
	}
});

test("win32-contract: statfs on the home drive's root, the walk matches the files written, and npm runs with no shell", REAL, async () => {
	const d = win32.diskSpace(win32.DATA_VOLUME);
	assert.ok(d.totalBytes > 0 && d.freeBytes >= 0 && d.freePct >= 0 && d.freePct <= 100, JSON.stringify(d));
	const dir = tmp();
	writeFileSync(join(dir, "f"), Buffer.alloc(12345, 1));
	assert.equal(await win32.duBytes(dir), Number(statSync(dir, { bigint: true }).size) + 12345);
	const [node, ...args] = win32.npmCommand(process.execPath);
	assert.equal(node, process.execPath, "npm runs through node, not npm.cmd");
	assert.match(execFileSync(node, [...args, "--version"], { encoding: "utf8" }).trim(), /^\d+\.\d+\.\d+/);
	assert.match(win32.findBin("git", []) ?? "", /git\.exe$/i, "git is found on PATH with PATHEXT");
});

test("win32-contract: a read-only git pack goes; a folder a process sits in is 'in use, kept'", REAL, async () => {
	const dir = tmp();
	const repo = join(dir, "repo");
	mkdirSync(repo);
	execFileSync("git", ["init", "-q", repo]);
	writeFileSync(join(repo, "a.txt"), "a\n");
	execFileSync("git", ["-C", repo, "add", "."]);
	execFileSync("git", ["-C", repo, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "a"]);
	execFileSync("git", ["-C", repo, "gc", "-q"]);
	await win32.removeTree(repo);
	assert.equal(existsSync(repo), false);
	const busy = join(dir, "busy");
	mkdirSync(busy);
	const child = await sitter(busy);
	try {
		await assert.rejects(win32.removeTree(busy, { rmImpl: (p, o) => import("node:fs/promises").then((fs) => fs.rm(p, { ...o, maxRetries: 1, retryDelay: 50 })) }), /in use, kept/);
		assert.equal(existsSync(busy), true);
	} finally {
		await stop(child);
	}
});

test("win32-contract: taskkill ends a process and the one it started", REAL, async () => {
	const code = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" }); console.log(c.pid); setInterval(() => {}, 1e6);`;
	const parent = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "ignore"] });
	const childPid = Number(await new Promise((res) => parent.stdout.once("data", (d) => res(String(d).trim()))));
	const exited = new Promise((res) => parent.once("exit", res));
	win32.killGroup(parent.pid);
	await exited;
	const alive = (pid) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	for (let i = 0; i < 50 && alive(childPid); i++) await new Promise((r) => setTimeout(r, 100));
	assert.equal(alive(childPid), false, "the grandchild is gone too");
});

test("win32-contract: schtasks registers the task with no admin, reads it back, lists it apart from ours, and deletes it", REAL, async () => {
	const home = tmp();
	const file = win32.plistPath(home);
	const text = win32.jobPlist({ nodePath: process.execPath, scriptPath: join(ROOT, "scripts", "claude-leftovers-cleanup.mjs"), tickSec: 3600, dir: join(home, ".trash-panda") });
	try {
		assert.equal(await win32.startJob({ file, text, old: null }), null);
		assert.equal(win32.jobLoaded(), true);
		const query = execFileSync("schtasks", ["/query", "/tn", win32.LABEL, "/xml"], { encoding: "utf8" });
		assert.match(query, /<Interval>(PT60M|PT1H)<\/Interval>/, "Task Scheduler may write 60 minutes as one hour");
		assert.match(query, /conhost\.exe/);
		assert.equal(win32.otherJobs().some((j) => j.label.includes("trash-panda-tick")), false, "ours is not another job");
	} finally {
		await win32.stopJob(win32.LABEL);
	}
	assert.equal(win32.jobLoaded(), false);
});

test("win32-contract: the task's action runs the tick with no window and appends its output to tick.log", REAL, async () => {
	const dir = tmp();
	const scriptPath = join(dir, "tick probe.mjs");
	writeFileSync(scriptPath, "console.log(`ran ${process.argv[2]}`);\n");
	const text = win32.jobPlist({ nodePath: process.execPath, scriptPath, tickSec: 60, dir });
	const unxml = (s) => s.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
	const command = unxml(/<Command>([^<]*)<\/Command>/.exec(text)[1]);
	const args = unxml(/<Arguments>([^<]*)<\/Arguments>/.exec(text)[1]);
	const log = join(dir, "tick.log");
	const waitLog = () => {
		for (let i = 0; i < 300 && !existsSync(log); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		return existsSync(log);
	};
	// Task Scheduler hands the arguments over as one command line, as written, with no console of its own.
	const r = spawnSync(command, [args], { windowsVerbatimArguments: true, stdio: "ignore", timeout: 60_000 });
	const byHand = waitLog();
	// And the task itself, started at once.
	let byTask = null;
	if (!byHand) {
		const file = join(dir, "task.xml");
		try {
			await win32.startJob({ file, text, old: null });
			execFileSync("schtasks", ["/run", "/tn", win32.LABEL]);
			byTask = waitLog();
			byTask = [byTask, execFileSync("schtasks", ["/query", "/tn", win32.LABEL, "/v", "/fo", "list"], { encoding: "utf8" })];
		} catch (e) {
			byTask = String(e);
		} finally {
			await win32.stopJob(win32.LABEL);
		}
	}
	assert.ok(byHand, JSON.stringify({ command, args, status: r.status, byTask }));
	assert.equal(readFileSync(log, "utf8").trim(), "ran tick");
});
