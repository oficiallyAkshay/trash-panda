#!/usr/bin/env node
/**
 * scripts/bench-preview.mjs — times one preview with many removals. It plants
 * about 5,000 removable items in a new folder (old temp entries: files, small
 * folders and folders that hold a git clone whose commits its remote has, and
 * session scratch folders, beside --transcripts transcripts of other sessions), then runs one preview of the real cleanup against
 * that folder only and prints how long it took and how many items it would remove.
 *
 *   node scripts/bench-preview.mjs [--items 5000] [--transcripts 2000] [--max-seconds 60]
 *
 * Every item is made before the "last restart" the run is given, so nothing
 * waits for idle days. The real open-file and process lists are read, as in a
 * real run. Nothing outside the planted folder is looked at or removed, and the
 * folder is deleted at the end. Exits 1 when the preview found fewer removals
 * than were planted or took longer than --max-seconds.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { runLeftoversCleanup } from "../src/claude-leftovers.mjs";

const { values } = parseArgs({ options: { items: { type: "string", default: "5000" }, transcripts: { type: "string", default: "2000" }, "max-seconds": { type: "string", default: "60" } } });
const ITEMS = Number(values.items);
const MAX_SECONDS = Number(values["max-seconds"]);

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (...args) => execFileSync("git", ["-c", "user.email=bench@example.invalid", "-c", "user.name=bench", "-c", "commit.gpgsign=false", ...args], { env: GIT_ENV, stdio: "ignore" });

/** Plants the items under `base`; returns the roots the run is pointed at. */
function plant(base, items, transcripts) {
	const tempRoot = join(base, "T");
	const scratchRoot = join(base, "claude-tmp", "claude-0");
	const empty = join(base, "empty");
	const headlessDir = join(base, "sessions");
	const historyDir = join(base, "projects");
	for (const d of [tempRoot, scratchRoot, empty, headlessDir, historyDir]) mkdirSync(d, { recursive: true });
	// One repository the clones come from, outside the swept folder, so each clone's commits are on its remote.
	const origin = join(base, "origin");
	mkdirSync(origin);
	git("-C", origin, "init", "-q", "-b", "main");
	writeFileSync(join(origin, "README.md"), "origin\n");
	git("-C", origin, "add", "README.md");
	git("-C", origin, "commit", "-q", "-m", "start");
	const clones = Math.round(items * 0.02);
	const scratch = Math.round(items * 0.1);
	const folders = Math.round(items * 0.2);
	const headless = Math.round(items * 0.2);
	const files = items - clones - scratch - folders - headless;
	for (let i = 0; i < files; i++) writeFileSync(join(tempRoot, `leftover-${i}.txt`), "x");
	for (let i = 0; i < folders; i++) {
		const dir = join(tempRoot, `test-run-${i}`, "sub");
		mkdirSync(dir, { recursive: true });
		for (let f = 0; f < 5; f++) writeFileSync(join(dir, `f${f}.json`), "{}");
	}
	for (let i = 0; i < clones; i++) git("clone", "-q", origin, join(tempRoot, `clone-${i}`, "repo"));
	const group = join(scratchRoot, "-Users-someone-code-app");
	for (let i = 0; i < scratch; i++) {
		const dir = join(group, `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`, "scratchpad");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "notes.md"), "notes\n");
	}
	// A headless session whose process is gone ran in each of these; its transcript names its own folder.
	const realTemp = realpathSync(tempRoot);
	for (let i = 0; i < headless; i++) {
		const cwd = join(realTemp, `headless-run-${i}`);
		mkdirSync(join(cwd, "out"), { recursive: true });
		writeFileSync(join(cwd, "out", "result.txt"), "done\n");
		const id = `${String(i).padStart(8, "0")}-1111-4000-8000-000000000000`;
		// No process has a number this high, so every session is over.
		writeFileSync(join(headlessDir, `${2 ** 30 + i}.json`), JSON.stringify({ pid: 2 ** 30 + i, sessionId: id, cwd, entrypoint: "sdk-cli" }));
		const group = join(historyDir, cwd.replace(/[^a-zA-Z0-9]/g, "-"));
		mkdirSync(group, { recursive: true });
		writeFileSync(join(group, `${id}.jsonl`), `${JSON.stringify({ sessionId: id, cwd, message: `wrote ${cwd}/out/result.txt` })}\n`);
	}
	// Transcripts of other sessions (a person's, or helpers elsewhere), written after every item, that name none of them.
	const others = join(historyDir, "-Users-someone-code-app");
	mkdirSync(others, { recursive: true });
	for (let i = 0; i < transcripts; i++) writeFileSync(join(others, `${String(i).padStart(8, "0")}-2222-4000-8000-000000000000.jsonl`), `${JSON.stringify({ message: "edited src/app.mjs" })}\n`);
	return { tempRoot: realTemp, scratchRoot: realpathSync(scratchRoot), empty, headlessDir, historyDir, planted: items };
}

const base = mkdtempSync(join(tmpdir(), "tp-bench-"));
let code = 0;
try {
	const t0 = performance.now();
	const { tempRoot, scratchRoot, empty, headlessDir, historyDir, planted } = plant(base, ITEMS, Number(values.transcripts));
	const plantSec = (performance.now() - t0) / 1000;
	const deps = {
		settings: { preview: true, tempUnlisted: true, tempPrefixes: [], repoRoots: [], testDirs: [], moduleCacheDirs: [], devCaches: false, ownerCommands: [] },
		tempRoot,
		tempRootRe: /.*/,
		sharedTempRoot: null,
		scratchRoot,
		registryPath: null,
		sessionsDir: join(empty, "sessions"),
		headlessDir,
		historyDir,
		cacheDir: join(base, "state"),
		chromeRoots: [],
		vmRoots: [],
		uvBin: null,
		playwrightRoot: null,
		// The last restart is now: every planted item was made before it.
		bootMs: Date.now() + 1000,
	};
	const t1 = performance.now();
	const r = await runLeftoversCleanup({ apply: true, measureLargest: false, deps });
	const seconds = (performance.now() - t1) / 1000;
	const removals = r.temp.removedCount + r.scratch.removed.length;
	console.log(`planted ${planted} items in ${plantSec.toFixed(1)} s`);
	console.log(`preview: ${removals} would be removed (${r.temp.removedCount} temp entries, ${r.scratch.removed.length} scratch folders) in ${seconds.toFixed(1)} s`);
	if (r.apply) throw new Error("the run was not a preview");
	if (removals < planted) {
		console.error(`only ${removals} of ${planted} planted items would be removed; kept: ${JSON.stringify(r.temp.unlisted?.kept ?? {})} ${JSON.stringify(r.scratch.kept.slice(0, 3))}`);
		code = 1;
	}
	if (seconds > MAX_SECONDS) {
		console.error(`the preview took ${seconds.toFixed(1)} s, over the ${MAX_SECONDS} s limit`);
		code = 1;
	}
} finally {
	rmSync(base, { recursive: true, force: true });
}
process.exit(code);
