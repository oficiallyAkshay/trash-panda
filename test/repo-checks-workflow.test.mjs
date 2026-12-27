// .github/workflows/repo-checks.yml runs every repository check on every pull request, as one job.
// The proof reads the step names, so each tool is one step named exactly as the tool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const workflow = read('.github/workflows/repo-checks.yml');
const TOOLS = ['zizmor', 'actionlint', 'spillproof', 'osv-scanner', 'lychee', 'lychee-outside', 'jscpd', 'knip', 'shellcheck', 'publint'];
const WARN_ONLY = ['lychee-outside', 'jscpd'];

const steps = () => workflow.split(/^ {6}- /m).slice(1);
const stepNamed = (name) => steps().find((s) => new RegExp(`^(?:name: ${name}\\n|uses: [^\\n]*\\n {8}name: ${name}\\n|id: [^\\n]*\\n {8}name: ${name}\\n)`).test(s));

test('one job named repo-checks runs on every pull request with no path filter', () => {
  assert.match(workflow, /^on:\n(?: {2}push:\n {4}branches: \[main\]\n)? {2}pull_request:\n/m);
  assert.doesNotMatch(workflow, /^ {4}paths(-ignore)?:/m);
  assert.deepEqual([...workflow.matchAll(/^ {2}([\w-]+):\n {4}(?:name|runs-on):/gm)].map((m) => m[1]), ['repo-checks']);
});

test('each tool is one step with the tool name, and each step runs after an earlier failure', () => {
  for (const tool of TOOLS) {
    const step = stepNamed(tool);
    assert.ok(step, `a step named ${tool}`);
    assert.match(step, /^ {8}if: \$\{\{ !cancelled\(\) \}\}$/m, `${tool} runs after an earlier failure`);
  }
});

test('only the outside links and the copies list only warn', () => {
  for (const tool of TOOLS) {
    const warns = /^ {8}continue-on-error: true$/m.test(stepNamed(tool));
    assert.equal(warns, WARN_ONLY.includes(tool), `${tool} ${warns ? 'warns' : 'blocks'}`);
  }
});

test('the job has a read-only token and no secret, and every action is pinned to a full commit', () => {
  assert.match(workflow, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(workflow, /secrets\./);
  for (const m of workflow.matchAll(/uses: (\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, m[1]);
});

test('every tool has an exact pinned version that Dependabot reads', () => {
  const pip = read('.github/repo-checks/requirements.txt');
  for (const name of ['zizmor', 'actionlint-py']) assert.match(pip, new RegExp(`^${name}==\\d+(\\.\\d+)+$`, 'm'), name);
  const docker = read('.github/repo-checks/Dockerfile');
  for (const name of ['osv-scanner', 'lychee']) assert.match(docker, new RegExp(`^FROM \\S+:v?\\d+\\.\\d+\\.\\d+ AS ${name}$`, 'm'), name);
  const manifest = JSON.parse(read('package.json'));
  for (const name of ['knip', 'jscpd', 'publint']) assert.match(manifest.devDependencies[name], /^\d+\.\d+\.\d+$/, name);
  const dependabot = read('.github/dependabot.yml');
  for (const eco of ['github-actions', 'npm', 'pip', 'docker']) assert.match(dependabot, new RegExp(`package-ecosystem: ${eco}\\b`), eco);
});

test('no other workflow runs a tool of this job', () => {
  for (const f of fs.readdirSync(new URL('../.github/workflows/', import.meta.url)).filter((n) => n !== 'repo-checks.yml')) {
    const text = read(`.github/workflows/${f}`).replace(/#.*$/gm, '');
    assert.doesNotMatch(text, /publint|spillproof|zizmor|actionlint|shellcheck|knip|jscpd|lychee|osv-scanner/, f);
  }
});

test('a blocking tool that is missing or crashes fails its step', () => {
  const osv = stepNamed('osv-scanner');
  assert.match(osv, /set -euo pipefail/);
  assert.match(osv, /exit code|status/i);
});
