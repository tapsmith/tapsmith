#!/usr/bin/env bash
# Builds the benchmark app's release binaries into build/:
#   ./build.sh android|ios          plain release build, run by every tool except Detox
#   ./build.sh android|ios detox    release build with Detox's native test hooks
# Outputs:
#   build/android/app-release.apk                (plain)
#   build/android-detox/app-release.apk + app-release-androidTest.apk
#   build/ios/TapsmithBench.app                  (simulator, arm64)
#   build/ios-detox/TapsmithBench.app
# Android needs a JDK 17 (JAVA_HOME); iOS needs Xcode and CocoaPods.
set -euo pipefail
cd "$(dirname "$0")"
PLATFORM="${1:?usage: ./build.sh android|ios [detox]}"
VARIANT="${2:-plain}"
OUT="build/$PLATFORM"; [ "$VARIANT" = detox ] && OUT="build/$PLATFORM-detox"
export BENCH_DETOX=0; [ "$VARIANT" = detox ] && BENCH_DETOX=1
mkdir -p "$OUT"

[ -d node_modules ] || npm ci --no-audit --no-fund

if [ "$PLATFORM" = android ]; then
  npx expo prebuild --platform android --clean --no-install
  GRADLE_ARGS=()
  if [ -n "${JAVA_HOME:-}" ]; then
    GRADLE_ARGS+=("-Porg.gradle.java.installations.paths=$JAVA_HOME" "-Porg.gradle.java.installations.auto-download=false")
  fi
  # One ABI keeps the build quick; the emulator image is arm64 on Apple Silicon, x86_64 on CI.
  ABI="${BENCH_ABI:-$( [ "$(uname -m)" = arm64 ] && echo arm64-v8a || echo x86_64 )}"
  TASKS=(:app:assembleRelease)
  [ "$VARIANT" = detox ] && TASKS+=(:app:assembleAndroidTest -DtestBuildType=release)
  (cd android && ./gradlew "${TASKS[@]}" -PreactNativeArchitectures="$ABI" "${GRADLE_ARGS[@]}" -q)
  cp android/app/build/outputs/apk/release/app-release.apk "$OUT/"
  [ "$VARIANT" = detox ] && cp android/app/build/outputs/apk/androidTest/release/app-release-androidTest.apk "$OUT/"
else
  npx expo prebuild --platform ios --clean
  # IPHONEOS_DEPLOYMENT_TARGET: Xcode 27 refuses some pods' older minimums.
  xcodebuild build \
    -workspace ios/TapsmithBench.xcworkspace -scheme TapsmithBench -configuration Release \
    -destination 'generic/platform=iOS Simulator' -derivedDataPath ios/build \
    ARCHS=arm64 IPHONEOS_DEPLOYMENT_TARGET=17.0 -quiet
  rm -rf "$OUT/TapsmithBench.app"
  cp -R ios/build/Build/Products/Release-iphonesimulator/TapsmithBench.app "$OUT/"
fi
echo "built $OUT"
