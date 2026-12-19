/**
 * test/run-cost-helpers.test.mjs — two small parts of one cleanup run in
 * src/claude-leftovers.mjs: the child-process count of the run cost, and the
 * recheck that flags a removal whose session shows as running again.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { countingExec, stillRunning } from "../src/claude-leftovers.mjs";

test("counting-exec-counts-sync-async-and-failed-children", async () => {
	const children = { count: 0, wallMs: 0 };
	assert.equal(countingExec(() => "out", children)("a"), "out");
	assert.equal(await countingExec(async () => "later", children)("b"), "later");
	assert.throws(
		() =>
			countingExec(() => {
				throw new Error("spawn failed");
			}, children)("c"),
		/spawn failed/,
	);
	assert.equal(children.count, 3);
	assert.ok(children.wallMs >= 0);
});

test("still-running-flags-a-running-session-and-a-failing-reader-flags-nothing", async () => {
	const items = [{ path: "/s/a", id: "a" }, { path: "/s/b", id: "b" }];
	const failing = async () => {
		throw new Error("records unreadable");
	};
	const reader = async (item) => (item.id === "a" ? ["no", "running"] : "yes");
	assert.deepEqual(await stillRunning(items, [failing, reader]), ["/s/a"]);
	assert.deepEqual(await stillRunning(items, [failing]), []);
	assert.deepEqual(await stillRunning([], [reader]), []);
	assert.deepEqual(await stillRunning(items, null), []);
});
