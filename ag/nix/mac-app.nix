# ag for the Mac (macos/), built with the machine's own Xcode: /usr/bin/xcodebuild, which on Collective's Linux
# runner is apple-utils' cross-compiler. Two steps, so that a commit that doesn't touch the app compiles nothing.
#
# `build` depends on the app's own files alone and is named by their hash. The package is that build with the
# revision's date written in, a second's work at each revision. The date and the name are shown in Settings.
{ pkgs, date ? null }:
let
  fs = pkgs.lib.fileset;
  src = fs.toSource {
    root = ../macos;
    fileset = fs.unions [
      ../macos/project.yml ../macos/Resources ../macos/Sources ../macos/scripts/build.sh ../macos/scripts/check-app.sh
      ../macos/Packages/AgKit/Package.swift ../macos/Packages/AgKit/Sources ../macos/Packages/AgKit/Tests
    ];
  };
  buildId = builtins.substring 0 7 (builtins.unsafeDiscardStringContext (baseNameOf (toString src)));
  # One place for the version: the Xcode project's.
  version = builtins.head (builtins.match ".*MARKETING_VERSION: \"([0-9.]+)\".*" (builtins.readFile ../macos/project.yml));
  app = "Applications/ag.app";
  opener = ''
    mkdir -p "$out/bin"
    printf '#!/bin/sh\nexec /usr/bin/open "%s" --args "$@"\n' "$out/${app}" > "$out/bin/ag-app"
    chmod +x "$out/bin/ag-app"
  '';
  # Sealed, and nothing in it loaded from the store: the bundle is copied out of it.
  verify = ''
    /usr/bin/codesign --verify --deep --strict "$out/${app}"
    if /usr/bin/otool -L "$out/${app}/Contents/MacOS/ag" | grep -v ':$' | grep /nix/store >&2; then echo "ag links a store path" >&2; exit 1; fi
  '';
  meta = {
    description = "ag for the Mac: questions, sessions, the switchboard, speech, mail and what agents share, in a window and the menu bar";
    platforms = [ "aarch64-darwin" ];
    mainProgram = "ag-app";
    license = pkgs.lib.licenses.mit;
  };
  build = pkgs.stdenvNoCC.mkDerivation {
    pname = "ag-app-build";
    inherit version src buildId meta;
    __noChroot = true;
    nativeBuildInputs = [ pkgs.xcodegen pkgs.python3 ];
    dontConfigure = true;
    dontFixup = true;
    buildPhase = ''
      runHook preBuild
      export HOME="$TMPDIR/home"; mkdir -p "$HOME"
      # xcodegen and xcodebuild want a user name; Nix's build users have none in the environment.
      export USER="''${USER:-$(/usr/bin/id -un 2>/dev/null || echo nixbld)}" LOGNAME="''${LOGNAME:-$USER}"
      chmod -R u+w .
      AG_BUILD_ID="$buildId" bash scripts/build.sh "$TMPDIR/dd" > app-path
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/Applications"
      cp -R "$(cat app-path)" "$out/${app}"
      ${opener}
      bash scripts/check-app.sh "$out/${app}"
      ${verify}
      runHook postInstall
    '';
  };
in
if date == null then build else pkgs.stdenvNoCC.mkDerivation {
  pname = "ag-app";
  inherit version buildId meta;
  sourceDate = date;
  __noChroot = true;
  dontUnpack = true;
  dontConfigure = true;
  dontBuild = true;
  dontFixup = true;
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/Applications" "$out/nix-support"
    cp -R "${build}/${app}" "$out/${app}"
    chmod -R u+w "$out/${app}"
    /usr/bin/plutil -replace AgSourceDate -string "$sourceDate" "$out/${app}/Contents/Info.plist"
    # The edit broke the seal: signed again, with the entitlements the build has.
    /usr/bin/codesign --force --deep --sign - --preserve-metadata=entitlements "$out/${app}"
    # Kept as long as this is, so that the next revision is this step again and not the build.
    echo "${build}" > "$out/nix-support/ag-app-build"
    ${opener}
    ${verify}
    test "$(/usr/bin/plutil -extract AgSourceDate raw "$out/${app}/Contents/Info.plist")" = "$sourceDate"
    test "$(/usr/bin/plutil -extract AgBuildID raw "$out/${app}/Contents/Info.plist")" = "$buildId"
    runHook postInstall
  '';
  passthru = { inherit build; };
}
