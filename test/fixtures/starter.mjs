/**
 * test/fixtures/starter.mjs — a process that starts a cleanup the one real way
 * (startRun), prints `code <n>`, then idles until the test kills it. argv[2] is
 * the cleanup script to start. Does nothing unless a test sets FIXTURE_RUN.
 */

import { startRun } from "../../src/triggers.mjs";

if (process.env.FIXTURE_RUN === "1") {
	const code = await startRun({ scriptPath: process.argv[2] });
	process.stdout.write(`code ${code}\n`);
	setInterval(() => {}, 1000);
}
