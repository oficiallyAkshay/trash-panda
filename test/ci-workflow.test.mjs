// The `test` job of .github/workflows/ci.yml runs the suite once per event: plainly on a push, with coverage on a pull request.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const workflow = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');

// The steps of the `test` job, each as its `if` condition (or null) and its whole text.
function testJobSteps() {
  const job = /^ {2}test:\n([\s\S]*?)(?=^ {2}\S)/m.exec(workflow)[1];
  const steps = job.slice(job.indexOf('    steps:\n')).split(/^ {6}- /m).slice(1);
  return steps.map((text) => ({ if: /^(?:\s*)if: (.+)$/m.exec(text)?.[1].trim() ?? null, run: text }));
}

// Evaluates the one kind of condition the job uses: github.event_name compared to a quoted name.
function runsOn(cond, event) {
  if (cond === null) return true;
  const m = /^github\.event_name (==|!=) '([a-z_]+)'$/.exec(cond);
  assert.ok(m, `unexpected condition in the test job: ${cond}`);
  return m[1] === '==' ? event === m[2] : event !== m[2];
}

const suiteRuns = (event) => testJobSteps().filter((s) => /\bnpm test\b/.test(s.run) && runsOn(s.if, event));

test('a pull request runs the suite once, with coverage', () => {
  const runs = suiteRuns('pull_request');
  assert.equal(runs.length, 1);
  assert.match(runs[0].run, /--experimental-test-coverage/);
});

test('a push to main runs the suite once', () => {
  assert.equal(suiteRuns('push').length, 1);
});

// Each job installs from the saved lockfile, as the release build does, so a lockfile out of step with
// package.json fails the pull request. Only the packed tarball's scratch install (no lockfile) stays plain.
test('every job install step runs npm ci, never a plain npm install', () => {
  const installs = workflow.match(/^ {6}- run: npm (?:ci|install)\b.*$/gm) ?? [];
  assert.equal(installs.length, 3);
  for (const line of installs) assert.equal(line.trim(), '- run: npm ci --ignore-scripts --no-audit');
  assert.doesNotMatch(workflow, /lockfile arrives in a later pull request/);
});

// The package, size and audit checks share one job the ci aggregate waits on; nothing runs a lint script or
// a types check the package has no use for.
test('the package job runs the package, size and audit checks, and ci waits on it', () => {
  const job = /^ {2}package:\n([\s\S]*?)(?=^ {2}\S)/m.exec(workflow)[1];
  for (const check of ['publint', 'SIZE_LIMIT_KB', 'npm audit --audit-level=high']) assert.ok(job.includes(check), check);
  const needs = /^ {4}needs: \[(.*)\]$/m.exec(/^ {2}ci:\n([\s\S]*)/m.exec(workflow)[1])[1].split(/,\s*/);
  assert.deepEqual(needs, ['node-matrix', 'test', 'test-macos', 'package', 'mac']);
  assert.doesNotMatch(workflow, /^ {2}(lint|size|audit):$/m);
  assert.doesNotMatch(workflow, /attw|npm run lint/);
});
