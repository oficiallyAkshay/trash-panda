/**
 * test/platform-linux.test.mjs — the Linux part of the platform module
 * (src/platform/linux.mjs). Two kinds of test:
 *
 *   - unit tests, on every system: a made-up /proc tree, the unit texts the
 *     job writes, and a fake systemctl and loginctl;
 *   - contract tests, on Linux only: the real /proc, statfs, the folder walk
 *     against GNU du, PATH and loginctl, each checked against a process or a
 *     folder this test makes.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import * as linux from "../src/platform/linux.mjs";

// The made-up /proc needs POSIX links and modes, so this file's tests skip on Windows.
const test = process.platform === "win32" ? (name, ...rest) => nodeTest(name, { skip: "the Linux part's tests need POSIX links and modes" }, rest.at(-1)) : nodeTest;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const onLinux = process.platform === "linux";
const REAL = { skip: !onLinux && "real calls need Linux" };
// A folder nobody else may read stays readable to root, so the refusal cases need another user.
const NOT_ROOT = { skip: process.getuid?.() === 0 && "root reads every file" };
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "tp-linux-")));
const UID = process.getuid?.();

/** A made-up /proc: `procs` maps a pid to { stat, cwd, exe, fds, maps, cmdline, closed }. */
function fakeProc(procs, { btime = "btime 1000\n" } = {}) {
	const root = join(tmp(), "proc");
	mkdirSync(root);
	writeFileSync(join(root, "stat"), `cpu 1 2 3\n${btime}`);
	writeFileSync(join(root, "self"), "not a pid");
	for (const [pid, p] of Object.entries(procs)) {
		const dir = join(root, pid);
		mkdirSync(join(dir, "fd"), { recursive: true });
		if (p.stat !== undefined) writeFileSync(join(dir, "stat"), p.stat);
		if (p.cwd) symlinkSync(p.cwd, join(dir, "cwd"));
		if (p.exe) symlinkSync(p.exe, join(dir, "exe"));
		for (const [fd, to] of Object.entries(p.fds ?? {})) symlinkSync(to, join(dir, "fd", fd));
		writeFileSync(join(dir, "maps"), p.maps ?? "");
		writeFileSync(join(dir, "cmdline"), p.cmdline ?? "");
		if (p.closed) chmodSync(join(dir, "fd"), 0o000);
	}
	return root;
}

// One stat line: pid (comm) state ppid ... starttime (field 22).
const statLine = (pid, comm, ppid, start = 500, tty = 0) => `${pid} (${comm}) S ${ppid} 0 0 ${tty} ${Array.from({ length: 14 }, () => "0").join(" ")} ${start} 0 0\n`;

// ── the made-up /proc ───────────────────────────────────────────────────────

test("linux-stat: the comm may hold spaces and brackets; a line that does not parse throws", () => {
	assert.deepEqual(linux.parseStat(statLine(7, "my (odd) proc", 3, 4321, 34817)), { ppid: 3, comm: "my (odd) proc", tty: 34817, startTicks: 4321 });
	assert.throws(() => linux.parseStat("garbage"), /unreadable stat/);
});

test("linux-proc: working folders, open files and mapped files from /proc, sockets and gone processes left out", async () => {
	const root = fakeProc({
		100: { stat: statLine(100, "node", 1), cwd: "/work/a", exe: "/usr/bin/node", fds: { 0: "/work/a/file", 1: "socket:[12]", 2: "/work/b/old (deleted)" }, maps: "7f00-7f01 r-xp 0 08:01 42      /lib/x.so\n7f01-7f02 rw-p 0 00:00 0 \n", cmdline: "node\0-e\0x\0" },
		// gone between the listing and the read: no stat
		101: {},
		// a zombie: no working folder
		102: { stat: statLine(102, "z", 1) },
	});
	const cwds = await linux.liveCwds({ procRoot: root });
	assert.deepEqual([...cwds], ["/work/a"]);
	assert.equal(cwds.unreadableMayBeIn("/anywhere"), false);
	const open = await linux.openFilePaths({ procRoot: root });
	assert.deepEqual([...open].sort(), ["/lib/x.so", "/usr/bin/node", "/work/a", "/work/a/file", "/work/b/old"]);
	assert.deepEqual(await linux.fileHolders("/work/a/file", { procRoot: root }), [{ pid: "100", command: "node" }]);
	assert.deepEqual(await linux.fileHolders("/work/a/none", { procRoot: root }), []);
});

