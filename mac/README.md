# trash-panda for Mac

A small menu bar app that shows what trash-panda does. It is optional.

The app reads the files in `~/.trash-panda/` and runs the `trash-panda` command. It deletes nothing itself and uses no network.

## What it shows

- The menu bar icon. A raccoon alone is normal. "11%" beside it means free space is under the low mark. A solid black capsule with "8%" means under the critical mark. "+4.1 GB" on a highlight means a cleanup is running. "Update" means a new version is ready. "Stopped" means the engine has not looked for three ticks; the panel says when it last did and how to fix it.
- No menu bar icon while the Virama app (`io.github.virama.app`) runs, because Virama has its own icon and Disk tab. The panel and settings go with the icon; the cards, island and pill still show. The icon is back a few seconds after Virama quits.
- The panel: free space, a small graph of today, the next run and the recent runs, and Clean now.
- The settings, always beside the panel: what starts a run, the low and critical marks, open at login, update automatically, and share anonymous metrics.
- After a run you start by hand: a card with the raccoon, the space freed and what was cleared.
- After any other run that freed space: a black island that grows out of the notch, or a pill under the icon on a Mac with no notch. A run that clears nothing shows nothing.

Every switch runs `trash-panda config ...` (or `app on|off`) and then reads the value back. The app never reads or writes `settings.json`: the settings it shows are the ones the engine writes in `live.json`. When trash-panda is not set up (`command` in `live.json` is null), the app says so and runs nothing.

## Turn it off

Quit it from the menu bar, or run `trash-panda app off`. The engine keeps running either way.

## Layout

| Folder | What it holds |
|---|---|
| `Sources/TrashPandaCore` | All the logic, Foundation only: reading the files, sizes, run rows, the graph, the recap, the icon state, island or pill, the engine commands, the settings view model |
| `Sources/TrashPandaViews` | The SwiftUI views. They take the pictures as input |
| `Sources/TrashPanda` | The app: menu bar item, file watching, the window for the card, island and pill |
| `Sources/tp-pictures` | Makes the five pictures below |
| `Tests/TrashPandaCoreTests` | Tests for the core |
| `Tests/Fixtures` | Made-up `live.json`, `history.jsonl` and `update.json` for one day |
| `bundle.sh` | Makes `Trash Panda.app` |

The package needs macOS 14 and the Swift tools. It adds no package dependency. On macOS 26 and later the surfaces use Liquid Glass; on 14 and 15 they use the standard material. Reduce Motion swaps every animation for a fade.

## Build

```sh
swift build --package-path mac
```

The build needs Xcode: the Command Line Tools have no SwiftUI macro plugin, so `@State` does not compile with them. Each release's disk image is built on a macOS runner by `.github/workflows/app-release.yml`, and the site's Download buttons fetch `TrashPanda.dmg` from the newest GitHub Release.

## Test

The tests use Swift Testing. With only the command line tools installed (no Xcode), point the compiler and linker at the tools' frameworks:

```sh
F=/Library/Developer/CommandLineTools/Library/Developer
swift test --package-path mac --enable-swift-testing \
  -Xswiftc -F -Xswiftc $F/Frameworks -Xlinker -F -Xlinker $F/Frameworks \
  -Xlinker -rpath -Xlinker $F/Frameworks -Xlinker -rpath -Xlinker $F/usr/lib
```

With Xcode installed, `swift test --package-path mac` is enough, and the `macos` job of `ci` runs it when `mac/` changed.

Every label is in sentence case. `Format.label` is the one rule for it, and the tests fail on a label it would change.

## Pictures

```sh
swift run --package-path mac tp-pictures site/art mac/Tests/Fixtures mac/.build/pictures
```

This writes `recap.png`, `island.png`, `pill.png`, `panel.png` and `virama.png` (the menu bar with and without Virama running; "[Virama]" stands in for its icon) from the fixtures, and prints which surface each one used. Glass and materials draw blank when rendered offscreen, so the pictures use a plain fill. Add `system` as a fourth argument to try the real surfaces.

## Bundle

```sh
bash mac/bundle.sh
```

This builds the release binary and makes `mac/.build/bundle/Trash Panda.app` with the raccoon frames from `site/art` inside, signed ad hoc. Move it to `/Applications`, then run `trash-panda app on` to open it at login. Run the app with `--art <folder>` to read the frames from a folder instead of the bundle.
