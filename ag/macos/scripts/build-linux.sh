#!/bin/bash
# ag for the Mac, cross-compiled on Linux with apple-utils' tools. Run inside `apple-linux-exec`, from a copy of the
# sources: xcodegen writes there. Nothing here can run what it makes; a Mac does that.
#   scripts/build-linux.sh OUT CACHE [app|preview|tests …]      (default: all three)
# OUT gets ag.app, "ag Preview.app" (what checks run: its own identifier, no Dock tile) and the core's tests.
# AG_BUILD_ID names the build and AG_SOURCE_DATE is its commit's date; both are shown in Settings.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd); out=$1 cache=$2; shift 2
[ $# -gt 0 ] || set -- tests preview app
: "${AG_BUILD_ID:=dev}" "${AG_SOURCE_DATE:=}"
mkdir -p "$out" "$cache"; t=$SECONDS
said() { echo "TIMING $1: $((SECONDS - t))s"; t=$SECONDS; }

app() {   # app NAME [setting…]
  local name=$1; shift
  rm -rf "$cache/dd/Build/Products/Release/$name.app" "$out/$name.app"
  xcodebuild -project "$root/Ag.xcodeproj" -scheme Ag -configuration Release -destination 'generic/platform=macOS' \
    -derivedDataPath "$cache/dd" -clonedSourcePackagesDirPath "$cache/packages" -packageCachePath "$cache/package-cache" \
    ARCHS=arm64 ONLY_ACTIVE_ARCH=NO INFOPLIST_OUTPUT_FORMAT=XML CODE_SIGNING_ALLOWED=NO \
    "AG_BUILD_ID=$AG_BUILD_ID" "AG_SOURCE_DATE=$AG_SOURCE_DATE" "$@" build > "$cache/xcodebuild.log" 2>&1 \
    || { grep -E "error:|fatal|FAILED" "$cache/xcodebuild.log" | sort -u | head -60; exit 1; }
  # Only our own sources' warnings are worth a line.
  grep -E "Sources/Ag/.*warning:" "$cache/xcodebuild.log" | sort -u | head -20 || true
  cp -R "$cache/dd/Build/Products/Release/$name.app" "$out/"
  # The Preview has no Dock tile, ever: checks run it while somebody works.
  [ "$name" = ag ] || sed -i 's|<key>CFBundleName</key>|<key>LSUIElement</key><true/>&|' "$out/$name.app/Contents/Info.plist"
  "$root/scripts/check-app.sh" "$out/$name.app"
  rcodesign sign --entitlements-xml-file "$root/Resources/Ag.entitlements" "$out/$name.app" 2>&1 | tail -1
  said "$name.app"
}

for what in "$@"; do
  case $what in
    tests)
      # Run here first, on Linux's own Foundation; then built for a Mac to run on Apple's.
      (cd "$root/Packages/AgKit" && swift test --build-system native --scratch-path "$cache/spm-linux" 2>&1 | grep -E "error|✘|Test run|with .* tests" | tail -40; exit "${PIPESTATUS[0]}")
      frameworks="$APPLE_DARWIN_SDKS_DIR/darwin.artifactbundle/Developer/Platforms/MacOSX.platform/Developer/Library/Frameworks"
      (cd "$root/Packages/AgKit" && swift build --build-system native --swift-sdks-path "$APPLE_DARWIN_SDKS_DIR" \
        --swift-sdk arm64-apple-macosx --disable-get-task-allow-entitlement --build-tests --scratch-path "$cache/spm" \
        -Xswiftc -F -Xswiftc "$frameworks" -Xlinker -F -Xlinker "$frameworks" 2>&1 | grep -E "error|Compiling|Build" | tail -20; exit "${PIPESTATUS[0]}")
      found=$(find "$cache/spm" -maxdepth 4 -name '*.xctest' -not -path '*/checkouts/*' | head -1)
      [ -n "$found" ] || { echo "no test bundle" >&2; exit 1; }
      rm -rf "$out/$(basename "$found")"; cp -R "$found" "$out/"
      rm -rf "$out/Fixtures"; cp -R "$root/Packages/AgKit/Tests/AgKitTests/Fixtures" "$out/"; said "the core and its tests" ;;
    app) xcodegen generate --quiet --spec "$root/project.yml" --project "$root"; app ag ;;
    preview)
      xcodegen generate --quiet --spec "$root/project.yml" --project "$root"
      app "ag Preview" "AG_PRODUCT_NAME=ag Preview" AG_BUNDLE_IDENTIFIER=com.harryaskham.ag.preview AG_URL_SCHEME=ag-preview ;;
    *) echo "app, preview or tests, not $what" >&2; exit 64 ;;
  esac
done
