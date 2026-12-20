# Anonymous metrics

trash-panda can send two anonymous events: one after each run and one a day. They are off until you
turn them on, and while they are off nothing is sent. The engine sends them (the command and its
background job), so a machine without the Mac app sends them too. The code is `src/metrics.mjs`; a
test compares it with the field lists on this page.

## Turn it on or off

- `trash-panda setup` asks once, in a terminal. The default is no. With no terminal it does not ask,
  and metrics stay off.
- `trash-panda config metrics on` turns them on. The Mac app's "Share anonymous metrics" switch
  changes the same setting.
- `trash-panda config metrics off` turns them off. Nothing more is sent, and the install id is deleted.
- `trash-panda config metrics` says whether they are on, and shows the install id.

The choice is `metrics` in `~/.trash-panda/settings.json`. A missing file, a file that cannot be read
or a bad value means off.

## What is sent

Each event is one JSON `POST` over HTTPS to PostHog Cloud (US), `https://us.i.posthog.com/i/v0/e/`:
`{api_key, batch}`, with one entry `{event, distinct_id, timestamp, properties}`. A process of its own
sends it after the run has finished, with a timeout of 3 seconds, so a run never waits for it. That
process reads the setting again before it sends. A send that fails is dropped and never tried again.

### Properties on every event

| Property | Value |
|---|---|
| `product` | `trash-panda` |
| `schema_version` | `1` |
| `$process_person_profile` | `false`: PostHog builds no person profile |
| `$geoip_disable` | `true`: PostHog looks up no location |

### `run_finished`

After each run. In preview the items and sizes are what would go.

