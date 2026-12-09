---
package: @oficiallyakshay/trash-panda
bump: minor
---
Low disk now starts a cleanup on every tick under the low mark, and every session start starts one, whatever the last run freed. `lowDiskWaitPct` is gone from `live.json`.
