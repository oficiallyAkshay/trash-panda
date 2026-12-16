/**
 * test/e2e.test.mjs — scripts/e2e.mjs, the end-to-end check CI runs after the
 * suite: once for real on this system (the job part left out), and with a
 * faked command line for each way it reports a problem.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkJob, main } from "../scripts/e2e.mjs";

const quiet = () => {
	const lines = [];
	return { lines, log: (l) => lines.push(l), err: (l) => lines.push(l) };
};

test("e2e: the real command line removes exactly what may go from a seeded home and keeps the rest with its reason", async () => {
	const out = quiet();
	assert.equal(await main({ job: false, log: out.log, err: out.err }), 0, out.lines.join("\n"));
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
	assert.equal(await main({ job: false, ...failing, run: () => ({ status: 1, stdout: "", stderr: "broken\n" }), waitMs: 0 }), 1);
	const text = failing.lines.join("\n");
	assert.match(text, /e2e: the report exited 1: broken/);
	assert.match(text, /e2e: report: would remove .*merged: got null, want "merged in pull request 7"/);
	assert.match(text, /e2e: run --only worktrees exited 1: broken/);
	assert.match(text, /e2e: run --only caches: removed no history line with no history line errors, want 1 with 0/);
	assert.match(text, /e2e: run --only scratch: .*gone-one is still there/);

	const idle = quiet();
	const run = (args, env) => ({ status: 0, stdout: args.length ? "" : `  keep ${env.HOME}/stray: why\n`, stderr: "" });
	assert.equal(await main({ job: false, ...idle, run, waitMs: 0 }), 1);
	assert.match(idle.lines.join("\n"), /e2e: report: unexpected keep .*\/stray: why/);

	const thrown = quiet();
	const boom = () => {
		throw new Error("boom");
	};
	assert.equal(await main({ job: false, ...thrown, run: boom }), 1);
	assert.match(thrown.lines.join("\n"), /e2e: Error: boom/);
});

test("e2e-job: setup, a loaded job and remove pass; each wrong step is named", () => {
	const fake = (diagnose, { setup = 0, remove = 0 } = {}) => {
		const states = [...diagnose];
		return (args) => (args[0] === "diagnose" ? { status: 0, stdout: JSON.stringify({ job: states.shift() }) } : { status: args[0] === "setup" ? setup : remove, stdout: "Lingering is on\n", stderr: "no bus\n" });
	};
	const ok = quiet();
	checkJob({ fail: ok.err, log: ok.log, run: fake([{ installed: true, loaded: true }, { installed: false, loaded: false }]) });
	assert.deepEqual(ok.lines, ["setup: Lingering is on", "job: installed and loaded as a systemd user timer, then removed"]);

	const refused = quiet();
	checkJob({ fail: refused.err, log: refused.log, run: fake([], { setup: 1 }) });
	assert.deepEqual(refused.lines, ["setup exited 1: no bus"]);

	const home = join(homedir(), "e2e-job");
	mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
	writeFileSync(join(home, ".config", "systemd", "user", "trash-panda-tick.timer"), "");
	const wrong = quiet();
	checkJob({ fail: wrong.err, log: wrong.log, home, run: fake([{ installed: true, loaded: false }, { installed: true, loaded: false }], { remove: 1 }) });
	assert.deepEqual(wrong.lines.slice(1, -1), [
		'after setup the job is {"installed":true,"loaded":false}, want installed and loaded',
		"remove exited 1: no bus",
		'after remove the job is {"installed":true,"loaded":false}, want neither',
		"after remove the timer file is still there",
	]);
});
