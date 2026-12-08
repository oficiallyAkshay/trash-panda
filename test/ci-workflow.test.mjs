// .github/workflows/ci.yml: the `test` job runs the suite once per event (plainly on a push, with coverage on a pull request), and the package checks share one job.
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

test('the package, size and audit checks are steps of one job the ci job waits on, and no job checks what the repository lacks', () => {
  const job = /^ {2}package:\n([\s\S]*?)(?=^ {2}\S)/m.exec(workflow)[1];
  for (const check of [/publint/, /SIZE_LIMIT_KB/, /npm audit --audit-level=high/]) assert.match(job, check);
  const needs = /^ {4}needs: \[(.*)\]$/m.exec(/^ {2}ci:\n([\s\S]*)/m.exec(workflow)[1])[1].split(', ');
  assert.deepEqual(needs, ['node-matrix', 'test', 'test-macos', 'package', 'mac']);
  assert.doesNotMatch(workflow, /^ {2}(lint|size|audit):/m);
  assert.doesNotMatch(workflow, /attw|npm run lint/);
});
