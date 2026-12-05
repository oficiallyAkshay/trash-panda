#!/usr/bin/env bash
# Builds the release binary and wraps it as "Trash Panda.app" (the name `trash-panda app on` looks for).
# Usage: bash mac/bundle.sh [output folder]      default output: mac/.build/bundle
# The raccoon frames are copied from site/art into Contents/Resources/art. The app is signed ad hoc only.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(dirname "$here")"
out="${1:-$here/.build/bundle}"
app="$out/Trash Panda.app"
version="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$repo/package.json" | head -n 1)"
version="${version:-0.0.0}"

swift build --package-path "$here" -c release
bin="$(swift build --package-path "$here" -c release --show-bin-path)"

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/art"
cp "$bin/TrashPanda" "$app/Contents/MacOS/TrashPanda"
for name in hide peek munch happy look worry item-0 item-1 item-2 item-3 item-4 item-5; do
  cp "$repo/site/art/$name.webp" "$app/Contents/Resources/art/$name.webp"
done

cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key>
	<string>io.github.trash-panda.app</string>
	<key>CFBundleName</key>
	<string>Trash Panda</string>
	<key>CFBundleDisplayName</key>
	<string>Trash Panda</string>
	<key>CFBundleExecutable</key>
	<string>TrashPanda</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>$version</string>
	<key>CFBundleVersion</key>
	<string>$version</string>
	<key>LSMinimumSystemVersion</key>
	<string>14.0</string>
	<key>LSUIElement</key>
	<true/>
	<key>NSHighResolutionCapable</key>
	<true/>
</dict>
</plist>
PLIST

codesign --force --sign - "$app"
echo "Made $app"
