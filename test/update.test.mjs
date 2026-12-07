/**
 * test/update.test.mjs — the update notice, `trash-panda update` and the
 * opt-in automatic update, src/update.mjs. Every outside effect (npm, the new
 * version's commands, the notifier, a spawned process) is a stand-in.
 * Feature: update-command.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS } from "../src/settings.mjs";
import { acquireRunLock, lockHolder } from "../src/triggers.mjs";
import { main } from "../scripts/claude-leftovers-cleanup.mjs";
import { DAY_MS, execRun, installKind, isNewer, loadNotifier, maybeAutoUpdate, noticeAllowed, npmCommand, readPackage, readUpdateJson, showNotice, update, writeUpdateJson } from "../src/update.mjs";

const SCRIPT = "scripts/claude-leftovers-cleanup.mjs";
const alive = (pid) => pid === 424242 || pid === process.pid;

/** A copy installed by npm at `<tmp>/node_modules/<name>`; `inPackage` puts a package.json beside its node_modules. */
function install({ version = "1.0.0", inPackage = false, npm = true, name = "trash-panda" } = {}) {
	const top = mkdtempSync(join(tmpdir(), "tp-update-"));
	if (inPackage) writeFileSync(join(top, "package.json"), "{}");
	const root = npm ? join(top, "node_modules", name) : join(top, "trash-panda");
	writePackage(root, version, "old", name);
	const dir = join(top, "home", ".trash-panda");
	mkdirSync(dir, { recursive: true });
	return { top, root, dir };
}

function writePackage(root, version, mark, name = "trash-panda") {
	mkdirSync(join(root, "scripts"), { recursive: true });
	writeFileSync(join(root, "package.json"), JSON.stringify({ name, version, bin: { "trash-panda": SCRIPT } }));
	writeFileSync(join(root, SCRIPT), mark);
}

/**
 * A stand-in for npm and for the new version's commands. `latest` is what the
 * registry says; `fail` names the step that fails; `check` replaces the new
 * version's `_check` answer. Each call is recorded with the lock state then.
 */
function fakeExec({ dir, latest = "1.1.0", fail = null, check = null, name = "trash-panda" } = {}) {
	const calls = [];
	const exec = async (cmd, given) => {
		// npm may come as `node <npm-cli.js> ...`: record its own arguments.
		const args = given[0].endsWith("npm-cli.js") ? given.slice(1) : given;
		const call = { cmd, args, runLockHeld: existsSync(join(dir, "lock")) };
		calls.push(call);
		if (args[0] === "view") return fail === "view" ? { code: 1, stdout: "", stderr: "offline" } : { code: 0, stdout: `${latest}\n`, stderr: "" };
		if (args[0] === "install") {
			if (fail === "install") return { code: 1, stdout: "", stderr: "no space" };
			writePackage(join(args[args.indexOf("--prefix") + 1], "lib", "node_modules", name), latest, "new", name);
			return { code: 0, stdout: "", stderr: "" };
		}
		call.mark = readFileSync(args[0], "utf8");
		if (args[1] === "_check") return { code: 0, stdout: JSON.stringify(check ?? { version: fail === "version" ? "9.9.9" : latest, problems: [], setup: true }), stderr: "" };
		if (args.length === 1) {
			// A cleanup that starts while the preview runs holds the swap back.
			if (fail === "cleanup-starts") acquireRunLock(dir, { pid: 424242, alive });
			return fail === "preview" ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: "would remove nothing", stderr: "" };
		}
		if (args[1] === "setup") {
			const fails = (fail === "setup" && call.mark === "new") || fail === "setup-both";
			return fails ? { code: 1, stdout: "", stderr: "launchctl said no" } : { code: 0, stdout: "", stderr: "" };
		}
		return { code: 9, stdout: "", stderr: "unexpected" };
	};
	return { exec, calls };
}

const quiet = { log: () => {}, err: () => {} };
const saveSetup = (dir) => writeFileSync(join(dir, "setup.json"), JSON.stringify({ format: 1, command: ["/opt/node/bin/node", "/x/scripts/claude-leftovers-cleanup.mjs"] }));

function fakeNotifier(update) {
	const made = [];
	const factory = (opts) => {
		const n = { opts, update, shown: null, notify(o) { n.shown = o; return n; } };
		made.push(n);
		return n;
	};
	return { factory, made };
}

