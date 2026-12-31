#!/bin/bash
# Every view as a picture, light and dark, on a Mac and with nothing on its screen: from "ag Preview.app" and a dash
# with made-up data (scripts/ag-dash-demo.mjs).
#   scripts/capture.sh "path/to/ag Preview.app" OUT_DIR DASH_URL [view,view…]
set -euo pipefail
app=${1:?}; out=${2:?}; dash=${3:?}; export AG_CAPTURE_ONLY=${4:-}
id=com.harryaskham.ag.preview
[ "$(/usr/bin/plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" = $id ] || { echo "capture.sh: $app is not the Preview; checks never run the app itself" >&2; exit 2; }
/usr/bin/codesign --verify --deep --strict "$app"
clear() {
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$app" >/dev/null 2>&1 || true
  /usr/bin/defaults delete $id >/dev/null 2>&1 || true; /usr/bin/defaults delete com.harryaskham.ag.capture >/dev/null 2>&1 || true
  rm -rf "$HOME/Library/Caches/$id" "$HOME/Library/HTTPStorages/$id" "$HOME/Library/Preferences/$id.plist" "$HOME/Library/Preferences/com.harryaskham.ag.capture.plist"
}
trap clear EXIT
clear
/usr/bin/perl -e 'alarm 420; exec @ARGV; exit 127' -- "$app/Contents/MacOS/ag Preview" --capture "$out" --dash "$dash"
