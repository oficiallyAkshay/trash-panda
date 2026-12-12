/**
 * test/_lib/hermetic-env.mjs — import first in a test file. Removes the
 * variables that would point the test's git and gh calls at the caller's
 * repository or account (a git hook sets GIT_DIR and friends), and gives the file
 * one temp root, which every folder it makes is under and which goes at its end.
 * HOME is an empty folder in that root, set before any source module loads (each
 * test file imports this first), so no test reads or writes the real home.
 */

import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const name of Object.keys(process.env)) {
	if (name.startsWith("GIT_") && name !== "GIT_CONFIG_NOSYSTEM") delete process.env[name];
}
delete process.env.GH_TOKEN;
delete process.env.GITHUB_TOKEN;

// The suite tests the macOS part on every runner (the Linux CI one too), as it did before the platform module;
// the refusal on other systems is tested with this cleared (test/platform.test.mjs).
process.env.TRASH_PANDA_PLATFORM = "darwin";

// Read by tmpdir() here and in every program a test starts.
const root = mkdtempSync(join(tmpdir(), "trash-panda-tests-"));
process.env.TMPDIR = root;
process.env.HOME = join(root, "home");
mkdirSync(process.env.HOME);

/** A test may leave a folder nobody can list: open each one, so all of it can go. */
function openUp(dir) {
	chmodSync(dir, 0o700);
	for (const ent of readdirSync(dir, { withFileTypes: true })) if (ent.isDirectory()) openUp(join(dir, ent.name));
}

process.on("exit", () => {
	openUp(root);
	rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
