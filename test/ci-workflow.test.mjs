// The `coverage` job of .github/workflows/ci.yml runs the suite once per event: plainly on a push, with coverage on a pull request.
// The `test` job runs scripts/ci-platform.mjs once on each of macOS, Linux and Windows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const workflow = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');

// The steps of the `coverage` job, each as its `if` condition (or null) and its whole text.
function testJobSteps() {
  const job = /^ {2}coverage:\n([\s\S]*?)(?=^ {2}\S)/m.exec(workflow)[1];
  const steps = job.slice(job.indexOf('    steps:\n')).split(/^ {6}- /m).slice(1);
  return steps.map((text) => ({ if: /^(?:\s*)if: (.+)$/m.exec(text)?.[1].trim() ?? null, run: text }));
}

// Evaluates the one kind of condition the job uses: github.event_name compared to a quoted name.
function runsOn(cond, event) {
  if (cond === null) return true;
  const m = /^github\.event_name (==|!=) '([a-z_]+)'$/.exec(cond);
  assert.ok(m, `unexpected condition in the coverage job: ${cond}`);
  return m[1] === '==' ? event === m[2] : event !== m[2];
}

const suiteRuns = (event) => testJobSteps().filter((s) => /\bnpm test\b/.test(s.run) && runsOn(s.if, event));

test('a pull request runs the suite once, with coverage', () => {
  const runs = suiteRuns('pull_request');
  assert.equal(runs.length, 1);
  assert.match(runs[0].run, /--experimental-test-coverage/);
});

// npm adds the arguments given after the double dash to the end of the script; node --test reads options only before
// the first file pattern, so the script must put those arguments ahead of its pattern or coverage is lost.
test('the test script puts the arguments npm passes ahead of its file pattern', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(pkg.scripts.test, /--test "\$@" 'test\/\*\.test\.mjs';/);
});

// A test file that starts the suite again runs every test twice in the one step.
const NESTED = [
  /[\x22\x27\x60]--test[\x22\x27\x60]/, // --test as its own argument
  // node --test or npm (run) test as a command: at the start of a string or after &&, ||, ; or |, so a test
  // title that names the command is not a run.
  /[\x22\x27\x60](?:[^\x22\x27\x60\n]*(?:&&|\|\||;|\|))?\s*node\s+(?:[^\x22\x27\x60\n]*\s)?--test(?![-\w])/,
  /[\x22\x27\x60](?:[^\x22\x27\x60\n]*(?:&&|\|\||;|\|))?\s*npm\s+(?:run\s+)?test\b/,
  /[\x22\x27\x60]npm[\x22\x27\x60]\s*,\s*\[\s*(?:[\x22\x27\x60]run[\x22\x27\x60]\s*,\s*)?[\x22\x27\x60]test[\x22\x27\x60]/, // npm started with test as its argument
  /\bimport\s*\{[^}]*\brun\b[^}]*\}\s*from\s*[\x22\x27\x60]node:test[\x22\x27\x60]/, // the run() API of node:test
];
function nestedSuiteRuns(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).filter((f) => {
    const text = fs.readFileSync(new URL(f, dir), 'utf8');
    return NESTED.some((re) => re.test(text));
  });
}

test('a push to main runs the suite once', () => {
  assert.equal(suiteRuns('push').length, 1);
  assert.deepEqual(nestedSuiteRuns(new URL('./', import.meta.url)), [], 'a test file starts the suite again');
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
  assert.deepEqual(needs, ['node-matrix', 'coverage', 'test', 'package']);
  assert.doesNotMatch(workflow, /^ {2}(lint|size|audit):$/m);
  assert.doesNotMatch(workflow, /attw|npm run lint/);
});

// The job named `name` of the workflow, as text.
const jobText = (name) => new RegExp(`^ {2}${name}:\\n([\\s\\S]*?)(?=^ {2}\\S|(?![\\s\\S]))`, 'm').exec(workflow)?.[1];

