---
bump: patch
---
A run no longer pauses between temp batches that removed nothing, and pauses in proportion to what a batch removed; a full run on a busy machine takes seconds again, not minutes. Each run records the time of its phases in `history.jsonl` (`phases`), and each tick that starts no run writes why to `tick.log`.
