/**
 * test/metrics.test.mjs — the opt-in anonymous metrics, src/metrics.mjs.
 * Feature: anonymous-metrics.
 *
 * Hermetic: nothing here reaches the network. A send goes to a fake fetch, or to
 * a local server that never answers.
 */

import "./_lib/hermetic-env.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { main } from "../scripts/claude-leftovers-cleanup.mjs";
import { CLASSES, CLEANUP_RULES } from "../src/claude-leftovers.mjs";
import * as M from "../src/metrics.mjs";
import { readSettings, settingsPath } from "../src/settings.mjs";
import { runOnce } from "../src/triggers.mjs";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SECRETS = ["/home/someone", "secret-repo", "secret-branch", "secret session", "secret.txt"];

const newDir = (settings) => {
	const dir = join(mkdtempSync(join(tmpdir(), "tp-metrics-")), ".trash-panda");
	mkdirSync(dir);
	if (settings !== undefined) writeFileSync(settingsPath(dir), typeof settings === "string" ? settings : JSON.stringify(settings));
	return dir;
};
const isOn = (dir) => readSettings(settingsPath(dir)).settings.metrics;

/** A cleanup result full of names that must never leave the machine. */
const result = () => {
	const item = { path: "/home/someone/secret-repo/secret.txt", repo: "/home/someone/secret-repo", branch: "secret-branch", bytes: 1024, reason: "secret session" };
	const rules = Object.fromEntries(CLEANUP_RULES.map(({ key }) => [key, { removed: [item], kept: [item], errors: 0, bytes: 1024, skipped: null }]));
	return { at: new Date(NOW).toISOString(), apply: true, preview: false, ...rules, duBytes: 10240, dfDeltaBytes: 0, freeBytesAfter: 1, largest: [] };
};

/** One runOnce with the fake cleanup; what it would have spawned. */
async function run(dir, { by = "hand", spawnImpl } = {}) {
	const spawned = [];
	const pcts = [15, 25];
	let t = NOW;
	await runOnce({
		dir,
		by,
		runImpl: async () => ((t += 4000), pcts.shift(), result()),
		now: () => t,
		diskImpl: () => ({ freeBytes: 1000, totalBytes: 4000, freePct: pcts[0] }),
		spawnImpl: spawnImpl ?? ((...a) => (spawned.push(a), { on: () => {}, unref: () => spawned.push("unref") })),
	});
	return spawned;
}

/** Run the spawned sender's own command with a fake fetch; what it posted. */
async function deliver(dir, spawned, over = {}) {
	const posts = [];
	for (const s of spawned.filter((x) => x !== "unref")) {
		const argv = s[1].slice(1);
		await main(argv, { dir, notice: () => {}, sendMetrics: (o) => M.send({ ...o, now: () => NOW, execImpl: () => "26.4.1\n", fetchImpl: async (url, init) => posts.push({ url, init, body: JSON.parse(init.body) }), ...over }) });
	}
	return posts;
}

test("metrics-off-sends-nothing", async () => {
	for (const settings of [undefined, {}, { preview: true }, { metrics: false }, { metrics: "yes" }, "{broken"]) {
		const dir = newDir(settings);
		assert.equal(isOn(dir), false, JSON.stringify(settings));
		assert.deepEqual(await run(dir), []);
		assert.equal(M.maybeSendDaily({ dir, spawnImpl: () => assert.fail("spawned") }), false);
		// Even a sender that was already started sends nothing, and makes no id.
		assert.equal(await M.send({ dir, name: "run_finished", props: {}, fetchImpl: () => assert.fail("sent") }), false);
		assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("metrics")), []);
	}
	// Turned off between the run and the send: nothing goes.
	const dir = newDir({ metrics: true });
	const spawned = await run(dir);
	assert.equal(spawned.filter((s) => s !== "unref").length, 2);
	M.setMetrics(dir, false);
	assert.deepEqual(await deliver(dir, spawned), []);
});

