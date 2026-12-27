---
bump: minor
---
Under the low mark, removes developer caches that download or build again (npm, Go build, SwiftPM, Xcode DerivedData) when nothing uses them. Limit a run to them with `--only devcaches`; turn the rule off with `trash-panda config devCaches off`.
