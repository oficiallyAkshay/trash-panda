---
package: @oficiallyakshay/trash-panda
bump: minor
---
One lock holds the cleanup's process id and start time; only the end of that process frees it, and a start while it is held is refused.
