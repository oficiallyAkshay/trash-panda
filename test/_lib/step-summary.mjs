/**
 * test/_lib/step-summary.mjs — appends a test run's totals to the CI job
 * summary when GITHUB_STEP_SUMMARY names a file; does nothing otherwise.
 */

import { appendFileSync } from "node:fs";

export function appendStepSummary({ title, total, passed, failed, failures = [] }) {
	const file = process.env.GITHUB_STEP_SUMMARY;
	if (!file) return;
	const lines = [`### ${title}`, "", `${passed}/${total} passed, ${failed} failed`];
	for (const f of failures) lines.push(`- ${f.name}: ${f.reason}`);
	try {
		appendFileSync(file, `${lines.join("\n")}\n`);
	} catch {
		// a summary that cannot be written never fails a test run
	}
}
