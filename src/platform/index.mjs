/**
 * src/platform/index.mjs — the one door to the operating system. It picks the
 * part for this system once, from `process.platform`; every other module calls
 * only `platform` and never names a system binary or folder itself.
 *
 * A system with no part, or whose part says `supported = false`, gets the
 * refusal: every command prints `refusal(platform).line` and exits with
 * `refusal(platform).code` (78, EX_CONFIG).
 */

import * as darwin from "./darwin.mjs";
import * as linux from "./linux.mjs";
import * as win32 from "./win32.mjs";

const PARTS = { darwin, linux, win32 };

/** The part for `name` (a `process.platform` value); an unknown system gets an unsupported part named after it. */
export function choosePlatform(name) {
	return PARTS[name] ?? { supported: false, systemName: name };
}

export const platform = choosePlatform(process.platform);

export const UNSUPPORTED_EXIT = 78;

/** The line and exit code for a system trash-panda does not support yet; null when it is supported. */
export function refusal(part = platform) {
	return part.supported ? null : { line: `trash-panda: not supported on ${part.systemName} yet`, code: UNSUPPORTED_EXIT };
}
