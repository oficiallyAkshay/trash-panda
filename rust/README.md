# trash-panda-rs: the Rust shadow of the engine

A Rust copy of the trash-panda engine's judge. It runs beside the Node engine, judges the same disk with
the same rules and settings, and lists what it would remove. **It never deletes**: this program has no
delete call. It only reads the Node engine's files (`~/.trash-panda`: settings, run lock, history and
removal log) and writes only in its own folder, `~/.trash-panda-rs`.

Its question: would the engine be faster and lighter in Rust, with the same results? It takes over from
Node only after its list matches what Node removed for 2 to 3 days on both Macs, with less CPU and memory.

## How it runs

- **Beside each Node run.** `setup` installs a launchd job (`io.github.trash-panda-rs.shadow`) that watches
  the Node engine's run lock. When Node takes the lock, the shadow starts at once and judges the same disk.
  When the lock goes, the job starts and stops again with nothing done.
- **The same rules, in the same order.** Each kind's checks and keep reasons follow `src/judge.mjs`; the
  finders follow `src/claude-leftovers.mjs`, `src/rebuildables.mjs` and `src/temp-entries.mjs`. The temp
  passes take a fresh look for each batch, as Node does when it deletes.
- **Its own cache.** `~/.trash-panda-rs/cache.json`, first copied from Node's (read only) so the sessions
  Node saw end are known to it.
- **Standard library only.** No crate is downloaded.

## Commands

```sh
cargo build --release --manifest-path rust/Cargo.toml
rust/target/release/trash-panda-rs run        # one preview run now, recorded in ~/.trash-panda-rs/runs.jsonl
rust/target/release/trash-panda-rs setup      # copy the program to ~/.trash-panda-rs/bin and start the job
rust/target/release/trash-panda-rs compare    # the comparison report for the last 2 days (--since 6h, --json, --out file)
rust/target/release/trash-panda-rs remove     # stop the job; the records stay
```

## The comparison report

Each shadow run is paired with the Node run whose lock started it.

- **A difference** is a path Node removed that the shadow kept, a path the shadow listed that Node did not
  remove, or a different count of temp entries (both engines count them and list none).
- **A race** is a path Node removed before the shadow judged it: the shadow saw it gone. It is counted
  apart and is not a difference.
- **Time and memory** are each engine process's own wall time, CPU time and peak memory, as each records
  them. Both start the same git, lsof and ps children.

`cargo test --manifest-path rust/Cargo.toml` runs its tests; CI runs them on macOS.
