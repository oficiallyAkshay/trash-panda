/**
 * test/fixtures/slow-cleanup.mjs — a cleanup child that takes the real lock,
 * prints `started`, works for about a second, then writes a marker file in the
 * trash-panda folder and lets the lock go. Does nothing unless a test sets
 * FIXTURE_RUN.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { trashPandaDir } from "../../src/settings.mjs";
import { acquireRunLock, releaseRunLock } from "../../src/triggers.mjs";

if (process.env.FIXTURE_RUN === "1") {
	const dir = trashPandaDir();
	if (acquireRunLock(dir)) {
		process.stdout.write("started\n");
		setTimeout(() => {
			writeFileSync(join(dir, "marker"), "done");
			releaseRunLock(dir);
		}, 1000);
	} else {
		process.stdout.write("busy\n");
	}
}
