#!/bin/bash
# What the app does, tried on a Mac with nothing on its screen: "ag Preview.app" against a dash with made-up data on
# this Mac's own 127.0.0.1 (scripts/ag-dash-demo.mjs; it answers its questions and changes its sessions).
#   scripts/try.sh "path/to/ag Preview.app" DASH_URL
set -euo pipefail
app=$1; id=com.harryaskham.ag.preview
[ "$(/usr/bin/plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" = $id ] || { echo "try.sh: $app is not the Preview" >&2; exit 2; }
clear() {
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$app" >/dev/null 2>&1 || true
  /usr/bin/defaults delete $id >/dev/null 2>&1 || true; /usr/bin/defaults delete com.harryaskham.ag.capture >/dev/null 2>&1 || true
  rm -rf "$HOME/Library/Caches/$id" "$HOME/Library/HTTPStorages/$id" "$HOME/Library/Preferences/$id.plist" "$HOME/Library/Preferences/com.harryaskham.ag.capture.plist"
}
trap clear EXIT; clear
/usr/bin/perl -e 'alarm 180; exec @ARGV; exit 127' -- "$app/Contents/MacOS/ag Preview" --try --dash "$2"
