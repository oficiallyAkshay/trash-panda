/**
 * test/dev-caches.test.mjs — the developer-cache rule: only under the low mark,
 * and only when no process is inside, has a file open inside or names the
 * folder. The folders are the platform's own, under the test's empty HOME.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runLeftoversCleanup, summaryLine } from "../src/claude-leftovers.mjs";
import { platform } from "../src/platform/index.mjs";
import { LSOF_BIN } from "../src/worktree-liveness.mjs";

const PS = "/bin/ps";
const roomy = () => ({ bavail: 90, blocks: 100, bsize: 1024 ** 3 });
const tight = () => ({ bavail: 5, blocks: 100, bsize: 1024 ** 3 });
const dirs = platform.devCacheDirs;
const [npm, goBuild, swiftpm, derived] = dirs;

/** Fill every cache again, under the test's HOME only. */
function fill() {
	for (const d of dirs) {
		assert.ok(d.startsWith(process.env.HOME), `${d} is outside the test home`);
		rmSync(d, { recursive: true, force: true });
		mkdirSync(join(d, "sub"), { recursive: true });
		writeFileSync(join(d, "sub", "f"), "x".repeat(4096));
	}
}

function fakeExec({ cwds = [], openFiles = () => [], procs = [] } = {}) {
	return async (cmd, args) => {
		if (cmd === LSOF_BIN) {
			const list = args.includes("cwd") ? cwds : openFiles();
			if (list === null) throw new Error("lsof failed");
			return { stdout: list.map((p, i) => `p${100 + i}\nn${p}`).join("\n") };
		}
		if (cmd === PS) return { stdout: procs.map((a) => `01:00 ${a}`).join("\n") };
		if (cmd === "/usr/bin/du") return { stdout: "8\tx\n" };
		throw new Error(`unexpected ${cmd}`);
	};
}

function run(exec = fakeExec(), { settings = {}, statfsImpl = tight, apply = true } = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "dev-caches-")));
	return runLeftoversCleanup({
		apply,
		only: "devcaches",
		volume: root,
		deps: { execImpl: exec, chromeRoots: [], vmRoots: [], registryPath: join(root, "none.json"), home: root, scratchRoot: join(root, "none"), settings: { preview: false, ...settings }, statfsImpl, uvBin: null, playwrightRoot: null },
	});
}

test("dev-caches: the macOS list is the four caches", () => {
	const at = (p) => join(process.env.HOME, p);
	assert.deepEqual(dirs, [at(".npm/_cacache"), at("Library/Caches/go-build"), at("Library/Caches/org.swift.swiftpm"), at("Library/Developer/Xcode/DerivedData")]);
});

test("dev-caches: under the low mark unused caches go, and nothing beside them", async () => {
	fill();
	const beside = join(process.env.HOME, "Library/Developer/Xcode/Archives");
	mkdirSync(beside, { recursive: true });
	const r = await run();
	assert.deepEqual(r.devCaches.removed.map((x) => x.path), dirs);
	assert.ok(dirs.every((d) => !existsSync(d)));
	assert.ok(existsSync(beside) && existsSync(join(process.env.HOME, ".npm")));
	assert.match(summaryLine(r), /removed .*4 developer caches/);
});

test("dev-caches: space not low, the setting off or preview keeps every cache", async () => {
	fill();
	const spare = await run(fakeExec(), { statfsImpl: roomy });
	assert.deepEqual([spare.devCaches.removed, spare.devCaches.kept.map((k) => k.reason)], [[], dirs.map(() => "space is not low")]);
	const off = await run(fakeExec(), { settings: { devCaches: false } });
	assert.deepEqual([off.devCaches.removed, off.devCaches.kept], [[], []]);
	const preview = await run(fakeExec(), { apply: false });
	assert.equal(preview.devCaches.removed.length, 4);
	assert.ok(dirs.every((d) => existsSync(d)));
});

test("dev-caches: a process inside, with a file open inside or naming it keeps that cache", async () => {
	fill();
	const r = await run(fakeExec({ cwds: [join(npm, "sub")], openFiles: () => [join(goBuild, "sub", "f")], procs: [`swift build --cache-path ${swiftpm}`] }));
	assert.ok(existsSync(npm) && existsSync(goBuild) && existsSync(swiftpm));
	assert.equal(existsSync(derived), false);
	assert.deepEqual(r.devCaches.kept.map((k) => k.path), [npm, goBuild, swiftpm]);
});

test("dev-caches: a failed open-file list, a late open file or space that came back keeps", async () => {
	fill();
	await run(fakeExec({ openFiles: () => null }));
	assert.ok(dirs.every((d) => existsSync(d)));
	let looks = 0;
	const late = await run(fakeExec({ openFiles: () => (looks++ ? dirs.map((d) => join(d, "sub", "f")) : []) }));
	assert.ok(dirs.every((d) => existsSync(d)));
	assert.ok(late.devCaches.kept.every((k) => k.reason === "changed before the delete"));
	let stats = 0;
	// The first reads of free space are the run's "before" and its first look.
	await run(fakeExec(), { statfsImpl: () => (stats++ < 2 ? tight() : roomy()) });
	assert.ok(dirs.every((d) => existsSync(d)));
});

test("dev-caches: a cache that is a link stays, and so does its target", { skip: process.platform === "win32" && "links need admin rights on Windows" }, async () => {
	fill();
	const target = join(process.env.HOME, "moved");
	mkdirSync(target, { recursive: true });
	writeFileSync(join(target, "f"), "x");
	rmSync(derived, { recursive: true });
	symlinkSync(target, derived);
	const r = await run();
	assert.ok(existsSync(join(target, "f")));
	assert.equal(r.devCaches.kept.find((k) => k.path === derived)?.reason, "not a plain directory");
});
