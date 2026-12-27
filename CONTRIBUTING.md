# Contributing to trash-panda

trash-panda removes the files coding-agent sessions leave on a developer's disk. It deletes things, so changes are small, tested and reviewed with care.

## What the tool does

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
- Add a change note for any change users can see: one Markdown file in `docs/changes/`, with `package:` and `bump:` lines in its header, like the ones there.
- Do not edit the `version` field; the release step does that.
- Releases are published only by the release workflow, never by hand.

## Reporting problems

Use the issue forms. For a security problem, tell the maintainer in private and do not open a public issue.