test("linux-proc: /proc that cannot be read, or a stat that does not parse, is null (keep everything)", async () => {
	assert.equal(await linux.liveCwds({ procRoot: "/no/such/proc" }), null);
	assert.equal(await linux.openFilePaths({ procRoot: "/no/such/proc" }), null);
	assert.deepEqual(await linux.fileHolders("/x/.lock", { procRoot: "/no/such/proc" }), [{ pid: "?", command: linux.PROCESSES_FAILED }]);
	const bad = fakeProc({ 5: { stat: "garbage", cwd: "/w" } });
	assert.equal(await linux.liveCwds({ procRoot: bad }), null);
});

test("linux-unreadable: another user's process may be in each folder others can reach, never in a private one", NOT_ROOT, async () => {
	const priv = tmp();
	chmodSync(priv, 0o700);
	const root = fakeProc({ 100: { stat: statLine(100, "mine", 1), cwd: "/w" }, 200: { stat: statLine(200, "theirs", 1), closed: true } });
	const statImpl = (p) => (p === join(root, "200") ? { uid: UID + 1 } : statSync(p));
	const open = await linux.openFilePaths({ procRoot: root, statImpl });
	assert.deepEqual([...open], ["/w"]);
	assert.equal(open.unreadableMayBeIn(priv), false);
	assert.equal(open.unreadableMayBeIn("/"), true);
	const holders = await linux.fileHolders("/.lock", { procRoot: root, statImpl });
	assert.deepEqual(holders.at(-1), { pid: "?", command: "a process that could not be read" });
	assert.deepEqual(await linux.fileHolders(join(priv, ".lock"), { procRoot: root, statImpl }), []);
});

test("linux-unreadable: one our process started (sudo) may be in any folder with a terminal, else in our process's folder", NOT_ROOT, async () => {
	const priv = tmp();
	chmodSync(priv, 0o700);
	const work = join(priv, "work");
	mkdirSync(work);
	const other = tmp();
	chmodSync(other, 0o700);
	const asRoot = (root, pids) => (p) => (pids.some((pid) => p === join(root, pid)) ? { uid: 0 } : statSync(p));
	// 300 runs as root, started by our shell 100 at a terminal: sudo -s, which may cd anywhere.
	const tty = fakeProc({ 100: { stat: statLine(100, "sh", 1, 500, 34817), cwd: work }, 300: { stat: statLine(300, "sudo", 100, 500, 34817), closed: true } });
	assert.equal((await linux.openFilePaths({ procRoot: tty, statImpl: asRoot(tty, ["300"]) })).unreadableMayBeIn(other), true);
	// No terminal (an agent's sudo, sudo -> its command): in the folder our process 100 was in, and below.
	const bg = fakeProc({ 100: { stat: statLine(100, "agent", 1), cwd: work }, 300: { stat: statLine(300, "sudo", 100), closed: true }, 301: { stat: statLine(301, "job", 300), closed: true } });
	const open = await linux.openFilePaths({ procRoot: bg, statImpl: asRoot(bg, ["300", "301"]) });
	assert.equal(open.unreadableMayBeIn(priv), true, "the folder holding our process's folder");
	assert.equal(open.unreadableMayBeIn(work), true, "our process's folder");
	assert.equal(open.unreadableMayBeIn(join(work, "gone")), false, "a folder below it that is gone");
	assert.equal(open.unreadableMayBeIn(other), false, "a private folder elsewhere");
	// 400 is ours and hides its files, started by our shell 100 at a terminal.
	const own = fakeProc({ 100: { stat: statLine(100, "sh", 1, 500, 34817), cwd: work }, 400: { stat: statLine(400, "agent", 100, 500, 34817), closed: true } });
	assert.equal((await linux.openFilePaths({ procRoot: own })).unreadableMayBeIn(other), true);
});

