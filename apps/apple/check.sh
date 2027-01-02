#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$PWD"
out="$root/.scratch/apple-native"
mkdir -p "$out"
sources=(apps/apple/Sources/*.swift apps/apple/Shared/*.swift)
swift=(xcrun swiftc -parse-as-library -swift-version 5 -target "$(uname -m)-apple-macos14.0")
art=(apps/android-tv/app/src/main/res/drawable-nodpi/{fjords,scenes}.webp)

case "${1:-test}" in
  sync-core)
    swiftc -parse-as-library -swift-version 5 -D SYNC_PORTABLE_TESTS -warnings-as-errors \
      apps/apple/Shared/LiveMedia.swift apps/apple/Sources/{LiveModels,SyncGateway,SyncJournal,PersonalSync}.swift \
      apps/apple/Tests/SyncChecks.swift -o "$out/sync-core"
    "$out/sync-core"
    ;;
  live-core)
    swiftc -parse-as-library -swift-version 5 -D LIVE_PORTABLE_TESTS -warnings-as-errors \
      apps/apple/Shared/{LiveMedia,Remote}.swift apps/apple/Sources/{LiveModels,LivePlaylist,LiveGateway}.swift \
      apps/apple/Tests/LiveChecks.swift -o "$out/live-core"
    "$out/live-core"
    ;;
  bench)
    "${swift[@]}" -O -whole-module-optimization -D CHECKS -warnings-as-errors "${sources[@]}" \
      apps/apple/Watch/WatchRemote.swift apps/apple/Tests/*.swift -o "$out/bench"
    "$out/bench" --bench
    ;;
  test|live|screens|ui)
    if [[ "${1:-test}" == test || "${1:-test}" == live ]]; then
      /usr/bin/python3 -IB apps/apple/Tests/SigningTests.py
    fi
    if [[ "${1:-test}" == ui ]]; then
      if [[ "${2:-}" != mac ]]; then
        if [[ ! "${2:-}" =~ ^[0-9a-fA-F-]{36}$ ]] || ! xcrun simctl list devices available | grep -iF "($2)" > /dev/null; then
          echo "Usage: $0 ui <mac or simulator UUID>" >&2
          exit 2
        fi
      fi
      cp "${art[@]}" "$out/"
      export MERIDIAN_APPLE_UI="$2"
    fi
    "${swift[@]}" -D CHECKS -warnings-as-errors "${sources[@]}" apps/apple/Watch/WatchRemote.swift apps/apple/Tests/*.swift -o "$out/checks"
    "$out/checks"
    if [[ "${1:-test}" == ui ]]; then
      export MERIDIAN_APPLE_TEST="$out/checks"
      cargo test --locked -p meridian-server --test share_groups apple_ui -- --ignored --exact --nocapture
    elif [[ "${1:-test}" == live ]]; then
      export MERIDIAN_APPLE_TEST="$out/checks"
      cargo test --locked -p meridian-server --test share_groups apple_roundtrip -- --ignored --nocapture
    elif [[ "${1:-test}" == screens ]]; then
      cp "${art[@]}" "$out/"
      "$out/checks" --screens "$out"
    fi
    ;;
  mac)
    app="$root/dist/apple/Meridian Viewer.app"
    contents="$app/Contents"
    mkdir -p "$contents/MacOS" "$contents/Resources"
    "${swift[@]}" -O -whole-module-optimization "${sources[@]}" -o "$contents/MacOS/Meridian"
    cp "${art[@]}" apps/desktop/src-tauri/icons/icon.icns apps/apple/Signing/MeridianSigning.py "$contents/Resources/"
    info="$contents/Info.plist"
    cp apps/apple/Info.plist "$info"
    plutil -replace CFBundleExecutable -string Meridian "$info"
    plutil -replace CFBundleName -string 'Meridian Viewer' "$info"
    plutil -replace CFBundleIdentifier -string dev.meridian.viewer "$info"
    plutil -replace CFBundleShortVersionString -string 0.2.0 "$info"
    plutil -replace CFBundleVersion -string 1 "$info"
    plutil -insert CFBundleIconFile -string icon.icns "$info"
    plutil -insert LSMinimumSystemVersion -string 14.0 "$info"
    codesign --force --sign - "$app"
    codesign --verify --strict "$app"
    archive="$root/dist/apple/Meridian-Viewer-$(uname -m).zip"
    ditto -c -k --keepParent "$app" "$archive"
    printf '%s\n' "$app" "$archive"
    ;;
  status)
    xcodebuild -version
    xcodebuild -showsdks
    xcrun simctl list runtimes
    xcrun simctl list devices available
    ;;
  xcode)
    for destination in "platform=macOS" "generic/platform=iOS Simulator" "generic/platform=tvOS Simulator"; do
      xcodebuild -project apps/apple/Meridian.xcodeproj -scheme Meridian \
        -destination "$destination" -configuration Release -derivedDataPath "$out/Xcode" \
        CODE_SIGNING_ALLOWED=NO build
    done
    products="$out/Xcode/Build/Products"
    viewer="Meridian Viewer.app"
    watch="$products/Release-iphonesimulator/$viewer/Watch/Meridian Watch.app"
    test -x "$watch/Meridian Watch"
    companion=$(plutil -extract WKCompanionAppBundleIdentifier raw "$watch/Info.plist")
    test "$companion" = "$(plutil -extract CFBundleIdentifier raw "$products/Release-iphonesimulator/$viewer/Info.plist")"
    test ! -d "$products/Release-appletvsimulator/$viewer/Watch"
    test ! -d "$products/Release/$viewer/Contents/Watch"
    test -f "$products/Release/$viewer/Contents/Resources/icon.icns"
    test -f "$products/Release/$viewer/Contents/Resources/MeridianSigning.py"
    for platform in iphonesimulator appletvsimulator; do
      test ! -f "$products/Release-$platform/$viewer/icon.icns"
      test ! -f "$products/Release-$platform/$viewer/MeridianSigning.py"
      test -s "$products/Release-$platform/$viewer/Assets.car"
    done
    if find "$watch" \( -name '*.webp' -o -name '*.mp4' -o -name '*.icns' \) | grep .; then
      echo "Unexpected Viewer resources in watch app" >&2
      exit 1
    fi
    du -sh "$watch"
    ;;
  *) echo "Usage: $0 [test|live-core|live|screens|bench|mac|status|xcode|ui <mac or simulator UUID>]" >&2; exit 2 ;;
esac
