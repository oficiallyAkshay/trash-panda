# trash-panda reference

Everything another tool needs to start, watch or take charge of trash-panda.
The npm package is `@oficiallyakshay/trash-panda`; the command it installs is `trash-panda`.

The command's own file in the package is `scripts/claude-leftovers-cleanup.mjs`
(the `trash-panda` bin). Run it as `node <package>/scripts/claude-leftovers-cleanup.mjs <command>`
when the bin is not on `PATH`.

## Commands

| Command | What it does | Exit codes |
|---|---|---|
| `trash-panda [--only <class>] [--limit <n>]` | Reports what a cleanup would remove, each item with its size and the reason it can go. Removes nothing. | 0; 2 for a bad `--limit` |
| `trash-panda run [--only <class>] [--by <tool>] [--limit <n>]` | Starts one cleanup in its own process session and returns at once. Without `--by` the start is by `hand`. A hand run or a run by a tool always starts, unless the lock is held. `--limit` caps the test folders removed in this run. | 0 started; 3 one is already running; 4 an automatic start waits for the tool in charge; 2 a bad `--limit`; any other: it could not start (1 for a bad option) |
| `trash-panda tick` | Checks low disk and the schedule and starts at most one cleanup. The launchd job runs it. | 0 |
| `trash-panda session-start` | The session-start hook: prints the last run's lines and, when its switch is on, starts a cleanup in the background. Never delays a session. | 0 |
| `trash-panda session-end` | The session-end hook: returns at once after starting one detached waiter, which waits until the ending session's process has exited (at most 3 minutes) and then starts one normal cleanup by `sessionEnd`; the run lock turns several ends into one run. Never delays a session's exit. | 0 |
| `trash-panda setup` | Adds one launchd job, one session-start hook and one session-end hook. Starts in preview. Refused from a temporary folder or npx's cache. | 0 done; 1 refused or failed |
| `trash-panda remove` | Removes the job and the hooks, and puts back only what setup changed. | 0 done; 1 failed |
| `trash-panda update` | Installs the newest version from npm, as [Updates](#updates) says. | 0 done or already the newest; 1 failed (the old version stays) or this copy cannot update; 3 a cleanup or another update is running |
| `trash-panda config metrics [on\|off]` | Turns the [anonymous metrics](telemetry.md) on or off in `settings.json`, every other key kept. With neither, says which, and shows the install id. | 0 done; 1 the file cannot be read or saved, or a bad option |
| `trash-panda config <key> [value]` | Shows or sets one setting that is a switch or a number, by its name below (`preview`, `lowMarkPct`, `triggers.schedule.everySec`, `autoUpdate` and the like), every other key kept. A switch takes `on` or `off`, a number digits. Prints the setting and the value the engine now uses. After `setup`, a new `tickSec` also rewrites and reloads the job. The Mac app's settings use it. | 0 done; 1 a bad value, a value that crosses the marks, a list setting, an unknown key, or a file that cannot be read or saved (the file is left alone); or a new `tickSec` is saved and the job could not take it |
| `trash-panda app on\|off` | Adds or removes only the Mac app's login item, as [the launchd job and the hook](#the-launchd-job-and-the-hook) says. The engine's job, hook and settings stay. | 0 done (`off` with no item is done); 1 `on` with the app not installed, or a bad option |
| `trash-panda --version` | Prints the version. | 0 |
| `trash-panda watch [--demo <state>]` | A live screen of free space with both marks, the cleanup in progress, the space freed, the next run, who starts cleanups, each trigger's switch and the history (arrow keys scroll it, `q` ends it). It reads `live.json`, `history.jsonl`, `settings.json` and `in-charge.json` every two seconds and writes nothing; a `live.json` older than three ticks is shown as old. `--demo` shows made-up data: `idle`, `running`, `critical`, `in-charge`, `preview` or `empty`. With no terminal it prints one plain frame. | 0; 1 for a bad option |
| `trash-panda stats [--since <n>h\|<n>d\|<n>w] [--json]` | What the records add up to, over the last 7 days without `--since`: falls under each mark and the time under it, runs per trigger, runs that freed nothing, the space recovered per kind and per run, the top reasons items were kept (counted on each run), and one line for each [warning](#warnings) a run gave. Reads only. `--json` prints `format` 1 with `since`, `until`, `falls`, `runs`, `freedBytes`, `kinds`, `kept`, `recoveries` and `warnings`. | 0; 1 for a bad option |
| `trash-panda stats --removed [--json]` | The removal log of the last 30 days (`removals.jsonl`): for each item removed, the time, kind, size, path, reason and the owner reader that decided, and `WRONG REMOVAL` when its session later showed as running. Reads only. `--json` prints `format` 1 with `removals`. | 0; 1 for a bad option |
| `trash-panda diagnose [--json]` | The last errors, the checks of the last run that got no answer, the job, the hook, the saved command file when it is missing or in a temporary folder, settings problems and the end of the tick log. Reads only. | 0; 1 for a bad option |

`--apply` is the old spelling of `run`, and `--session-start` the old spelling of `session-start`.

On a system trash-panda does not support (any but macOS, Linux and Windows), every command only prints `trash-panda: not supported on <system> yet` and exits with code 78.

### Classes for `--only`

| Class | What it cleans |
|---|---|
| `chrome` | Copies of Chrome left in the macOS temporary folder |
| `worktrees` | [Linked worktrees](#worktrees) whose session is over, or that no session owns and are idle for `idleDays`, and git records of Claude repo copies whose folder is gone |
| `scratch` | [Scratch folders](#scratch-folders) of sessions that are over, or that no session owns |
| `rebuildables` | `node_modules` and Swift `.build` folders in linked worktrees that can be rebuilt |
| `tests` | Test folders in the folders `testDirs` lists |
| `caches` | Unused shared package caches in the folders `moduleCacheDirs` lists |
| `uv` | The uv cache, pruned; while a uv process holds its lock, under the low mark only, each `archive-v0` entry a day old that no process is inside, has a file open in or names (itself or through a cache environment link) |
| `playwright` | Playwright browser builds that no installed Playwright needs |
| `temp` | Old entries of the macOS user temp folder and of `/tmp` (this user's only): those whose names start with one of `tempPrefixes` and, with `tempUnlisted`, [other leftovers](#temp-entries) |
| `devcaches` | Under the low mark only, caches that download or build again: `~/.npm/_cacache`, `~/.npm/_npx`, `~/.cache/pre-commit`, `~/.cache/gh`, `~/Library/Caches/go-build`, the Go module cache (`GOMODCACHE`, else `~/go/pkg/mod`, cleared with `go clean -modcache`), `~/Library/Caches/org.swift.swiftpm` and `~/Library/Developer/Xcode/DerivedData` (Linux: `~/.npm/_cacache`, `~/.npm/_npx`, the Go module cache, and `pre-commit`, `gh`, `go-build` and `org.swift.swiftpm` in `~/.cache` or `XDG_CACHE_HOME`; Windows: `npm-cache\_cacache` and `go-build` in `%LOCALAPPDATA%`), when no process is inside, has a file open inside or names it |
| `vm` | The Claude desktop app's VM image (`vm_bundles/claudevm.bundle` in each `~/Library/Application Support/Claude` or `Claude-*` folder) when no process is inside, has a file open inside or names it; the app downloads it again |

A folder that holds a mounted disk or share is not removed. Repo copies are not checked for this:
`git worktree remove` deletes them.

A run with `--only` never moves the schedule.

### Sessions and owner readers

Whether a worktree's or a scratch folder's session is over is asked of owner readers. Each answers `yes`,
`no` or `not mine` for one folder. One `no` keeps it. A reader that fails, or a record it cannot read, keeps
it too. What no reader can attribute is
proved or waited for as below. No time is picked by hand but `idleDays`.

| What is known | When it goes |
|---|---|
| A reader says the session is over | at once |
| Nothing says whose it is (a scratch folder, a temp entry or a linked worktree) | when nothing in it changed since the last restart, or for `idleDays` days, whichever is sooner |

Anything in use, locked or holding unsaved work stays in every case. A worktree inside a session's scratch
folder is also kept by that session while it is not over. The desktop reader reads every app folder
(`Claude`, `Claude-*`). An archived record proves an item over only when it names exactly that folder or the
session id that names it; a record that vanished proves nothing (and if several vanish at once every item is
kept). A headless session's finished process proves only its own folder or exactly its working directory, and
not when another transcript names that folder. Claude's short scratch folders (`s/<number>`) are matched by
the numbers a session's transcript names: any session that is not over and names one keeps the folder, and it
counts as over only for the last number on lines carrying that session's own id.

| Reader | Over (`yes`) | Not over (`no`) |
|---|---|---|
| The Claude desktop app's session records | the session is archived or deleted | it is not archived (also when no process runs: it is paused), or the app's worktree registry names the folder |
| Headless sessions (`~/.claude/sessions/<pid>.json`) | a headless session's process is gone | the process of any session in the folder runs |
| `ownerCommands` | the command prints `yes` | the command prints `no` |

An owner command gets the folder's path as its last argument and the session id, when known, in
`TRASH_PANDA_SESSION_ID`, has 10 seconds, and prints `yes`, `no` or `not mine`. Anything else keeps the folder.

### Worktrees

The worktree rules visit the repositories the app's registry names and those up to two levels under `repoRoots`
(when the settings name none, the parent folder of each repository the registry names, never the home folder itself), and judge
every linked worktree that `git worktree list` names, wherever it is; the main checkout never is. A worktree
goes when its session is over, or no session owns it and nothing inside changed since the last restart or for `idleDays` days, whichever is sooner, and: git does not
lock it; nothing uses it; it is not on the default branch; no git operation is half done; it has no changed,
untracked or unknown ignored file, no nested repository and no link out. A detached HEAD must be held by a
branch, a tag or a remote-tracking ref. The repository keeps the branch and its commits, so no remote is asked
and nothing needs the network. It goes with `git worktree remove`, never forced.
`worktreesAnywhere: false` limits the rules to `.claude/worktrees`.

A folder there with no `.git` whose top-level names include every top-level name of a known repository's
remote default branch is a plain copy of it. It goes only when its files, all of them (the cache folders a
worktree may hold left out), are the tree of one commit the repository has from its remote and the live
remote still holds, nothing in it changed since the last restart or for `idleDays` days, nothing uses it,
no owner reader says its session is not over, and it holds no nested repository or link out. Anything not
proven stays with its reason, for example `its files match no commit on the remote` for one changed file.

### Scratch folders

Each session folder under Claude's scratch folder (`claude-<uid>`, in `/private/tmp` or `CLAUDE_CODE_TMPDIR`)
is judged by its session, with or without a repo copy inside. It goes whole, at once, when the session is over; otherwise when nothing inside changed since the last
restart or for `idleDays` days, whichever is sooner. It never goes while something uses it or a git checkout inside holds unsaved work: a
local change, an ignored file outside the caches, a stash, a half-done operation, or, for a full clone, a
commit on any ref that its remote lacks. The remote is asked with plain `git`, last, and only for a folder that
would otherwise go. Other files in the scratch folder are left alone.

### `--by`

The name of the tool that starts the run: letters, digits, dot, dash and underscore, at most 64.
`lowDisk`, `schedule`, `sessionStart` and `sessionEnd` are the automatic triggers' own names: a start under one of them
waits while another tool is in charge.

## Files

All files are in `~/.trash-panda/`.

| File | Written by | What it holds |
|---|---|---|
| `settings.json` | the person (setup writes `{"preview": true}` only when there is none; `config` saves the value the person gives, and setup's one question saves the `metrics` answer) | the settings below |
| `live.json` | trash-panda, replaced in one atomic step on each run and each tick | the state now |
| `history.jsonl` | trash-panda, one line per finished run | the same keys as `last` in `live.json`, then [the run's details](#historyjsonl-and-eventsjsonl) |
| `events.jsonl` | trash-panda, one line each time free space goes under a mark or comes back | [each crossing](#historyjsonl-and-eventsjsonl) |
| `errors.jsonl` | trash-panda, one line each time a tick, a start or a cleanup failed | `at`, `command`, `message` |
| `removals.jsonl` | trash-panda, after each run that deletes; lines older than 30 days are dropped | one line per removed item: `at`, `path`, `kind`, `bytes` (null when not measured), `reason`, `reader` (the owner reader that said its session is over, or null), `session` when known, and `wrongAt` once its session shows as running |
| `overhead.json` | each tick, session hook and session-end waiter; the last 14 days are kept | per day (`YYYY-MM-DD`) and part (`tick`, `session-start`, `session-end`, `session-end-wait`): `count`, `wallMs`, `cpuMs` (user and system) and `peakRssBytes` |
| `tick.log` | trash-panda, and launchd | one line each time a tick starts no run: `at`, `skipped` (why: the schedule is not due, a run holds the lock, a tool is in charge, ...), `by` and `holder` (the lock's owner) when they apply; and what Node itself printed when a tick could not run |
| `cache.json` | trash-panda, for itself | what saves the next run work: from each session record only its paths, ids and archived flag, keyed by the file's change time and size; and the verdicts of checkouts that stayed, kept while `HEAD`, the index and the reflog do not change, for at most a day. Every item is checked in full again just before its delete. It can be deleted at any time |
| `state.json` | trash-panda, for itself | the last finished run's lines and lists: `removed` (in preview, what would go) holds `path`, `reason` and `bytes` (null when not measured) for each item, `kept` at least `path` and `reason`, `skipped` the `rule` and `reason` of each rule left out |
| `in-charge.json` | another tool only; trash-panda never writes it | the signal that a tool is in charge |
| `setup.json` | `setup` and `remove` only | the saved command and the values setup changed |
| `lock/owner.json` | the running cleanup | its process id and start time |
| `update.json` | trash-panda, after each update check and each update | `checkedAt`, `current`, `latest`, `lastResult` (`ok`, `failed` or `none`), `lastAt`, `lastFrom`, `lastTo`, `lastError`, and `autoAt` (the last automatic attempt) |
| `metrics-id`, `metrics-daily` | trash-panda, only while metrics are on | the random install id, and the time of the last daily report |
| `update/lock/owner.json` | the running update | its process id and start time |

### `settings.json`

Every key has a default. An unknown key or a bad value is refused by name, its default is used,
and preview turns on. Nothing is deleted because of a bad file.

| Key | Default | Meaning |
|---|---|---|
| `preview` | `true` | Every start only reports. trash-panda never sets it to `false` by itself. It cannot tell you from another program that runs as you, such as a Claude session, which can set it with `config` or by writing the file. |
| `lowMarkPct` | `20` | Free space below this percent is low. |
| `criticalMarkPct` | `10` | Free space below this percent is critical. Always under `lowMarkPct`. |
| `triggers.lowDisk.on` | `true` | Start when free space is below the low mark. |
| `triggers.schedule.on` | `true` | Start on a schedule. |
| `triggers.schedule.everySec` | `900` | Seconds between scheduled starts (60 to 604800). |
| `triggers.sessionStart.on` | `true` | Start when a new Claude session starts. |
| `triggers.sessionEnd.on` | `true` | Start when a Claude session ends, once its process has exited. |
| `idleDays` | `7` | What nothing proves or attributes goes after the next restart or this many idle days, whichever is sooner (1 to 3650). The only age setting; `tempMinAgeHours` and `tempUnlistedAgeHours` are retired and ignored. |
| `tickSec` | `300` | Seconds between ticks of the launchd job (60 to 86400). |
| `onCritical` | `null` | A command list, first a full path, to run when space is still critical after a cleanup. |
| `onCriticalTimeoutSec` | `60` | The script is stopped after this many seconds (1 to 3600). |
| `repoRoots` | `null` | Full paths of folders whose repositories are searched for worktrees and whose folders with no `.git` are judged as [plain copies](#worktrees). `null`: the parent folders of the known repositories; `[]`: none. |
| `worktreesAnywhere` | `true` | Also judge [worktrees outside `.claude/worktrees`](#worktrees). |
| `ownerCommands` | `[]` | [Owner commands](#sessions-and-owner-readers): a list of command lists, each starting with a full path. |
| `devCaches` | `true` | Under the low mark, remove the developer caches of the `devcaches` class. |
| `testDirs` | `[]` | Folders whose `<pid>-*` children are test folders. |
| `moduleCacheDirs` | `[]` | Folders whose hash-named children are shared package caches. |
| `tempPrefixes` | `[]` | Starts of the names in the macOS user temp folder that may go when old. Never empty, never with a slash. |
| `tempUnlisted` | `true` | Also remove [unlisted temp entries](#temp-entries) that nothing uses and no app owns by name. |
| `tempBatchSize` | `2000` | Entries in one batch (1 to 100000). |
| `tempBatchPauseSec` | `30` | Seconds of pause after a batch that removed a full batch of entries (1 to 3600); a batch that removed fewer pauses in proportion, and one that removed none does not pause. |
| `tempMaxBatches` | `20` | Batches in one run; the next run goes on (1 to 1000). |
| `tempStopFseventsdMb` | `300` | Before each batch, a pass stops when fseventsd, the macOS file-event service, uses more MB than this, or when that cannot be read (1 to 100000). |
| `autoUpdate` | `false` | Update by itself, at most once a day. Only the person turns it on. |
| `metrics` | `false` | Share anonymous metrics, as [telemetry.md](telemetry.md) lists. Only the person turns it on. |
| `notify` | `true` | Show a notification when a cleanup leaves space low, as [below](#when-space-stays-low). |

Temp entries run last in a cleanup, the user temp folder first and then the shared `/tmp` (`/private/tmp` on macOS) with the same rules. In `/tmp` an entry that is Claude's scratch root or holds it stays: the scratch rule judges it. The summary counts both folders together. An entry stays while a process has a file open in it or it holds a
`<pid>-*` child of a running process; open files are read once just before each batch, and a failed read stops
the pass. Before a batch of deletes they are read again once, and each entry that goes is judged again on that look. The summary gives, for each prefix, how many went of how many match by
name, with the entries in the folder at the start and the end and fseventsd's memory before each batch; no size
and no line for each entry. A preview shows what one run would take. A pass holds the run lock, pauses included.

#### Temp entries

An entry that matches a listed prefix, or, with `tempUnlisted` on, any other, goes only when all of these hold (a listed prefix lifts only the app-name rule); a check that fails keeps it:

- this user owns it and everything inside it, and it is a file or a folder (no link, socket or pipe);
- no file flag forbids removing it or anything inside it (macOS: `uchg`, `schg`, `uappnd`, `sappnd`, `sunlnk`), so an installer's locked package stays with that reason, never as a failed removal;
- its name does not start with `.`, `com.`, `org.`, `net.`, `io.`, `notion.`, `group.` or `claude`, and is not `homed` or `TemporaryItems`;
- its session is over; or the birth and last change of it, and of everything inside it, are before the last
  restart or `idleDays` days old, whichever is sooner (a listed prefix has no age of its own any more); and no
  other volume is mounted inside;
- no session that is not over names it;
- no process has a file open in it or works inside it, no live process names its path in its arguments, and it holds no `<pid>-*` child of a running process;
- every git checkout anywhere inside it has a clean `git status --porcelain --untracked-files=all`, no ignored file
  outside cache folders (`node_modules`, `coverage`, `.nyc_output`, `graphify-out`, `__pycache__`, `.pytest_cache`;
  a `.env` keeps it, as it keeps a repo copy), has a remote, and has
  no commit its live remotes lack (for a clone every local branch and stash counts; a remote inside the temp folder
  counts for nothing), no worktree outside the entry, and no repository setting that runs a command or points git elsewhere
  (`filter.*`, `include*`, `url.*`, `core.worktree`, `core.sshCommand` and the like). Git runs there with hooks and the
  file monitor off. A linked worktree is removed with `git worktree remove`, never forced, and its branch stays;
- every bare repository anywhere inside it (a folder not named `.git` holding `HEAD`, `objects` and `refs`) is judged
  the same way: every ref's commits are on a live remote, and one with no remote stays.

Open files and processes are read once just before each batch. The summary counts the unlisted entries removed and
kept, with a count for each reason and no path.

Low disk: every tick under the low mark starts a cleanup, whatever the last run freed.

Critical: after a cleanup that leaves space under the critical mark, the summary and `live.json` say so.
`onCritical` runs once for each fall below the mark, as the user, also in preview, with
`TRASH_PANDA_FREE_GB` and `TRASH_PANDA_FREE_PCT` set. A new fall counts only after space rose above the mark.

### When space stays low

A run without `--only` that ends under the low mark shows one notification: the free space, what the run
freed (or that preview deleted nothing) and the biggest folders left. It shows once when a low stretch
starts, then at most once a day while space stays low. macOS uses `osascript`, Linux `notify-send` when
it is installed, and Windows shows none. `trash-panda config notify off` turns it off.

While space is low, what is left is sized at most once a day: the three largest folders directly under
the `repoRoots`, and the whole of Claude's history folder, Claude's scratch folder and, on macOS, the
user temp folder. Sizing only reads, one folder at a time, for at most two minutes each; a folder that
hit the limit has `partial: true` and the bytes counted by then. On macOS it runs under `nice`. The list
(`largest`, each `path` and `bytes`) is in `state.json`, `live.json` and the run's `history.jsonl` line,
is named in the lines the session-start hook prints, and the report prints it.

### `history.jsonl` and `events.jsonl`

Every record stays on this machine. `history.jsonl`, `events.jsonl` and `errors.jsonl` are each capped:
at 1 MB the file becomes `<name>.1`, which replaces the older one, and a new file starts. Read both.
A line from an older version has fewer keys and still counts.

A `history.jsonl` line has the keys of `last` in `live.json`, then:

| Key | Meaning |
|---|---|
| `session` | only on a `sessionStart` line: the session's title when the person set one, else its folder's name, or null. It is in no other file. |
| `freeBefore`, `freeAfter` | free bytes before and after the run, or null |
| `kinds` | per kind (`worktrees`, `records`, `rebuildables`, `caches`, `scratch`, `tests`, `chrome`, `uv`, `playwright`, `temp`, `vm`, `devcaches`): `items` removed (in preview, what would go) and `freedBytes` (0 in preview, and always 0 for `temp`, whose sizes are not read), listed by size |
| `kept` | the ten most common reasons items were kept, each `reason` and `count`, without paths or numbers |
| `errors` | how many removals failed, plus the checks that failed (`checksFailed`) |
| `largest` | only when the run ended low: [the largest folders left](#when-space-stays-low) |
| `cost` | the run's own cost: `wallMs`, `cpuUserMs`, `cpuSystemMs`, `peakRssBytes`, `fsReads`, `fsWrites`, `children` (child processes started), `childWallMs` (their time until they ended; Node cannot read a child's CPU), `itemsSeen` and `itemsPerSec` |
| `finders` | ms spent by the first look (`look`), by each rule (by its `--only` key) and by the check of past removals (`recheck`) |
| `phases` | ms spent by the parts of the temp passes (`tempPause`, `tempProbe` for the fseventsd reads, `tempLook`, `tempJudge`, `tempRemove`), by the size scan of a low run (`largest`) and by the cache write (`save`) |
| `judged` | per kind: `found`, `kept`, `removed`, `keptBy` (a count per keep reason) and `skipped` when the rule could not run |
| `owners` | `readers`: per owner reader (`desktop`, `headless`, `command 1`, ...) its answers `over`, `running` (running or paused), `notMine` and `failed`; `unreadable`: the readers that could not read their records |
| `cacheHits` | reuses of `cache.json`, per part (`verdicts`, `records`, `transcripts`, `mentions`) |
| `checksFailed` | per check name, the checks that threw or rules that could not run |
| `checkErrors` | per check name, why it failed: a count per reason (the error code and call, such as `ENOENT lstat`, or the rule's reason), without paths |
| `capped` | only when a rule hit its cap: per kind, the items kept because of it |
| `wrongRemovals` | only when found: paths removed in the last 30 days whose session now shows as running |
| `warnings` | the run's [warnings](#warnings), each `code` and `text` |

### Warnings

A run with a warning sends one Mac alert (when `notify` is on) and adds one line to `trash-panda stats`. Codes:

| Code | When |
|---|---|
| `error` | a removal failed, a check threw, a rule could not run, or the run itself failed |
| `previewNotReal` | a kind the preview just before found items to remove, and the real run removed none |
| `slow` | the run took over twice the median of the last 20 full runs (after 5 are recorded) |
| `many` | a kind reached 3 times its mean count of the last 20 real runs (at least 3; after 5 are recorded): its other items are kept until the next run |
| `ownerUnreadable` | an owner reader could not read its records, so every item it could name was kept |
| `spaceFell` | free space fell by over 1 GB during the run |
| `wrongRemoval` | a scratch folder or checkout removed in the last 30 days belongs to a session that now shows as running |

An `events.jsonl` line has `at`, `mark` (`low` or `critical`), `to` (`under` or `back`), `markPct`, `freeBytes`,
`freePct` and, on `back`, `underSec`. Each tick and each run looks, so a fall counts even when no run starts.

### `in-charge.json`

Replace it in one atomic step (write a temporary file in the same folder, then rename it):

```json
{"format": 1, "tool": "example-tool", "pid": 4242, "at": "2026-12-01T09:00:00.000Z", "ttlSec": 300}
```

`ttlSec` is a whole number from 10 to 3600. While `at` is newer than `ttlSec` seconds and process `pid`
runs, the automatic triggers wait. A stale signal is read again after 15 seconds before a trigger starts,
so a wake from sleep is not a stop. trash-panda never writes this file and never changes a switch because of it.
The tool in charge starts cleanups itself with `live.json`'s `command` and `run --by <tool>`.

### `live.json`

See `examples/live.json` in the package. Keys:

| Key | Meaning |
|---|---|
| `format` | `1` |
| `at` | when this file was written |
| `preview` | whether starts only report |
| `state` | `idle` or `running` |
| `disk` | `freeBytes`, `totalBytes`, `freePct` (null when unknown) |
| `marks` | `lowPct`, `criticalPct` |
| `triggers` | `lowDisk`, `schedule`, `sessionStart`, `sessionEnd`: each switch |
| `everySec` | the schedule's seconds |
| `tickSec` | the seconds between ticks |
| `autoUpdate` | whether trash-panda updates by itself |
| `metrics` | whether anonymous metrics are shared |
| `run` | the running cleanup (`by`, `only`, `startedAt`, `item`, `freedBytes`), or null |
| `last` | the last finished run (`by`, `only`, `startedAt`, `finishedAt`, `preview`, `removed`, `freedBytes`, `critical`), or null |
| `largest` | only while space is low: [the largest folders left](#when-space-stays-low) |
| `lastFullStartAt` | the start of the last run without `--only` |
| `nextRunAt` | the next scheduled start, or null when the schedule is off |
| `inCharge` | the tool in charge, or null |
| `command` | the Node path and the command file that `setup` saved, or null when not set up |

`by` is a trigger name, `hand`, or the tool that started the run. A time that is not known is null.
Every copy that writes `live.json` keeps the saved `command`, never its own path, so only one version cleans.

## The launchd job and the hook

`setup` writes `~/Library/LaunchAgents/io.github.trash-panda.tick.plist`: `StartInterval` is `tickSec`,
there is no `KeepAlive`, `PATH` is set, and it runs one Node by its full path. The job and the
session-start hook stop when that Node or the command file is gone; the job first writes one line naming
the missing file to `tick.log`, and the hook stays silent. `setup` refuses a command file in a temporary
folder or npx's cache, since the job would stop when that folder is cleaned. `setup` and `remove` never
replace another hook or a setting the person has, and doing either twice changes nothing more. The hook has
the matcher `startup`, so a resume, a clear or a compaction starts nothing.

The session-end hook (Claude's `SessionEnd` event, no matcher, so every kind of end) does one thing: it starts
a detached waiter and returns, so a session never waits for it. The waiter watches the ending session's
process (the hook input's `pid`, else the process that ran the hook, or its parent when that is only a shell)
until it has exited, for at most 3 minutes, then starts one run by `sessionEnd` through the same path as the
other triggers: it waits while another tool is in charge, and the run lock lets only one run go, so several
sessions ending together make one run. `diagnose` reports both hooks, and `remove` takes both out.

On Linux, `setup` writes a systemd user service and timer, `~/.config/systemd/user/trash-panda-tick.service`
and `trash-panda-tick.timer`, and starts the timer with `systemctl --user`: it fires `tickSec` after it starts
and then `tickSec` after each tick. `setup` also says whether lingering is on (`loginctl`); without it the job
stops at logout, and `loginctl enable-linger` turns it on. `remove` disables the timer and deletes both files.
`app on` is refused on Linux: the Mac app has no Linux build.

On Windows, `setup` writes the task file `~/.trash-panda/trash-panda-tick.xml` and registers it with
`schtasks` as the per-user task `trash-panda-tick`, with no admin rights: it runs every `tickSec` rounded up
to whole minutes (one at least) while you are logged on, through `conhost --headless` so no window opens,
appends its output to `tick.log`, and skips a run while the last one still runs. `remove` deletes the task
and the file. `setup` shares no `node_modules` on Windows, and `app on` is refused there.

`app on` writes the Mac app's login item, `~/Library/LaunchAgents/io.github.trash-panda.app.plist`, which
opens `Trash Panda.app` (from `/Applications` or `~/Applications`) at login. `app off` removes that file
only. Neither touches the job, the hook or a setting, so the engine runs the same with the app off.

`setup` also sets `worktree.symlinkDirectories` to `["node_modules"]` in a repository's
`.claude/settings.local.json`, only when the repository has a committed `package.json` and lockfile, a root
`node_modules` folder, no process or job that uses its main checkout, and a committed `.gitignore` line
`node_modules` or `/node_modules`. A value the person set is never changed.

## Updates

After a command a person runs in a terminal, a bordered notice names the new version and
`trash-panda update` when npm has a newer one. The check runs in the background at most once a day
and no command waits for it. There is no notice and no check when the output is not a terminal, with
`--json`, after `tick`, `session-start` or `update`, or when `NO_UPDATE_NOTIFIER` or `CI` is set. A
failed check prints nothing. A failed update shows in the next notice. In a terminal too narrow for the
border, the same lines print without it.

![The update notice after a command](update-notice.svg)

![The update notice after a failed update](update-notice-failed.svg)

`trash-panda update` reads the newest version and stops when it is the one installed. It installs the
new version beside the old one and, before it takes the run lock, checks the new copy's version, how it
reads `settings.json`, and one report-only run, which removes nothing. A new version that would read a
setting differently is refused. If a cleanup is running, nothing changes. Under the run lock it swaps the
two copies and, when `setup` was run, runs the new version's `setup` with the saved Node, which brings the
job, the hook and the safe Claude settings up to date. If any step fails, the old copy, job and hook come
back and the failure is reported. If the old copy cannot be moved back, it is not deleted, and the message
names the folder that holds it, as does `lastError` in `update.json`. An update never writes `settings.json`.

With `autoUpdate` on, the launchd job starts the same update in its own process at most once a day,
also after a failure, and never while a cleanup runs. A copy inside another package's `node_modules`
never checks or updates; that package does. A copy npm did not install prints how to update it by hand.

The notice check, the version read and the install reach one host: the npm registry,
`registry.npmjs.org` (or the registry your npm config names).
