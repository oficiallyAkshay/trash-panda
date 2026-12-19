---
bump: minor
---
Also removes linked worktrees outside `.claude/worktrees` in the repositories it visits, once nothing inside changed for 30 days and they are clean, unused, unlocked and fully on a live remote. `git worktree remove` only, never forced; the branch stays. Turn it off with `trash-panda config worktreesAnywhere off`.
