/**
 * test/fixtures/fake-cleanup.mjs — stands in for the cleanup child in the start
 * tests. FIXTURE_MODE picks the one line it prints (started, busy, waits, junk)
 * or "die" to exit with no line. Does nothing unless a test sets FIXTURE_RUN.
 */

if (process.env.FIXTURE_RUN === "1") {
	const mode = process.env.FIXTURE_MODE ?? "started";
	if (mode === "die") process.exit(2);
	process.stdout.write(`${mode === "junk" ? "garbage" : mode}\n`);
}
