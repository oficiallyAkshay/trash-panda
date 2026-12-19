/**
 * test/judge.test.mjs — the one rule every finder relies on: a check that fails
 * or cannot run keeps the item (src/judge.mjs). Nothing here removes anything.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openCache } from "../src/cache.mjs";
import { judge, mustGo, stillRemovable } from "../src/judge.mjs";
import { commandOwner } from "../src/owners/command.mjs";
import { desktopOwner } from "../src/owners/desktop.mjs";
import { headlessOwner } from "../src/owners/headless.mjs";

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

const DAY = 24 * 60 * 60 * 1000;

test("judge: scratch needs no reader to say no, and 30 idle days", async () => {
	const path = mkdtempSync(join(tmpdir(), "tp-scratch-"));
	writeFileSync(join(path, "f"), "x");
	const look = (...owners) => ({ owners, cwds: [], openPaths: [], procs: [] });
	const ask = (l, now = Date.now() + 31 * DAY) => judge("scratch", { path, id: "s", realRoot: path, now, uid: process.getuid?.() ?? 0, look: l });
	assert.equal((await ask(look(() => "yes", () => ["no", "running"]))).keep, "running");
	assert.equal((await ask(look(() => "maybe"))).keep, "its session is not over");
	assert.equal((await ask(look(() => "yes"), Date.now())).keep, "changed too recently");
	assert.match((await ask(look(() => "not mine"))).remove, /no session owns it/);
	assert.match((await ask(look(() => "yes"))).remove, /its session is over/);
	assert.equal((await ask({ ...look(), owners: null })).keep, "session records unreadable");
});

test("owners: a paused desktop session keeps, an archived or deleted one is over", () => {
	const root = mkdtempSync(join(tmpdir(), "tp-owners-"));
	const sessionsDir = join(root, "records", "account");
	mkdirSync(sessionsDir, { recursive: true });
	const record = (name, rec) => writeFileSync(join(sessionsDir, `${name}.json`), JSON.stringify(rec));
	record("paused", { cliSessionId: "p", cwd: "/w/paused", isArchived: false });
	record("done", { cliSessionId: "d", cwd: "/w/done", isArchived: true });
	record("dropped", { cliSessionId: "x", cwd: "/w/dropped", isArchived: false });
	const cache = openCache(join(root, "cache"));
	const load = () => desktopOwner({ sessionsDir: join(root, "records"), registryPath: null, historyDir: root, cache });
	const first = load();
	assert.equal(first({ path: "/s/p", id: "p" })[0], "no");
	assert.equal(first({ path: "/w/done" }), "yes");
	assert.equal(first({ path: "/s/other", id: "other" }), "not mine");
	cache.save();
	rmSync(join(sessionsDir, "dropped.json"));
	assert.equal(load()({ path: "/s/x", id: "x" }), "yes");
});

test("owners: a headless session is over when its process is gone; a command answers three ways", async () => {
	const root = mkdtempSync(join(tmpdir(), "tp-headless-"));
	const file = (pid, sessionId, entrypoint) => writeFileSync(join(root, `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: `/w/${sessionId}`, entrypoint }));
	file(1, "live", "sdk-cli");
	file(2, "gone", "sdk-cli");
	file(3, "desktop", "claude-desktop");
	const cache = openCache(join(root, "cache"));
	const load = () => headlessOwner({ headlessDir: root, historyDir: root, cache, alive: (pid) => pid === 1 });
	const ask = load();
	assert.equal(ask({ path: "/s/live", id: "live" })[0], "no");
	assert.equal(ask({ path: "/s/gone", id: "gone" }), "yes");
	assert.equal(ask({ path: "/s/desktop", id: "desktop" }), "not mine");
	rmSync(join(root, "1.json"));
	assert.equal(load()({ path: "/s/live", id: "live" }), "yes", "its file went: the process is gone");
	const answer = (stdout) => commandOwner(["/bin/x"], { execImpl: async () => ({ stdout }) })({ path: "/p" });
	assert.equal(await answer("yes\n"), "yes");
	assert.equal(await answer("not mine"), "not mine");
	assert.equal((await answer("no"))[0], "no");
	await assert.rejects(answer("perhaps"), /no answer/);
});
