#!/usr/bin/env bash
set -euo pipefail

# Build the dual-mode macOS WhatsUpAI.app bundle into dist/WhatsUpAI.app.
# Read-only runtime code lives inside Contents/Resources/runtime/; all mutable
# state (auth/, whatsapp.db, crm.db, media/, shared.env, launcher.json) lives
# strictly in ~/Library/Application Support/WhatsUpAI/.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WEB_DIR="$ROOT_DIR/web"
DAEMON_DIR="$ROOT_DIR/backend/whatsapp"
DIST_DIR="$ROOT_DIR/dist"
APP_DIR="$DIST_DIR/WhatsUpAI.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
RUNTIME_DIR="$RESOURCES_DIR/runtime"

BUILD_TMP="$(mktemp -d "${TMPDIR:-/tmp}/whatsupai-app-build.XXXXXX")"
trap 'rm -rf "$BUILD_TMP"' EXIT

echo "==> 1/6 Building Next.js standalone bundle..."
(cd "$WEB_DIR" && npm run build)

STANDALONE_DIR="$WEB_DIR/.next/standalone"
if [[ ! -f "$STANDALONE_DIR/server.js" ]]; then
  echo "ERROR: Expected $STANDALONE_DIR/server.js (check output: 'standalone' in web/next.config.ts)" >&2
  exit 1
fi

echo "==> 2/6 Staging WhatsUpAI.app bundle structure..."
rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RUNTIME_DIR/web/.next" "$RUNTIME_DIR/backend/whatsapp"

# Copy Next.js standalone server + static assets (never copy .env* or .data/).
rsync -a --delete \
  --exclude='.env*' \
  --exclude='.data' \
  "$STANDALONE_DIR/" "$RUNTIME_DIR/web/"
mkdir -p "$RUNTIME_DIR/web/.next/static"
rsync -a --delete "$WEB_DIR/.next/static/" "$RUNTIME_DIR/web/.next/static/"
if [[ -d "$WEB_DIR/public" ]]; then
  rsync -a --delete "$WEB_DIR/public/" "$RUNTIME_DIR/web/public/"
fi

# Copy WhatsApp daemon (read-only code + node_modules; never copy auth/, *.db*, .env*, media/).
rsync -a --delete \
  --exclude='auth' \
  --exclude='media' \
  --exclude='*.db' \
  --exclude='*.db-*' \
  --exclude='.env*' \
  "$DAEMON_DIR/" "$RUNTIME_DIR/backend/whatsapp/"

cp "$ROOT_DIR/deploy/linux/shared.env.example" "$RUNTIME_DIR/shared.env.example"

echo "==> 3/6 Generating Info.plist and AppIcon.icns..."
RAW_VERSION="${APP_VERSION:-${GITHUB_REF_NAME:-0.2.0-dev}}"
NO_V="${RAW_VERSION#v}"
NO_META="${NO_V%%+*}"
BUNDLE_SHORT_VERSION="${NO_META%%-*}"
if [[ -z "$BUNDLE_SHORT_VERSION" ]]; then
  BUNDLE_SHORT_VERSION="0.2.0"
fi
BUNDLE_BUILD="${APP_BUILD:-${GITHUB_RUN_NUMBER:-1}}"
if ! [[ "$BUNDLE_BUILD" =~ ^[0-9]+(\.[0-9]+)*$ ]]; then
  echo "ERROR: CFBundleVersion must be dotted integers, got '$BUNDLE_BUILD'" >&2
  exit 1
fi
# Escape the tag and build for XML while retaining the exact value in the plist.
PLIST_VERSION="${RAW_VERSION//&/&amp;}"
PLIST_VERSION="${PLIST_VERSION//</&lt;}"
PLIST_VERSION="${PLIST_VERSION//>/&gt;}"
PLIST_BUILD="${BUNDLE_BUILD//&/&amp;}"
PLIST_BUILD="${PLIST_BUILD//</&lt;}"
PLIST_BUILD="${PLIST_BUILD//>/&gt;}"

