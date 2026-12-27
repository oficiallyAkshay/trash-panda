---
package: @oficiallyakshay/trash-panda
bump: minor
---
Worktrees and scratch folders are now judged by whether their session is over: the desktop app's records, headless sessions and your own `ownerCommands` answer, and a folder no session owns needs 30 idle days. `gh` is no longer used, a clean linked worktree needs no network, scratch folders wait 30 idle days, the schedule runs every 15 minutes, and a new `cache.json` makes the next run faster.
