---
package: @oficiallyakshay/trash-panda
bump: minor
---
Removes the Claude desktop app's VM image (`vm_bundles/claudevm.bundle`) when no process is inside, has a file open inside or names it. The app downloads it again when it needs it. Limit a run to it with `--only vm`.
