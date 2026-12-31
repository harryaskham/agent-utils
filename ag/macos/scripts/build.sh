#!/bin/bash
# ag.app with /usr/bin/xcodebuild, for the Nix package (ag/nix/mac-app.nix). Prints the bundle's path. By hand and in
# CI it is build-linux.sh instead.
#   AG_BUILD_ID=… scripts/build.sh DERIVED_DATA
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd); dd=$1
developer=${APPLE_DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}
xcodegen generate --quiet --spec "$root/project.yml" --project "$root" >&2
# A clean environment: a Nix shell's own compiler and SDK settings otherwise reach Xcode's. CFFIXED_USER_HOME, since
# Foundation takes the account's home, which a Nix build user does not have. SwiftPM's sandbox can't nest in Nix's.
env -i HOME="$HOME" CFFIXED_USER_HOME="$HOME" USER="${USER:-$(id -un)}" TMPDIR="${TMPDIR:-/tmp}" DEVELOPER_DIR="$developer" \
  PATH="$developer/Toolchains/XcodeDefault.xctoolchain/usr/bin:$developer/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  /usr/bin/xcodebuild -project "$root/Ag.xcodeproj" -scheme Ag -configuration Release -destination 'generic/platform=macOS' \
    -derivedDataPath "$dd" -jobs 4 -clonedSourcePackagesDirPath "$dd/SourcePackages" -packageCachePath "$dd/PackageCache" \
    -disableAutomaticPackageResolution -IDEPackageSupportDisableManifestSandbox=YES -IDEPackageSupportDisablePluginExecutionSandbox=YES \
    'OTHER_SWIFT_FLAGS=$(inherited) -disable-sandbox' ARCHS=arm64 ONLY_ACTIVE_ARCH=NO \
    "AG_BUILD_ID=${AG_BUILD_ID:-dev}" AG_SOURCE_DATE= CODE_SIGNING_ALLOWED=NO -quiet build >&2
app="$dd/Build/Products/Release/ag.app"
/usr/bin/codesign --force --deep --sign - --entitlements "$root/Resources/Ag.entitlements" "$app" >&2
# Xcode registers what it builds, and macOS would open that copy for a link: never leave it so.
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$app" >/dev/null 2>&1 || true
printf '%s\n' "$app"