test("no-notice-without-a-terminal-in-json-or-with-the-notifier-off", async () => {
	const { root, dir } = install();
	const base = { argv: ["run"], env: {}, isTTY: true, kind: "global" };
	assert.equal(noticeAllowed(base), true);
	assert.equal(noticeAllowed({ ...base, isTTY: false }), false);
	assert.equal(noticeAllowed({ ...base, argv: ["--json"] }), false);
	assert.equal(noticeAllowed({ ...base, env: { NO_UPDATE_NOTIFIER: "1" } }), false);
	assert.equal(noticeAllowed({ ...base, env: { CI: "true" } }), false);
	for (const argv of [["tick"], ["session-start"], ["--session-start"], ["watch"], ["_cleanup"], ["update"]]) assert.equal(noticeAllowed({ ...base, argv }), false, argv[0]);

	// Silent cases never even load the notifier.
	const off = fakeNotifier({ current: "1.0.0", latest: "1.1.0" });
	assert.equal(await showNotice({ argv: ["run"], root, dir, env: {}, isTTY: false, notifierImpl: off.factory }), null);
	assert.equal(await showNotice({ argv: ["run", "--json"], root, dir, env: {}, isTTY: true, notifierImpl: off.factory }), null);
	assert.equal(await showNotice({ argv: ["run"], root, dir, env: { NO_UPDATE_NOTIFIER: "1" }, isTTY: true, notifierImpl: off.factory }), null);
	assert.equal(off.made.length, 0);

	// A terminal: one bordered notice naming both versions and the command.
	const on = fakeNotifier({ current: "1.0.0", latest: "1.1.0" });
	const text = await showNotice({ argv: ["run"], root, dir, env: {}, isTTY: true, notifierImpl: on.factory });
	assert.match(text, /1\.0\.0/);
	assert.match(text, /1\.1\.0/);
	assert.match(text, /trash-panda update/);
	assert.equal(on.made[0].shown.message, text);
	assert.equal(on.made[0].shown.defer, false);

	// A failed check prints nothing.
	const broken = async () => {
		throw new Error("no network");
	};
	assert.equal(await showNotice({ argv: ["run"], root, dir, env: {}, isTTY: true, notifierImpl: broken }), null);
});

test("one-background-check-a-day", async () => {
	const { root, dir } = install();
	const n = fakeNotifier(undefined);
	assert.equal(await showNotice({ argv: [], root, dir, env: {}, isTTY: true, notifierImpl: n.factory }), null);
	assert.equal(n.made.length, 1);
	assert.equal(n.made[0].opts.updateCheckInterval, DAY_MS);
	assert.deepEqual(n.made[0].opts.pkg, { name: "trash-panda", version: "1.0.0" });
	assert.equal(n.made[0].shown, null, "no result yet: nothing shown, and nothing waited for");
	assert.equal(DAY_MS, 24 * 60 * 60 * 1000);
});

test("a-failed-update-puts-everything-back", async () => {
	for (const step of ["install", "version", "preview", "setup", "setup-both"]) {
		const { root, dir } = install();
		saveSetup(dir);
		const f = fakeExec({ dir, fail: step });
		const lines = [];
		const code = await update({ dir, root, exec: f.exec, alive, log: () => {}, err: (l) => lines.push(l) });
		assert.equal(code, 1, step);
		assert.equal(readFileSync(join(root, SCRIPT), "utf8"), "old", `${step}: the old version is in place`);
		assert.equal(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version, "1.0.0");
		assert.match(lines.join("\n"), /failed/);
		assert.equal(existsSync(join(dir, "lock")), false, `${step}: the run lock is freed`);
		assert.equal(existsSync(join(dir, "update", "lock")), false, `${step}: the update lock is freed`);
		const rec = readUpdateJson(dir);
		assert.equal(rec.lastResult, "failed");
		assert.equal(rec.lastFrom, "1.0.0");
		assert.equal(rec.lastTo, "1.1.0");
		assert.ok(rec.lastError);
		if (step === "setup") {
			// The new setup failed, so the old version's setup puts the job and the hook back.
			const setups = f.calls.filter((c) => c.args[1] === "setup").map((c) => c.mark);
			assert.deepEqual(setups, ["new", "old"]);
			assert.ok(f.calls.filter((c) => c.args[1] === "setup").every((c) => c.cmd === "/opt/node/bin/node"), "the saved Node runs setup");
		}
		if (step === "setup-both") assert.match(rec.lastError, /putting the old job and hook back/);
	}
});

