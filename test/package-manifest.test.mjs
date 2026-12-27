import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

test("package.json files list holds src and does not hold shared", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(Array.isArray(manifest.files), "files is a list");
  assert.ok(manifest.files.includes("src"), "files holds src");
  assert.ok(!manifest.files.includes("shared"), "files does not hold shared");
});

test("the npm name is scoped, the command stays trash-panda, and the README names the package to install", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.name, "@oficiallyakshay/trash-panda");
  assert.deepEqual(Object.keys(manifest.bin), ["trash-panda"]);
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.deepEqual([lock.name, lock.packages[""].name], [manifest.name, manifest.name]);
  assert.ok(readFileSync(new URL("../README.md", import.meta.url), "utf8").includes(manifest.name), "README names the package");
  const notes = new URL("../docs/changes/", import.meta.url);
  const other = readdirSync(notes).filter((f) => f.endsWith(".md") && !readFileSync(new URL(f, notes), "utf8").includes(`\npackage: ${manifest.name}\n`) && readFileSync(new URL(f, notes), "utf8").includes("\npackage: "));
  assert.deepEqual(other, [], "every change note names this package");
});

test("description-names-preview-not-dry-run", () => {
  const { description } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(description, /preview/i);
  assert.doesNotMatch(description, /dry[- ]?run/i);
});

test("the reference and one example of each shared file ship in the package", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(manifest.files.includes("docs/reference.md"), "files holds docs/reference.md");
  assert.ok(manifest.files.includes("examples"), "files holds examples");
  const live = JSON.parse(readFileSync(new URL("../examples/live.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(live), ["format", "at", "preview", "state", "disk", "marks", "triggers", "everySec", "tickSec", "autoUpdate", "metrics", "run", "last", "lastFullStartAt", "nextRunAt", "inCharge", "command"]);
  assert.deepEqual(Object.keys(live.last), ["by", "only", "startedAt", "finishedAt", "preview", "removed", "freedBytes", "critical"]);
  const signal = JSON.parse(readFileSync(new URL("../examples/in-charge.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(signal), ["format", "tool", "pid", "at", "ttlSec"]);
  const reference = readFileSync(new URL("../docs/reference.md", import.meta.url), "utf8");
  for (const name of ["settings.json", "live.json", "history.jsonl", "in-charge.json", "scripts/claude-leftovers-cleanup.mjs", "trash-panda run", "trash-panda tick", "trash-panda setup", "trash-panda remove"]) {
    assert.ok(reference.includes(name), `reference names ${name}`);
  }
});

test("the CI-only scripts stay out of the package", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(manifest.files.includes("!scripts/ci-platform.mjs"), "files leaves out scripts/ci-platform.mjs");
  assert.ok(manifest.files.includes("!scripts/e2e.mjs"), "files leaves out scripts/e2e.mjs, which only CI runs");
});