test("metrics-turned-off-while-a-send-is-under-way-sends-nothing", async () => {
	const dir = newDir({ metrics: true });
	let posts = 0;
	// The person turns metrics off while the sender reads the macOS version.
	const execImpl = () => {
		M.setMetrics(dir, false);
		return "26.4.1\n";
	};
	assert.equal(await M.send({ dir, name: "daily_report", execImpl, fetchImpl: async () => ((posts += 1), { ok: true }) }), false);
	assert.equal(posts, 0);
	assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("metrics")), []);
});

test("metrics-on-sends-only-the-listed-fields", async () => {
	const dir = newDir({ metrics: true, preview: false });
	const spawned = await run(dir, { by: "secret-repo" });
	assert.equal(spawned[0][0], process.execPath);
	assert.deepEqual(spawned[0][2], { detached: true, windowsHide: true, stdio: "ignore" });
	assert.equal(spawned[1], "unref");
	const posts = await deliver(dir, spawned);
	const common = { product: "trash-panda", schema_version: 1, $process_person_profile: false, $geoip_disable: true };
	const id = readFileSync(join(dir, "metrics-id"), "utf8");
	assert.match(id, UUID_RE);
	for (const p of posts) {
		assert.equal(p.url, "https://us.i.posthog.com/i/v0/e/");
		assert.equal(p.init.method, "POST");
		assert.deepEqual(Object.keys(p.body), ["api_key", "batch"]);
		assert.equal(p.body.api_key, M.KEY);
		assert.equal(p.body.batch.length, 1);
		const e = p.body.batch[0];
		assert.deepEqual(Object.keys(e), ["event", "distinct_id", "timestamp", "properties"]);
		assert.equal(e.distinct_id, id, "one id for every event");
		assert.equal(e.timestamp, new Date(NOW).toISOString());
		for (const s of [...SECRETS, dir]) assert.ok(!p.init.body.includes(s), `${s} left the machine`);
	}
	assert.deepEqual(posts.map((p) => p.body.batch[0].event), ["run_finished", "daily_report"]);
	// The run's own cost: counts and durations, with the version, the system and the machine class.
	const { wall_ms, cpu_user_ms, cpu_system_ms, peak_rss_bytes, fs_reads, fs_writes, children, child_wall_ms, items_seen, items_per_sec, cores, memory_bytes, ...rest } = posts[0].body.batch[0].properties;
	for (const n of [wall_ms, cpu_user_ms, cpu_system_ms, peak_rss_bytes, fs_reads, fs_writes, children, child_wall_ms, items_per_sec, cores, memory_bytes]) assert.ok(Number.isInteger(n) && n >= 0, String(n));
	assert.ok(peak_rss_bytes > 0 && cores > 0 && memory_bytes > 0);
	assert.equal(items_seen, 26);
	assert.deepEqual(rest, {
		...common,
		version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
		os: process.platform,
		warnings: 0,
		trigger: "tool",
		preview: false,
		bytes_back: 10240,
		items: 13,
		bytes_chrome: 1024,
		bytes_worktrees: 3072,
		bytes_scratch: 1024,
		bytes_rebuildables: 1024,
		bytes_tests: 1024,
		bytes_caches: 1024,
		bytes_uv: 1024,
		bytes_playwright: 1024,
		bytes_devcaches: 1024,
		bytes_temp: 1024,
		bytes_vm: 1024,
		free_pct_before: 15,
		free_pct_after: 25,
		duration_sec: 4,
	});
	const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
	assert.deepEqual(posts[1].body.batch[0].properties, { ...common, version, macos: "26.4.1", low_disk_on: true, schedule_on: true, session_start_on: true, low_mark_pct: 20, critical_mark_pct: 10, app_installed: posts[1].body.batch[0].properties.app_installed, os: process.platform, cores: posts[1].body.batch[0].properties.cores, memory_bytes: posts[1].body.batch[0].properties.memory_bytes });
	assert.equal(typeof posts[1].body.batch[0].properties.app_installed, "boolean");

	// A known trigger keeps its name; a preview frees nothing.
	const preview = newDir({ metrics: true });
	const [first] = await deliver(preview, await run(preview, { by: "lowDisk" }));
	assert.equal(first.body.batch[0].properties.trigger, "lowDisk");
	assert.equal(first.body.batch[0].properties.preview, true);
	assert.equal(first.body.batch[0].properties.bytes_back, 0);

	// Every class has a field; a value or a field that is not listed is dropped, an unknown event whole.
	for (const c of Object.keys(CLASSES)) assert.ok(M.EVENTS.run_finished[`bytes_${c}`], c);
	assert.deepEqual(M.clean("run_finished", { trigger: "secret-repo", items: "secret.txt", free_pct_after: 101, preview: "no", duration_sec: 1.5, bytes_uv: -1, path: "/Users/someone" }), {});
	assert.deepEqual(M.clean("daily_report", { version: "/Users/someone", macos: "secret session" }), {});
	assert.equal(M.clean("session_name", {}), null);
	assert.equal(await M.send({ dir, name: "session_name", props: {}, fetchImpl: () => assert.fail("sent") }), false);
});

