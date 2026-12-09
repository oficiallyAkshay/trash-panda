// The site reads the numbers file that .github/workflows/footfall.yml publishes: values sit under `metrics`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (f) => fs.readFileSync(new URL(`../site/${f}`, import.meta.url), 'utf8');
const NUMBERS = { version: '1.0', metrics: { 'clonometer.clones_total': { display: '563' } } };
const fetchNumbers = async () => ({ ok: true, json: async () => NUMBERS });
const settle = () => new Promise((r) => setImmediate(r));

test('the footer shows the Footfall clone total, and its floor for a number the file lacks', async () => {
  const el = { dataset: { repo: 'owner/name', name: 'name' }, innerHTML: '' };
  const document = { querySelectorAll: (s) => (s === '.ffb' ? [el] : []), currentScript: { dataset: {}, src: '/family/family.js' } };
  vm.runInNewContext(read('family/family.js'), { document, fetch: fetchNumbers, URL });
  await settle();
  const shown = [...el.innerHTML.matchAll(/<dd>(.*?)<\/dd>/g)].map((m) => m[1]);
  assert.deepEqual(shown, ['563', '&lt; 50', '&lt; 3']);
});
