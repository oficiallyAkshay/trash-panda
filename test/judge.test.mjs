/**
 * test/judge.test.mjs — the one rule every finder relies on: a check that fails
 * or cannot run keeps the item (src/judge.mjs). Nothing here removes anything.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { judge, mustGo, stillRemovable } from "../src/judge.mjs";

test("judge: an unknown kind, a thrown check and a probe that did not answer all keep", async () => {
	const path = mkdtempSync(join(tmpdir(), "tp-judge-"));
	assert.equal((await judge("nothing", { path })).keep, "no rule judges this kind");
	const gone = await judge("chrome", { path: join(path, "gone"), look: { openPaths: [], procs: [] } });
	assert.equal(gone.error.code, "ENOENT");
	const look = { cwds: null, openPaths: null, procs: null };
	assert.equal((await judge("vm", { path, look })).keep, "a process is inside, or that could not be checked");
	assert.equal(await stillRemovable("vm", { path, look }), false);
	await assert.rejects(mustGo("vm", { path, look }), /could not be checked/);
	assert.equal(await stillRemovable("vm", { path, look: { cwds: [], openPaths: [], procs: [] } }), true);
});
