---
package: @oficiallyakshay/trash-panda
bump: patch
---
Also sweeps your own old entries of `/tmp` (`/private/tmp` on macOS) with the temp-entries rules; entries of other users and Claude's scratch root stay. A folder that holds a file of another user or a locked file now stays with that reason instead of failing on every run.
