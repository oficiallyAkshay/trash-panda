/**
 * test/gaps.test.mjs — the failure paths of the owner readers, the judge, the
 * cache and the hooks: each one keeps an item or says nothing, never throws
 * into a run. Real files; nothing here removes anything outside its own folder.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openCache } from "../src/cache.mjs";
import { sweepScratch } from "../src/claude-leftovers.mjs";
import { cleanCopy, idleLongEnough, judge, systemProtected } from "../src/judge.mjs";
import { headlessOwner } from "../src/owners/headless.mjs";
import { claudeScratchName, mentionIndex, shortScratchesOf } from "../src/owners/transcripts.mjs";
import { endingSessionPid } from "../src/triggers.mjs";

const tmp = (p) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const posix = process.platform !== "win32";
const notRoot = posix && process.getuid?.() !== 0;

test("cache: a write that fails costs only the time to look again", () => {
	const root = tmp("tp-cache-");
	const file = join(root, "plain");
	writeFileSync(file, "x");
	const cache = openCache(join(file, "inside"));
	cache.data.seen.a = { cwd: null };
	assert.doesNotThrow(() => cache.save());
});

test("transcripts: a session's numbers come from its own folder or from any folder, and what cannot be read says nothing", () => {
	const root = tmp("tp-tr-");
	const history = join(root, "history");
	const line = (id, n) => `${JSON.stringify({ sessionId: id, scratchpadDirectory: `/t/s/${n}/scratchpad` })}\n`;
	mkdirSync(join(history, "zzz", "sub"), { recursive: true });
	writeFileSync(join(history, "zzz", "sub", "abc.jsonl"), line("abc", "7") + line("other", "8"));
	writeFileSync(join(history, "zzz", "gone.jsonl"), line("gone", "9"));
	writeFileSync(join(history, "zzz", "partial.jsonl"), line("partial", "1").trimEnd());
	writeFileSync(join(history, "zzz", "note.txt"), "x");
	// A folder where a transcript should be cannot be read.
	mkdirSync(join(history, claudeScratchName("/w"), "dir1.jsonl"), { recursive: true });
	const ctx = { historyDir: history, cache: openCache(join(root, "cache")) };
	assert.deepEqual(shortScratchesOf(ctx, "abc", "/nowhere"), { own: "7", all: ["7", "8"] });
	assert.deepEqual(shortScratchesOf(ctx, "partial", "/nowhere"), { own: null, all: [] });
	assert.deepEqual(shortScratchesOf(ctx, "dir1", "/w"), { own: null, all: [] });
	// Gone after the one listing of the run.
	unlinkSync(join(history, "zzz", "gone.jsonl"));
	assert.deepEqual(shortScratchesOf(ctx, "gone", "/nowhere"), { own: null, all: [] });
	assert.deepEqual(shortScratchesOf({ historyDir: join(root, "none"), cache: openCache(join(root, "c2")) }, "abc", "/w"), { own: null, all: [] });
});

test("transcripts: a path is named by a transcript changed since, by its full name or one level below", { skip: !posix && "paths in transcripts are slashes" }, () => {
	const root = tmp("tp-mention-");
	const proj = join(root, "proj");
	const history = join(root, "history");
	mkdirSync(proj);
	mkdirSync(join(history, "h"), { recursive: true });
	writeFileSync(join(history, "h", "s1.jsonl"), `${JSON.stringify({ a: `${proj}/wt1/file` })}\n${JSON.stringify({ b: `${proj}/wt2` })}\n`);
	const ctx = { historyDir: history, cache: openCache(join(root, "cache")) };
	const one = mentionIndex(ctx, [{ dir: proj, depth: 1 }]);
	assert.equal(one(join(proj, "wt1"), 0), true);
	assert.equal(one(join(proj, "wt3"), 0), false);
	assert.equal(one(join(proj, "wt1"), Date.now() + 1e7), false, "a transcript older than the item");
	assert.equal(one(join(root, "elsewhere", "x"), 0), true, "not under a listed folder: cannot be told");
	assert.equal(mentionIndex(ctx, [{ dir: proj, depth: 1 }], () => true)(join(proj, "wt1"), 0), false, "a skipped transcript names nothing");
	const two = mentionIndex(ctx, [{ dir: proj, depth: 2 }]);
	assert.equal(two(join(proj, "wt1", "file"), 0), true);
	assert.equal(two(join(proj, "wt1", "other"), 0), false);
	if (notRoot) {
		const shut = join(history, "h", "shut.jsonl");
		writeFileSync(shut, "x\n");
		chmodSync(shut, 0);
		try {
			assert.equal(mentionIndex({ historyDir: history, cache: openCache(join(root, "c3")) }, [{ dir: proj, depth: 1 }])(join(proj, "wt9"), 0), true, "an unreadable transcript counts as naming it");
		} finally {
			chmodSync(shut, 0o600);
		}
	}
});

test("headless owner: a record that cannot be read throws, a vanished one is skipped, and a running session's scratch numbers keep", { skip: !posix && "needs links" }, () => {
	const root = tmp("tp-headless-");
	const dir = join(root, "sessions");
	const history = join(root, "history");
	const cwd = join(root, "wt");
	mkdirSync(dir);
	mkdirSync(cwd);
	mkdirSync(join(history, claudeScratchName(cwd)), { recursive: true });
	writeFileSync(join(history, claudeScratchName(cwd), "run1.jsonl"), `${JSON.stringify({ sessionId: "run1", scratchpadDirectory: "/t/s/55/scratchpad" })}\n`);
	writeFileSync(join(dir, "1.json"), JSON.stringify({ pid: 1234, sessionId: "run1", cwd, entrypoint: "sdk-cli" }));
	symlinkSync(join(root, "missing.json"), join(dir, "2.json"));
	const ask = headlessOwner({ headlessDir: dir, historyDir: history, cache: openCache(join(root, "cache")), alive: () => true });
	assert.equal([ask({ path: "/x/s/55", id: "55", shortScratch: "55" })].flat()[0], "no");
	assert.equal(ask({ path: "/x/s/66", id: "66", shortScratch: "66" }), "not mine");
	writeFileSync(join(dir, "3.json"), "{");
	assert.throws(() => headlessOwner({ headlessDir: dir, historyDir: history, cache: openCache(join(root, "c2")), alive: () => true }), SyntaxError);
});

test("headless owner: a working folder that is gone is not proof", () => {
	const root = tmp("tp-gone-");
	const gone = join(root, "gone");
	writeFileSync(join(root, "9.json"), JSON.stringify({ pid: 9, sessionId: "helper", cwd: gone, entrypoint: "sdk-cli" }));
	const ask = headlessOwner({ headlessDir: root, historyDir: join(root, "none"), cache: openCache(join(root, "cache")), alive: () => false });
	assert.equal(ask({ path: gone }), "not mine");
});

test("judge: a copy that cannot be read keeps, and so does one whose git cannot say", async () => {
	const root = tmp("tp-judge2-");
	const cache = openCache(join(root, "cache"));
	assert.equal(await cleanCopy({ path: join(root, "nope"), execImpl: async () => ({ stdout: "" }), cache, now: Date.now() }), "files unreadable");
	assert.equal(await idleLongEnough(root, Date.now() + 1e7, async () => { throw new Error("git failed"); }), false);
	const plain = join(root, "plain");
	mkdirSync(plain);
	assert.equal((await judge("worktree", { path: plain, look: { owners: [] } })).keep, "not a linked worktree");
	// A session folder inside the scratch root is asked about as its own session.
	const look = { owners: [() => "yes"], cwds: [], openPaths: [], procs: [] };
	const scratchRoot = join(root, "scr");
	const scratch = join(scratchRoot, "-w", "sess");
	mkdirSync(scratch, { recursive: true });
	writeFileSync(join(scratch, "f"), "x");
	const item = { path: scratch, id: "sess", realRoot: scratchRoot, scratchRoot, now: Date.now(), uid: process.getuid?.() ?? 0, look };
	assert.equal((await judge("scratch", item)).keep, undefined);
	// And one outside it has no session folder around it.
	assert.equal((await judge("scratch", { ...item, scratchRoot: root })).keep, undefined);
});

test("judge: macOS file flags are read with stat, and a failure reads as not protected", () => {
	const root = tmp("tp-flags-");
	const real = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: "darwin" });
	try {
		assert.equal(typeof systemProtected(root), "boolean");
		assert.equal(systemProtected(join(root, "none")), false);
	} finally {
		Object.defineProperty(process, "platform", real);
	}
});

test("scratch: a session group folder that cannot be listed is skipped", { skip: !notRoot && "needs a user who cannot read it" }, async () => {
	const root = tmp("tp-scratch2-");
	const group = join(root, "-w-proj");
	mkdirSync(group);
	chmodSync(group, 0);
	try {
		const r = await sweepScratch({ scratchRoot: root });
		assert.deepEqual([r.removed, r.kept, r.skipped], [[], [], null]);
	} finally {
		chmodSync(group, 0o700);
	}
});

test("session end: the process waited for is the hook's, else the parent or the shell's parent", { skip: process.platform === "win32" && "no ps" }, () => {
	const ps = (comm, up) => (cmd, args) => (args.includes("comm=") ? comm : up);
	assert.equal(endingSessionPid({ input: null, ppid: 5, run: ps("-bash\n", "9\n") }), 5, "a login shell's name does not match");
	assert.equal(endingSessionPid({ input: null, ppid: 5, run: ps("/bin/bash\n", "9\n") }), 9);
	assert.equal(endingSessionPid({ input: null, ppid: 5, run: ps("sh\n", "1\n") }), 5, "init is not a session");
	assert.equal(endingSessionPid({ input: null, ppid: 5, run: () => { throw new Error("no ps"); } }), 5);
});
