---
package: @oficiallyakshay/trash-panda
bump: patch
---
A run started by a session's start or end no longer fails its uv cache step, or alerts, when that session's folder is removed while the run works: the run and uv work from the home folder.
A uv cache lock held by a running process, no uv installed, or no Playwright installed is an expected skip, not a failed check, so it no longer makes a run alert.
An item removed between its listing and its check (a test that cleans up its own temp folder) no longer counts as a failed check.