test("linux-unreadable: one of ours with no readable process of ours above it (systemd --user) is placed like another user's", NOT_ROOT, async () => {
	const priv = tmp();
	chmodSync(priv, 0o700);
	// 1 is root's and unreadable; 1353 (systemd --user) and 1389 ((sd-pam)) are ours and hide their files.
	const root = fakeProc({ 1: { stat: statLine(1, "systemd", 0), closed: true }, 1353: { stat: statLine(1353, "systemd", 1), closed: true }, 1389: { stat: statLine(1389, "(sd-pam)", 1353), closed: true } });
	const statImpl = (p) => (p === join(root, "1") ? { uid: 0 } : statSync(p));
	const open = await linux.openFilePaths({ procRoot: root, statImpl });
	assert.equal(open.unreadableMayBeIn(priv), false);
	assert.equal(open.unreadableMayBeIn("/"), true);
});

test("linux-private: a folder is private when one folder on its path is ours and shut to others", () => {
	const priv = tmp();
	chmodSync(priv, 0o700);
	assert.equal(linux.isPrivate(join(priv, "gone", "deeper")), true);
	const stat = (mode, gid = 5) => () => ({ uid: UID, mode, gid });
	assert.equal(linux.isPrivate("/a/b", { uid: UID, gid: 5, statImpl: stat(0o750) }), true, "our own group may enter");
	assert.equal(linux.isPrivate("/a/b", { uid: UID, gid: 6, statImpl: stat(0o750) }), false, "another group may enter");
	assert.equal(linux.isPrivate("/a/b", { uid: UID, statImpl: stat(0o755) }), false);
	assert.equal(linux.isPrivate("/a/b", { uid: UID, statImpl: () => assert.fail("unreadable") }), false);
});

test("linux-processes: start times from btime and clock ticks, command lines from cmdline", async () => {
	const root = fakeProc({ 100: { stat: statLine(100, "node", 1, 250), cmdline: "node\0-e\0x\0" }, 101: {} });
	assert.deepEqual(await linux.processList({ procRoot: root }), [{ startMs: 1_000_000 + 2_500, args: "node -e x" }]);
	assert.equal(await linux.processList({ procRoot: fakeProc({}, { btime: "" }) }), null);
	assert.equal(await linux.processList({ procRoot: fakeProc({ 9: { stat: "garbage" } }) }), null);
	assert.equal(await linux.processList({ procRoot: "/no/such/proc" }), null);
});

// ── sizes ───────────────────────────────────────────────────────────────────

test("linux-sizes: a hard link counts once, a missing path is 0, and each child folder gets its size", async () => {
	const dir = tmp();
	mkdirSync(join(dir, "a"));
	mkdirSync(join(dir, "b"));
	writeFileSync(join(dir, "a", "f"), Buffer.alloc(64 * 1024, 1));
	linkSync(join(dir, "a", "f"), join(dir, "b", "same"));
	symlinkSync("/", join(dir, "link"));
	const blocks = (p) => statSync(p).blocks * 512;
	const file = blocks(join(dir, "a", "f"));
	const total = await linux.duBytes(dir);
	assert.equal(total, blocks(dir) + blocks(join(dir, "a")) + blocks(join(dir, "b")) + file + (await linux.duBytes(join(dir, "link"))));
	assert.equal(await linux.duBytes(join(dir, "none")), 0);
	const sizes = Object.fromEntries((await linux.childSizes(dir)).map((s) => [s.path, s.bytes]));
	assert.deepEqual(Object.keys(sizes).sort(), [dir, join(dir, "a"), join(dir, "b")]);
	assert.equal(sizes[join(dir, "a")] + sizes[join(dir, "b")], blocks(join(dir, "a")) + blocks(join(dir, "b")) + file);
	assert.equal(sizes[dir], total);
	assert.deepEqual(await linux.childSizes(join(dir, "none")), []);
});

test("linux-sizes: a folder that cannot be listed counts its own blocks only", NOT_ROOT, async () => {
	const dir = tmp();
	mkdirSync(join(dir, "shut"));
	writeFileSync(join(dir, "shut", "f"), Buffer.alloc(64 * 1024, 1));
	chmodSync(join(dir, "shut"), 0o000);
	assert.equal(await linux.duBytes(join(dir, "shut")), statSync(join(dir, "shut")).blocks * 512);
});

