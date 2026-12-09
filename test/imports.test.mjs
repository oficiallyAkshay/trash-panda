// No import cycle between the modules of src/: each module's relative imports,
// followed depth first, never come back to a module on the current path.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = resolve(fileURLToPath(new URL("../src", import.meta.url)));
const IMPORT_RE = /^\s*(?:import|export)\s[^;]*?\sfrom\s+["'](\.{1,2}\/[^"']+)["']/gm;

/** Each module of `dir` to the modules of `dir` it imports. */
function importGraph(dir) {
	const graph = new Map();
	for (const name of readdirSync(dir).filter((n) => n.endsWith(".mjs"))) {
		const text = readFileSync(join(dir, name), "utf8");
		graph.set(name, [...text.matchAll(IMPORT_RE)].map((m) => resolve(dir, m[1])).filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)));
	}
	return graph;
}

/** The first import cycle found, as the modules on it, or null. */
function findCycle(graph) {
	const done = new Set();
	const visit = (node, path) => {
		const at = path.indexOf(node);
		if (at >= 0) return [...path.slice(at), node];
		if (done.has(node)) return null;
		for (const next of graph.get(node) ?? []) {
			const found = visit(next, [...path, node]);
			if (found) return found;
		}
		done.add(node);
		return null;
	};
	for (const node of graph.keys()) {
		const found = visit(node, []);
		if (found) return found;
	}
	return null;
}

test("no-import-cycle-in-src: no module of src/ imports itself back through another", () => {
	const graph = importGraph(SRC);
	assert.ok(graph.size > 5, `read ${graph.size} modules`);
	assert.equal(findCycle(graph)?.join(" -> ") ?? null, null);
});

test("the cycle check finds a planted cycle", () => {
	assert.deepEqual(findCycle(new Map([["a.mjs", ["b.mjs"]], ["b.mjs", ["c.mjs"]], ["c.mjs", ["a.mjs"]]])), ["a.mjs", "b.mjs", "c.mjs", "a.mjs"]);
	assert.equal(findCycle(new Map([["a.mjs", ["b.mjs"]], ["b.mjs", []]])), null);
});
