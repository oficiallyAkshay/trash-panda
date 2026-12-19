/**
 * src/temp-entries.mjs — old leftovers in the user temp folder, a small batch
 * at a time.
 *
 * An entry is a candidate only when its name starts with a prefix the person
 * lists (`tempPrefixes`, empty by default) and the birth and last change of it
 * and of everything inside it are older than `tempMinAgeHours`. A name cannot prove who made an entry,
 * so age is one more guard here, on a list the person writes. An entry stays
 * while a process has a file open in it or it holds a `<pid>-*` child of a
 * running process.
 *
 * With `tempUnlisted`, every other entry may go too, after
 * `tempUnlistedAgeHours`, when nothing says it is an app's own or in use: see
 * inspect, the named-by-a-process check and, for a git checkout anywhere inside,
 * judgeCheckouts. A check that fails keeps the entry.
 *
 * Each removed entry makes file events, so a pass goes in batches with a pause
 * between them, and stops when the file-event service (fseventsd) uses too much
 * memory. A probe that fails stops the pass and keeps the batch. The run lock is
 * held for the whole pass, so a pass also ends after `tempMaxBatches` batches
 * and the next run goes on.
 *
 * Counts only: no size is read and no entry is listed; no path is in a reason.
 */

import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleepMs } from "node:timers/promises";
import { promisify } from "node:util";
import { commitsMissingFromLiveRemote, git, openFilePaths, removeDirectChild } from "./probes.mjs";
import { isAlive } from "./rebuildables.mjs";
import { isInside, platform, within } from "./platform/index.mjs";
import { parseWorktreePorcelain } from "./worktree-git.mjs";

const execFileP = promisify(execFile);

const HOUR_MS = 3_600_000;
// The memory probe and the one shape the swept folder may resolve to are the platform's.
export const { TEMP_ROOT_RE, TOP_BIN, fseventsdMb } = platform;

/**
 * True when the birth and last change of the entry, and of everything inside it,
 * are all before `cutoff`: a write deep in a folder does not touch the folder's
 * own times. No link is followed; a folder that cannot be read throws.
 */
function isOld(path, cutoff) {
	const st = lstatSync(path);
	if (Math.max(st.birthtimeMs, st.ctimeMs, st.mtimeMs) >= cutoff) return false;
	return !st.isDirectory() || readdirSync(path).every((n) => isOld(join(path, n), cutoff));
}

/** True when a folder holds a `<pid>-*` child of a running process. */
const holdsLiveChild = (path, alive) =>
	readdirSync(path).some((n) => {
		const m = /^(\d+)-./.exec(n);
		return m !== null && alive(Number(m[1]));
	});

/** The names directly inside `root` that a process has a file open in. */
function namesInUse(openPaths, root) {
	const names = new Set();
	for (const p of openPaths) if (isInside(p, root)) names.add(p.slice(root.length + 1).split(/[\\/]/)[0]);
	return names;
}

// Names apps use for their own entries: never an unlisted leftover.
const APP_NAME_STARTS = [".", "com.", "org.", "net.", "io.", "notion.", "group.", "claude"];
const APP_NAMES = new Set(["homed", "temporaryitems"]);
const isAppName = (name) => {
	const n = name.toLowerCase();
	return APP_NAMES.has(n) || APP_NAME_STARTS.some((s) => n.startsWith(s));
};

/**
 * One walk of an unlisted entry: `{ keep }` with the reason it stays, or
 * `{ isDir, checkouts }`, the folders inside it that hold a `.git`. No link is
 * followed; a folder that cannot be read throws.
 */
function inspect(path, cutoff, uid) {
	const top = lstatSync(path);
	if (!top.isDirectory() && !top.isFile()) return { keep: "a link, socket or pipe" };
	if (top.uid !== uid) return { keep: "owned by another user" };
	const checkouts = [];
	const stack = [[path, top]];
	while (stack.length) {
		const [at, st] = stack.pop();
		if (Math.max(st.birthtimeMs, st.ctimeMs, st.mtimeMs) >= cutoff) return { keep: "changed too recently" };
		if (st.dev !== top.dev) return { keep: "holds another volume" };
		if (!st.isDirectory()) continue;
		for (const n of readdirSync(at)) {
			const child = join(at, n);
			if (n.toLowerCase() === ".git") checkouts.push(at);
			stack.push([child, lstatSync(child)]);
		}
	}
	return { isDir: top.isDirectory(), checkouts };
}

// Git in a folder anyone may have written: no hook, no file monitor, no `ext::`
// remote, no index write (it would make the entry young), no prompt, and no
// variable that points git at another repository.
const GIT_SAFE = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never"];
const GIT_POINTERS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE", "GIT_CONFIG_PARAMETERS"];
// A repository's own settings that run a command, or make git look elsewhere.
const UNSAFE_KEY = /^(filter\.|include|url\.|credential\.|protocol\.|core\.(sshcommand|gitproxy|alternaterefscommand|worktree)$|remote\..*\.(uploadpack|receivepack|vcs|proxy)$)/;

