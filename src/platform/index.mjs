/**
 * src/platform/index.mjs — the one door to the operating system. It picks the
 * part for this system once, from `process.platform`; every other module calls
 * only `platform` and never names a system binary or folder itself.
 *
 * A system with no part, or whose part says `supported = false`, gets the
 * refusal: every command prints `refusal(platform).line` and exits with
 * `refusal(platform).code` (78, EX_CONFIG).
 *
 * `TRASH_PANDA_PLATFORM` (a `process.platform` value) picks the part instead.
 * The test suite sets it to `darwin` (test/_lib/hermetic-env.mjs), so the
 * macOS part and its injected fakes run the same on the Linux CI runner as on
 * a Mac, and the refusal tests clear it to see the real choice.
 */

import { sep } from "node:path";
import * as darwin from "./darwin.mjs";
import * as linux from "./linux.mjs";
import * as win32 from "./win32.mjs";

const PARTS = { darwin, linux, win32 };

/** The part for `name` (a `process.platform` value); an unknown system gets an unsupported part named after it. */
export function choosePlatform(name) {
	return PARTS[name] ?? { supported: false, systemName: name };
}

/** The environment variable that overrides `process.platform` when the part is picked. */
export const PLATFORM_ENV = "TRASH_PANDA_PLATFORM";

/** The system name the part is picked by: the override when set, else `process.platform`. */
export const systemKey = (env = process.env) => env[PLATFORM_ENV] || process.platform;

export const platform = choosePlatform(systemKey());

export const UNSUPPORTED_EXIT = 78;

/** The line and exit code for a system trash-panda does not support yet; null when it is supported. */
export function refusal(part = platform) {
	return part.supported ? null : { line: `trash-panda: not supported on ${part.systemName} yet`, code: UNSUPPORTED_EXIT };
}

// On Windows a path may use either separator and names compare case-insensitively.
const winKey = (p) => String(p).replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();

/** True when `child` is strictly inside `root`, by the separator rules of the system the paths come from. */
export function isInside(child, root, { windows = sep === "\\" } = {}) {
	if (!windows) return child.startsWith(`${root}/`);
	return winKey(child).startsWith(`${winKey(root)}\\`);
}

/** True when `p` is `root` or inside it. */
export function within(p, root, { windows = sep === "\\" } = {}) {
	return p === root || (windows && winKey(p) === winKey(root)) || isInside(p, root, { windows });
}

// Per list of open paths: each path and every folder above it, built on first use.
const insideIndex = new WeakMap();

/** `paths.some((p) => within(p, root))`, at one lookup however long the list is. */
export function holdsAny(paths, root, { windows = sep === "\\" } = {}) {
	const key = windows ? winKey : String;
	let index = insideIndex.get(paths);
	if (!index) {
		index = new Set();
		const cut = windows ? "\\" : "/";
		for (const path of paths) {
			// Stops at the first folder already listed: those above it are listed too.
			for (let p = key(path); !index.has(p); p = p.slice(0, p.lastIndexOf(cut))) {
				index.add(p);
				if (p.lastIndexOf(cut) < 1) break;
			}
		}
		insideIndex.set(paths, index);
	}
	return index.has(key(root));
}
