#!/bin/bash
# What a finished bundle must hold, whatever built it: a part left out of it ends no build by itself. Plain grep, which
# reads a binary Info.plist as well as an XML one: this runs in the Nix build too.
#   scripts/check-app.sh APP
set -euo pipefail
app=$1; plist="$app/Contents/Info.plist"; actions="$app/Contents/Resources/Metadata.appintents/extract.actionsdata"
fail() { echo "check-app.sh: $app: $1" >&2; exit 1; }
[ -s "$actions" ] || fail "no actions for Shortcuts and Siri"
for a in WaitingIntent MessageIntent MuteIntent OpenIntent; do grep -aq "$a" "$actions" || fail "the action $a is missing"; done
[ -s "$app/Contents/Resources/Assets.car" ] || fail "no asset catalogue"
for k in com.harryaskham.ag CFBundleIconName messageAgent CFBundleURLSchemes AgBuildID NSAllowsArbitraryLoads; do grep -aq "$k" "$plist" || fail "its Info.plist lacks $k"; done
if grep -aqF '$(' "$plist"; then fail "a setting of its Info.plist was not filled in"; fi