| Property | Value |
|---|---|
| `trigger` | `lowDisk`, `schedule`, `sessionStart`, `hand`, or `tool` for any other tool (never its name) |
| `preview` | `true` in preview, `false` in a live run |
| `bytes_back` | the bytes removed, by listed size; 0 in preview |
| `items` | how many items went, or would go |
| `bytes_chrome` | bytes of Chrome copies |
| `bytes_worktrees` | bytes of worktrees |
| `bytes_scratch` | bytes of scratch folders |
| `bytes_rebuildables` | bytes of rebuildable folders |
| `bytes_tests` | bytes of test folders |
| `bytes_caches` | bytes of package caches |
| `bytes_uv` | bytes of the uv cache |
| `bytes_playwright` | bytes of Playwright browser builds |
| `bytes_devcaches` | bytes of developer caches |
| `bytes_temp` | bytes of old temp entries |
| `bytes_vm` | bytes of Claude VM images |
| `free_pct_before` | free space before the run, in percent |
| `free_pct_after` | free space after the run, in percent |
| `duration_sec` | how long the run took, in whole seconds |
| `version` | the trash-panda version |
| `os` | `darwin`, `linux` or `win32` |
| `cores` | the machine's CPU cores |
| `memory_bytes` | the machine's memory size |
| `wall_ms` | the run's own wall time, in ms |
| `cpu_user_ms` | the run's own user CPU time, in ms |
| `cpu_system_ms` | the run's own system CPU time, in ms |
| `peak_rss_bytes` | the run process's peak memory |
| `fs_reads` | file system reads of the run process |
| `fs_writes` | file system writes of the run process |
| `children` | child processes the run started (git, lsof, ps, du, ...) |
| `child_wall_ms` | the time those child processes ran, added up, in ms (Node cannot read a child's CPU) |
| `items_seen` | items the run looked at: kept and removed |
| `items_per_sec` | items looked at per second of wall time |
| `warnings` | how many warnings the run gave |
| `ms_look` | ms spent finding and judging the first look: processes, open files and owner records |
| `ms_chrome` | ms spent finding and judging Chrome copies |
| `ms_repos` | ms spent finding and judging Claude's repo copies |
| `ms_codeFolder` | ms spent finding and judging worktrees in the code folders |
| `ms_scratch` | ms spent finding and judging scratch folders |
| `ms_rebuild` | ms spent finding and judging rebuildable folders |
| `ms_tests` | ms spent finding and judging test folders |
| `ms_caches` | ms spent finding and judging package caches |
| `ms_uv` | ms spent finding and judging the uv cache |
| `ms_playwright` | ms spent finding and judging Playwright builds |
| `ms_records` | ms spent finding and judging stale worktree records |
| `ms_devCaches` | ms spent finding and judging developer caches |
| `ms_temp` | ms spent finding and judging old temp entries |
| `ms_vm` | ms spent finding and judging Claude VM images |
| `ms_recheck` | ms spent finding and judging the check of last removals against running sessions |

### `daily_report`

At most once a day.

| Property | Value |
|---|---|
| `version` | the trash-panda version |
| `macos` | the macOS version |
| `low_disk_on` | whether the low-disk trigger is on |
| `schedule_on` | whether the schedule is on |
| `session_start_on` | whether the session-start trigger is on |
| `low_mark_pct` | the low mark |
| `critical_mark_pct` | the critical mark |
| `app_installed` | whether the Mac app is in an Applications folder |
| `os` | `darwin`, `linux` or `win32` |
| `cores` | the machine's CPU cores |
| `memory_bytes` | the machine's memory size |
| `overhead_count` | yesterday's starts of the always-on part: scheduled ticks, session hooks and the session-end waiter |
| `overhead_wall_ms` | their wall time, added up, in ms |
| `overhead_cpu_ms` | their CPU time (user and system), added up, in ms |
| `overhead_peak_rss_bytes` | the highest peak memory of one of them |

A value that is not known, or is not of the kind listed, is left out.

### Never sent

A path, a repository name, a branch, a session name, a file name, the name of a tool that starts a
run, an error message, an account or an email address. Every value is a number, a yes or no, a version
number or a word from the fixed list above; the code drops anything else.

## The cost dashboard

The maintainer's PostHog project holds one dashboard, "What does it cost us", built from these
fields only. Each insight is a SQL insight over `run_finished` (or `daily_report`) for the last 30 days:

| Insight | Query |
|---|---|
| Time, CPU and peak memory per run | `select properties.version, properties.os, quantile(0.5)(toFloat(properties.wall_ms)), quantile(0.95)(toFloat(properties.wall_ms)), quantile(0.5)(toFloat(properties.cpu_user_ms) + toFloat(properties.cpu_system_ms)), quantile(0.95)(toFloat(properties.cpu_user_ms) + toFloat(properties.cpu_system_ms)), quantile(0.5)(toFloat(properties.peak_rss_bytes)), quantile(0.95)(toFloat(properties.peak_rss_bytes)), count() from events where event = 'run_finished' and timestamp > now() - interval 30 day group by 1, 2 order by 1 desc, 2` |
| The slowest finders | the 95th percentile of each `ms_<finder>` field, by version, highest first |
| The always-on part per day | the median and 95th percentile of `overhead_cpu_ms`, `overhead_wall_ms` and `overhead_count` of `daily_report`, by version and OS |

These fields are the baseline a rewrite of the engine must beat on the same machine class (`cores`, `memory_bytes`).

## On this machine

The same cost, and more, is in each run's `history.jsonl` line (`cost`, `finders`, `judged`, `owners`,
`cacheHits`, `checksFailed`, `checkErrors`, `warnings`), the removal log `removals.jsonl` and `overhead.json`; see
`docs/reference.md`. These keep paths and never leave the machine.

## The id

`distinct_id` is a random UUID made on your Mac at the first send and kept in
`~/.trash-panda/metrics-id`. It stays the same on that install, so one install's events can be
followed over time. It names nobody by itself. Turning metrics off deletes it; turning them on again
makes a new one that nothing links to the old one. The request reaches PostHog over the network, so
its servers see the connection's IP address while they handle it. `$geoip_disable` stops any location
lookup.

## Where it goes

A PostHog Cloud (US) project the maintainer runs. The project key in `src/metrics.mjs` is PostHog's
public, write-only key: anyone can read it, and it can only add events. There is no PostHog SDK, no
automatic capture and no session recording.

## Deletion requests

To ask for your events to be deleted, open an issue in this repository with your install id. Read it
with `trash-panda config metrics` before you turn metrics off, because off deletes it from your Mac.
The maintainer deletes the events with that id and replies within 30 days.
