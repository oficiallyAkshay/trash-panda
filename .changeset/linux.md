---
package: @oficiallyakshay/trash-panda
bump: minor
---
trash-panda now runs on Linux, verified in CI: it reads `/proc` for folders and files in use, sizes folders with hard links counted once, and runs as a systemd user timer; setup says whether lingering is on. Nothing changes on macOS.
