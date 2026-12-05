---
package: @oficiallyakshay/trash-panda
bump: minor
---
Removes old entries of the macOS user temp folder whose names start with a prefix in the tempPrefixes setting, in small batches that stop when the file-event service uses too much memory.