// ── folders and binaries ────────────────────────────────────────────────────

test("linux-folders: scratch in CLAUDE_CODE_TMPDIR, no Chrome copies, case-sensitive keys and no registry without the app", () => {
	assert.equal(linux.scratchRoot({ CLAUDE_CODE_TMPDIR: "/x" }), `/x/claude-${UID}`);
	assert.equal(linux.scratchRoot({}), join(tmpdir(), `claude-${UID}`));
	assert.equal(linux.chromeCopyRoots(), null);
	assert.equal(linux.userTempDir(), null);
	assert.equal(linux.CHROME_ROOT_RE.test("/private/var/folders/ab/c/X/com.google.Chrome.code_sign_clone"), false);
	assert.equal(linux.pathKey("/A/b"), "/A/b");
	const home = tmp();
	assert.equal(linux.worktreeRegistryPath(home), null);
	mkdirSync(join(home, ".config", "Claude"), { recursive: true });
	assert.equal(linux.worktreeRegistryPath(home), join(home, ".config", "Claude", "git-worktrees.json"));
	assert.deepEqual(linux.appDirs(), []);
	assert.deepEqual(linux.tempRoots(), ["/tmp", "/var/tmp", "/dev/shm"]);
});

test("linux-dev-caches: npx, pre-commit, gh and the Go module cache are developer caches", () => {
	const home = process.env.HOME;
	const cache = process.env.XDG_CACHE_HOME || join(home, ".cache");
	const want = [join(home, ".npm/_cacache"), join(home, ".npm/_npx"), join(cache, "pre-commit"), join(cache, "gh"), join(cache, "go-build"), join(home, "go/pkg/mod"), join(cache, "org.swift.swiftpm")];
	assert.deepEqual(linux.devCacheDirs, want);
	assert.equal(linux.goModCacheDir({ GOPATH: "/g:/h" }), "/g/pkg/mod");
	assert.equal(linux.findGo({ existsSyncImpl: (p) => p === "/usr/local/go/bin/go", env: {} }), "/usr/local/go/bin/go");
});

test("linux-binaries: uv is searched on PATH first, then the usual folders", () => {
	const there = new Set(["/opt/x/bin/uv", "/usr/local/bin/uv"]);
	const existsSyncImpl = (p) => there.has(p);
	assert.equal(linux.findUv({ existsSyncImpl, env: { PATH: "relative:/opt/x/bin" } }), "/opt/x/bin/uv");
	assert.equal(linux.findUv({ existsSyncImpl, env: {} }), "/usr/local/bin/uv");
	assert.equal(linux.findUv({ existsSyncImpl: () => false, env: {} }), null);
});

// ── the background job ──────────────────────────────────────────────────────

const JOB = { nodePath: "/opt/node 22/bin/node", scriptPath: "/opt/tp/cli.mjs", tickSec: 600, dir: "/home/u/.trash-panda" };

test("linux-job-text: the service runs one tick through sh, the timer repeats it; $ and % are escaped for systemd", () => {
	const text = linux.jobPlist(JOB);
	assert.equal(
		text,
		`[Unit]
Description=trash-panda cleanup tick

[Service]
Type=oneshot
ExecStart=/bin/sh -c "m=; [ -x \\"$$0\\" ] || m=\\"$$0\\"; [ -f \\"$$1\\" ] || m=\\"$$1\\"; [ -z \\"$$m\\" ] || { echo \\"$$(date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ) trash-panda job: $$m is missing; run setup again from the installed copy\\" >&2; exit 0; }; exec \\"$$0\\" \\"$$1\\" tick" "/opt/node 22/bin/node" "/opt/tp/cli.mjs"
Environment=PATH=/usr/local/bin:/usr/bin:/bin
StandardOutput=append:/home/u/.trash-panda/tick.log
StandardError=append:/home/u/.trash-panda/tick.log

# ---- the timer ----
[Unit]
Description=trash-panda cleanup tick, every 600 s

[Timer]
OnActiveSec=600s
OnUnitActiveSec=600s
AccuracySec=1s

[Install]
WantedBy=timers.target
`,
	);
	assert.equal(linux.plistPath("/home/u"), "/home/u/.config/systemd/user/trash-panda-tick.service");
});