function guardedGit(execImpl) {
	return (cmd, args, opts) => {
		const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
		for (const name of GIT_POINTERS) delete env[name];
		return execImpl(cmd, [...GIT_SAFE, ...args], { ...opts, env });
	};
}

/**
 * The git checkouts inside `entry`: `{ keep }` with the reason the entry stays,
 * or `{ worktrees }`, the linked worktrees git must remove first. Throws when git
 * cannot answer. Every checkout's settings are read before any status runs.
 */
async function judgeCheckouts(checkouts, entry, realRoot, execImpl) {
	const run = guardedGit(execImpl);
	for (const dir of checkouts) {
		const dotGit = lstatSync(join(dir, ".git"));
		if (!dotGit.isDirectory() && !dotGit.isFile()) return { keep: "a git checkout that could not be checked" };
		const keys = (await git(["-C", dir, "config", "--list", "--show-scope", "--name-only"], run)).split("\n");
		const unsafe = keys.some((line) => {
			const [scope, key = ""] = line.split("\t");
			return (scope === "local" || scope === "worktree") && UNSAFE_KEY.test(key);
		});
		if (unsafe) return { keep: "git settings that run a command or point elsewhere" };
	}
	const worktrees = [];
	for (const dir of checkouts) {
		if (realpathSync(await git(["-C", dir, "rev-parse", "--show-toplevel"], run)) !== realpathSync(dir)) return { keep: "a git checkout that could not be checked" };
		if (await git(["-C", dir, "status", "--porcelain", "--untracked-files=all"], run)) return { keep: "a git checkout with local changes" };
		if (!(await git(["-C", dir, "remote"], run))) return { keep: "a git checkout with no remote" };
		const [gitDir, commonDir] = (await git(["-C", dir, "rev-parse", "--git-dir", "--git-common-dir"], run)).split("\n").map((p) => realpathSync(resolve(dir, p)));
		const linked = gitDir !== commonDir && lstatSync(join(dir, ".git")).isFile();
		if (linked) worktrees.push({ dir, commonDir });
		else {
			const trees = parseWorktreePorcelain(await git(["-C", dir, "worktree", "list", "--porcelain"], run));
			// The first is the checkout itself.
			if (trees.slice(1).some((t) => !t.prunable && !within(t.path, entry))) return { keep: "a git checkout with a worktree outside it" };
		}
		// A linked worktree's branch stays; a clone takes every branch and stash with it.
		// A remote anywhere in the temp folder may go in the same pass, so it holds nothing.
		const missing = await commitsMissingFromLiveRemote(dir, run, { revs: linked ? ["HEAD"] : ["--all", "HEAD"], doomed: realRoot });
		if (missing !== 0) return { keep: "a git checkout with commits its live remote lacks, or an unread remote" };
	}
	// Deepest first, so no worktree is removed from under another.
	return { worktrees: worktrees.sort((a, b) => b.dir.length - a.dir.length) };
}

