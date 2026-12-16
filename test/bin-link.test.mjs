import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// npm install -g puts a link to the script in the bin folder; the command must work through it.
test("the command works when it runs through a symlink, as from the npm bin folder", () => {
	const script = fileURLToPath(new URL("../scripts/claude-leftovers-cleanup.mjs", import.meta.url));
	const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const dir = mkdtempSync(join(tmpdir(), "tp-bin-link-"));
	try {
		const link = join(dir, "trash-panda");
		symlinkSync(script, link);
		const out = execFileSync(process.execPath, [link, "--version"], { encoding: "utf8", env: { ...process.env, HOME: dir, USERPROFILE: dir } });
		assert.match(out, new RegExp(version.replaceAll(".", "\\.")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("importing the script runs nothing when argv[1] is not a file", () => {
	const script = new URL("../scripts/claude-leftovers-cleanup.mjs", import.meta.url).href;
	const out = execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(script)});`, "no-such-file"], { encoding: "utf8" });
	assert.equal(out, "");
});
