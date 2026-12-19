/**
 * src/owners/ — who owns an item. The judge (src/judge.mjs) asks every owner
 * reader "is this item's session over?" and each answers `yes`, `no` or
 * `not mine`, as a string or as `[answer, why]`. An item is
 * `{ path, id?, shortScratch? }`. The readers are the only files that know how
 * a product keeps its records: add one here, or list a command in the setting
 * `ownerCommands`.
 */

import { commandOwner } from "./command.mjs";
import { desktopOwner } from "./desktop.mjs";
import { headlessOwner } from "./headless.mjs";

/** Every reader, loaded once for one look, or null when one of them cannot read its records. */
export function loadOwners({ commands = [], execImpl, ...ctx }) {
	try {
		return [desktopOwner(ctx), headlessOwner(ctx), ...commands.map((c) => commandOwner(c, { execImpl }))];
	} catch {
		return null;
	}
}
