# Contributing to trash-panda

trash-panda removes the files coding-agent sessions leave on a developer's disk. It deletes things, so changes are small, tested and reviewed with care.

## What the tool does

The `trash-panda` command has these modes:

- Run with no command: report what it would remove; nothing is removed.
- `run` (old spelling `--apply`): start one cleanup. Preview is on by default: until `~/.trash-panda/settings.json` holds `"preview": false`, every start only reports. A settings file that cannot be read keeps preview on.
- `--limit <n>`, with `run` or alone: remove at most `n` test folders in one run.
- `tick`: check low disk and the schedule; the launchd job runs it.
- `session-start`: print the previous run's summary and start a cleanup in the background. It always exits 0.
- `setup` and `remove`: add or remove the launchd job and the session-start hook.
- `watch`: a live screen of disk space, the current cleanup and the history; it only reads. `watch --demo <state>` shows made-up data (`idle`, `running`, `critical`, `in-charge`, `preview`, `empty`). With no terminal it prints one plain frame.

[docs/reference.md](docs/reference.md) lists every command, option, exit code, setting and file.

## Set up

Requires Node 22 or later.

```sh
git clone https://github.com/oficiallyAkshay/trash-panda.git
cd trash-panda
npm install --ignore-scripts
```

## Run the tests

```sh
npm test
```

## Try it safely

```sh
node scripts/claude-leftovers-cleanup.mjs
```

## Changes

- Keep a change small and say what it fixes.
- A change to what gets deleted needs a test that shows what is kept and what is removed.
- Add a changeset for any change users can see:

```sh
npm exec --yes --package=@changesets/cli@3.1.0 -- changeset
```

- Do not edit the `version` field; the release step does that.
- Releases are published only by the release workflow, never by hand.

## Reporting problems

Use the issue forms. For a security problem, tell the maintainer in private and do not open a public issue.