test("linux-job: start writes both units and starts the timer; a failed start puts the old ones back", async () => {
	const home = tmp();
	const file = linux.plistPath(home);
	const timer = join(home, ".config/systemd/user/trash-panda-tick.timer");
	const calls = [];
	const ok = (args) => calls.push(args.join(" "));
	assert.equal(linux.readJob(file), null);
	const text = linux.jobPlist(JOB);
	assert.equal(await linux.startJob({ file, text, old: null, systemctl: ok }), null);
	assert.deepEqual(calls, ["daemon-reload", "enable trash-panda-tick.timer", "restart trash-panda-tick.timer"]);
	assert.equal(linux.readJob(file), text);
	assert.match(readFileSync(timer, "utf8"), /^OnUnitActiveSec=600s$/m);

	calls.length = 0;
	const failing = (args) => {
		calls.push(args.join(" "));
		if (args[0] === "enable") throw Object.assign(new Error("Command failed"), { stderr: "Failed to connect to bus\n" });
	};
	const newer = linux.jobPlist({ ...JOB, tickSec: 60 });
	assert.equal(await linux.startJob({ file, text: newer, old: text, systemctl: failing }), "systemctl --user failed: Failed to connect to bus");
	assert.equal(linux.readJob(file), text, "the old units are back");
	assert.deepEqual(calls, ["daemon-reload", "enable trash-panda-tick.timer", "daemon-reload", "restart trash-panda-tick.timer"]);

	const fresh = tmp();
	const thrown = () => {
		throw new Error("no systemctl");
	};
	assert.equal(await linux.startJob({ file: linux.plistPath(fresh), text, old: null, systemctl: thrown }), "systemctl --user failed: no systemctl");
	assert.equal(existsSync(linux.plistPath(fresh)), false);

	// A service with no timer reads as different, so setup writes both again.
	linux.removeJob(file);
	writeFileSync(file, "x");
	assert.notEqual(linux.readJob(file), text);
	linux.removeJob(file);
	assert.equal(existsSync(file) || existsSync(timer), false);
});

test("linux-job: stop and status go through systemctl, and a failure is no error", async () => {
	const calls = [];
	await linux.stopJob(linux.LABEL, { systemctl: (a) => calls.push(a.join(" ")) });
	await linux.stopJob(linux.LABEL, { systemctl: () => assert.fail("down") });
	assert.deepEqual(calls, ["disable --now trash-panda-tick.timer"]);
	assert.equal(linux.jobLoaded({ systemctl: () => "" }), true);
	assert.equal(linux.jobLoaded({ systemctl: () => assert.fail("inactive") }), false);
	const seen = [];
	const execImpl = (bin, args) => (seen.push([bin, ...args].join(" ")), "out");
	assert.equal(linux.defaultSystemctl(["is-active", "x"], execImpl), "out");
	assert.equal(linux.defaultLoginctl(["show-user", "1"], execImpl), "out");
	assert.deepEqual(seen, ["systemctl --user is-active x", "loginctl show-user 1"]);
});

test("linux-linger: setup says whether the job keeps running after logout", () => {
	assert.deepEqual(linux.jobNotes({ loginctl: () => "Linger=yes\n" }), ["Lingering is on, so the job keeps running after you log out."]);
	assert.deepEqual(linux.jobNotes({ loginctl: () => "Linger=no\n" }), ["Lingering is off, so the job stops when you log out. To keep it running, run: loginctl enable-linger"]);
	assert.match(linux.jobNotes({ loginctl: () => assert.fail("no loginctl") })[0], /^Lingering could not be read \(loginctl\)/);
});

