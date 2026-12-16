/**
 * test/e2e.test.mjs — scripts/e2e.mjs, the end-to-end check CI runs after the
 * suite: once for real on this system (the job part left out), and with a
 * faked command line for each way it reports a problem.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkJob, checkUpdate, fakeGh, fakeGhExe, main } from "../scripts/e2e.mjs";
import { platform } from "../src/platform/index.mjs";

const quiet = () => {
	const lines = [];
	return { lines, log: (l) => lines.push(l), err: (l) => lines.push(l) };
};

test("e2e: the real command line removes exactly what may go from a seeded home and keeps the rest with its reason", async () => {
	const out = quiet();
	assert.equal(await main({ job: false, update: false, log: out.log, err: out.err }), 0, out.lines.join("\n"));
	assert.deepEqual(out.lines.slice(0, 4), [
		"report: 3 would go, 4 kept, each with its reason",
		"run --only worktrees: 1 to remove, 2 to keep",
		"run --only scratch: 1 to remove, 1 to keep",
		"run --only caches: 1 to remove, 1 to keep",
	]);
	assert.equal(out.lines.at(-1), "e2e: passed");
});

test("e2e: a command line that fails, names something else or removes nothing fails the check", async () => {
	const failing = quiet();
	assert.equal(await main({ job: false, update: false, ...failing, run: () => ({ status: 1, stdout: "", stderr: "broken\n" }), waitMs: 0 }), 1);
	const text = failing.lines.join("\n");
	assert.match(text, /e2e: the report exited 1: broken/);
	assert.match(text, /e2e: report: would remove .*merged: got null, want "merged in pull request 7"/);
	assert.match(text, /e2e: run --only worktrees exited 1: broken/);
	assert.match(text, /e2e: run --only caches: removed no history line with no history line errors, want 1 with 0/);
	assert.match(text, /e2e: run --only scratch: .*gone-one is still there/);

	const idle = quiet();
	const run = (args, env) => ({ status: 0, stdout: args.length ? "" : `  keep ${env.HOME}/stray: why\n`, stderr: "" });
	assert.equal(await main({ job: false, update: false, ...idle, run, waitMs: 0 }), 1);
	assert.match(idle.lines.join("\n"), /e2e: report: unexpected keep .*\/stray: why/);

	const thrown = quiet();
	const boom = () => {
		throw new Error("boom");
	};
	assert.equal(await main({ job: false, update: false, ...thrown, run: boom }), 1);
	assert.match(thrown.lines.join("\n"), /e2e: Error: boom/);
});

test("e2e-job: setup, a loaded job and remove pass; each wrong step is named", () => {
	const fake = (diagnose, { setup = 0, remove = 0 } = {}) => {
		const states = [...diagnose];
		return (args) => (args[0] === "diagnose" ? { status: 0, stdout: JSON.stringify({ job: states.shift() }) } : { status: args[0] === "setup" ? setup : remove, stdout: "Lingering is on\n", stderr: "no bus\n" });
	};
	const ok = quiet();
	checkJob({ fail: ok.err, log: ok.log, system: "linux", run: fake([{ installed: true, loaded: true }, { installed: false, loaded: false }]) });
	assert.deepEqual(ok.lines, ["setup: Lingering is on", "job: installed and loaded as a systemd user timer, then removed"]);

	const refused = quiet();
	checkJob({ fail: refused.err, log: refused.log, system: "linux", run: fake([], { setup: 1 }) });
	assert.deepEqual(refused.lines, ["setup exited 1: no bus"]);

	const home = join(homedir(), "e2e-job");
	mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
	writeFileSync(join(home, ".config", "systemd", "user", "trash-panda-tick.timer"), "");
	const wrong = quiet();
	checkJob({ fail: wrong.err, log: wrong.log, home, system: "linux", run: fake([{ installed: true, loaded: false }, { installed: true, loaded: false }], { remove: 1 }) });
	assert.deepEqual(wrong.lines.slice(1, -1), [
		'after setup the job is {"installed":true,"loaded":false}, want installed and loaded',
		"remove exited 1: no bus",
		'after remove the job is {"installed":true,"loaded":false}, want neither',
		"after remove the timer file is still there",
	]);
});

test("e2e-job: on Windows the job is a scheduled task, and its file must be gone after remove", () => {
	const home = join(homedir(), "e2e-job-win");
	mkdirSync(join(home, ".trash-panda"), { recursive: true });
	writeFileSync(join(home, ".trash-panda", "trash-panda-tick.xml"), "");
	const states = [{ installed: true, loaded: true }, { installed: false, loaded: false }];
	const run = (args) => (args[0] === "diagnose" ? { status: 0, stdout: JSON.stringify({ job: states.shift() }) } : { status: 0, stdout: "", stderr: "" });
	const out = quiet();
	checkJob({ fail: out.err, log: out.log, home, system: "win32", run });
	assert.deepEqual(out.lines.slice(1), ["after remove the task file is still there", "job: installed and loaded as a scheduled task, then removed"]);
});

test("e2e-update: update runs from a global install made by npm through Node; a failed step is named", () => {
	const base = mkdtempSync(join(tmpdir(), "e2e-update-"));
	const calls = [];
	const ok = quiet();
	const run = (cmd, args) => (calls.push([cmd, ...args]), { status: 0, stdout: args.includes("pack") ? "notice\ntp-1.0.0.tgz\n" : "trash-panda 1.0.0 is the newest version.\n", stderr: "" });
	checkUpdate({ fail: ok.err, log: ok.log, base, env: {}, run });
	assert.equal(calls.length, 3);
	const npm = platform.npmCommand(process.execPath);
	assert.deepEqual(calls[0].slice(0, npm.length), npm, "npm runs as the platform runs it");
	assert.ok(calls[1].includes(join(base, "tp-1.0.0.tgz")));
	assert.match(calls[2].at(-2), /@oficiallyakshay[\\/]trash-panda[\\/]scripts[\\/]claude-leftovers-cleanup\.mjs$/);
	assert.match(ok.lines[0], /^update: trash-panda 1\.0\.0 is the newest version\. \(npm ran as /);
	const bad = quiet();
	checkUpdate({ fail: bad.err, log: bad.log, base, env: {}, run: () => ({ status: 1, stdout: "", stderr: "npm error code EINVAL\n" }) });
	assert.deepEqual(bad.lines, ["npm pack exited 1: npm error code EINVAL"]);
});

test("e2e-gh: on Windows gh is a copy of node.exe that answers as the fake gh through a preload, and other Node runs are untouched", () => {
	const bin = mkdtempSync(join(tmpdir(), "e2e-gh-"));
	const nodeOptions = fakeGhExe(bin, fakeGh("done-work", "a".repeat(40)));
	assert.equal(existsSync(join(bin, "gh.exe")), true);
	const env = { ...process.env, NODE_OPTIONS: nodeOptions };
	const merged = JSON.parse(execFileSync(join(bin, "gh.exe"), ["pr", "list", "--head", "done-work", "--state", "merged"], { env, encoding: "utf8" }));
	assert.deepEqual(merged.map((p) => p.number), [7]);
	assert.deepEqual(JSON.parse(execFileSync(join(bin, "gh.exe"), ["pr", "list", "--head", "other", "--state", "open"], { env, encoding: "utf8" })), []);
	assert.equal(execFileSync(process.execPath, ["-e", "console.log('plain node')"], { env, encoding: "utf8" }).trim(), "plain node");
});
