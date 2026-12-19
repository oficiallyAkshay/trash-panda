/**
 * test/setup.test.mjs — tests for src/setup.mjs, the one-time wiring of the
 * scheduled job, the session-start hook and the shared dependency folders.
 *
 * Everything runs in temp dirs with an injected launchctl; real git is used for
 * the shared-package checks, and the job and hook commands are run for real
 * with launchd's default PATH.
 * Features: setup-command, shared-packages.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../scripts/claude-leftovers-cleanup.mjs";
import { APP_NAME } from "../src/metrics.mjs";
import { APP_LABEL, LABEL, appLogin, appPlistPath, defaultLaunchctl, defaultRefreshLive, hookCommand, jobPlist, plistPath, remove, setup, sharedPackages } from "../src/setup.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROBE = join(HERE, "fixtures", "job-probe.mjs");
const SCRIPT = join(HERE, "..", "scripts", "claude-leftovers-cleanup.mjs");
const NODE = "/usr/local/bin/node";
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "tp-setup-")));
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const writeJson = (p, v) => {
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
};

/** A temp home with fake launchctl and a fake refreshLive that records what it saw. */
function makeEnv({ failBootstrap = false, failBootout = false } = {}) {
	const home = tmp();
	const dir = join(home, ".trash-panda");
	const calls = [];
	const refreshes = [];
	const launchctl = (args) => {
		calls.push(args.join(" "));
		if (failBootstrap && args[0] === "bootstrap") throw new Error("bootstrap refused");
		if (failBootout && args[0] === "bootout") throw new Error("not loaded");
	};
	const refreshLiveImpl = async (o) => {
		refreshes.push({ dir: o.dir, setupJson: existsSync(join(o.dir, "setup.json")) });
	};
	const scriptPath = join(home, "scripts", "claude-leftovers-cleanup.mjs");
	const opts = { home, dir, nodePath: NODE, scriptPath, uid: 501, launchctl, tickSec: 600, refreshLiveImpl, repos: [], cwds: [] };
	return { home, dir, calls, refreshes, opts, claude: join(home, ".claude", "settings.json"), plist: plistPath(home) };
}

/** The strings of the ProgramArguments array in a job plist, unescaped. */
function plistArgs(xml) {
	const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml)[1];
	return [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
}

