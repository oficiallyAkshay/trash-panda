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
  const document = { querySelectorAll: (s) => (s === '.ffb' ? [el] : []), currentScript: { dataset: {}, src:'https://example.test/family/family.js' } };
  vm.runInNewContext(read('family/family.js'), { document, fetch: fetchNumbers, URL });
  await settle();
  const shown = [...el.innerHTML.matchAll(/<dd>(.*?)<\/dd>/g)].map((m) => m[1]);
  assert.deepEqual(shown, ['563', '&lt; 50', '&lt; 3']);
});

test('the page counters show the Footfall clone total and keep the other floors', async () => {
  const cells = { clones: { textContent: '< 50' }, forks: { textContent: '< 3' }, stars: { textContent: '< 50' } };
  const document = {
    querySelectorAll: (s) => {
      const key = /^\[data-ff="(.*)"\]$/.exec(s)?.[1];
      return key ? [cells[key]].filter(Boolean) : Object.values(cells);
    },
  };
  const source = read('site.js');
  const block = source.slice(source.indexOf('/* 6. The numbers'), source.lastIndexOf('})();'));
  vm.runInNewContext(block, { document, fetch: fetchNumbers });
  await settle();
  // The page keeps "<" and its number together with its own kind of space.
  assert.deepEqual(Object.values(cells).map((c) => c.textContent.replace(/\s/g, ' ')), ['563', '< 3', '< 50']);
});
