// The guard step of .github/workflows/footfall.yml, run from the file itself with a fake `gh` as the only program.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const workflow = fs.readFileSync(new URL('../.github/workflows/footfall.yml', import.meta.url), 'utf8');
const script = /\n {8}run: \|\n((?: {10}.*\n)+)/.exec(workflow)[1].replace(/^ {10}/gm, '');

// The step runs in bash on the Linux runner; Windows has no /bin/bash to run it the same way.
const BASH = { skip: process.platform === 'win32' && 'the guard step runs in bash on the Linux runner' };

// `repository` and `ledger` are the shell lines the fake runs for the two reads.
function guard(repository, ledger) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footfall-guard-'));
  const fake = `#!/bin/sh\ncase "$2" in\n  repos/owner/name) ${repository} ;;\n  "repos/owner/name/contents/clones.json?ref=badges") ${ledger} ;;\n  *) exit 64 ;;\nesac\n`;
  fs.writeFileSync(path.join(dir, 'gh'), fake, { mode: 0o755 });
  const output = path.join(dir, 'output');
  fs.writeFileSync(output, '');
  const run = spawnSync('/bin/bash', ['-e', '-c', script], { env: { PATH: dir, REPOSITORY: 'owner/name', GITHUB_OUTPUT: output } });
  const written = fs.readFileSync(output, 'utf8');
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: run.status, written };
}

test('a private repository is skipped, even with a ledger', BASH, () => {
  assert.deepEqual(guard('echo true', 'true'), { status: 0, written: 'present=false\n' });
});

test('a public repository with a ledger runs Footfall', BASH, () => {
  assert.deepEqual(guard('echo false', 'true'), { status: 0, written: 'present=true\n' });
});

test('a public repository with no ledger is skipped and the step passes', BASH, () => {
  assert.deepEqual(guard('echo false', 'false'), { status: 0, written: 'present=false\n' });
});

test('a failed visibility read fails the step', BASH, () => {
  const result = guard('false', 'true');
  assert.notEqual(result.status, 0);
  assert.equal(result.written, '');
});
