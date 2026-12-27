---
package: @oficiallyakshay/trash-panda
bump: patch
---
On Linux and Windows every command now prints `trash-panda: not supported on <system> yet` and exits with code 78, instead of failing at the first macOS call. Nothing changes on macOS.