export async function sweepTempEntries({ root, rootRe = TEMP_ROOT_RE, settings, apply = false, now = Date.now(), alive = isAlive, sleep = sleepMs, uid = platform.userId(), execImpl = execFileP }) {
	const out = { removed: [], kept: [], errors: 0, bytes: 0, skipped: null, removedCount: 0, inUse: 0, fseventsdMb: [] };
	const prefixes = settings.tempPrefixes;
	const unlisted = settings.tempUnlisted;
	if (!prefixes.length && !unlisted) return out;
	// With nothing listed, a system with no user temp folder has nothing to say.
	if (!root) return prefixes.length ? { ...out, skipped: "no user temp folder" } : out;
	let realRoot;
	let names;
	try {
		realRoot = realpathSync(root);
		if (!rootRe.test(realRoot)) return { ...out, skipped: "not the user temp folder" };
		if (lstatSync(realRoot).uid !== uid) return { ...out, skipped: "the temp folder is not owned by this user" };
		names = readdirSync(realRoot);
	} catch (e) {
		return { ...out, skipped: `the temp folder is unreadable: ${e.code}` };
	}
	out.startEntries = names.length;
	out.byPrefix = Object.fromEntries(prefixes.map((p) => [p, { matched: 0, removed: 0 }]));
	if (unlisted) out.unlisted = { removed: 0, kept: {} };
	const keep = (reason) => {
		out.unlisted.kept[reason] = (out.unlisted.kept[reason] ?? 0) + 1;
	};
	const matches = [];
	const others = [];
	for (const name of names) {
		const prefix = prefixes.find((p) => name.startsWith(p));
		if (prefix !== undefined) {
			out.byPrefix[prefix].matched += 1;
			matches.push({ path: join(realRoot, name), name, prefix });
		} else if (unlisted && isAppName(name)) keep("an app's own name");
		else if (unlisted) others.push({ path: join(realRoot, name), name });
	}
	// Listed entries first.
	for (const entry of others) matches.push(entry);
	const unlistedCutoff = now - settings.tempUnlistedAgeHours * HOUR_MS;
	// The spellings a process may name the folder by: macOS links /var to /private/var.
	const rootForms = [...new Set([realRoot, realRoot.replace(/^\/private(?=\/var\/)/, ""), root])];
	const cutoff = now - settings.tempMinAgeHours * HOUR_MS;
	// A preview shows what one run would take, in one look and with no pause.
	const [size, batches] = apply ? [settings.tempBatchSize, settings.tempMaxBatches] : [settings.tempBatchSize * settings.tempMaxBatches, 1];
	let next = 0;
	for (let n = 0; n < batches; n++) {
		const batch = [];
		while (batch.length < size && next < matches.length) {
			const entry = matches[next++];
			try {
				if (entry.prefix !== undefined) {
					if (isOld(entry.path, cutoff)) batch.push(entry);
				} else {
					const seen = inspect(entry.path, unlistedCutoff, uid);
					if (seen.keep) keep(seen.keep);
					else batch.push(entry);
				}
			} catch (e) {
				// ENOENT: gone since the listing
				if (entry.prefix === undefined && e.code !== "ENOENT") keep("could not be checked");
			}
		}
		if (!batch.length) break;
		if (n > 0) await sleep(settings.tempBatchPauseSec * 1000);
		const mb = await fseventsdMb({ execImpl });
		out.fseventsdMb.push(mb);
		if (apply && (mb === null || mb > settings.tempStopFseventsdMb)) {
			out.skipped = mb === null ? "stopped: the memory of fseventsd could not be read" : `stopped: fseventsd uses ${mb} MB, above ${settings.tempStopFseventsdMb} MB`;
			break;
		}
		const open = await openFilePaths({ execImpl });
		if (!Array.isArray(open)) {
			out.skipped = "stopped: open files could not be checked";
			break;
		}
		const used = namesInUse(open, realRoot);
		const procs = batch.some((e) => e.prefix === undefined) ? await platform.processList({ execImpl }) : [];
		for (const { path, name, prefix } of batch) {
			if (prefix === undefined) {
				try {
					const check = () => {
						const seen = inspect(path, unlistedCutoff, uid);
						if (seen.keep) return seen;
						if (used.has(name)) return { keep: "a process has it open or works inside" };
						if (!Array.isArray(procs)) return { keep: "processes could not be checked" };
						if (procs.some((p) => rootForms.some((r) => p.args.includes(join(r, name))))) return { keep: "a live process names it" };
						if (seen.isDir && holdsLiveChild(path, alive)) return { keep: "holds the folder of a running process" };
						return seen;
					};
					let seen = check();
					let worktrees = [];
					if (!seen.keep && seen.checkouts.length) {
						const judged = await judgeCheckouts(seen.checkouts, path, realRoot, execImpl);
						// git took a while: look at the entry again.
						seen = judged.keep ? judged : check();
						worktrees = judged.worktrees ?? [];
					}
					if (seen.keep) {
						keep(seen.keep);
						continue;
					}
					if (apply) {
						// Never forced, and the branch stays.
						for (const w of worktrees) await git(["-C", w.commonDir, "worktree", "remove", w.dir], guardedGit(execImpl));
						if (existsSync(path)) await (seen.isDir ? removeDirectChild(path, realRoot) : unlink(path));
					}
					out.unlisted.removed += 1;
					out.removedCount += 1;
				} catch (e) {
					if (e.code === "ENOENT") continue;
					// A numeric code is git's exit status; a string is a failed file call.
					if (typeof e.code === "string") out.errors += 1;
					keep("a check or the removal failed");
				}
				continue;
			}
			try {
				// Every check again: the pause may have changed it.
				if (!isOld(path, cutoff)) continue;
				const isDir = lstatSync(path).isDirectory();
				if (used.has(name) || (isDir && holdsLiveChild(path, alive))) {
					out.inUse += 1;
					continue;
				}
				if (apply) await (isDir ? removeDirectChild(path, realRoot) : unlink(path));
				out.byPrefix[prefix].removed += 1;
				out.removedCount += 1;
			} catch (e) {
				if (e.code !== "ENOENT") out.errors += 1;
			}
		}
	}
	out.endEntries = readdirSync(realRoot).length;
	return out;
}

/** The report of one pass, or "" when nothing was looked at. */
export function tempReport(t, verb) {
	if (!t.byPrefix) return "";
	const counts = Object.entries(t.byPrefix).map(([p, c]) => `${p} ${c.removed} of ${c.matched}`).join(", ");
	const memory = t.fseventsdMb.map((mb) => mb ?? "unread").join(", ") || "not read";
	let others = "";
	if (t.unlisted) {
		const kept = Object.entries(t.unlisted.kept);
		const why = kept.map(([reason, n]) => `${reason}: ${n}`).join("; ");
		others = `, unlisted: ${t.unlisted.removed} ${verb === "removed" ? "removed" : "to remove"}, ${kept.reduce((s, [, n]) => s + n, 0)} kept${why ? ` (${why})` : ""}`;
	}
	return `. Old temp entries: ${verb} ${t.removedCount}${counts ? ` (${counts})` : ""}${others}, ${t.inUse} in use, ${t.errors} failed; temp folder entries: ${t.startEntries} at the start, ${t.endEntries} at the end; fseventsd MB before each batch: ${memory}`;
}