test("setup-and-remove-keep-the-persons-settings", async () => {
	const e = makeEnv();
	const original = {
		model: "opus",
		permissions: { allow: ["Read"] },
		hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }], Stop: [{ hooks: [{ type: "command", command: "echo bye" }] }] },
	};
	writeJson(e.claude, original);

	const first = await setup(e.opts);
	assert.deepEqual(first, { ok: true, changed: true, problems: [] });
	const after = readJson(e.claude);
	assert.equal(after.hooks.SessionStart.length, 2);
	assert.deepEqual(after.hooks.SessionStart[0], original.hooks.SessionStart[0]);
	assert.deepEqual(after.hooks.Stop, original.hooks.Stop);
	assert.equal(after.model, "opus");
	assert.deepEqual(after.permissions, original.permissions);
	assert.equal(after.hooks.SessionStart[1].hooks[0].command, hookCommand(NODE, e.opts.scriptPath));
	assert.equal(after.hooks.SessionEnd.length, 1);
	assert.match(after.hooks.SessionEnd[0].hooks[0].command, /session-end/);
	assert.equal(after.hooks.SessionEnd[0].matcher, undefined);
	assert.deepEqual(readJson(join(e.dir, "settings.json")), { preview: true });
	assert.deepEqual(readJson(join(e.dir, "setup.json")).command, [NODE, e.opts.scriptPath]);
	assert.deepEqual(e.calls, [`bootout gui/501/${LABEL}`, `bootstrap gui/501 ${e.plist}`]);
	assert.deepEqual(e.refreshes, [{ dir: e.dir, setupJson: true }]);

	const text = readFileSync(e.claude, "utf8");
	const second = await setup(e.opts);
	assert.deepEqual(second, { ok: true, changed: false, problems: [] });
	assert.equal(readFileSync(e.claude, "utf8"), text);
	assert.equal(e.calls.length, 2);
	assert.equal(e.refreshes.length, 1);

	// a moved node path rewrites our entry in place, never adds a second one
	const moved = await setup({ ...e.opts, nodePath: "/opt/node" });
	assert.equal(moved.changed, true);
	assert.equal(readJson(e.claude).hooks.SessionStart.length, 2);
	assert.match(readJson(e.claude).hooks.SessionStart[1].hooks[0].command, /'\/opt\/node'/);
	await setup(e.opts);

	const removed = await remove(e.opts);
	assert.deepEqual(removed, { ok: true, changed: true, problems: [] });
	assert.deepEqual(readJson(e.claude), original);
	assert.equal(existsSync(e.plist), false);
	assert.equal(existsSync(join(e.dir, "setup.json")), false);
	assert.equal(e.refreshes.at(-1).setupJson, false);
	const callsAfterRemove = e.calls.length;
	const refreshesAfterRemove = e.refreshes.length;
	const removedTwice = await remove(e.opts);
	assert.deepEqual(removedTwice, { ok: true, changed: false, problems: [] });
	assert.deepEqual(readJson(e.claude), original);
	assert.equal(e.calls.length, callsAfterRemove);
	assert.equal(e.refreshes.length, refreshesAfterRemove);

	// no settings file at all: setup creates it, remove deletes it again
	const fresh = makeEnv();
	await setup(fresh.opts);
	assert.equal(readJson(fresh.claude).hooks.SessionStart.length, 1);
	await remove({ ...fresh.opts, launchctl: makeEnv({ failBootout: true }).opts.launchctl });
	assert.equal(existsSync(fresh.claude), false);

	// a settings file with other keys only: the hooks keys setup made go away again
	const lean = makeEnv();
	writeJson(lean.claude, { model: "opus", hooks: { Stop: [] } });
	await setup(lean.opts);
	await remove(lean.opts);
	assert.deepEqual(readJson(lean.claude), { model: "opus", hooks: { Stop: [] } });
	const leaner = makeEnv();
	writeJson(leaner.claude, { model: "opus" });
	await setup(leaner.opts);
	await remove(leaner.opts);
	assert.deepEqual(readJson(leaner.claude), { model: "opus" });

	// one entry that holds our hook and the person's keeps the person's
	const shared = makeEnv();
	writeJson(shared.claude, { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo mine" }, "junk", { type: "command", command: hookCommand(NODE, shared.opts.scriptPath) }] }, "stray", { hooks: "none" }] } });
	await remove(shared.opts);
	assert.deepEqual(readJson(shared.claude), { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo mine" }, "junk"] }, "stray", { hooks: "none" }] } });

	// the person's own trash-panda settings are never changed, and tickSec comes from them
	const kept = makeEnv();
	writeJson(join(kept.dir, "settings.json"), { preview: false, tickSec: 900 });
	const { tickSec: _t, ...noTick } = kept.opts;
	await setup(noTick);
	assert.deepEqual(readJson(join(kept.dir, "settings.json")), { preview: false, tickSec: 900 });
	assert.match(readFileSync(kept.plist, "utf8"), /<integer>900<\/integer>/);

	// an unreadable or odd settings file is refused and nothing is written anywhere
	for (const bad of ["{nope", "[]", JSON.stringify({ hooks: "x" }), JSON.stringify({ hooks: { SessionStart: {} } })]) {
		const b = makeEnv();
		mkdirSync(dirname(b.claude), { recursive: true });
		writeFileSync(b.claude, bad);
		const r = await setup(b.opts);
		assert.equal(r.ok, false);
		assert.equal(r.changed, false);
		assert.equal(r.problems.length, 1);
		assert.equal(existsSync(b.plist), false);
		assert.equal(existsSync(b.dir), false);
		assert.equal(b.calls.length, 0);
		assert.equal(b.refreshes.length, 0);
		assert.equal(readFileSync(b.claude, "utf8"), bad);
		const rr = await remove(b.opts);
		assert.equal(rr.ok, false);
		assert.equal(rr.changed, false);
		assert.equal(readFileSync(b.claude, "utf8"), bad);
	}

	// a failed bootstrap leaves no plist of ours and nothing else
	const failing = makeEnv({ failBootstrap: true, failBootout: true });
	const fr = await setup(failing.opts);
	assert.equal(fr.ok, false);
	assert.equal(fr.changed, false);
	assert.equal(existsSync(failing.plist), false);
	assert.equal(existsSync(failing.claude), false);
	assert.equal(existsSync(join(failing.dir, "setup.json")), false);
	assert.equal(failing.refreshes.length, 0);

	// and puts an older plist back when there was one
	const older = makeEnv({ failBootstrap: true });
	mkdirSync(dirname(older.plist), { recursive: true });
	writeFileSync(older.plist, "older plist");
	const or = await setup(older.opts);
	assert.equal(or.ok, false);
	assert.equal(readFileSync(older.plist, "utf8"), "older plist");
	assert.deepEqual(older.calls.slice(-2), [`bootstrap gui/501 ${older.plist}`, `bootstrap gui/501 ${older.plist}`], "the older job is loaded again");

	// the plist
	const xml = jobPlist({ nodePath: NODE, scriptPath: "/a/b & c.mjs", tickSec: 300, dir: "/d" });
	assert.match(xml, /<key>StartInterval<\/key>\s*<integer>300<\/integer>/);
	assert.doesNotMatch(xml, /KeepAlive/);
	assert.match(xml, /<key>PATH<\/key>\s*<string>\/usr\/bin:\/bin:\/usr\/sbin:\/sbin<\/string>/);
	assert.match(xml, new RegExp(`<key>Label</key>\\s*<string>${LABEL}</string>`));
	assert.ok(xml.includes(`<string>${join("/d", "tick.log")}</string>`), xml);
	const args = plistArgs(xml);
	assert.deepEqual([args[0], args[1], args[3], args[4]], ["/bin/sh", "-c", NODE, "/a/b & c.mjs"]);
	assert.equal(args.length, 5);
	assert.equal(plistPath("/h"), join("/h", "Library", "LaunchAgents", `${LABEL}.plist`));

	// the real launchctl wrapper goes through /bin/launchctl
	const seen = [];
	defaultLaunchctl(["print", "x"], (...a) => seen.push(a));
	assert.equal(seen[0][0], "/bin/launchctl");
	assert.deepEqual(seen[0][1], ["print", "x"]);
});

// The macOS job runs through /bin/sh, which Windows does not have.
const SH = { skip: process.platform === "win32" && "the macOS job runs through /bin/sh" };

test("the-job-runs-with-launchds-default-path", SH, () => {
	const home = tmp();
	const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home };
	const args = plistArgs(jobPlist({ nodePath: process.execPath, scriptPath: PROBE, tickSec: 300, dir: join(home, ".trash-panda") }));
	const r = spawnSync(args[0], args.slice(1), { env, encoding: "utf8" });
	assert.equal(r.status, 0);
	assert.equal(r.stderr, "");
	assert.equal(readFileSync(join(home, "probe-marker"), "utf8"), "tick");

	// The real command file, its triggers switched off, ticks under launchd's PATH and writes the live file.
	const real = tmp();
	mkdirSync(join(real, ".trash-panda"));
	writeFileSync(join(real, ".trash-panda", "settings.json"), JSON.stringify({ triggers: { lowDisk: { on: false }, schedule: { on: false }, sessionStart: { on: false } } }));
	const job = plistArgs(jobPlist({ nodePath: process.execPath, scriptPath: SCRIPT, tickSec: 300, dir: join(real, ".trash-panda") }));
	// The macOS part is under test on every runner, so the platform choice goes with launchd's bare environment.
	const t = spawnSync(job[0], job.slice(1), { env: { ...env, HOME: real, TRASH_PANDA_PLATFORM: process.env.TRASH_PANDA_PLATFORM }, encoding: "utf8" });
	assert.equal(t.status, 0, t.stderr);
	const live = JSON.parse(readFileSync(join(real, ".trash-panda", "live.json"), "utf8"));
	assert.equal(live.format, 1);
	assert.equal(live.state, "idle");
	assert.equal(live.command, null);

	const h = tmp();
	const hook = spawnSync("/bin/sh", ["-c", hookCommand(process.execPath, PROBE)], { env: { ...env, HOME: h }, encoding: "utf8" });
	assert.equal(hook.status, 0);
	assert.equal(readFileSync(join(h, "probe-marker"), "utf8"), "session-start");

	// a quote in a path cannot break out of the command
	const odd = join(h, "it's here.mjs");
	writeFileSync(odd, readFileSync(PROBE));
	const o = spawnSync("/bin/sh", ["-c", hookCommand(process.execPath, odd)], { env: { ...env, HOME: h }, encoding: "utf8" });
	assert.equal(o.status, 0);
});

test("the-job-ends-quietly-with-its-node-missing", SH, () => {
	const home = tmp();
	const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home };
	const gone = join(home, "no-such-node");
	const args = plistArgs(jobPlist({ nodePath: gone, scriptPath: PROBE, tickSec: 300, dir: join(home, ".trash-panda") }));
	const r = spawnSync(args[0], args.slice(1), { env, encoding: "utf8" });
	assert.equal(r.status, 0);
	assert.equal(r.stdout, "");
	assert.match(r.stderr, new RegExp(`^\\d{4}-\\d\\d-\\d\\dT[\\d:]+Z trash-panda job: ${gone} is missing; run setup again from the installed copy\n$`));
	assert.equal(existsSync(join(home, "probe-marker")), false);

	const hook = spawnSync("/bin/sh", ["-c", hookCommand(gone, PROBE)], { env, encoding: "utf8" });
	assert.equal(hook.status, 0);
	assert.equal(hook.stdout, "");
	assert.equal(hook.stderr, "");
	assert.equal(existsSync(join(home, "probe-marker")), false);

	// a missing script ends quietly too
	const noScript = plistArgs(jobPlist({ nodePath: process.execPath, scriptPath: join(home, "nope.mjs"), tickSec: 300, dir: home }));
	const s = spawnSync(noScript[0], noScript.slice(1), { env, encoding: "utf8" });
	assert.equal(s.status, 0);
	assert.match(s.stderr, /trash-panda job: .*nope\.mjs is missing; run setup again/, "the job logs a missing file to tick.log");
});

