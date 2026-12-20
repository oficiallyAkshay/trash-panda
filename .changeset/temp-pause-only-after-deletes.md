---
package: @oficiallyakshay/trash-panda
bump: patch
---
The temp folder pass pauses between batches only after a batch that removed something, so a run that removes nothing there no longer waits 30 seconds per batch.