/** fakeExec with one act done as the named call returns: `preview` or `setup`. */
function breakAt(dir, at, act, options = {}) {
	const f = fakeExec({ dir, ...options });
	let staging = null;
	const exec = async (cmd, given) => {
		const args = given[0].endsWith("npm-cli.js") ? given.slice(1) : given;
		if (args[0] === "install") staging = args[args.indexOf("--prefix") + 1];
		const result = await f.exec(cmd, given);
		if (at === (args.length === 1 ? "preview" : args[1])) act(staging);
		return result;
	};
	return { exec, staging: () => staging };
}

test("a-swap-that-fails-halfway-keeps-the-installed-copy", async () => {
	// The new copy is gone after the old one was moved aside.
	const { root, dir } = install();
	const f = breakAt(dir, "preview", (staging) => rmSync(join(staging, "lib"), { recursive: true }));
	const lines = [];
	assert.equal(await update({ dir, root, exec: f.exec, alive, log: () => {}, err: (l) => lines.push(l) }), 1);
	assert.equal(readFileSync(join(root, SCRIPT), "utf8"), "old");
	assert.match(lines.join("\n"), /1\.0\.0 is still in place/);

	// Putting the old copy back fails too: it stays on disk, and the message says where.
	const second = install();
	saveSetup(second.dir);
	const g = breakAt(second.dir, "setup", (staging) => mkdirSync(join(staging, "failed", "taken"), { recursive: true }), { fail: "setup" });
	const said = [];
	assert.equal(await update({ dir: second.dir, root: second.root, exec: g.exec, alive, log: () => {}, err: (l) => said.push(l) }), 1);
	const kept = join(g.staging(), "old");
	assert.equal(readFileSync(join(kept, SCRIPT), "utf8"), "old");
	assert.ok(said.join("\n").includes(kept), said.join("\n"));
	assert.doesNotMatch(said.join("\n"), /still in place/);
	assert.equal(readUpdateJson(second.dir).lastResult, "failed");
	assert.equal(existsSync(join(second.dir, "lock")), false);
});

test("the-check-run-never-deletes-and-never-waits-for-its-own-lock", async () => {
	const { root, dir } = install();
	const f = fakeExec({ dir });
	assert.equal(await update({ dir, root, exec: f.exec, alive, ...quiet }), 0);
	const preview = f.calls.find((c) => c.args.length === 1);
	assert.ok(preview, "one preview run");
	assert.equal(preview.mark, "new", "the new version's preview");
	assert.equal(preview.runLockHeld, false, "the run lock is taken only after the preview run");
	assert.ok(!preview.args.includes("run"), "the report only: preview, removes nothing");
	const order = f.calls.map((c) => c.args[0] === "view" || c.args[0] === "install" ? c.args[0] : c.args[1] ?? "preview");
	assert.deepEqual(order, ["view", "install", "_check", "preview"]);
});

test("an-update-never-changes-preview-or-a-setting", async () => {
	const { root, dir } = install();
	const text = JSON.stringify({ preview: false, lowMarkPct: 30 });
	writeFileSync(join(dir, "settings.json"), text);
	saveSetup(dir);
	assert.equal(await update({ dir, root, exec: fakeExec({ dir }).exec, alive, ...quiet }), 0);
	assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), text);
	assert.equal(readFileSync(join(root, SCRIPT), "utf8"), "new");

	// A new version that would read a setting differently (and so turn preview on) is refused.
	const second = install();
	writeFileSync(join(second.dir, "settings.json"), text);
	const check = { version: "1.1.0", problems: ["lowMarkPct: unknown key"], setup: true };
	assert.equal(await update({ dir: second.dir, root: second.root, exec: fakeExec({ dir: second.dir, check }).exec, alive, ...quiet }), 1);
	assert.equal(readFileSync(join(second.root, SCRIPT), "utf8"), "old");
	assert.equal(readFileSync(join(second.dir, "settings.json"), "utf8"), text);
	assert.equal(DEFAULTS.autoUpdate, false, "automatic updates are off until the person turns them on");
});