/** A real git repo with the files a shared-packages repo needs; flags knock one out. */
function makeRepo(root, name, { lock = true, modules = true, ignore = "node_modules\n", git = true } = {}) {
	const repo = join(root, name);
	mkdirSync(repo, { recursive: true });
	if (!git) return repo;
	const run = (...a) => execFileSync("git", a, { cwd: repo, env: GIT_ENV, stdio: "ignore" });
	run("init", "-q");
	writeFileSync(join(repo, "package.json"), "{}\n");
	const files = ["package.json"];
	if (lock) {
		writeFileSync(join(repo, "package-lock.json"), "{}\n");
		files.push("package-lock.json");
	}
	if (ignore !== null) {
		writeFileSync(join(repo, ".gitignore"), ignore);
		files.push(".gitignore");
	}
	run("add", ...files);
	run("-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "-q", "-m", "x");
	if (modules) mkdirSync(join(repo, "node_modules"));
	return repo;
}

const localFile = (repo) => join(repo, ".claude", "settings.local.json");
const reasonOf = (res, repo) => res.skipped.find((s) => s.repo === repo)?.reason;

test("shared-packages-only-when-every-check-passes", async () => {
	const root = tmp();
	const home = tmp();
	const agents = join(home, "Library", "LaunchAgents");
	mkdirSync(agents, { recursive: true });
	writeFileSync(join(agents, "note.txt"), "no repos here");
	mkdirSync(join(agents, "a-folder"));

	const pass = makeRepo(root, "pass");
	const passB = makeRepo(root, "pass-b");
	writeJson(localFile(passB), { foo: 1 });
	const viaRegistry = makeRepo(root, "via-registry");
	const noLock = makeRepo(root, "no-lock", { lock: false });
	const noModules = makeRepo(root, "no-modules", { modules: false });
	const slash = makeRepo(root, "slash", { ignore: "node_modules/\n" });
	const noIgnore = makeRepo(root, "no-ignore", { ignore: null });
	const inUse = makeRepo(root, "in-use");
	const agentRepo = makeRepo(root, "agent");
	const badJson = makeRepo(root, "bad-json");
	mkdirSync(dirname(localFile(badJson)), { recursive: true });
	writeFileSync(localFile(badJson), "{nope");
	const arrJson = makeRepo(root, "arr-json");
	writeJson(localFile(arrJson), []);
	const oddTree = makeRepo(root, "odd-tree");
	writeJson(localFile(oddTree), { worktree: "x" });
	const preset = makeRepo(root, "preset");
	writeJson(localFile(preset), { worktree: { symlinkDirectories: ["other"], x: 1 } });
	const presetEmpty = makeRepo(root, "preset-empty");
	writeJson(localFile(presetEmpty), { worktree: { symlinkDirectories: [] } });
	const plain = makeRepo(root, "plain", { git: false });
	const missing = join(root, "missing");

	writeFileSync(join(agents, "other.plist"), `<string>${agentRepo}</string>`);
	writeFileSync(join(agents, `${LABEL}.plist`), `<string>${pass}</string>`);
	const registry = join(home, "Library", "Application Support", "Claude", "git-worktrees.json");
	writeJson(registry, { schemaVersion: 2, worktrees: { a: { baseRepo: viaRegistry }, b: { baseRepo: 5 }, c: null } });

	const repos = [pass, passB, noLock, noModules, slash, noIgnore, inUse, agentRepo, badJson, arrJson, oddTree, preset, presetEmpty, plain, missing, pass];
	const cwds = [join(pass, ".claude", "worktrees", "w1"), join(inUse, "src")];
	const res = await sharedPackages({ home, repos, cwds, launchAgentsDir: agents });

	assert.deepEqual(res.set.map((s) => s.repo).sort(), [pass, passB, viaRegistry].sort());
	for (const repo of [pass, viaRegistry]) assert.deepEqual(readJson(localFile(repo)), { worktree: { symlinkDirectories: ["node_modules"] } });
	assert.deepEqual(readJson(localFile(passB)), { foo: 1, worktree: { symlinkDirectories: ["node_modules"] } });
	assert.match(reasonOf(res, noLock), /lockfile/);
	assert.match(reasonOf(res, noModules), /node_modules/);
	assert.match(reasonOf(res, slash), /\.gitignore/);
	assert.match(reasonOf(res, noIgnore), /\.gitignore/);
	assert.match(reasonOf(res, inUse), /open in the main checkout/);
	assert.match(reasonOf(res, agentRepo), /LaunchAgents/);
	assert.match(reasonOf(res, badJson), /not valid JSON/);
	assert.match(reasonOf(res, arrJson), /not valid JSON/);
	assert.match(reasonOf(res, oddTree), /not an object/);
	assert.match(reasonOf(res, preset), /already set/);
	assert.match(reasonOf(res, presetEmpty), /already set/);
	assert.match(reasonOf(res, plain), /package\.json/);
	assert.match(reasonOf(res, missing), /missing/);
	for (const repo of [noLock, noModules, slash, noIgnore, inUse, agentRepo, plain]) assert.equal(existsSync(localFile(repo)), false);
	assert.equal(readFileSync(localFile(badJson), "utf8"), "{nope");
	assert.deepEqual(readJson(localFile(preset)), { worktree: { symlinkDirectories: ["other"], x: 1 } });
	assert.deepEqual(readJson(localFile(presetEmpty)), { worktree: { symlinkDirectories: [] } });
	for (const repo of [pass, passB, viaRegistry]) assert.doesNotMatch(readFileSync(localFile(repo), "utf8"), /archive/i);

	// liveness unknown fails every repo; lsof is only asked when there is a repo
	const unknown = makeRepo(root, "unknown");
	const u = await sharedPackages({ home: tmp(), repos: [unknown], cwds: null });
	assert.deepEqual(u.set, []);
	assert.match(reasonOf(u, unknown), /cannot tell/);
	assert.equal(existsSync(localFile(unknown)), false);
	assert.deepEqual(await sharedPackages({ home: tmp() }), { set: [], skipped: [] });

	// no LaunchAgents folder at all is fine
	const ok = await sharedPackages({ home: tmp(), repos: [unknown], cwds: [] });
	assert.equal(ok.set.length, 1);
});

test("shared-packages-are-undone-by-remove-and-nothing-else", async () => {
	const e = makeEnv();
	const root = tmp();
	const r1 = makeRepo(root, "r1");
	writeJson(localFile(r1), { foo: 1, worktree: { bar: 2 } });
	const r2 = makeRepo(root, "r2");
	const r3 = makeRepo(root, "r3");
	writeJson(localFile(r3), { foo: 1 });
	const r4 = makeRepo(root, "r4");
	await setup({ ...e.opts, repos: [r1, r2, r3, r4] });
	const saved = readJson(join(e.dir, "setup.json"));
	assert.equal(saved.sharedPackages.length, 4);
	assert.equal(saved.format, 1);
	assert.equal(saved.plist, e.plist);

	// the person edits r3 and deletes r4's file; setup run again keeps the record
	writeJson(localFile(r3), { foo: 1, worktree: { symlinkDirectories: ["node_modules", "x"] } });
	writeFileSync(localFile(r4), "{nope");
	await setup({ ...e.opts, repos: [r1, r2, r3, r4] });
	assert.equal(readJson(join(e.dir, "setup.json")).sharedPackages.length, 4);

	const res = await remove(e.opts);
	assert.equal(res.ok, true);
	assert.deepEqual(readJson(localFile(r1)), { foo: 1, worktree: { bar: 2 } });
	assert.equal(existsSync(localFile(r2)), false);
	assert.deepEqual(readJson(localFile(r3)), { foo: 1, worktree: { symlinkDirectories: ["node_modules", "x"] } });
	assert.equal(readFileSync(localFile(r4), "utf8"), "{nope");
	assert.equal(existsSync(join(e.dir, "setup.json")), false);

	// a corrupt setup.json is treated as no record
	writeFileSync(join(e.dir, "setup.json"), "{nope");
	assert.equal((await remove(e.opts)).changed, true);
	assert.equal(existsSync(join(e.dir, "setup.json")), false);
});

test("the-default-refresh-never-fails-setup", async () => {
	// an import that fails is swallowed
	await defaultRefreshLive({ dir: tmp() }, () => Promise.reject(new Error("no module")));
	// a refresh that throws is swallowed
	await defaultRefreshLive({ dir: tmp() }, async () => ({
		refreshLive: () => {
			throw new Error("bad dir");
		},
	}));
	// the real module, whatever state it is in
	await defaultRefreshLive({ dir: tmp() });
	// and setup with no injected refresh still succeeds
	const e = makeEnv();
	const { refreshLiveImpl: _r, ...noRefresh } = e.opts;
	const r = await setup(noRefresh);
	assert.equal(r.ok, true);
	assert.equal((await remove({ home: e.home, dir: e.dir, uid: 501, launchctl: e.opts.launchctl })).ok, true);
});

test("app-off-and-on-touch-only-the-apps-login-item", async () => {
	const e = makeEnv();
	await setup(e.opts);
	const job = readFileSync(e.plist, "utf8");
	e.calls.length = 0;
	const go = async (...argv) => {
		const out = [];
		const code = await main(argv, { dir: e.dir, home: e.home, launchctl: e.opts.launchctl, appDirs: [join(e.home, "Applications")], notice: () => {}, log: (l) => out.push(l), err: (l) => out.push(`err ${l}`) });
		return { code, text: out.join("\n") };
	};
	// No app installed: on is refused and writes nothing; off has nothing to do.
	const none = await go("app", "on");
	assert.equal(none.code, 1);
	assert.match(none.text, /^err .*not installed/);
	assert.equal(existsSync(appPlistPath(e.home)), false);
	assert.equal((await go("app", "off")).code, 0);

	// The app in ~/Applications: on adds its login item, which opens it.
	const app = join(e.home, "Applications", APP_NAME);
	mkdirSync(app, { recursive: true });
	const on = await go("app", "on");
	assert.equal(on.code, 0, on.text);
	assert.match(on.text, /opens at login/);
	const item = readFileSync(appPlistPath(e.home), "utf8");
	assert.deepEqual(plistArgs(item), ["/usr/bin/open", "-a", app]);
	assert.match(item, /<key>RunAtLoad<\/key>\s*<true\/>/);
	assert.match(item, new RegExp(`<string>${APP_LABEL}</string>`));

	// Off removes only that item; the engine's job file stays byte for byte and launchctl never names it.
	const off = await go("app", "off");
	assert.equal(off.code, 0, off.text);
	assert.match(off.text, /no longer opens at login/);
	assert.equal(existsSync(appPlistPath(e.home)), false);
	assert.equal(readFileSync(e.plist, "utf8"), job);
	assert.deepEqual(e.calls, [`bootout gui/${process.getuid?.() ?? 0}/${APP_LABEL}`]);
	assert.ok(e.calls.every((c) => !c.includes(LABEL)));
	// On again restores the same item; a bad word is the usage line.
	assert.equal((await go("app", "on")).code, 0);
	assert.equal(readFileSync(appPlistPath(e.home), "utf8"), item);
	assert.equal(readFileSync(e.plist, "utf8"), job);
	for (const argv of [["app"], ["app", "maybe"], ["app", "on", "off"]]) assert.match((await go(...argv)).text, /^err Usage:/, argv.join(" "));
	// Off with launchd not holding the item still removes the file.
	const quiet = makeEnv({ failBootout: true });
	mkdirSync(join(quiet.home, "Applications", APP_NAME), { recursive: true });
	assert.equal((await appLogin({ on: true, home: quiet.home, uid: 501, launchctl: quiet.opts.launchctl })).ok, true);
	assert.deepEqual(await appLogin({ on: false, home: quiet.home, uid: 501, launchctl: quiet.opts.launchctl }), { ok: true, changed: true, problems: [] });
	assert.equal(existsSync(appPlistPath(quiet.home)), false);
});

test("the-session-hook-is-for-new-sessions-only", async () => {
	const e = makeEnv();
	await setup(e.opts);
	assert.equal(readJson(e.claude).hooks.SessionStart[0].matcher, "startup");

	// an entry an older version wrote, with no matcher, gets it; a second setup changes nothing
	const old = makeEnv();
	const ours = { type: "command", command: hookCommand(NODE, old.opts.scriptPath) };
	writeJson(old.claude, { hooks: { SessionStart: [{ hooks: [ours] }] } });
	await setup(old.opts);
	assert.deepEqual(readJson(old.claude).hooks.SessionStart, [{ hooks: [ours], matcher: "startup" }]);
	assert.equal((await setup(old.opts)).changed, false);

	// the person's matcher, and an entry that also holds the person's hook, are left alone
	for (const entry of [{ matcher: "startup|resume", hooks: [ours] }, { hooks: [{ type: "command", command: "echo mine" }, ours] }]) {
		const kept = makeEnv();
		const mine = { ...entry, hooks: entry.hooks.map((h) => (h === ours ? { ...ours, command: hookCommand(NODE, kept.opts.scriptPath) } : h)) };
		writeJson(kept.claude, { hooks: { SessionStart: [mine] } });
		await setup(kept.opts);
		assert.deepEqual(readJson(kept.claude).hooks.SessionStart, [mine]);
	}
});

test("config-tickSec-reaches-the-job", async () => {
	const e = makeEnv();
	const said = [];
	const deps = { dir: e.dir, home: e.home, launchctl: e.opts.launchctl, notice: () => {}, log: (l) => said.push(l), err: (l) => said.push(`err ${l}`) };

	// not set up: the setting is saved and no job appears
	assert.equal(await main(["config", "tickSec", "900"], deps), 0);
	assert.equal(existsSync(e.plist), false);

	await setup(e.opts);
	assert.equal(await main(["config", "tickSec", "1200"], deps), 0);
	const xml = readFileSync(e.plist, "utf8");
	assert.match(xml, /<key>StartInterval<\/key>\s*<integer>1200<\/integer>/);
	assert.deepEqual(plistArgs(xml).slice(-2), [NODE, e.opts.scriptPath], "the saved command stays");
	assert.equal(e.calls.at(-1), `bootstrap gui/${process.getuid?.() ?? 0} ${e.plist}`);

	// reading the setting runs nothing
	const calls = e.calls.length;
	assert.equal(await main(["config", "tickSec"], deps), 0);
	assert.equal(e.calls.length, calls);

	// a job that cannot be loaded is said, with exit 1
	const refusing = makeEnv({ failBootstrap: true });
	assert.equal(await main(["config", "tickSec", "1800"], { ...deps, launchctl: refusing.opts.launchctl }), 1);
	assert.match(said.at(-1), /^err launchctl bootstrap failed/);
});