test("linux-other-jobs: the other user units are read for repository names; ours and folders are not", NOT_ROOT, () => {
	const home = tmp();
	const dir = join(home, ".config/systemd/user");
	mkdirSync(join(dir, "timers.target.wants"), { recursive: true });
	writeFileSync(join(dir, "trash-panda-tick.service"), "ours");
	writeFileSync(join(dir, "trash-panda-tick.timer"), "ours");
	writeFileSync(join(dir, "build.service"), "ExecStart=/repo/x");
	writeFileSync(join(dir, "shut.service"), "secret");
	chmodSync(join(dir, "shut.service"), 0o000);
	assert.deepEqual(
		linux.otherJobs({ home }).sort((a, b) => a.label.localeCompare(b.label)),
		[
			{ label: "a systemd user unit (build.service)", text: "ExecStart=/repo/x" },
			{ label: "a systemd user unit (shut.service)", text: "" },
		],
	);
	assert.deepEqual(linux.otherJobs({ home: tmp() }), []);
});

// ── the rest of trash-panda with the Linux part chosen ──────────────────────

/** Run `code` (an ES module body) with the Linux part chosen; its last stdout line is JSON. */
function asLinux(code, env = {}) {
	const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: ROOT, encoding: "utf8", timeout: 60_000, env: { ...process.env, TRASH_PANDA_PLATFORM: "linux", ...env } });
	assert.equal(r.status, 0, r.stderr);
	return JSON.parse(r.stdout.trim().split("\n").at(-1));
}

test("linux-setup: setup writes both units, names the linger state, and remove takes both out; the Mac app is refused", () => {
	const home = tmp();
	const out = asLinux(
		`import { setup, remove, appLogin } from "./src/setup.mjs";
		const calls = [];
		const job = { systemctl: (a) => calls.push(a.join(" ")), loginctl: () => "Linger=no\\n" };
		const home = process.env.HOME;
		const dir = home + "/.trash-panda";
		const first = await setup({ home, dir, scriptPath: "/opt/tp/scripts/claude-leftovers-cleanup.mjs", tickSec: 900, repos: [], cwds: [], refreshLiveImpl: async () => {}, ...job });
		const fs = await import("node:fs");
		const units = fs.readdirSync(home + "/.config/systemd/user").sort();
		const again = await setup({ home, dir, scriptPath: "/opt/tp/scripts/claude-leftovers-cleanup.mjs", tickSec: 900, repos: [], cwds: [], refreshLiveImpl: async () => {}, ...job });
		const on = await appLogin({ on: true, home });
		const off = await appLogin({ on: false, home });
		const gone = await remove({ home, dir, refreshLiveImpl: async () => {}, ...job });
		console.log(JSON.stringify({ first, units, again: again.changed, on, off, gone, calls, left: fs.readdirSync(home + "/.config/systemd/user") }));`,
		{ HOME: home },
	);
	assert.equal(out.first.ok, true);
	assert.deepEqual(out.first.notes, ["Lingering is off, so the job stops when you log out. To keep it running, run: loginctl enable-linger"]);
	assert.deepEqual(out.units, ["trash-panda-tick.service", "trash-panda-tick.timer"]);
	assert.equal(out.again, false, "a second setup with the same units changes nothing");
	assert.deepEqual(out.on, { ok: false, changed: false, problems: ["The app is for macOS only; there is none for Linux"] });
	assert.deepEqual(out.off, { ok: true, changed: false, problems: [] });
	assert.equal(out.gone.changed, true);
	assert.deepEqual(out.calls, ["daemon-reload", "enable trash-panda-tick.timer", "restart trash-panda-tick.timer", "disable --now trash-panda-tick.timer"]);
	assert.deepEqual(out.left, []);
});

test("linux-rules: the Chrome-copy rule is not on this system, and with no app the registry rules keep", () => {
	const home = tmp();
	const out = asLinux(
		`import { runLeftoversCleanup } from "./src/claude-leftovers.mjs";
		const r = await runLeftoversCleanup({ deps: { settings: {}, uvBin: null, execImpl: async () => { throw new Error("no exec"); } } });
		console.log(JSON.stringify({ chrome: r.chrome.skipped, repos: r.repos.skipped, temp: r.temp.skipped }));`,
		{ HOME: home, XDG_CONFIG_HOME: "" },
	);
	assert.deepEqual(out, { chrome: "not on this system", repos: "app not installed", temp: null });
});

// ── contract tests: the real calls, on Linux only ───────────────────────────

