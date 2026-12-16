#!/usr/bin/env node
/**
 * scripts/ci-platform.mjs — the CI entry for one operating system.
 *
 * On a system the platform module (src/platform/) supports, it runs the full
 * suite (`node --test`, as `npm test` does, with no shell) and then the end-to-end check `scripts/e2e.mjs` once that
 * file exists; until then it says the step is skipped. On any other system it
 * runs the command line and checks the clean refusal: exit code 78 and the line
 * `trash-panda: not supported on <system> yet`, for each command below.
 *
 * Exits 0 when every step passed, 1 otherwise. Node flags given to this script
 * (`--import`) are passed on to the command line it starts.
 */

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { platform, refusal } from "../src/platform/index.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "scripts", "claude-leftovers-cleanup.mjs");
const E2E = join(ROOT, "scripts", "e2e.mjs");
// The report, a run by hand, the scheduled tick, the hook, setup and the version: each must refuse.
// The full suite, the first step on a supported system: `npm test` run by Node itself, since npm runs the
// script with cmd.exe on Windows. Its environment is the script's (package.json).
export const SUITE = [process.execPath, ["--test", "test/*.test.mjs"], { TRASH_PANDA_PLATFORM: "darwin" }];
export const REFUSAL_COMMANDS = [[], ["run"], ["tick"], ["session-start"], ["setup"], ["--version"]];

const runCli = (args) => spawnSync(process.execPath, [...process.execArgv, CLI, ...args], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });

/** The problems with the refusal of each command, [] when every one refused cleanly. `run` returns `{ status, stdout, stderr }`. */
export function refusalProblems(part = platform, { run = runCli, commands = REFUSAL_COMMANDS } = {}) {
	const want = refusal(part);
	const problems = [];
	for (const args of commands) {
		const name = args.length ? args.join(" ") : "(no command)";
		const r = run(args);
		const lines = `${r.stdout ?? ""}${r.stderr ?? ""}`.split("\n").filter(Boolean);
		if (r.status !== want.code) problems.push(`${name}: exit code ${r.status}, want ${want.code}`);
		if (lines.length !== 1 || lines[0] !== want.line) problems.push(`${name}: printed ${JSON.stringify(lines)}, want ${JSON.stringify([want.line])}`);
	}
	return problems;
}

/** Run one step with its output shown; true when it exited 0. */
export function step(cmd, args, env = {}) {
	const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...env } });
	return r.status === 0;
}

export function main({ log = console.log, err = console.error, part = platform, run = step, exists = existsSync } = {}) {
	const want = refusal(part);
	if (want) {
		const problems = refusalProblems(part);
		for (const p of problems) err(`refusal check: ${p}`);
		if (!problems.length) log(`refusal check: ${REFUSAL_COMMANDS.length} commands exit ${want.code} with "${want.line}"`);
		return problems.length ? 1 : 0;
	}
	const suiteOk = run(...SUITE);
	if (!exists(E2E)) {
		log("end-to-end check skipped: scripts/e2e.mjs does not exist yet");
		return 0;
	}
	return run(process.execPath, [E2E]) && suiteOk ? 0 : 1;
}

/** True when `argv1` (the started script) is this file, through any link; false when it is no file. */
export function isMain(argv1 = process.argv[1]) {
	try {
		return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMain()) process.exitCode = main();
