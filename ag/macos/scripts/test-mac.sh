#!/bin/bash
# The core's tests on a Mac's own Foundation, from what build-linux.sh made: nothing is compiled here.
#   scripts/test-mac.sh OUT_DIR
set -euo pipefail
dir=$(cd "$1" && pwd); developer=${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}
platform=$developer/Platforms/MacOSX.platform/Developer
env -i HOME="$HOME" PATH=/usr/bin:/bin DEVELOPER_DIR="$developer" AG_FIXTURES="$dir/Fixtures" \
  DYLD_FRAMEWORK_PATH="$platform/Library/Frameworks" DYLD_LIBRARY_PATH="$platform/usr/lib" \
  "$developer/Toolchains/XcodeDefault.xctoolchain/usr/libexec/swift/pm/swiftpm-testing-helper" \
  --test-bundle-path "$dir/AgKitPackageTests.xctest/Contents/MacOS/AgKitPackageTests" --testing-library swift-testing