test("a-failed-send-does-not-change-a-run", async () => {
	// The run's own cost differs from run to run; the rest of the line does not.
	const withoutCost = (text) => text.replace(/"cost":\{[^}]*\},/g, "");
	const files = (dir) => ["state.json", "history.jsonl"].map((f) => withoutCost(readFileSync(join(dir, f), "utf8")));
	const off = newDir({ metrics: false });
	await run(off);
	// The sender cannot start: the run's result is the same, and the lock is free.
	const on = newDir({ metrics: true });
	await run(on, {
		spawnImpl: () => {
			throw new Error("no process");
		},
	});
	assert.deepEqual(files(on), files(off));
	assert.equal(existsSync(join(on, "lock")), false);
	// A sender that fails to start later is heard, never thrown.
	let onError;
	await run(newDir({ metrics: true }), { spawnImpl: () => ({ on: (name, fn) => name === "error" && (onError = fn), unref: () => {} }) });
	assert.doesNotThrow(() => onError(new Error("ENOENT")));

	// The send fails, or the server answers an error: false, never thrown, nothing kept to try again.
	const spec = { dir: on, name: "run_finished", props: {} };
	assert.equal(await M.send({ ...spec, fetchImpl: async () => Promise.reject(new Error("offline")) }), false);
	assert.equal(await M.send({ ...spec, fetchImpl: async () => ({ ok: false }) }), false);
	assert.equal(await M.send({ ...spec, fetchImpl: async () => ({ ok: true }) }), true);
	assert.deepEqual(readdirSync(on).filter((f) => f.startsWith("metrics")), ["metrics-daily", "metrics-id"]);

	// A server that never answers: the send gives up by itself.
	const server = createServer(() => {}).listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		assert.equal(await M.send({ ...spec, endpoint: `http://127.0.0.1:${server.address().port}/`, timeoutMs: 100 }), false);
	} finally {
		server.closeAllConnections();
		server.close();
	}
	assert.ok(M.TIMEOUT_MS <= 5000, "the timeout is short");
});

test("the-daily-report-goes-once-a-day", async () => {
	const dir = newDir({ metrics: true });
	let spawns = 0;
	const day = (now) => M.maybeSendDaily({ dir, now: () => now, spawnImpl: () => (spawns++, { on: () => {}, unref: () => {} }) });
	assert.equal(day(NOW), true);
	assert.equal(day(NOW + M.DAY_MS - 1), false);
	assert.equal(day(NOW + M.DAY_MS), true);
	// A clock set back does not stop the reports.
	assert.equal(day(NOW - 10 * M.DAY_MS), true);
	assert.equal(spawns, 3);
	// A folder that cannot be written sends nothing, rather than every time.
	const stuck = newDir({ metrics: true });
	mkdirSync(join(stuck, "metrics-daily"));
	assert.equal(M.maybeSendDaily({ dir: stuck, spawnImpl: () => assert.fail("spawned") }), false);
	assert.equal(M.maybeSendDaily({ dir: newDir({ metrics: true }), spawnImpl: () => { throw new Error("no process"); } }), false);

	// The tick asks for it.
	const asked = [];
	assert.equal(await main(["tick"], { dir, notice: () => {}, tick: async () => ({ by: "schedule" }), dailyMetrics: (o) => asked.push(o) }), 0);
	assert.deepEqual(asked, [{ dir }]);
	// No macOS version and no app: the fields are left out or false.
	const facts = M.dailyFacts({ dir, execImpl: () => { throw new Error("no sw_vers"); }, appDirs: [join(dir, "none")] });
	assert.equal(facts.macos, null);
	assert.equal(facts.app_installed, false);
	mkdirSync(join(dir, M.APP_NAME));
	assert.equal(M.dailyFacts({ dir, appDirs: [dir], execImpl: () => "15.0" }).app_installed, true);
});

