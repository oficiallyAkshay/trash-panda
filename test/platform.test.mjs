#!/usr/bin/env node
// The platform module: the part for each system is picked once from
// process.platform, and on a system that is not supported every command only
// prints the refusal and exits 78. The other systems are faked by an --import
// that sets process.platform before any module loads.

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../scripts/claude-leftovers-cleanup.mjs";
import { REFUSAL_COMMANDS, refusalProblems } from "../scripts/ci-platform.mjs";
import { PLATFORM_ENV, choosePlatform, platform, refusal, systemKey } from "../src/platform/index.mjs";

const CLI = fileURLToPath(new URL("../scripts/claude-leftovers-cleanup.mjs", import.meta.url));
const CI = fileURLToPath(new URL("../scripts/ci-platform.mjs", import.meta.url));
const as = (name) => `data:text/javascript,Object.defineProperty(process,"platform",{value:${JSON.stringify(name)}})`;
// The suite's override (test/_lib/hermetic-env.mjs) is cleared, so the faked system is the one chosen.
const realEnv = () => {
	const env = { ...process.env };
	delete env[PLATFORM_ENV];
	return env;
};
const runAs = (name, script, args = []) => spawnSync(process.execPath, ["--import", as(name), script, ...args], { encoding: "utf8", timeout: 60_000, env: realEnv() });

test("platform-choice: each system gets its own part, chosen from process.platform", () => {
	assert.equal(choosePlatform("darwin").supported, true);
	assert.equal(choosePlatform("darwin").systemName, "macOS");
	assert.deepEqual([choosePlatform("linux").supported, choosePlatform("linux").systemName], [false, "Linux"]);
	assert.deepEqual([choosePlatform("win32").supported, choosePlatform("win32").systemName], [false, "Windows"]);
	assert.deepEqual(choosePlatform("freebsd"), { supported: false, systemName: "freebsd" });
	assert.equal(platform, choosePlatform(systemKey()));
});

test("platform-override: TRASH_PANDA_PLATFORM picks the part, process.platform when it is unset or empty", () => {
	assert.equal(systemKey({ [PLATFORM_ENV]: "darwin" }), "darwin");
	assert.equal(systemKey({ [PLATFORM_ENV]: "" }), process.platform);
	assert.equal(systemKey({}), process.platform);
	const r = spawnSync(process.execPath, [CLI, "run"], { encoding: "utf8", timeout: 60_000, env: { ...realEnv(), [PLATFORM_ENV]: "win32" } });
	assert.equal(r.status, 78, r.stderr);
	assert.equal(r.stderr, "trash-panda: not supported on Windows yet\n");
});

test("platform-refusal: the line and exit code 78 on a system not supported, none on a supported one", () => {
	assert.equal(refusal(choosePlatform("darwin")), null);
	assert.deepEqual(refusal(choosePlatform("linux")), { line: "trash-panda: not supported on Linux yet", code: 78 });
	assert.deepEqual(refusal(choosePlatform("win32")), { line: "trash-panda: not supported on Windows yet", code: 78 });
});

test("platform-refusal: main refuses every command on an unsupported system and runs nothing", async () => {
	const said = [];
	const never = () => assert.fail("a command ran on an unsupported system");
	for (const args of REFUSAL_COMMANDS) {
		const code = await main(args, { platform: choosePlatform("linux"), err: (l) => said.push(l), log: never, startRun: never, tick: never, sessionStart: never, reportOnly: never, notice: never });
		assert.equal(code, 78, args.join(" "));
	}
	assert.deepEqual(new Set(said), new Set(["trash-panda: not supported on Linux yet"]));
});

for (const [name, system] of [["linux", "Linux"], ["win32", "Windows"]]) {
	test(`platform-refusal: the real command line on ${system} prints the line and exits 78`, () => {
		for (const args of [["run"], ["setup"]]) {
			const r = runAs(name, CLI, args);
			assert.equal(r.status, 78, r.stderr);
			assert.equal(r.stdout, "");
			assert.equal(r.stderr, `trash-panda: not supported on ${system} yet\n`);
		}
	});
}

test("ci-platform: on an unsupported system it checks the refusal of every command and passes", () => {
	const r = runAs("linux", CI);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /refusal check: 6 commands exit 78 with "trash-panda: not supported on Linux yet"/);
});

test("ci-platform: a crash or a wrong line fails the refusal check", () => {
	const linux = choosePlatform("linux");
	const crash = refusalProblems(linux, { commands: [["run"]], run: () => ({ status: 1, stdout: "", stderr: "TypeError: process.getuid is not a function\n" }) });
	assert.equal(crash.length, 2, crash.join("\n"));
	const ok = refusalProblems(linux, { commands: [["run"]], run: () => ({ status: 78, stdout: "", stderr: "trash-panda: not supported on Linux yet\n" }) });
	assert.deepEqual(ok, []);
});