/** A child process that sits in `cwd`, holding `file` open when one is given; resolves once it is ready. */
function sitter(cwd, file) {
	const code = `${file ? `require("node:fs").openSync(${JSON.stringify(file)}, "r");` : ""}console.log("ready");setInterval(() => {}, 1e6);`;
	const child = spawn(process.execPath, ["-e", code, "tp-contract-marker"], { cwd, stdio: ["ignore", "pipe", "ignore"] });
	return new Promise((res) => child.stdout.once("data", () => res(child)));
}

const stop = (child) => new Promise((res) => (child.once("exit", res), child.kill("SIGKILL")));

test("linux-contract: /proc names the working folder and the open file of a live process, and drops them once it ends", REAL, async () => {
	const dir = tmp();
	chmodSync(dir, 0o700);
	const file = join(dir, "held");
	writeFileSync(file, "x");
	const child = await sitter(dir, file);
	try {
		const cwds = await linux.liveCwds();
		assert.ok(cwds.includes(dir), "the working folder is listed");
		assert.ok(cwds.includes(realpathSync(process.cwd())), "this test's own working folder is listed");
		assert.equal(cwds.unreadableMayBeIn(dir), false, "no other user reaches a private folder");
		const open = await linux.openFilePaths();
		assert.ok(open.includes(file), "the open file is listed");
		assert.ok(open.includes(realpathSync(process.execPath)), "the running program is listed");
		assert.deepEqual((await linux.fileHolders(file)).map((h) => h.pid), [String(child.pid)]);
		const procs = await linux.processList();
		const mine = procs.find((p) => p.args.includes("tp-contract-marker"));
		assert.ok(mine, "the child's command line is listed");
		assert.ok(Math.abs(mine.startMs - Date.now()) < 60_000, `start time ${new Date(mine.startMs).toISOString()} is about now`);
	} finally {
		await stop(child);
	}
	assert.equal((await linux.liveCwds()).includes(dir), false);
	assert.equal((await linux.openFilePaths()).includes(file), false);
});

test("linux-contract: free space comes from statfs on the home folder's file system", REAL, () => {
	const d = linux.diskSpace(linux.DATA_VOLUME);
	assert.ok(d.totalBytes > 0 && d.freeBytes >= 0 && d.freePct >= 0 && d.freePct <= 100, JSON.stringify(d));
});

test("linux-contract: the folder walk gives the size GNU du gives, hard links once", REAL, async () => {
	const dir = tmp();
	mkdirSync(join(dir, "a"));
	mkdirSync(join(dir, "b"));
	writeFileSync(join(dir, "a", "f"), Buffer.alloc(300 * 1024, 7));
	// In one folder, so which folder du credits the shared blocks to does not matter.
	linkSync(join(dir, "a", "f"), join(dir, "a", "same"));
	writeFileSync(join(dir, "b", "g"), Buffer.alloc(40 * 1024, 7));
	writeFileSync(join(dir, "top"), "x");
	const du = (...args) => execFileSync("du", args, { encoding: "utf8" });
	assert.equal(Math.ceil((await linux.duBytes(dir)) / 1024), Number.parseInt(du("-sk", dir), 10));
	const want = du("-k", "-d", "1", dir)
		.trim()
		.split("\n")
		.map((l) => l.split("\t"))
		.map(([kb, p]) => [p, Number(kb)])
		.sort();
	const got = (await linux.childSizes(dir)).map((s) => [s.path, Math.ceil(s.bytes / 1024)]).sort();
	assert.deepEqual(got, want);
});

test("linux-contract: uv is found on PATH as the shell finds it, a private folder is private, and loginctl answers", REAL, () => {
	const shell = spawnSync("sh", ["-c", "command -v uv"], { encoding: "utf8" }).stdout.trim();
	assert.equal(linux.findUv(), shell || linux.findUv({ env: {} }));
	const dir = tmp();
	chmodSync(dir, 0o700);
	assert.equal(linux.isPrivate(dir), true);
	assert.equal(linux.isPrivate("/tmp"), false);
	assert.equal(linux.jobNotes().length, 1);
	assert.equal(typeof linux.jobLoaded(), "boolean");
});