if ! [[ "$BUNDLE_SHORT_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "ERROR: CFBundleShortVersionString must be numeric X.Y.Z, got '$BUNDLE_SHORT_VERSION'" >&2
  exit 1
fi

cat > "$CONTENTS_DIR/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>WhatsUpAI</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.whatsupai.launcher</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>WhatsUpAI</string>
  <key>CFBundleDisplayName</key>
  <string>WhatsUpAI</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${BUNDLE_SHORT_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${PLIST_BUILD}</string>
  <key>WhatsUpAIReleaseTag</key>
  <string>${PLIST_VERSION}</string>
  <key>WhatsUpAIGitHubRepo</key>
  <string>hustlersg/whatsupai</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST
plutil -lint "$CONTENTS_DIR/Info.plist" >/dev/null

# Render crisp icon PNGs via CoreGraphics and pack AppIcon.icns directly
# (avoids sips/iconutil writing to Darwin user temp dirs outside sandbox).
ICON_SWIFT="$BUILD_TMP/make_icon.swift"
cat > "$ICON_SWIFT" <<'SWIFT'
import Cocoa

func renderPNG(px: Int) -> Data {
  let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
  )!
  rep.size = NSSize(width: px, height: px)
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  let s = CGFloat(px)
  let pad = s * 0.047
  let rect = NSRect(x: pad, y: pad, width: s - pad * 2, height: s - pad * 2)
  let path = NSBezierPath(roundedRect: rect, xRadius: s * 0.205, yRadius: s * 0.205)
  let grad = NSGradient(
    starting: NSColor(calibratedRed: 0.02, green: 0.59, blue: 0.41, alpha: 1.0),
    ending: NSColor(calibratedRed: 0.18, green: 0.83, blue: 0.75, alpha: 1.0)
  )!
  grad.draw(in: path, angle: 45)
  let attrs: [NSAttributedString.Key: Any] = [
    .font: NSFont.systemFont(ofSize: s * 0.55, weight: .bold),
    .foregroundColor: NSColor.white,
  ]
  let str = NSAttributedString(string: "W", attributes: attrs)
  let strSize = str.size()
  str.draw(at: NSPoint(x: (s - strSize.width) / 2, y: (s - strSize.height) / 2 - s * 0.01))
  NSGraphicsContext.restoreGraphicsState()
  return rep.representation(using: .png, properties: [:])!
}

func appendBE32(_ data: inout Data, _ value: UInt32) {
  var be = value.bigEndian
  withUnsafeBytes(of: &be) { data.append(contentsOf: $0) }
}

let chunks: [(String, Int)] = [
  ("icp4", 16),
  ("icp5", 32),
  ("ic11", 32),
  ("icp6", 64),
  ("ic12", 64),
  ("ic07", 128),
  ("ic13", 256),
  ("ic08", 256),
  ("ic14", 512),
  ("ic09", 512),
  ("ic10", 1024),
]

var body = Data()
for (tag, px) in chunks {
  let png = renderPNG(px: px)
  body.append(tag.data(using: .ascii)!)
  appendBE32(&body, UInt32(8 + png.count))
  body.append(png)
}

var icns = Data("icns".data(using: .ascii)!)
appendBE32(&icns, UInt32(8 + body.count))
icns.append(body)
try icns.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
SWIFT

swiftc -module-cache-path "$BUILD_TMP/swift-cache" -framework Cocoa "$ICON_SWIFT" -o "$BUILD_TMP/make_icon"
"$BUILD_TMP/make_icon" "$RESOURCES_DIR/AppIcon.icns"

echo "==> 4/6 Compiling native Swift launcher (universal arm64 + x86_64)..."
# Swift requires top-level entry-point code to be named main.swift in multi-file builds.
cp "$ROOT_DIR/macos/WhatsUpAILauncher.swift" "$BUILD_TMP/main.swift"
if [[ -x /usr/bin/lipo ]]; then
  swiftc \
    -O \
    -module-cache-path "$BUILD_TMP/swift-cache" \
    -target arm64-apple-macos13.0 \
    -framework Cocoa -framework CryptoKit \
    "$ROOT_DIR/macos/WhatsUpAIUpdater.swift" "$BUILD_TMP/main.swift" \
    -o "$BUILD_TMP/WhatsUpAI-arm64"
  swiftc \
    -O \
    -module-cache-path "$BUILD_TMP/swift-cache" \
    -target x86_64-apple-macos13.0 \
    -framework Cocoa -framework CryptoKit \
    "$ROOT_DIR/macos/WhatsUpAIUpdater.swift" "$BUILD_TMP/main.swift" \
    -o "$BUILD_TMP/WhatsUpAI-x86_64"
  /usr/bin/lipo -create \
    "$BUILD_TMP/WhatsUpAI-arm64" \
    "$BUILD_TMP/WhatsUpAI-x86_64" \
    -output "$MACOS_DIR/WhatsUpAI"
else
  swiftc \
    -O \
    -module-cache-path "$BUILD_TMP/swift-cache" \
    -framework Cocoa -framework CryptoKit \
    "$ROOT_DIR/macos/WhatsUpAIUpdater.swift" "$BUILD_TMP/main.swift" \
    -o "$MACOS_DIR/WhatsUpAI"
fi

echo "==> 5/6 Ad-hoc signing WhatsUpAI.app..."
xattr -cr "$APP_DIR"
codesign --force --sign - --deep "$APP_DIR"
codesign --verify --deep --strict "$APP_DIR"

echo "Built: $APP_DIR"

if [[ "${SKIP_DMG:-0}" != "1" ]]; then
  echo "==> 6/6 Packaging WhatsUpAI-macOS.dmg..."
  DMG_PATH="$DIST_DIR/${DMG_NAME:-WhatsUpAI-macOS.dmg}"
  DMG_STAGE="$BUILD_TMP/dmg"
  mkdir -p "$DMG_STAGE"
  cp -a "$APP_DIR" "$DMG_STAGE/WhatsUpAI.app"
  # Strip cloud-sync/Finder xattrs (e.g. OneDrive com.apple.FinderInfo) and verify the staged copy.
  xattr -cr "$DMG_STAGE/WhatsUpAI.app"
  codesign --force --sign - --deep "$DMG_STAGE/WhatsUpAI.app"
  codesign --verify --deep --strict "$DMG_STAGE/WhatsUpAI.app"
  ln -s /Applications "$DMG_STAGE/Applications"
  rm -f "$DMG_PATH"
  for attempt in 1 2 3; do
    if hdiutil create \
      -volname "WhatsUpAI" \
      -srcfolder "$DMG_STAGE" \
      -ov \
      -format UDZO \
      "$DMG_PATH"; then
      break
    fi
    if [[ "$attempt" -eq 3 ]]; then
      echo "ERROR: hdiutil create failed after 3 attempts" >&2
      exit 1
    fi
    echo "hdiutil create attempt $attempt failed; retrying in 3s..." >&2
    rm -f "$DMG_PATH"
    sleep 3
  done
  hdiutil verify "$DMG_PATH"
  echo "Built DMG: $DMG_PATH ($(du -h "$DMG_PATH" | awk '{print $1}'))"
fi
