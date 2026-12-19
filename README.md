# trash-panda

**Keeps cleaning up after your coding agent, so you can keep working longer.**

![An embroidered file-folder patch with a raccoon that looks over the folder's front edge and the wordmark trash-panda](assets/banner.png)

A coding agent leaves things behind: repo copies it finished with, scratch folders, dependency
folders, test folders and browser copies. They fill the disk until a long session has to stop.
trash-panda keeps clearing them up in the background, so you can keep working longer. Claude
should do this by default; until it does, this tool does.

It removes something only when it can prove it is finished. It starts in preview, so it reports
first and deletes nothing until you tell it to.

## What it clears

- **Finished worktrees.** Claude's repo copies under a repository's `.claude/worktrees/`, once
  their work is safe elsewhere, and git's records of those copies once their folder is gone (a repository with any
  other dead record is left alone).
- **Other idle worktrees.** A linked worktree of those repositories anywhere else, once nothing in it
  changed for 30 days, it is clean, unused and unlocked, and the live remote has every commit.
- **Developer caches**, only under the low mark: npm's, Go's build cache, SwiftPM's and Xcode's
  DerivedData, when nothing uses them. They download or build again.
- **Rebuildable folders.** `node_modules` and Swift `.build` inside a linked worktree, when git
  ignores them and the package file and lockfile are committed and unchanged.
- **Ended sessions' scratch.** A session's scratch folder once its repo copy is gone and nothing
  uses it, and only after its session is archived or its history is gone.
- **Test folders and package caches**, only inside the folders you list (`testDirs` and
  `moduleCacheDirs`). Nothing is listed by default.
- **Chrome's temporary copies**, which Chrome leaves in the macOS temporary folder.
- **Unused `uv` downloads**, with uv's own cache prune, never forced.
- **Old Playwright browser builds** that no installed Playwright needs.
- **Old entries of the macOS user temp folder**, a small batch at a time with a pause between: those whose
  names start with a prefix you list (`tempPrefixes`, none by default), and other leftovers unchanged for 30 days that
  nothing uses, no app owns by name and no unpushed git work sits in (`tempUnlisted`, on by default).
- **The Claude desktop app's VM image** (`vm_bundles/claudevm.bundle`), when no process uses it.
  The app downloads it again when it needs it.

## How it stays safe

- **Proof, not age.** No rule waits for something to get old. An item goes only when a check
  proves it is finished, and something made a minute ago can go once it is proven. There are two
  exceptions, where time is one more guard: the temp folder (6 hours old for the entries you list,
  30 days idle for others), because a name cannot prove that an entry is finished, and worktrees
  outside `.claude/worktrees/` (30 days idle), because you may have made one by hand.
- **When in doubt, it keeps.** It keeps anything in use, unfinished, locked or unclear: a folder a
  process works in or has a file open in, uncommitted or unpushed work, an open pull request, a
  locked worktree. A check that fails, or a record it cannot read, keeps every item it could name.
- **It checks again just before each delete**, GitHub included. Any change keeps the item.
- **What it never deletes:** a branch, a main checkout, Docker data, a backup, a live browser
  profile, a model, an archive, app data or session history. A worktree goes only through git's
  own worktree removal: never unlocked, and its branch stays. It is forced only under the low mark,
  for a merged worktree with no change to a tracked file, to drop its untracked files.
- **Low disk frees merged worktrees.** Under the low mark, a worktree whose work is in the default
  branch or in one merged pull request goes even when it has untracked files, is detached or the
  app's registry names it. A process inside, a change to a tracked file, a lock, an open session
  or a nested repository still keeps it.

## Preview first

A new setup is in preview: every start, automatic or by hand, only reports what it would remove.
Nothing is deleted until you set `"preview": false` in `~/.trash-panda/settings.json`. trash-panda
never turns preview off itself, and a settings file it cannot read, or a bad value in it, turns
preview back on and is named in the summary.

## How it runs

- **Three triggers**, each with its own switch: low disk, a schedule (once an hour by default) and
  the start of a Claude session. With one off, the others still work. Each starts a cleanup every
  time it fires, whatever the last run freed. Only one cleanup runs at a time.
- **Two marks.** Free space under the low mark (20% by default) starts a cleanup. Under the
  critical mark (10% by default) after a cleanup, the summary says so, and an optional critical
  script of yours runs once for each fall, with a time limit.
- **Safe Claude settings.** Setup lets new Claude worktrees share a repository's `node_modules`,
  only where every safety check passes, and never changes a value you set.
