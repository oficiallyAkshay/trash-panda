---
package: @oficiallyakshay/trash-panda
bump: minor
---
trash-panda now runs on Windows, verified in CI: a folder counts as in use when Windows refuses to rename it, deletes clear git's read-only bits and keep a folder Windows still holds, the job is a per-user scheduled task with no window, and `update` runs npm through Node with no shell. Nothing changes on macOS or Linux.
