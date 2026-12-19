/**
 * test/_lib/hermetic-env.mjs — import first in a test file. Removes the
 * variables that would point the test's git and gh calls at the caller's
 * repository or account (a git hook sets GIT_DIR and friends), and gives the file
 * one temp root, which every folder it makes is under and which goes at its end.
 * HOME is an empty folder in that root, set before any source module loads (each
 * test file imports this first), so no test reads or writes the real home.
 */

import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

for (const name of Object.keys(process.env)) {
	if (name.startsWith("GIT_") && name !== "GIT_CONFIG_NOSYSTEM") delete process.env[name];
}
delete process.env.GH_TOKEN;
delete process.env.GITHUB_TOKEN;
// A test names its own scratch root; the caller's is never swept.
delete process.env.CLAUDE_CODE_TMPDIR;
// The developer caches are named under the test's HOME, never the caller's Go or pre-commit folder.
delete process.env.GOMODCACHE;
delete process.env.GOPATH;
delete process.env.PRE_COMMIT_HOME;

// The suite tests the macOS part on every runner (the Linux CI one too), as it did before the platform module;
// the refusal on other systems is tested with this cleared (test/platform.test.mjs).
process.env.TRASH_PANDA_PLATFORM = "darwin";
// getconf ignores TMPDIR and HOME: without this a test run could sweep the person's real temp folder.
process.env.TRASH_PANDA_NO_USER_TEMP = "1";
// No test, and no program a test starts, shows a real notification.
process.env.TRASH_PANDA_NOTIFY = "off";

// Read by tmpdir() here and in every program a test starts. Windows reads TEMP and TMP for the temp folder and
// USERPROFILE for the home folder. There the root is short and on the drive's top level when it may be: a
// scratch folder's name holds a whole path, and git cannot work in a folder past 260 characters. Its long form
// is taken (no 8.3 name such as RUNNER~1, which git never prints), so the paths a test makes and git prints match.
const windows = process.platform === "win32";
const shortRoot = () => {
	try {
		return mkdtempSync(join(parse(tmpdir()).root, "tp-"));
	} catch {
		return mkdtempSync(join(realpathSync.native(tmpdir()), "tp-"));
	}
};
const root = windows ? realpathSync.native(shortRoot()) : mkdtempSync(join(tmpdir(), "trash-panda-tests-"));
process.env.TMPDIR = root;
process.env.HOME = join(root, "home");
// A scratch folder's name holds a whole path, so its files pass Windows' 260-character limit: git is told to allow that.
if (windows) Object.assign(process.env, { TEMP: root, TMP: root, USERPROFILE: process.env.HOME, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.longpaths", GIT_CONFIG_VALUE_0: "true" });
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