- **Spotlight and your code.** On macOS, once a day, it says when Spotlight indexes code under your
  `repoRoots`, and where to exclude it. It never changes the setting. `spotlightCheck` turns it off.
- **It tells you when it is stuck.** When a run leaves free space under the low mark, you get one
  notification with the biggest folders left, then at most one a day. `notify` turns it off.
- **A screen.** `trash-panda watch` shows free space against both marks, the cleanup in progress,
  the space freed, the next run, each trigger's switch and the history. It only reads.
- **Records.** `trash-panda stats` says how often space fell under each mark and what each run
  recovered; `trash-panda diagnose` names what went wrong. The records stay on your machine.
- **Updates.** A notice names a newer version; `trash-panda update` installs it and puts the old
  one back if any step fails. Automatic updates are off until you turn them on.
- **Anonymous metrics, off by default.** `trash-panda config metrics on` shares run sizes and free
  space, never a path or a name. [docs/telemetry.md](docs/telemetry.md) lists every field.
- **A Mac menu bar app, optional.** It shows free space, each run with the space it got back, and every
  setting; it changes them only through `trash-panda config`. Quit it or run `trash-panda app off` and the
  engine keeps running. [mac/README.md](mac/README.md) says how to build it.
- **Another tool in charge.** A tool can write `~/.trash-panda/in-charge.json`; while it is fresh,
  the automatic triggers wait and that tool starts cleanups itself.

Each mark, the schedule, every switch and the critical script can be changed in
`~/.trash-panda/settings.json`, and each mark, the schedule and every switch with
`trash-panda config <key> <value>`. [docs/reference.md](docs/reference.md) lists every setting, file,
command and exit code.

## Install

Needs Node 22 or later, and one of these systems:

- **macOS**: in daily use.
- **Linux**: verified in CI. On GitHub's Ubuntu runner the full suite passes, contract tests make the
  real calls (`/proc`, `statfs`, `systemctl --user`, `loginctl`), and an end-to-end run cleans a seeded
  home for real. The job is a systemd user timer; setup says whether lingering is on, since without it
  the job stops at logout. These do not exist on Linux: Chrome's temporary copies (Chrome makes them on
  macOS only), the per-user temp folder of the temp-entries rule, and the Mac menu bar app. The Claude
  desktop app's records are read from `~/.config/Claude`; with no app there, the worktree rules keep
  every copy ("app not installed").
- **Windows**: verified in CI. On GitHub's Windows runner the full suite passes, contract tests make the
  real calls (the rename check, PowerShell, `statfs`, `schtasks`, `taskkill`, npm run by Node), and an
  end-to-end run cleans a seeded home for real. The job is a per-user Task Scheduler task that runs with
  no window and needs no admin rights; it runs while you are logged on. Windows has no cheap read of
  another program's working folder or open files, so a folder counts as in use when Windows refuses to
  rename it. These do not exist on Windows: Chrome's temporary copies, the per-user temp folder of the
  temp-entries rule, the uv cache prune (the lock check is not available), shared `node_modules` for new
  worktrees (Claude Code is not confirmed to link them with a junction) and the Mac menu bar app. The Claude
  desktop app's records are read from `%APPDATA%\Claude`; with no app there, the worktree rules keep every
  copy ("app not installed").

1. Install the `@oficiallyakshay/trash-panda` package globally with npm. The command it adds is
   `trash-panda`.
2. Run its setup command, which adds one background job (launchd on macOS, a systemd user timer on
   Linux, a scheduled task on Windows) and one session-start hook and starts in preview.
3. See what a cleanup would remove: run trash-panda with no command. This deletes nothing, whatever
   the settings say.
4. When the report looks right, turn preview off in the settings file. The triggers then clean on
   their own, and you can also start a cleanup by hand.

[docs/reference.md](docs/reference.md) lists the exact commands and settings.

## Claude Code's own cleanup, and what this adds

Claude Code cleans up some of its own files. Once they are older than its `cleanupPeriodDays`
setting, it deletes transcripts, tool results, plans, shell snapshots and similar files under
`~/.claude/`, and the worktrees it made for subagents and background sessions when they hold no
work. When a `--worktree` session ends with nothing in its worktree, it removes the worktree or
asks first.

Its sweep leaves a worktree that holds commits, even after a merged pull request carries them,
and it does not clear the `node_modules` and `.build` inside a kept worktree, git's records of
deleted worktrees, test folders, package caches, Chrome's copies, `uv` downloads or old
Playwright builds. trash-panda clears those, by proof, on low disk, a schedule and session start.
In my view, an agent that makes these files should clear them by default.
