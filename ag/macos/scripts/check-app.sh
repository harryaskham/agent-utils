#!/bin/bash
# What a finished bundle must hold, whatever built it: a part left out of it ends no build by itself.
#   scripts/check-app.sh APP
set -euo pipefail
app=$1; plist="$app/Contents/Info.plist"
fail() { echo "check-app.sh: $app: $1" >&2; exit 1; }
[ -s "$app/Contents/Resources/Metadata.appintents/extract.actionsdata" ] || fail "no actions for Shortcuts and Siri"
for a in WaitingIntent MessageIntent MuteIntent OpenIntent; do
  grep -q "$a" "$app/Contents/Resources/Metadata.appintents/extract.actionsdata" || fail "the action $a is missing"
done
[ -s "$app/Contents/Resources/Assets.car" ] || fail "no asset catalogue"
python3 - "$plist" <<'P' || fail "its Info.plist is incomplete"
import plistlib, sys
p = plistlib.load(open(sys.argv[1], "rb"))
for k in ("CFBundleIdentifier", "CFBundleShortVersionString", "CFBundleExecutable", "NSServices", "CFBundleURLTypes", "CFBundleIconName", "AgBuildID"):
    if not p.get(k): sys.exit(f"{k} is empty")
if any("$(" in str(v) for v in p.values()): sys.exit("a setting was not filled in")
P
