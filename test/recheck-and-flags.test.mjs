/**
 * test/recheck-and-flags.test.mjs — two ways a real apply removed nothing:
 * the check before a delete passes no cache and must still judge (not throw),
 * and a folder the system forbids unlinking stays kept, not counted as an error.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { cleanCopy, inspect, systemProtected } from "../src/judge.mjs";

const execFileP = promisify(execFile);

test("cleanCopy: with no cache (the check before a delete) a clean copy judges clean, no throw", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "tp-recheck-")));
	try {
		execFileSync("git", ["-C", dir, "init", "-q"]);
		const why = await cleanCopy({ path: dir, execImpl: execFileP, cache: undefined, now: Date.now() });
		assert.equal(why, null);
		writeFileSync(join(dir, "f"), "x");
		assert.match(String(await cleanCopy({ path: dir, execImpl: execFileP, cache: undefined, now: Date.now() })), /uncommitted/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("inspect: a folder with file flags that forbid removal is kept", { skip: process.platform !== "darwin" }, () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "tp-flags-")));
	const sub = join(dir, "daemon");
	mkdirSync(sub);
	try {
		assert.equal(systemProtected(sub), false);
		execFileSync("/usr/bin/chflags", ["uchg", sub]);
		assert.equal(systemProtected(sub), true);
		assert.equal(inspect(sub, Number.POSITIVE_INFINITY, process.getuid()).keep, "the system protects it from removal");
	} finally {
		execFileSync("/usr/bin/chflags", ["nouchg", sub]);
		rmSync(dir, { recursive: true, force: true });
	}
});