test("config-metrics-sets-shows-and-keeps-the-rest", async () => {
	const go = async (dir, ...rest) => {
		const out = [];
		const code = await main(["config", ...rest], { dir, notice: () => {}, log: (l) => out.push(l), err: (l) => out.push(`err ${l}`) });
		return { code, text: out.join("\n") };
	};
	const dir = newDir({ preview: false, lowMarkPct: 30 });
	chmodSync(settingsPath(dir), 0o600);
	assert.match((await go(dir, "metrics")).text, /^Metrics are off/);
	assert.equal((await go(dir, "metrics", "on")).code, 0);
	assert.deepEqual(JSON.parse(readFileSync(settingsPath(dir), "utf8")), { preview: false, lowMarkPct: 30, metrics: true });
	// Windows keeps no POSIX mode bits.
	if (process.platform !== "win32") assert.equal(statSync(settingsPath(dir)).mode & 0o777, 0o600);
	assert.match((await go(dir, "metrics")).text, /made at the first send/);
	await M.send({ dir, name: "run_finished", props: {}, fetchImpl: async () => ({ ok: true }) });
	const id = readFileSync(join(dir, "metrics-id"), "utf8");
	assert.ok((await go(dir, "metrics")).text.includes(id));
	// Off deletes the id; on again makes another at the next send.
	assert.equal((await go(dir, "metrics", "off")).code, 0);
	assert.equal(existsSync(join(dir, "metrics-id")), false);
	assert.equal(isOn(dir), false);
	assert.equal(readSettings(settingsPath(dir)).settings.preview, false, "the rest is kept");
	M.setMetrics(dir, true);
	assert.notEqual(M.installId(dir), id);
	// An id file that is not an id is made again.
	writeFileSync(join(dir, "metrics-id"), "/Users/someone");
	assert.match(M.installId(dir), UUID_RE);
	// Another sender makes the id first: its id is the one used.
	const raced = newDir();
	let winner;
	const linkImpl = (_from, to) => {
		winner = M.installId(raced);
		assert.equal(readFileSync(to, "utf8"), winner);
		throw new Error("EEXIST");
	};
	assert.equal(M.installId(raced, { linkImpl }), winner);
	assert.deepEqual(readdirSync(raced), ["metrics-id"], "no temporary file stays");

	// No folder yet; a linked settings file stays a link.
	const fresh = join(mkdtempSync(join(tmpdir(), "tp-metrics-")), ".trash-panda");
	assert.equal((await go(fresh, "metrics", "on")).code, 0);
	assert.equal(isOn(fresh), true);
	assert.equal(readSettings(settingsPath(fresh)).settings.preview, true);
	const linked = newDir();
	const real = join(linked, "..", "dotfile.json");
	writeFileSync(real, "{}");
	symlinkSync(real, settingsPath(linked));
	M.setMetrics(linked, true);
	assert.equal(lstatSync(settingsPath(linked)).isSymbolicLink(), true);
	assert.deepEqual(JSON.parse(readFileSync(real, "utf8")), { metrics: true });

	// A file it cannot read whole is left alone and said.
	for (const text of ["{broken", "[1]"]) {
		const broken = newDir(text);
		const r = await go(broken, "metrics", "on");
		assert.equal(r.code, 1);
		assert.match(r.text, /^err .*settings\.json/);
		assert.equal(readFileSync(settingsPath(broken), "utf8"), text);
	}
	const folder = newDir();
	mkdirSync(settingsPath(folder));
	assert.match((await go(folder, "metrics", "on")).text, /cannot be read \(EISDIR\)/);
	for (const argv of [[], ["metrics", "maybe"], ["colour"], ["metrics", "on", "off"]]) assert.equal((await go(dir, ...argv)).code, 1, argv.join(" "));
});