// One test job, a matrix over the three systems; each entry runs the same steps and scripts/ci-platform.mjs decides
// what the system runs, so a later port changes code, not the workflow.
test('the test job runs scripts/ci-platform.mjs on macOS, Linux and Windows, and only it names a macOS runner', () => {
  const job = jobText('test');
  assert.match(job, /^ {8}os: \[macos-26, ubuntu-latest, windows-latest\]$/m);
  assert.match(job, /^ {6}fail-fast: false$/m, 'one system failing must not cancel the others');
  assert.match(job, /^ {4}runs-on: \$\{\{ matrix\.os == 'macos-26' && github\.event\.repository\.private && 'ubuntu-latest' \|\| matrix\.os \}\}$/m);
  assert.match(job, /^ {8}shell: bash$/m, 'the step is bash on Windows too');
  for (const step of ['- run: npm ci --ignore-scripts --no-audit', '\n          node scripts/ci-platform.mjs\n', 'run: swift test --package-path mac']) assert.ok(job.includes(step), step);
  const jobs = workflow.slice(workflow.indexOf('\njobs:\n')).split(/^ {2}(?=[\w-]+:\n)/m).slice(1);
  assert.deepEqual(jobs.filter((j) => /macos/.test(/^ {4}runs-on: (.*)$/m.exec(j)?.[1] ?? '')).map((j) => j.split(':')[0]), ['test']);
  assert.doesNotMatch(workflow, /^ {2}macos:$/m);
});

// Each system's checks run with the temp folder set to an empty folder (TMPDIR, and TEMP and TMP on Windows), and
// fail when anything is left in it.
test('each system runs its checks in an empty temp folder and fails when they leave anything there', () => {
  assert.match(jobText('test'), /^ {10}NODE_DISABLE_COMPILE_CACHE: '1'$/m, 'npm\'s compile cache would land in the temp folder');
  assert.match(jobText('test'), /^ {10}TMPDIR=\$\(mktemp -d\)\n {10}export TMPDIR\n {10}if \[ "\$RUNNER_OS" = Windows \]; then TEMP=\$\(cygpath -w "\$TMPDIR"\); TMP=\$TEMP; export TEMP TMP; fi\n {10}node scripts\/ci-platform\.mjs\n {10}left=\$\(ls -A "\$TMPDIR"\)\n {10}if \[ -n "\$left" \]; then .*exit 1; fi$/m);
});

test('the Swift step runs only on macOS, and only when node-matrix reports that mac/ changed', () => {
  assert.match(jobText('test'), /^ {4}needs: node-matrix$/m);
  assert.match(jobText('test'), /^ {6}- if: runner\.os == 'macOS' && needs\.node-matrix\.outputs\.mac == 'true'\n {8}run: swift test --package-path mac$/m);
  assert.match(jobText('node-matrix'), /^ {6}mac: \$\{\{ steps\.mac\.outputs\.mac \}\}$/m);
  assert.match(jobText('node-matrix'), /^ {10}fetch-depth: 2$/m);
});

test('the Rust shadow is tested on macOS, from its lock file, with no download', () => {
  assert.match(jobText('test'), /^ {6}- if: runner\.os == 'macOS'\n {8}run: cargo test --locked --manifest-path rust\/Cargo\.toml$/m);
  const manifest = fs.readFileSync(new URL('../rust/Cargo.toml', import.meta.url), 'utf8');
  assert.match(manifest, /^\[dependencies\]\n(?!\S)/m, 'the shadow uses the standard library only');
  assert.match(fs.readFileSync(new URL('../rust/Cargo.lock', import.meta.url), 'utf8'), /^name = "trash-panda-rs"$/m);
});

// Runs the node-matrix step that decides whether mac/ changed, in a scratch repository, and returns its output.
function macChanged(commits) {
  const script = /^ {6}- id: mac\n {8}run: \|\n((?: {10}.*\n)+)/m.exec(jobText('node-matrix'))[1].replace(/^ {10}/gm, '');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-mac-'));
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    for (const file of commits) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.appendFileSync(path.join(dir, file), 'x\n');
      git('add', '.');
      git('commit', '-q', '-m', file);
    }
    const out = path.join(dir, 'out.txt');
    execFileSync('bash', ['-c', script], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: out }, stdio: 'pipe' });
    return fs.readFileSync(out, 'utf8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('mac/ unchanged since the previous commit skips the Swift step', () => {
  assert.equal(macChanged(['mac/Package.swift', 'src/a.mjs']), 'mac=false\n');
});

test('mac/ changed since the previous commit runs the Swift step', () => {
  assert.equal(macChanged(['src/a.mjs', 'mac/Sources/A.swift']), 'mac=true\n');
});

test('no previous commit to compare with runs the Swift step', () => {
  assert.equal(macChanged(['src/a.mjs']), 'mac=true\n');
});