test("no-update-during-a-cleanup", async () => {
	const { root, dir } = install();
	assert.equal(acquireRunLock(dir, { pid: 424242, alive }), true);
	const f = fakeExec({ dir });
	assert.equal(await update({ dir, root, exec: f.exec, alive, ...quiet }), 3);
	assert.equal(f.calls.some((c) => c.args[0] === "install"), false, "nothing installed");
	assert.equal(readFileSync(join(root, SCRIPT), "utf8"), "old");
	assert.equal(lockHolder(dir, { alive }).pid, 424242, "the cleanup's lock is left alone");

	// An automatic update that meets a cleanup tries again at the next tick.
	writeUpdateJson(dir, { autoAt: new Date().toISOString() });
	assert.equal(await update({ dir, root, auto: true, exec: f.exec, alive, ...quiet }), 3);
	assert.equal(readUpdateJson(dir).autoAt, null);

	// A cleanup that starts during the checks: the swap waits, nothing changes.
	const late = install();
	const g = fakeExec({ dir: late.dir, fail: "cleanup-starts" });
	assert.equal(await update({ dir: late.dir, root: late.root, exec: g.exec, alive, ...quiet }), 3);
	assert.equal(readFileSync(join(late.root, SCRIPT), "utf8"), "old");
	assert.equal(lockHolder(late.dir, { alive }).pid, 424242);
	assert.equal(readUpdateJson(late.dir).lastResult, "none");
});

test("two-updates-never-run-at-once", async () => {
	const { root, dir } = install();
	assert.equal(acquireRunLock(join(dir, "update"), { pid: 424242, alive }), true);
	const f = fakeExec({ dir });
	const lines = [];
	assert.equal(await update({ dir, root, exec: f.exec, alive, log: () => {}, err: (l) => lines.push(l) }), 3);
	assert.equal(f.calls.length, 0);
	assert.match(lines.join("\n"), /already running/);

	// Two at once in one process: one runs, the other is refused.
	const other = install();
	const g = fakeExec({ dir: other.dir });
	const codes = await Promise.all([1, 2].map(() => update({ dir: other.dir, root: other.root, exec: g.exec, alive, ...quiet })));
	assert.deepEqual(codes.sort(), [0, 3]);
	assert.equal(existsSync(join(other.dir, "update", "lock")), false);
	assert.equal(existsSync(join(other.dir, "lock")), false);
});

test("auto-update-off-does-nothing-and-on-runs-once-a-day", () => {
	const { root, dir } = install();
	const spawned = [];
	const spawnImpl = (cmd, args, opts) => {
		spawned.push({ cmd, args, opts });
		return { unref() {} };
	};
	let t = Date.parse("2026-12-01T10:00:00Z");
	const now = () => t;
	const run = () => maybeAutoUpdate({ dir, root, now, spawnImpl, alive, scriptPath: "/x/cli.mjs" });

	assert.equal(run(), false, "off by default");
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ autoUpdate: true }));
	assert.equal(run(), true);
	assert.deepEqual(spawned[0].args, ["/x/cli.mjs", "update", "--auto"]);
	assert.equal(spawned[0].opts.detached, true, "its own process");
	t += 60 * 60 * 1000;
	assert.equal(run(), false, "once a day, also after a failure");
	writeUpdateJson(dir, { lastResult: "failed" });
	assert.equal(run(), false);
	t += DAY_MS;
	assert.equal(run(), true);

	// Never during a cleanup.
	t += DAY_MS;
	acquireRunLock(dir, { pid: 424242, alive });
	assert.equal(run(), false);
	assert.equal(spawned.length, 2);
});

test("a-copy-in-another-package-never-checks-or-updates", async () => {
	const nested = install({ inPackage: true });
	assert.equal(installKind(nested.root), "nested");
	const n = fakeNotifier({ current: "1.0.0", latest: "1.1.0" });
	assert.equal(await showNotice({ argv: [], root: nested.root, dir: nested.dir, env: {}, isTTY: true, notifierImpl: n.factory }), null);
	assert.equal(n.made.length, 0, "no check");
	const f = fakeExec({ dir: nested.dir });
	assert.equal(await update({ dir: nested.dir, root: nested.root, exec: f.exec, alive, ...quiet }), 1);
	assert.equal(f.calls.length, 0, "no update");
	writeFileSync(join(nested.dir, "settings.json"), JSON.stringify({ autoUpdate: true }));
	assert.equal(maybeAutoUpdate({ dir: nested.dir, root: nested.root, spawnImpl: () => assert.fail("spawned"), alive }), false);

	// A copy npm did not install says how to update by hand.
	const manual = install({ npm: false });
	assert.equal(installKind(manual.root), "manual");
	const lines = [];
	assert.equal(await update({ dir: manual.dir, root: manual.root, exec: f.exec, alive, log: () => {}, err: (l) => lines.push(l) }), 1);
	assert.match(lines.join("\n"), /npm install --global trash-panda@latest/);
	assert.equal(f.calls.length, 0);
	assert.equal(installKind(install().root), "global");
});

