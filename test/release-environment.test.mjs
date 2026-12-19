// The `release` environment holds the Mac signing secrets. Its jobs must say so, and name the limit that keeps an
// edited workflow on another branch from reading them: only main and `v*` tags may use the environment.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (name) => fs.readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');

for (const name of ['app-release.yml', 'release.yml']) {
  test(`${name} names the release environment's limit to main and v* tags`, () => {
    const text = read(name);
    assert.match(text, /environment: release/);
    assert.match(text, /allows? only (?:the )?main(?: branch)? and `v\*` tags/);
    assert.match(text, /only the owner (?:may )?create `v\*` tags/);
  });
}

test('app-release.yml does not say the release job holds no secret', () => {
  assert.doesNotMatch(read('app-release.yml'), /holds no secret/);
});

test('release.yml publishes a pushed v* tag with no approved-hash input or step', () => {
  const text = read('release.yml');
  assert.match(text, /push:\s*\n\s*tags:\s*\n\s*- 'v\*'/);
  assert.match(text, /if: \$\{\{ github\.event_name == 'push' \|\| inputs\.mode == 'release' \}\}/);
  assert.doesNotMatch(text, /artifact_sha256/);
  assert.doesNotMatch(text, /approved hash|tarball is the approved one/);
  assert.match(text, /Refuse unless the tag equals the package version/);
  assert.match(text, /npm publish \.\/dist\/\*\.tgz --provenance/);
  assert.match(text, /dist\.integrity/);
});
