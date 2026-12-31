#!/bin/sh
set -eu
cd "$(dirname "$0")"
[ -x fabmill-studio ] || { echo "Run ./build.sh build first" >&2; exit 1; }
app="fabmill Studio.app"
mkdir -p "$app/Contents/MacOS"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.fabplane.fabmill.native-studio</string><key>CFBundleName</key><string>fabmill Studio</string><key>CFBundleDisplayName</key><string>fabmill Studio</string><key>CFBundleExecutable</key><string>fabmill-studio</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>NSHighResolutionCapable</key><true/></dict></plist>
PLIST
cp fabmill-studio "$app/Contents/MacOS/fabmill-studio"
plutil -lint "$app/Contents/Info.plist"