test("a-scoped-npm-install-is-global-and-updates-itself", async () => {
	const name = "@oficiallyakshay/trash-panda";
	const { root, dir } = install({ name });
	assert.equal(installKind(root), "global");
	assert.equal(installKind(install({ name, inPackage: true }).root), "nested");
	const f = fakeExec({ dir, name });
	assert.equal(await update({ dir, root, exec: f.exec, alive, ...quiet }), 0);
	assert.deepEqual(f.calls[0].args, ["view", `${name}@latest`, "version"]);
	assert.equal(readPackage(root).version, "1.1.0");

	const manual = install({ name, npm: false });
	const lines = [];
	assert.equal(await update({ dir: manual.dir, root: manual.root, exec: f.exec, alive, log: () => {}, err: (l) => lines.push(l) }), 1);
	assert.ok(lines.join("\n").includes(`npm install --global ${name}@latest`), lines.join("\n"));
});

test("update-json-holds-every-key", async () => {
	const { root, dir } = install();
	const keys = ["checkedAt", "current", "latest", "lastResult", "lastAt", "lastFrom", "lastTo", "lastError"];
	assert.equal(readUpdateJson(dir).lastResult, "none");
	assert.equal(await update({ dir, root, exec: fakeExec({ dir }).exec, alive, ...quiet }), 0);
	const rec = JSON.parse(readFileSync(join(dir, "update.json"), "utf8"));
	for (const k of keys) assert.ok(k in rec, k);
	assert.equal(rec.lastResult, "ok");
	assert.equal(rec.current, "1.1.0", "the installed version is current, so no update shows as ready");
	assert.equal(rec.latest, "1.1.0");
	assert.equal(rec.lastTo, "1.1.0");
	assert.equal(rec.lastError, null);
	assert.ok(Date.parse(rec.checkedAt) && Date.parse(rec.lastAt));

	// The same version: a check is written, no update.
	const same = install({ version: "1.1.0" });
	const f = fakeExec({ dir: same.dir });
	assert.equal(await update({ dir: same.dir, root: same.root, exec: f.exec, alive, ...quiet }), 0);
	assert.deepEqual(f.calls.map((c) => c.args[0]), ["view"]);
	const checked = readUpdateJson(same.dir);
	assert.equal(checked.lastResult, "none");
	assert.equal(checked.latest, "1.1.0");

	// A failed check writes the check time and nothing else; the update stops.
	const off = install();
	assert.equal(await update({ dir: off.dir, root: off.root, exec: fakeExec({ dir: off.dir, fail: "view" }).exec, alive, ...quiet }), 1);
	assert.equal(readUpdateJson(off.dir).lastResult, "none");

	// A failed automatic update shows in the next notice.
	writeUpdateJson(dir, { lastResult: "failed", lastTo: "1.2.0", lastError: "no space" });
	const n = fakeNotifier({ current: "1.1.0", latest: "1.2.0" });
	writePackage(root, "1.1.0", "new");
	const text = await showNotice({ argv: [], root, dir, env: {}, isTTY: true, notifierImpl: n.factory });
	assert.match(text, /update to 1\.2\.0 failed: no space/);
});

test("the command line wires update, --version, _check, the automatic update and the notice", async () => {
	const { dir } = install();
	const out = [];
	const notices = [];
	const deps = { dir, log: (l) => out.push(l), err: (l) => out.push(`err ${l}`), notice: (o) => notices.push(o.argv) };
	const version = readPackage().version;
	assert.equal(await main(["--version"], deps), 0);
	assert.deepEqual(out.splice(0), [version]);

	writeFileSync(join(dir, "settings.json"), JSON.stringify({ nope: 1 }));
	assert.equal(await main(["_check"], deps), 0);
	assert.deepEqual(JSON.parse(out.splice(0)[0]), { version, problems: ["nope: unknown key"], setup: true });

	const asked = [];
	const fakeUpdate = async (o) => {
		asked.push(o.auto);
		return 3;
	};
	assert.equal(await main(["update"], { ...deps, update: fakeUpdate }), 3);
	assert.equal(await main(["update", "--auto"], { ...deps, update: fakeUpdate }), 3);
	assert.deepEqual(asked, [false, true]);
	assert.equal(await main(["update", "--now"], { ...deps, update: fakeUpdate }), 1, "a bad option is the usage");

	// The tick looks for an automatic update only when it started no cleanup.
	const autos = [];
	const autoUpdate = (o) => autos.push(o.scriptPath);
	assert.equal(await main(["tick"], { ...deps, scriptPath: "/x/cli.mjs", autoUpdate, tick: async () => ({ by: null, code: null }) }), 0);
	assert.equal(await main(["tick"], { ...deps, scriptPath: "/x/cli.mjs", autoUpdate, tick: async () => ({ by: "schedule", code: 0 }) }), 0);
	assert.deepEqual(autos, ["/x/cli.mjs"]);

	// The notice comes last, after every command.
	assert.deepEqual(notices, [["--version"], ["_check"], ["update"], ["update", "--auto"], ["update", "--now"], ["tick"], ["tick"]]);
	out.length = 0;
	assert.equal(await main(["--version"], { dir, log: (l) => out.push(l) }), 0, "the real notice is silent outside a terminal");
	assert.deepEqual(out, [version]);
});