test("setup-asks-once-and-the-default-is-off", async () => {
	const asked = [];
	const go = (dir, answer, { tty = true, ok = true, log = () => {} } = {}) =>
		main(["setup"], { dir, notice: () => {}, log, err: log, stdin: { isTTY: tty }, stdout: { isTTY: tty }, setup: async () => ({ ok, changed: true, problems: [] }), askMetrics: async () => (asked.push(dir), answer) });
	// No terminal, or a setup that failed: no question, and off.
	const dir = newDir({ preview: true });
	await go(dir, true, { tty: false });
	await go(dir, true, { ok: false });
	assert.deepEqual(asked, []);
	// The question ended with no answer: nothing is saved, so the next setup asks again.
	await go(dir, null);
	assert.deepEqual(JSON.parse(readFileSync(settingsPath(dir), "utf8")), { preview: true });
	await go(dir, false);
	assert.deepEqual(JSON.parse(readFileSync(settingsPath(dir), "utf8")), { preview: true, metrics: false });
	await go(dir, true);
	assert.equal(asked.length, 2, "answered once, never asked again");
	assert.equal(isOn(dir), false);
	const yes = newDir();
	await go(yes, true);
	assert.equal(isOn(yes), true);
	// A settings file that cannot be read is not asked about; an answer that cannot be saved never fails setup.
	const broken = newDir("{broken");
	await go(broken, true);
	assert.ok(!asked.includes(broken));
	const gone = newDir({});
	const said = [];
	assert.equal(await main(["setup"], { dir: gone, notice: () => {}, err: (l) => said.push(l), stdin: { isTTY: true }, stdout: { isTTY: true }, setup: async () => ({ ok: true, problems: [] }), askMetrics: async () => (writeFileSync(settingsPath(gone), "{broken"), true) }), 0);
	assert.match(said[0], /settings\.json/);

	// The question itself: only a clear yes is yes, and the end of the input is no answer.
	const ask = async (text) => {
		const input = new PassThrough();
		const output = new PassThrough();
		input.end(text);
		const answer = await M.askMetrics({ input, output });
		assert.match(String(output.read()), /\[y\/N\]/);
		return answer;
	};
	assert.equal(await ask("y\n"), true);
	assert.equal(await ask(" YES \n"), true);
	for (const no of ["\n", "n\n", "maybe\n"]) assert.equal(await ask(no), false, JSON.stringify(no));
	assert.equal(await ask(""), null);
});

test("telemetry-doc-lists-every-field", () => {
	const doc = readFileSync(new URL("../docs/telemetry.md", import.meta.url), "utf8");
	for (const [name, fields] of Object.entries(M.EVENTS)) {
		assert.ok(doc.includes(`### \`${name}\``), name);
		const section = doc.split(`### \`${name}\``)[1].split("\n#")[0];
		assert.deepEqual([...section.matchAll(/^\| `([^`]+)` \|/gm)].map((m) => m[1]), Object.keys(fields), name);
	}
	for (const key of Object.keys(M.COMMON)) assert.ok(doc.includes(`| \`${key}\` |`), key);
	assert.ok(doc.includes("trash-panda config metrics off") && doc.includes(M.ENDPOINT));
	assert.match(readFileSync(new URL("../.gitleaks.toml", import.meta.url), "utf8"), /phc_\[A-Za-z0-9\]\{20,\}/);
});