test("the helpers: versions, npm beside Node, a program run, the real notifier", async () => {
	assert.equal(isNewer("1.10.0", "1.9.9"), true);
	assert.equal(isNewer("1.0.0", "1.0.0"), false);
	assert.equal(isNewer("1.0.0-beta.1", "1.0.1"), false);

	const prefix = mkdtempSync(join(tmpdir(), "tp-node-"));
	const cli = join(prefix, "lib", "node_modules", "npm", "bin", "npm-cli.js");
	mkdirSync(join(prefix, "lib", "node_modules", "npm", "bin"), { recursive: true });
	writeFileSync(cli, "");
	assert.deepEqual(npmCommand(join(prefix, "bin", "node")), [join(prefix, "bin", "node"), cli]);
	assert.deepEqual(npmCommand("/no/such/bin/node"), ["npm"]);

	const ok = await execRun(process.execPath, ["-e", "process.stdout.write(process.env.NO_UPDATE_NOTIFIER)"]);
	assert.deepEqual(ok, { code: 0, stdout: "1", stderr: "" });
	assert.equal((await execRun(process.execPath, ["-e", "process.exit(5)"])).code, 5);
	assert.equal((await execRun("/no/such/program", [])).code, 1);

	// The real package, switched off so it reads and writes nothing: it loads and has no result.
	const before = process.env.NO_UPDATE_NOTIFIER;
	process.env.NO_UPDATE_NOTIFIER = "1";
	try {
		const real = await loadNotifier({ pkg: { name: "trash-panda", version: "1.0.0" }, updateCheckInterval: DAY_MS });
		assert.equal(typeof real.notify, "function");
		assert.equal(real.update, undefined);
	} finally {
		if (before === undefined) delete process.env.NO_UPDATE_NOTIFIER;
		else process.env.NO_UPDATE_NOTIFIER = before;
	}
	assert.equal(readUpdateJson(join(prefix, "none")).lastResult, "none");
	writeFileSync(join(prefix, "update.json"), "[1]");
	assert.equal(readUpdateJson(prefix).lastResult, "none");
});

test("the real notice is one bordered box naming both versions and the command", async (t) => {
	const { root, dir } = install();
	writeUpdateJson(dir, { lastResult: "failed", lastTo: "1.1.0", lastError: "install: no space left on device" });
	const before = { env: process.env.NO_UPDATE_NOTIFIER, tty: process.stdout.isTTY, error: console.error };
	const printed = [];
	process.env.NO_UPDATE_NOTIFIER = "1";
	try {
		// The real package, with its check switched off and one found result put in by hand.
		// The suite runs under `npm test`, where the package hides its notice unless told not to.
		const realWithResult = async (o) =>
			Object.assign(await loadNotifier({ ...o, shouldNotifyInNpmScript: true }), { update: { current: "1.0.0", latest: "1.1.0" } });
		process.stdout.isTTY = true;
		console.error = (text) => printed.push(text);
		await showNotice({ argv: ["run"], root, dir, env: {}, isTTY: true, notifierImpl: realWithResult });
	} finally {
		console.error = before.error;
		process.stdout.isTTY = before.tty;
		if (before.env === undefined) delete process.env.NO_UPDATE_NOTIFIER;
		else process.env.NO_UPDATE_NOTIFIER = before.env;
	}
	assert.equal(printed.length, 1);
	const box = printed[0];
	t.diagnostic(`\n${box}`);
	assert.match(box, /╭─+╮/);
	assert.match(box, /╰─+╯/);
	assert.match(box, /1\.0\.0 → 1\.1\.0/);
	assert.match(box, /Run trash-panda update to install it\./);
	assert.match(box, /The last update to 1\.1\.0 failed: install: no space left on device/);
});
