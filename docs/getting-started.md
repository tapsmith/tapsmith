# Getting Started

This guide walks you through installing Tapsmith, writing your first test, and running it against an Android or iOS device/simulator.

> **Setting up with a coding agent?** Once the app is built, run `npx tapsmith init --yes --json` rather than writing `tapsmith.config.ts` by hand: it also adds the Tapsmith section to `AGENTS.md` (alongside what is already there), and its `nextSteps` include the Tapsmith plugin install for the agent (the MCP server and a test-writing skill), which the agent should pass on to the user. [Using Tapsmith with AI coding agents](agents.md) has the whole loop: `doctor --json`, build the app, `init --yes --json`, `verify --json`.

> **Tapsmith requires Node.js 22 or newer.** Check with `node --version` before you install. On older Node, npm can install an old Tapsmith release whose commands don't match this guide (or fail with `No matching version found`).

> **Moving an existing suite?** The migration guides map your current tool onto Tapsmith and port a test side by side: [from Maestro](migrating-from-maestro.md), [from Detox](migrating-from-detox.md) and [from Appium](migrating-from-appium.md).

## Prerequisites

Tapsmith runs on macOS and Linux. Android testing works on either; iOS testing needs a Mac. There is no Windows build.

Before you begin, make sure you have the following installed:

### Android

| Requirement | Minimum version | How to check |
|---|---|---|
| Node.js | 22+ | `node --version` |
| ADB (Android Debug Bridge) | Any recent version | `adb --version` |
| Android device or emulator | Android 8.0+ (API 26+) | `adb devices` |

ADB comes with the Android SDK. If you don't have one yet, install
[Android Studio](https://developer.android.com/studio) (or the Android command-line tools, then
`sdkmanager platform-tools`), set `ANDROID_HOME` to the SDK location (Android Studio's default is
`~/Library/Android/sdk` on macOS and `~/Android/Sdk` on Linux), and add `$ANDROID_HOME/platform-tools`
to `PATH`. When `adb` is not on `PATH`, Tapsmith uses the one in the SDK's `platform-tools`
(`$ANDROID_HOME`, then `$ANDROID_SDK_ROOT`, then Android Studio's default location), so a stock
Android Studio install works as it is; `PATH` is still where your own shell finds `adb`.

If you are using a single emulator or device, you can start it yourself and let
Tapsmith detect it automatically. Tapsmith can also launch emulator instances for you:
set `avd` (which turns `launchEmulators` on unless you set it to `false`).

### iOS

| Requirement | Minimum version | How to check |
|---|---|---|
| Node.js | 22+ | `node --version` |
| Xcode | 15+ | `xcodebuild -version` |
| iOS Simulator | iOS 17+ | `xcrun simctl list devices` |

Install Xcode from the Mac App Store (the Command Line Tools alone have no simulators), open it once
to finish setup, then select it: `sudo xcode-select -s /Applications/Xcode.app`.

On an Apple Silicon Mac, use an arm64 build of Node (`node -p process.arch` prints `arm64`). An x64 Node,
common after Migration Assistant from an Intel Mac, runs under Rosetta: npm then installs the x64 builds of
Tapsmith's packages, which run translated, and the prebuilt iOS simulator agent among them cannot run on
the Mac's arm64 simulators. Tapsmith still works — it builds an arm64 agent on the first iOS run and picks
arm64 emulator images — but `tapsmith doctor`, `init` and `test` warn until you switch Node and reinstall
(`rm -rf node_modules && npm install`).

Tapsmith manages iOS simulators automatically. Set the `simulator` config option to
the simulator to boot (for example `simulator: "iPhone 17"`; `xcrun simctl list devices`
lists the names). There is no default: without `simulator` (or `device`), Tapsmith
looks for a single paired physical iPhone instead, and the run fails before any test starts when there isn't one.

For **physical iOS devices**, additional prerequisites apply (libimobiledevice,
Apple Developer account, device pairing). See [iOS physical devices](./ios-physical-devices.md) for the full walkthrough.

## Installation

Add Tapsmith to your project as a dev dependency, with the package manager the project uses:

<!-- package-manager-tabs -->
```bash
npm install -D tapsmith
# yarn add -D tapsmith
# pnpm add -D tapsmith
# bun add -D tapsmith
```

This installs the TypeScript SDK, test runner, the Tapsmith daemon binary for your platform, and the Android agent APKs (via the `@tapsmith/agent-android` optional dependency).

These docs run the CLI as `npx tapsmith …`. With Yarn, run `yarn tapsmith …` instead, with pnpm, `pnpm exec tapsmith …` (`npx tapsmith` also works in a pnpm project, and on pnpm 11 is the one to use until `tapsmith init` has written the `allowBuilds` entries in [Package manager notes](#pnpm-err_pnpm_ignored_builds)), and with Bun, `bunx tapsmith …`.

An install that ends with an `allow-scripts` warning (npm), `ERR_PNPM_IGNORED_BUILDS` (pnpm) or `Blocked 1 postinstall` (Bun), a pnpm project where `tapsmith doctor` reports `Android agent not found`, and Yarn Plug'n'Play each need one small change, covered in [Package manager notes](#package-manager-notes) at the end of this page.

## Build the app under test

Tapsmith installs and launches a build of your app; it does not build it for you. You need:

- **Android**: an `.apk`. Any variant your emulator or device can install works.
- **iOS Simulator**: a `.app` built for the simulator (`-sdk iphonesimulator`, under a `…-iphonesimulator/` products folder).
- **iOS physical device**: a `.app` built for `iphoneos` and code-signed for the device. Simulator and device builds are not interchangeable; see [iOS physical devices](./ios-physical-devices.md).

`tapsmith init` recognises a React Native layout (`android/` and `ios/`) and a native one (a `settings.gradle` or `settings.gradle.kts` at the root, an `.xcodeproj` or `.xcworkspace` at the root or one folder down). It offers the builds it finds in any Gradle module's `build/outputs/apk/` and in any `*-iphonesimulator/` (or `*-iphoneos/`) products folder of the project (in `android/` and `ios/` in a React Native project, anywhere in a native one), such as `app/build/outputs/apk/debug/` or `build/Build/Products/Debug-iphonesimulator/`. In a Flutter app (a `pubspec.yaml` with a `flutter:` section) it first looks where `flutter build` writes: `build/app/outputs/flutter-apk/` and `build/ios/iphonesimulator/` (or `build/ios/iphoneos/`), and its hints give the `flutter build` command. When the project holds no simulator build (or, for a physical device, no device build), it also looks in Xcode's default DerivedData folder for this project's builds. A build anywhere else can still be used: enter its path.

### Native projects

A native Android or iOS project works with Tapsmith as it is. Tapsmith is an npm package, though, so your repository gains a `package.json`, a `node_modules/` folder, `tapsmith.config.ts` and a `tests/` folder. Put them at the root of the repository, beside `settings.gradle.kts` or the `.xcodeproj`: that is where `tapsmith init` looks for the project and its builds.

Build the app first, at the root of the repository (which is also where CI builds it), so `tapsmith init` finds the build:

```bash
# Android (Android Studio project): writes app/build/outputs/apk/debug/app-debug.apk
./gradlew assembleDebug

# iOS Simulator (Xcode project): writes build/Build/Products/Debug-iphonesimulator/MyApp.app
xcodebuild -project MyApp.xcodeproj -scheme MyApp \
  -configuration Debug -sdk iphonesimulator -derivedDataPath build build
```

Then add Tapsmith and run the setup wizard:

```bash
npm init -y && npm install -D tapsmith   # creates package.json and node_modules/
npx tapsmith init                        # adds node_modules/ to .gitignore if it isn't ignored yet
```

- **Android.** A native debug APK runs without any dev server, and Gradle signs it with the debug keystore, so it installs on any emulator or device. The release APK of Android Studio's project templates is unsigned and does not install: test the debug build, or configure release signing first. A module not named `app` writes to `<module>/build/outputs/apk/`.
- **iOS.** If the project has an `.xcworkspace` (CocoaPods, or a workspace you created), build that with `-workspace MyApp.xcworkspace` instead of `-project`. `xcodebuild -list` shows the scheme names. With XcodeGen, run `xcodegen generate` first if the `.xcodeproj` isn't committed.
- **A native app is not restarted between tests.** Tapsmith resets the app (a data wipe and cold launch, for a native Android or iOS app) once per test file, not before every test, so a test starts on the screen, keyboard and state the previous test in its file left. Native apps often expect each test to start from a fresh launch: add `test.use({ appResetScope: "test" })` to the file, as in [Write Your First Test](#write-your-first-test).
- **Xcode's default build folder.** Without `-derivedDataPath`, Xcode (and a build from the Xcode UI) writes to `~/Library/Developer/Xcode/DerivedData/<MyApp>-<hash>/Build/Products/Debug-iphonesimulator/MyApp.app`. `tapsmith init` finds it there when the project has no build of its own, and warns that the path exists only on your Mac and changes when DerivedData is cleared. Build with `-derivedDataPath build` to get a stable path inside the project that teammates and CI share.

Run `tapsmith init` in a subfolder instead (an `e2e/` folder with its own `package.json`, say) and it does not see the project or its builds: enter the build's path in the wizard, or pass `--apk` or `--app`.

A React Native project keeps its native projects in `android/` and `ios/`, and needs a different build, described next.

### React Native and Expo

Tapsmith tests either kind of React Native build ([React Native and Expo](react-native.md) covers
supported versions, build variants, Hermes, over-the-air updates and Expo Go):

- A **Debug** build (including an Expo development build with `expo-dev-client`) does not
  contain your JavaScript: it loads it from the Metro dev server, so Metro must be running
  while the tests run. It is the build you already develop with, which makes it the quick
  way to write and iterate on tests locally. See
  [Debug and dev-client builds with Metro](#debug-and-dev-client-builds-with-metro).
- A **Release** build bundles the JavaScript into the app and runs on its own. Use one in
  CI, where no Metro runs, and wherever you want runs that do not depend on a dev server:

```bash
# Android (the React Native template signs release builds with the debug keystore)
(cd android && ./gradlew assembleRelease)   # android/app/build/outputs/apk/release/app-release.apk

# iOS Simulator
(cd ios && xcodebuild -workspace MyApp.xcworkspace -scheme MyApp \
  -configuration Release -sdk iphonesimulator -derivedDataPath build build)
```

When a debug APK is also lying around, the wizard lists it first and `tapsmith init --yes` picks it over the release one: choose the release APK in the wizard, or pass `--apk android/app/build/outputs/apk/release/app-release.apk`.

**Expo** projects have no `android/` or `ios/` folder until you generate them (`tapsmith init` recognises an Expo project and suggests these commands when it finds no build):

- `npx expo prebuild` generates the native projects; then build them with the commands above.
- `npx expo run:android --variant release` generates, builds and installs in one step, leaving the APK in `android/app/build/outputs/apk/release/`. `npx expo run:ios --configuration Release` does the same for iOS, but builds into Xcode's default DerivedData folder (the path above), where `tapsmith init` looks only when the project holds no simulator build: enter that path, or build with the `xcodebuild … -derivedDataPath build` command above after `expo prebuild`.
- With EAS, use a build profile that produces simulator and installable builds, for example `"e2e": { "ios": { "simulator": true }, "android": { "buildType": "apk" } }` in `eas.json`, then `eas build --profile e2e --platform ios --local` (or download the build). An iOS simulator build arrives as a `.tar.gz`; extract it and point `app` at the `.app` inside.

If the app mounts [`@tapsmith/react-native`](warm-reset.md), its reset hooks are on in Debug builds but switched off in Release builds unless you turn them on for your test build. In an Expo project, mount it with `enabled={__DEV__ || process.env.EXPO_PUBLIC_TAPSMITH_HOOKS === "1"}` and set `EXPO_PUBLIC_TAPSMITH_HOOKS=1` at build time. The check has to be in your app's code, because Expo inlines `EXPO_PUBLIC_*` variables only there, never inside `node_modules`. A bare React Native app does not inline that variable, so pass the hooks' `enabled` prop from a build-time flag of your own instead.

#### Debug and dev-client builds with Metro

Start Metro in the app's folder and keep it running, then run Tapsmith from another
terminal:

```bash
npx expo start          # or: npx react-native start
npx tapsmith test       # or: npx tapsmith test --watch / --ui
```

Build the Debug app to a path inside the project:

```bash
# Android: writes android/app/build/outputs/apk/debug/app-debug.apk
(cd android && ./gradlew assembleDebug)

# iOS Simulator: writes ios/build/Build/Products/Debug-iphonesimulator/MyApp.app
(cd ios && xcodebuild -workspace MyApp.xcworkspace -scheme MyApp \
  -configuration Debug -sdk iphonesimulator -derivedDataPath build build)
```

An Expo project without `android/` and `ios/` folders needs `npx expo prebuild` first. `npx expo run:android`
does all of that on a running emulator or device and writes the same APK. `npx expo run:ios` alone does not write that `.app`: it builds into
Xcode's DerivedData. On Expo SDK 56 and later, give it the output folder:

```bash
npx expo run:ios --output ios/build/Build/Products/Debug-iphonesimulator
```

Either way, the config names those builds:

```ts
// tapsmith.config.ts
import { defineConfig } from "tapsmith";

export default defineConfig({
  projects: [
    {
      name: "android",
      use: {
        platform: "android",
        apk: "android/app/build/outputs/apk/debug/app-debug.apk",
        package: "com.example.myapp",
      },
    },
    {
      name: "ios",
      use: {
        platform: "ios",
        app: "ios/build/Build/Products/Debug-iphonesimulator/MyApp.app",
        package: "com.example.myapp",
      },
    },
  ],
});
```

For other ways to build, such as Xcode or EAS, see [Which build to name in the config](#which-build-to-name-in-the-config).

Tests need nothing special. They start on your app, not on Expo's dev launcher:

```ts
// tests/home.test.ts
import { test, expect } from "tapsmith";

test("opens on the home screen", async ({ device }) => {
  await expect(device.getByText("Welcome to Expo")).toBeVisible();
});
```

An Expo development build opens on the dev launcher after every launch that follows a
reset, because clearing the app also clears its list of recent servers. After each
launch Tapsmith makes (at the start of a run, for a reset, and for a test's own
`device.launchApp()` or `device.restartApp()`), it checks the screen. When the app is on
the dev launcher or has the dev menu open, Tapsmith connects it to Metro the way
`npx expo start` does: it opens the dev-client link
(`exp+<slug>://expo-development-client/?url=…`) for the Metro server running this app,
then waits for the app to draw. It looks for that server on ports 8081–8090 (or on
`RCT_METRO_PORT` when you set it), and skips any Metro whose Expo config names a different
app or project. The link also turns off the dev menu that opens at launch and, on Expo SDK 58
and later, hides the floating tools button until the app is next restarted. Expo SDK 56 and the first releases
of SDK 57 (`expo-dev-launcher` before 57.0.20) ignore that switch, so after a clear the menu still opens over
the app. Tapsmith closes it by starting the app again with the link, which costs one more bundle load per
cleared launch: set `showMenuAtLaunch` as below to avoid it. Tapsmith points a dev client on an Android emulator at
Metro on `10.0.2.2`, the emulator's address for your machine. For a physical Android device, it runs `adb reverse`
for the port. A physical iPhone connects to your Mac's network address, so it must be on the same network.

A Debug build without `expo-dev-client` finds Metro by itself: React Native asks for it at `10.0.2.2:8081` on a stock
emulator image, and at `localhost:8081` on a physical device and on other images. So when a test session starts such a
build on Android, emulator or device, Tapsmith first runs `adb reverse tcp:8081 tcp:8081` (on `RCT_METRO_PORT` when you
set it), as `npx react-native run-android` does. The forward stays in place after the run, as run-android's does. An MCP
tool's own launch forwards the port only if the app shows the red screen below.

Checked with Debug builds on Expo SDK 54 to 58 on an Android 16 emulator and iOS 26.1 and 26.4 simulators, and on bare
React Native 0.88 on Android 11 (Google APIs) and Android 16 emulators, where the build finds Metro at `10.0.2.2`. The
physical-device connections (`adb reverse`, the Mac's network address) have not been checked on hardware yet.

If the app shows React Native's "Unable to load script" red screen, Tapsmith asks Metro on your machine. If no Metro
answers, the run stops with an error that says so and how to start Metro. If Metro answers, Tapsmith launches the app
once more; if the red screen comes back, the error says that Metro is running but the device cannot reach it, and what
to check. On Android, one cause is an HTTP proxy left set on the device (`adb shell settings get global http_proxy`;
`adb shell settings put global http_proxy :0` clears it). When the dev launcher has no Metro to connect to, the run
stops with an error that names the screen and how to start Metro. When the device's request for the bundle hangs instead of failing (a
proxy or firewall that never answers), the app stays on its splash screen until the request
gives up, and only then shows the red screen. So after each launch of the app in a test run
(at startup, by a reset, by the check before each test, or by a test's own `launchApp()`)
Tapsmith keeps looking at a Debug build that has drawn nothing for up to 30 seconds from that
launch. After a deep link, and after a launch by an MCP tool, it looks for at most 10 seconds.
If the red screen comes up later, a locator that then finds nothing names the red screen
instead of suggesting a scroll.

What to expect while you iterate:

- **Every relaunch loads the bundle from Metro.** That takes a few seconds once Metro has
  built it, and the first build after starting Metro can take a minute. An app without
  in-app hooks is cleared and relaunched for every test file, so it pays this once per file.
  Mount [`<TapsmithTestHooks>`](warm-reset.md) and resets happen inside the running app
  instead, about a second each, with no relaunch and no bundle reload. A few things still
  relaunch: every `appResetColdEvery`-th reset, a saved `appState` restore, and
  `device.restartApp()`. A retry relaunches too, but only on an iOS simulator, and not
  for an Expo development build (`expo-dev-client`), whose retries stay warm.
- **Fast Refresh applies your edits while tests run.** Saving a file re-renders the app,
  so a test running at that moment can see its screen change under it. Save between runs.
  Watch mode re-runs when a test file changes, not when app code does.
- **Warnings show on screen.** In a Debug build, React Native shows `console.warn` and
  `console.error` as LogBox notices at the bottom of the screen, where they can cover
  what a test taps. Fix the warnings, or hide them in test runs with
  `LogBox.ignoreAllLogs()`.

##### Which build to name in the config

| How you build | What to set |
|---|---|
| Android: `npx expo run:android`, or Gradle's `assembleDebug` | `apk: "android/app/build/outputs/apk/debug/app-debug.apk"` |
| iOS: `xcodebuild … -configuration Debug -derivedDataPath build`, in `ios/` | `app: "ios/build/Build/Products/Debug-iphonesimulator/MyApp.app"` |
| iOS: `npx expo run:ios --output …` as above (SDK 56 and later) | The same `app` path |
| iOS: `npx expo run:ios` without `--output`, or Xcode | The build is in DerivedData. Build one of the two ways above instead, or, on your own machine only, [leave `app` out](#testing-the-build-already-on-the-device) |
| EAS development build | The APK, or the `.app` extracted from the `.tar.gz`, in a folder of the project. The build profile needs `"developmentClient": true`, with `"ios": { "simulator": true }` for a simulator (not checked with Tapsmith yet) |
| CI | A [Release build](#react-native-and-expo), not a Debug one |

- **When to rebuild.** JavaScript edits need no rebuild and no config change: the app loads them from
  Metro. A change to native code, a config plugin or a native dependency needs a new build, at the same path.
  The Gradle, `xcodebuild` and `npx expo run` commands do not apply a changed config plugin to an `android/` or `ios/` folder that already exists:
  run `npx expo prebuild` first (with `--clean` it regenerates the folders, and edits made in them by hand are lost). After
  adding a native dependency, run `pod install` in `ios/` before `xcodebuild`.
- **The configured build wins.** On an emulator or simulator, Tapsmith replaces an installed app that differs
  from the configured build, whichever of the two is newer. After `npx expo run:ios` without `--output`, an older build at
  the `app` path is put back over the app you just installed. A path with no build stops the
  run. A physical iPhone only gets a check that the app is present, so after a rebuild run
  [`tapsmith test --force-install`](api-reference.md#tapsmith-test---force-install).
- **A DerivedData path from `tapsmith init`.** When the project holds no simulator build, `init` can pick up the one
  `npx expo run:ios` or Xcode made, and warns about it. The path exists on your Mac alone and
  goes when DerivedData is cleared, so replace it with the project path above before you commit the config.
  (The `xcodebuild` command in that warning makes a Release build: use it with `-configuration Debug` for this section's path.)

##### Testing the build already on the device

On your own machine you can leave `apk` or `app` out and set only `platform` and `package`. Tapsmith then
installs nothing and tests the app that `npx expo run:ios` or `npx expo run:android` put on the device, clearing
it between test files as usual. It is a shortcut, not a setup to commit:

- **Nothing checks which build is installed.** An older build, or a Release one, is tested without a word.
- **The app must be on every device already.** A new emulator or simulator, or a CI machine, does not have it, so the
  app cannot be launched and the run stops (an Android run reports only that the launch failed). With `--workers`, the
  devices that lack the app drop out and the run carries on with fewer workers: on iOS the worker fails and says the app is
  not installed, and on Android the device is skipped.
- **Keep the config in the app's folder.** With no build to read, Tapsmith recognises an Expo development build from
  `expo-dev-client` in the `package.json` beside the config or above it. From a separate folder of a monorepo it does not, and a
  cleared app stays on the dev launcher. Naming the build fixes that.

##### Skipping the dev launcher in the build

You need none of this for Tapsmith to reach your app. Newer Expo SDKs can also build the
dev launcher out of the way, which saves the launcher's appearance and the deep link on
each relaunch:

| Expo SDK | What you can do |
|---|---|
| 55 and earlier | Nothing to set. Tapsmith's dev-client link is the way in |
| 56 and later | Set the `defaultLaunchURL`, `showMenuAtLaunch` and `skipOnboarding` options of the `expo-dev-client` plugin, and rebuild the app. `toolsButton: false` also hides the floating button (SDK 55 and later) |

```json
{
  "expo": {
    "plugins": [
      [
        "expo-dev-client",
        {
          "showMenuAtLaunch": false,
          "skipOnboarding": true,
          "toolsButton": false,
          "android": { "defaultLaunchURL": "http://10.0.2.2:8081" },
          "ios": { "defaultLaunchURL": "http://localhost:8081" }
        }
      ]
    ]
  }
}
```

`defaultLaunchURL` is fixed in the build: these addresses suit an emulator and a simulator with
Metro on port 8081, and not a physical device. A cleared app then loads straight from Metro.
Whenever the launcher, the dev menu or a load error still appears (Metro on another port, say),
Tapsmith handles it as above. Set `showMenuAtLaunch` to `false` along with it: otherwise the
dev menu opens over a cleared app, because the saved setting that keeps it closed is cleared too. Tapsmith
closes a menu it sees, which loads the app a second time, but one that opens just after the app
has drawn stays up and the test fails.
On Expo SDK 56 for iOS, set all three: with `defaultLaunchURL` alone, the dev menu or its first-run
sheet opens over a cleared app, and the second load Tapsmith starts to close it ended in a native
crash of the app (in React Native's JavaScript runtime) in most runs on a simulator. With
`showMenuAtLaunch: false` and `skipOnboarding: true` as above, a cleared app loads once and Tapsmith
opens no link. SDK 57 did not crash either way.
The default `launchMode` (`"most-recent"`) reopens the last server on a relaunch, but a clear
removes that record, so on its own it does not avoid the launcher.

In CI, test a Release build: the steps are in [CI setup](ci-setup.md).

### Flutter

A Flutter app is tested like a native one: build it with `flutter build`, and Tapsmith drives the build through the platform's accessibility tree, as a user's screen reader would. Your Dart code needs no test package and no driver. A debug build runs on its own (it holds the Dart code, so no `flutter run` session is needed):

```bash
# Android: writes build/app/outputs/flutter-apk/app-debug.apk
flutter build apk --debug

# iOS Simulator: writes build/ios/iphonesimulator/Runner.app
flutter build ios --simulator --debug
```

Add Tapsmith at the root of the Flutter project, beside `pubspec.yaml`, and run the setup wizard. It recognises a Flutter project and offers the builds above:

```bash
npm init -y && npm install -D tapsmith
npx tapsmith init
```

`package` is the Android `applicationId` (in `android/app/build.gradle.kts`) or the iOS bundle identifier (`PRODUCT_BUNDLE_IDENTIFIER` in `ios/Runner.xcodeproj`). `flutter create` derives both from `--org` and the project name, but not identically: a project `my_app` gets `com.example.my_app` on Android and `com.example.myApp` on iOS, so check each.

What to know before writing tests:

- **Locators.** A widget's `Key` is not visible outside the Flutter engine, so `getByTestId()` cannot find it. Give a widget a test id with `Semantics(identifier: …)` instead, and prefer roles and accessible names where you can. On Android, Flutter publishes text as a content description rather than as text, which changes which locators find it. [Flutter in the locators guide](locators.md#flutter) covers both.
- **App reset.** Tapsmith resets the app once per test file by default, so the tests in a file share the app. If you are used to `integration_test` restarting the app for every test, add `test.use({ appResetScope: "test" })` to the file. Each of those resets clears and relaunches the app, which takes a few seconds.
- **Network capture** works for the common Dart HTTP clients on an iOS simulator and a Google APIs Android emulator, with limits elsewhere: see [Flutter apps](network.md#flutter-apps).
- **WebViews** from `webview_flutter` need debugging turned on in the app: see [WebView testing](webview.md#prerequisites).
- **CI.** [Flutter app on Android](ci-setup.md#flutter-app-on-android) and [Flutter app on iOS](ci-setup.md#flutter-app-on-ios) give the workflow steps.

### After you change the app

Tapsmith tests the build your config names (`apk` or `app`), installed on the device, not your source code. A change to the app reaches the tests only after you rebuild it: run the build command for your project again ([native](#native-projects), [React Native and Expo](#react-native-and-expo), [Flutter](#flutter)). The next run installs the new build, and a UI mode, watch or MCP session reinstalls it before its next run.

**Coming from Expo Go?** Tapsmith tests a build of your app, not Expo Go: Expo Go (`host.exp.exponent` on Android, `host.exp.Exponent` on iOS) is Expo's own app, which runs your JavaScript inside it and opens on its own home screen, so with `package` set to it a test sees Expo Go, not your project, and Tapsmith warns that it is Expo Go. Build your app as above and point `apk` or `app` at that build. Expo Go and live reload load your JavaScript from the dev server as you save, so an edit shows up at once. A Release build has your JavaScript bundled inside it: Tapsmith installs that build and launches it, and saving a file changes nothing on the device until you rebuild (for example `npx expo run:android --variant release`). To have JavaScript edits reach the app without a rebuild while you write tests, test a [development build with Metro](#debug-and-dev-client-builds-with-metro) instead. Changes to native code, `app.json` or native modules still need a rebuild then.

When files in the app's project are newer than the build, Tapsmith says so: `tapsmith test` prints a warning before the run, UI mode shows a notice before each run, watch and MCP runs add a warning to a test result, and a test that fails in that state says so in its error. For example:

```text
⚠ src/app/todos.tsx changed after app-release.apk was built. Tapsmith tests the installed build, not your source: rebuild the app to test the change.
```

The check compares modification times: it looks at the app's project folder (the one above the build's `android/` or `ios/` folder, the Kotlin Multiplatform project around an `iosApp/`, or the native project the build is in), skipping `node_modules`, build output and folders whose names start with a dot, and leaves out Tapsmith's test files and the helper modules they import (screen objects, fixtures), and native and Flutter test folders. A module a test imports counts as a helper when it sits in a top-level folder that holds test files (`tests/`, `e2e/`), or when none of your app's own JavaScript or TypeScript imports it, as with a `screens/` folder only the tests use. Tapsmith reads the app's imports for this and gives up after a few seconds, or when a file in the app does not parse (a Flow-typed `.js` file) or imports something that does not resolve; a helper that a stray file in your test folder imports without any test importing that file counts as app code too. Such a helper then counts as app code and an edit to it warns. In the other direction, a module that only a route file or an alias unknown to the TypeScript config reaches counts as a helper, so an edit to it does not warn. A module the app imports too, such as shared test ids, is app code: editing it still needs a rebuild. A file saved since the build is not counted when Tapsmith knows its content is what the build was made from: it remembers each file's content from a run made before you changed it (in `~/.tapsmith/stale-build/`), and after you switch git branches and back it compares the file with the commit you built from. If a warning remains after a rebuild that found nothing to rebuild, the files were saved without a change Tapsmith could see: a clean build, or touching the build file, clears it. It counts JavaScript, TypeScript and the JSON, images and fonts the bundle embeds only when the build has its JavaScript bundled in (a Release build). Native sources, Android resources, assets and Gradle files, iOS storyboards, property lists, strings, build settings, asset catalogs and the `Podfile`, a Flutter app's `pubspec.yaml` and `assets/`, and `app.json` or `app.config.*` always count. A build in Xcode's DerivedData is checked against the project Xcode built it from. A build kept in a separate test project (a downloaded APK beside your tests) is not checked. It is skipped in CI, where the pipeline builds the app from the same checkout.

## Quick Setup (Recommended)

The interactive setup wizard detects your environment, walks you through platform configuration, and generates your config file:

```bash
npx tapsmith init
```

The wizard walks through these steps:

1. **Environment detection** — checks for ADB, Xcode, simulators, emulators, and reports what's available. In a Yarn Plug'n'Play project it warns here that Tapsmith can't run tests until you switch to the `node-modules` linker (see [Yarn](#yarn-use-the-node-modules-linker)), and that switch is the first of the next steps
2. **Platform selection** — choose Android, iOS, or both; the default is one that can run here (Android needs ADB, iOS needs Xcode and a simulator), following your project's layout (`android/` and `ios/`, or a root `settings.gradle` and an Xcode project). When the project has both but only one has a build yet, that one is the default
3. **Android** — pick your APK from the builds the wizard finds in the project (the same ones `init --yes` looks for) or enter a path, which must exist; the wizard reads the package name from the APK and asks only when it can't (pre-filled from `expo.android.package` in an Expo project's app config, else from `applicationId` in `app/build.gradle` or `app/build.gradle.kts`). Then choose how to run: an emulator that is already running (offered first and selected, so the first run boots nothing extra), another emulator, physical devices, or both. For another emulator, pick the AVD Tapsmith should use (a running one is marked and selected, else the newest that supports HTTPS capture: Google Play images don't). The config keeps the AVD as `avd`, which also works in the [CI workflows](ci-setup.md#the-avd-in-a-config-from-tapsmith-init), where the workflow boots its own emulator
4. **iOS** — choose simulators, physical devices or both. For simulators, pick your simulator `.app` the same way (a build from Xcode's DerivedData is marked `this Mac only`) and the simulator to use, from every iOS simulator Xcode has (stock-named simulators come first, an already-booted one among them first and selected, as it saves a boot; simulators you renamed come last, marked `this Mac only`, since teammates and CI won't have them; a booted simulator your build is already installed on is selected instead when the default doesn't have it, marked `app installed`). For physical devices, the wizard runs a code-signing preflight, offers to build the device agent, and asks for your device-signed (`iphoneos`) `.app`. It reads each build's bundle ID and asks only when it can't (in an Expo project, with `expo.ios.bundleIdentifier` pre-filled). Choosing both writes two projects, `ios` (simulator) and `ios-device` (physical device), so `npx tapsmith test --project ios-device` runs on the device alone (the layout of [Running simulator and device together](./ios-physical-devices.md#running-simulator-and-device-together), with these project names)

   No build yet? Press Enter at an empty build or ID question, or choose **Skip for now** where the wizard offers a build or ID it found, to leave it for later. With both platforms chosen, one you skip entirely (no build and no package or bundle ID) is left out of the config, and the wizard says how to add it; the same goes for an iOS simulator or physical-device target beside one that is set up. Otherwise the config gets the missing keys as commented-out placeholders (`// apk: '<path to your .apk>'`, `// package: '<applicationId>'`, `// app: '<path to your simulator build>.app'`), and a next step says which to fill in once you've built the app. A package name with no APK is a complete setup: Tapsmith launches and resets the installed app, but can't install it

5. **Network capture** — optionally record HTTP/HTTPS traffic in traces; saying yes writes `trace: { mode: 'retain-on-failure' }` and lists the per-platform setup still to do. Mocking with [`device.route()`](network.md#prerequisites) needs no trace and no config either way
6. **iOS simulator agent** — if no simulator agent build is found, offers to build it now (~30 s)
7. **Example test** — optionally creates `tests/example.tapsmith.ts`, a smoke test that checks the app from your config is running in the foreground. It asserts nothing about the screen, so it passes whatever the app is built with (it also notes that the tests in a file share the app, and how to reset before every test); add assertions on your app's first screen as your first real test
8. **AGENTS.md** — optionally adds a Tapsmith section to `AGENTS.md` for AI coding agents
9. **Files** — writes `tapsmith.config.ts` with the app, its `package` and, for iOS, `platform: 'ios'` and the simulator, plus `testMatch: ['**/*.tapsmith.ts']` (see [Tapsmith tests and your unit tests](#tapsmith-tests-and-your-unit-tests)), the example test and the `AGENTS.md` section you asked for, a `tsconfig.json` that includes the config and the tests if the project has no `tsconfig.json` or `jsconfig.json` (editors and the [ESLint plugin](locators.md#eslint-plugin) need one for type information; one it cannot write is a warning), and adds `tapsmith-results/` (traces and screenshots), `tapsmith-report/` (the HTML report) and, if nothing ignores it yet, `node_modules/` to `.gitignore`. It checks it can write every file before writing any (and, before the platform questions, that it can write to the project directory at all), and writes the config last: if a file can't be written (a read-only directory, say), the wizard stops there with exit code 1, saying which file, how to fix it and which files, if any, it had already written
10. **Install** — if the project doesn't have Tapsmith yet (you ran `npx tapsmith init` before installing it), offers to install it with your package manager (`npm i -D tapsmith`, `yarn add -D tapsmith`, …), since the config and example test import it. Decline and the command is the first of the next steps. In a folder with no `package.json` it doesn't offer: the command then starts with `npm init -y` (or your package manager's equivalent), because a bare `npm i -D tapsmith` would install into the nearest parent folder that has a `package.json`. Install Tapsmith first, as in [Installation](#installation): with no local install, `npx tapsmith init` runs whichever version npx downloads, not the one your project will use

The wizard ends with your next steps: after the install, if it still needs doing, `npx tapsmith verify` (see below) comes first. It does not ask about workers; see [Parallel runs](#parallel-runs) to add them.

After setup, check the environment:

```bash
npx tapsmith doctor
```

`tapsmith doctor` runs a non-interactive health check and reports the status of each prerequisite, grouped by platform. It checks the platforms your config targets; a platform it does not target shows `– skipped: …` instead of its checks. For example, on a Mac set up for both platforms, with a config that tests both:

```
Tapsmith Doctor

  Core
  ✓ Node.js 22.21.0
  ✓ Tapsmith daemon found (…/node_modules/@tapsmith/core-darwin-arm64/tapsmith-core)
  ✓ Config file found (tapsmith.config.ts)

  Android
  ✓ ADB 37.0.0
  ✓ ANDROID_HOME (/Users/you/Library/Android/sdk)
  ⚠ No Android devices connected
    ↳ Start an emulator or connect a device with USB debugging enabled
  ✓ Android agent (@tapsmith/agent-android)

  iOS
  ✓ Xcode 26.0
  ✓ iOS simulators available (3 iOS simulators)
  ✓ Simulator xctestrun found (auto-build cache, SDK 26.0, built by Tapsmith 0.7.1)

  Network Capture
  ✓ MITM CA exists (~/.tapsmith/ca.pem)
  ✓ AVD system images support HTTPS capture (1 AVD checked)
  ✓ mitmproxy installed (Homebrew cask)
  ✓ Network Extension enabled
  ✓ macOS system proxy not set by Tapsmith

14 checks passed, 1 warning
```

The `No Android devices connected` warning only appears when a run needs a device someone else starts. When every Android project names an `avd` (and pins no `device`, with `launchEmulators` left on), Tapsmith launches that emulator itself, so the check passes with nothing running, once the Android emulator is installed and the AVD exists on the machine (if the AVD is missing, the warning names the `npx tapsmith create-avd` command that makes it).

A warning (`⚠`) or error (`✗`) that Tapsmith knows how to fix is followed by a `↳` line saying how, often the exact command to run. `tapsmith doctor --json` prints the same checks for scripts and AI agents, with a `fix` field wherever there is one. The command exits 1 if any check is an error, including when neither Android nor iOS can run on the machine. Run it whenever tests fail in unexpected ways to rule out setup issues.

Then prove the whole loop works before writing tests:

```bash
npx tapsmith verify
```

`tapsmith verify` runs one real test through `tapsmith test` (starting the daemon, launching the emulator or simulator, installing the app) and reports whether it passed. It runs `tests/example.tapsmith.ts` if the wizard created it, or your first test file; with no test files yet it runs a throwaway smoke test and removes it afterwards.

### Tapsmith tests and your unit tests

Jest and Vitest run every `*.test.ts` and `*.spec.ts` file in the project by default, so a Tapsmith test with one of those names would run in your unit-test suite too, and fail there. That's why `tapsmith init` names its example `tests/example.tapsmith.ts` and writes `testMatch: ['**/*.tapsmith.ts']` into the config: name your Tapsmith test files `*.tapsmith.ts` and each suite leaves the other's files alone. Keep them out of `__tests__` folders, though: Jest runs every file in one, whatever its name.

If you'd rather keep `*.test.ts` names, set `testMatch` in `tapsmith.config.ts` to `['tests/**/*.test.ts']` (or remove it to use the default, which also matches `*.test.ts` files outside `tests/`), and exclude the Tapsmith test directory from the unit-test runner: `testPathIgnorePatterns: ['/node_modules/', '<rootDir>/tests/']` in your Jest config, or `exclude: [...configDefaults.exclude, 'tests/**']` under `test` in your Vitest config (`configDefaults` comes from `vitest/config`). Re-running `tapsmith init` warns about any Tapsmith tests the new config's `testMatch` won't run.

## Make runs faster (optional)

Tapsmith resets your app between test files by wiping its data and cold-launching — several seconds per file. React Native / Expo apps can do far better: wrap your root navigator in `@tapsmith/react-native`'s `<TapsmithTestHooks>` and Tapsmith resets the app **in-process, in about a second** — no Tapsmith config changes. Files that need a fresh app before every test opt in with one more line: `test.use({ appResetScope: "test" })` — still warm.

```tsx
import * as Linking from "expo-linking"
import { TapsmithTestHooks } from "@tapsmith/react-native"
// in your root layout, around the navigator it renders
// (<Stack />, <Tabs />, or the default template's <AppTabs />;
// a bare React Navigation app: inside <NavigationContainer>, not around it):
<TapsmithTestHooks
  urlPrefix={Linking.createURL("/")}
  enabled={__DEV__ || process.env.EXPO_PUBLIC_TAPSMITH_HOOKS === "1"}
>
  <Stack />
</TapsmithTestHooks>
```

A warm reset keeps the app running, so two things decide how fresh the next test's app is:

- **Wrap the navigator, don't mount the hooks beside it.** The hooks remount what they wrap after every reset (keep `@tapsmith/react-native` on the same version as `tapsmith`: earlier versions render nothing inside the hooks). Mounted beside the navigator, they remount nothing, and a screen that stays mounted keeps the previous test's React state — every visited tab of a tab navigator does, including in the default `create-expo-app` template. The reset still reports success, and the next test fails on data it never created.
- **Pass your stores to `clear`**, such as `clear={[AsyncStorage]}`. Without it, stored data survives the reset.

See the [Warm app reset guide](warm-reset.md) for both, and for why the hooks must only ever be compiled into test builds, never a store release.

## Manual Configuration

If you prefer to configure manually, create `tapsmith.config.ts` in your project root. The build paths below are the ones the native build commands in [Build the app under test](#build-the-app-under-test) write; the first samples' comments give the React Native and Expo ones.

### Android

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  testMatch: ["**/*.tapsmith.ts"],
  // React Native or Expo: "./android/app/build/outputs/apk/release/app-release.apk"
  apk: "./app/build/outputs/apk/debug/app-debug.apk",
  package: "com.example.myapp",
  timeout: 30_000,
  screenshot: "only-on-failure",
});
```

`testMatch` makes Tapsmith run `*.tapsmith.ts` files, the names `tapsmith init` uses, which your Jest or Vitest run leaves alone ([why](#tapsmith-tests-and-your-unit-tests)); without it Tapsmith runs `*.test.ts`, `*.spec.ts` and `*.tapsmith.ts` files. `apk` is the path to the Android APK you want to test; Tapsmith installs it. `package` is its package name, and you need it too: without `package`, Tapsmith never launches the app and never resets it between test files, so tests start on whatever happens to be on screen. `activity` is optional and usually not needed.

### iOS

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  testMatch: ["**/*.tapsmith.ts"],
  platform: "ios",
  // React Native or Expo: "./ios/build/Build/Products/Release-iphonesimulator/MyApp.app"
  app: "./build/Build/Products/Debug-iphonesimulator/MyApp.app",
  package: "com.example.myapp",
  simulator: "iPhone 17",
  timeout: 30_000,
  screenshot: "only-on-failure",
});
```

For iOS, `platform: "ios"` is required: Tapsmith does not infer the platform from `app`, and a config that sets `app` or `simulator` without it is treated as Android: the run looks for an Android device (and fails there when there is none), and is refused when tests start (`tapsmith doctor` reports it up front as `config-platform`). Set `app` to the `.app` bundle built for the iOS Simulator, `package` to its bundle identifier (needed to launch and reset the app, as on Android), and `simulator` to the simulator to boot.

See the [Configuration](configuration.md) guide for all available options.

### Parallel runs

For parallel Android emulator runs, use:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  testMatch: ["**/*.tapsmith.ts"],
  apk: "./app/build/outputs/apk/debug/app-debug.apk",
  package: "com.example.myapp",
  workers: 4,
  launchEmulators: true,
  avd: "Pixel_9_API_35",
});
```

When `avd` is set, Tapsmith defaults to using that AVD for provisioned emulator
capacity. Set `deviceStrategy: "prefer-connected"` if you want connected
devices to win instead.

On your own machine, each emulator Tapsmith launches opens a window and
quick-boots from the AVD's snapshot. In CI it runs headless, and
`emulatorLaunchOptions: { headless: true }` does the same locally, at the cost
of a slower cold boot. Emulators Tapsmith
launches keep running after the run so the next one can reuse them. The run
names each one and says how to stop it. See
[How Tapsmith launches emulators](./configuration.md#how-tapsmith-launches-emulators).

For parallel iOS simulator runs:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  testMatch: ["**/*.tapsmith.ts"],
  platform: "ios",
  app: "./build/Build/Products/Debug-iphonesimulator/MyApp.app",
  package: "com.example.myapp",
  workers: 4,
  simulator: "iPhone 17",
});
```

Tapsmith provisions additional simulator clones automatically for multi-worker iOS runs.

## Write Your First Test

Create a file at `tests/smoke.tapsmith.ts`:

```typescript
import { test, expect } from "tapsmith";

test("app launches and shows welcome screen", async ({ device }) => {
  // Wait for the welcome text to appear
  await expect(device.getByText("Welcome")).toBeVisible();
});

test("can navigate to settings", async ({ device }) => {
  // Tap a button by its accessibility role and name
  await device.getByRole("button", { name: "Settings" }).tap();

  // Verify we arrived at the settings screen
  await expect(device.getByText("Settings")).toBeVisible();
});
```

A few things to note:

- Tests receive a `device` fixture automatically. This is your primary interface for interacting with the app.
- `getByText()`, `getByRole()`, and the other `getBy*` methods are Playwright-style locators that identify UI elements. See the [Locators Guide](locators.md) for the full list. Rather than guess one, pick the element in UI mode (`npx tapsmith test --ui`) and copy a locator the device has checked, or let your coding agent find one over MCP: see [Finding locators](locators.md#finding-locators).
- `expect()` creates assertions that auto-wait. `toBeVisible()` polls until the element appears or the timeout expires.
- **Tests in the same file share the app.** Tapsmith resets the app to a clean state once at the start of each test file, not before every test. So the second test above starts on whatever screen the first one left, with any state it created, such as a signed-in user (unless the first one failed: the test after a failure starts from a fresh app). This differs from Playwright, where every test gets a fresh browser context. When a test fails with "not found", "may be off-screen", "covered by the keyboard" or a `scrollIntoView` timeout, and an earlier test in the file ran before it, the result carries a warning naming this as a possible cause. If a file's tests each need a fresh app, add `test.use({ appResetScope: "test" })` to that file. Without in-app hooks, each of those resets is a full clear and relaunch, which takes a few seconds per test. React Native and Expo apps that mount the [warm reset hooks](warm-reset.md) reset in-process instead, in about a second (2–3 s for a Debug build on an Android emulator). [Test isolation](writing-tests.md#test-isolation) covers the other reset options.

## Run Your Tests

```bash
npx tapsmith test
```

Tapsmith will:

1. Connect to the Tapsmith daemon (starting it if needed).
2. Detect your connected device or emulator.
3. Install the APK under test and the Tapsmith agent.
4. Discover the test files your config's `testMatch` matches (`**/*.tapsmith.ts` in a config from `tapsmith init`; `**/*.test.ts`, `**/*.spec.ts` and `**/*.tapsmith.ts` when the config doesn't set it).
5. Run each test sequentially and report results.

For multi-worker runs, Tapsmith will assign one device per worker. When `avd`
is set, it launches additional instances of that AVD automatically
(`launchEmulators` defaults to `true` then; set it to `false` to turn that off).

### Run a specific file

```bash
npx tapsmith test tests/smoke.tapsmith.ts
```

### Run on multiple devices in parallel

```bash
npx tapsmith test --workers 4
```

Or configure `workers` in `tapsmith.config.ts`. Each worker gets its own device. See [CI Setup](ci-setup.md) for sharding across CI machines.

### Target a specific device

If you need to debug against one known device, specify which one to use:

```bash
npx tapsmith test --device emulator-5554
```

For normal parallel runs, prefer `workers + launchEmulators + avd` in config.

## Understanding the Output

Tapsmith prints results to the terminal with pass/fail status and timing for each test:

```
Running tests from 1 file(s)

  ✓ [1] › tests/smoke.tapsmith.ts › app launches and shows welcome screen (3.4s, incl. 2.2s setup)
  ✓ [2] › tests/smoke.tapsmith.ts › can navigate to settings (2.8s)

Summary: 2 passed | 6.5s
```

The first test of a file counts the file's setup (the app reset and any `beforeAll` hooks) in its time, and says how much of it that was.

When a test fails, Tapsmith prints the error message, the lines of your test around the failing call, a few stack frames, and the path to a screenshot captured at the moment of failure:

```
  ✗ [2] › tests/smoke.tapsmith.ts › can navigate to settings (30.4s)
        Expected element getByText("Settings") to be visible, but it was not

          …
        > 13 |   await expect(device.getByText("Settings")).toBeVisible();
          …

        Screenshot: /path/to/project/tapsmith-results/screenshots/can_navigate_to_settings-1710345600000.png
```

The failures are listed again under `Failures:` before the summary line.

## Organizing Tests

You can use `describe` blocks to group tests, and `test.use()` to set options for a group:

```typescript
import { test, describe, expect } from "tapsmith";

describe("Login flow", () => {
  // Start every test signed out. Without this, "invalid credentials" would
  // start where "successful login" left off: already signed in.
  test.use({ appResetScope: "test" });

  test("successful login", async ({ device }) => {
    await device.getByRole("textfield", { name: "Email" }).type("user@example.com");
    await device.getByRole("textfield", { name: "Password" }).type("password123");
    // The keyboard is still up. On a React Native ScrollView, which by default
    // spends the next tap on closing it, tap() puts it away first. On a screen
    // without one, call device.hideKeyboard() first if the keyboard covers
    // the button.
    await device.getByRole("button", { name: "Sign In" }).tap();
    await expect(device.getByText("Welcome back")).toBeVisible();
  });

  test("invalid credentials", async ({ device }) => {
    await device.getByRole("textfield", { name: "Email" }).type("bad@example.com");
    await device.getByRole("textfield", { name: "Password" }).type("wrong");
    await device.getByRole("button", { name: "Sign In" }).tap();
    await expect(device.getByText("Invalid credentials")).toBeVisible();
  });
});
```

`test.use()` inside a `describe` applies only to the tests in that group. Hooks (`beforeAll`, `beforeEach`, `afterEach`, `afterAll`) are also available. You don't need one to reset the app, because the reset is declared with `appReset` and `appResetScope` instead. See [Writing Tests](writing-tests.md#test-isolation).

## Package manager notes

Most installs need none of this.

### npm: the `allow-scripts` warning

On npm 11.17 and later, the install may end with an `npm warn allow-scripts` (npm 12: `npm warn install-scripts`) list naming `protobufjs`, `esbuild` and, on macOS, `fsevents`. Tapsmith's own packages have no install scripts. These three come in through gRPC and `tsx`, and Tapsmith works with their scripts blocked: `protobufjs` only prints an advisory, `esbuild` only re-checks the binary npm already installed, and `fsevents` ships prebuilt. To record that decision and silence the warning, add this to your project's `package.json`:

```json
"allowScripts": { "protobufjs": false, "esbuild": false, "fsevents": false }
```

### pnpm: `ERR_PNPM_IGNORED_BUILDS`

pnpm blocks dependency build scripts unless the project approves them. From pnpm 11, `pnpm add -D tapsmith` installs everything and then exits 1 with `ERR_PNPM_IGNORED_BUILDS: Ignored build scripts: esbuild, protobufjs` (pnpm 10 prints the same list as a warning). They are the same scripts as in the npm warning above, and Tapsmith works without them. Only the project can approve or deny them, so to record that decision and silence the error, set them to `false` under `allowBuilds` in the `pnpm-workspace.yaml` beside your `pnpm-lock.yaml` (in a monorepo, the one at the workspace root; create it if there isn't one). Some pnpm versions have already added them there with the value `set this to true or false`: replace that value rather than adding a second `allowBuilds:`.

```yaml
allowBuilds:
  esbuild: false
  protobufjs: false
```

Then run `pnpm install`. `tapsmith init` writes these entries for you on pnpm 11 and later (creating the file when there isn't one), and leaves alone a package you have already set. While they are missing, run it as `npx tapsmith init`: pnpm 11's `pnpm exec` first re-runs the install that failed, and stops there. Commit `pnpm-workspace.yaml`: without it, CI's `pnpm install --frozen-lockfile` exits 1 the same way. When init can't write the file, it warns and says what to set.

### pnpm: the Android agent package

pnpm 11 and later skip `@tapsmith/agent-android` when installing Tapsmith 0.7.0 or earlier: they read the `-android` in its name as "Android-only" and leave the optional dependency out, so Android runs fail on a device that doesn't already have the agent. Later releases declare the platforms the package installs on. On an affected version, `tapsmith doctor` reports `Android agent not found`; add the package directly:

```bash
pnpm add -D @tapsmith/agent-android
```

The same applies to any install that leaves optional dependencies out (`npm install --omit=optional`, `pnpm install --no-optional`).

### Bun: `Blocked 1 postinstall`

`bun add -D tapsmith` ends with a `Blocked 1 postinstall` line that points you to `bun pm untrusted`. Bun runs a dependency's install script only when the project trusts the package, and the one it blocked is `protobufjs`'s (it comes in through gRPC). That script only prints an advisory, so Tapsmith works without it: there is no need to run `bun pm trust protobufjs` or to add a `trustedDependencies` entry. Run the CLI as `bunx tapsmith …`. Tapsmith's own commands run on Node, which `bunx` uses unless you pass `--bun`. In CI, [install with `bun install --frozen-lockfile`](ci-setup.md#bun).

### Yarn: use the `node-modules` linker

Tapsmith doesn't run under Yarn Plug'n'Play, the default for new Yarn 2+ projects (a `.pnp.cjs` file next to `package.json`). It starts `tsx`, its daemon and its device agents as programs, and Plug'n'Play keeps packages inside zip archives, so `tapsmith test`, `verify` and `mcp-server` stop with an error naming the fix, and `tapsmith doctor` reports it. Switch the project to the `node-modules` linker (React Native and Expo projects already use it):

```yaml
# .yarnrc.yml
nodeLinker: node-modules
```

Then run `yarn install`.

## Next Steps

- Learn about choosing the right locators in the [Locators Guide](locators.md).
- Read the [Writing Tests](writing-tests.md) guide for best practices, screen objects, and test isolation.
- Browse the complete [API Reference](api-reference.md).
- Configure Tapsmith for your project in the [Configuration](configuration.md) guide.
- Set up [Watch Mode](watch-mode.md) for fast iteration during development.
- Author and debug tests interactively with [UI Mode](ui-mode.md).
- Mock and inspect network traffic with the [Network Interception](network.md) guide.
- Test hybrid apps with the [WebView Testing](webview.md) guide.
- Run tests faster with the [Parallel Execution and Sharding](parallel-and-sharding.md) guide.
- Set up automated testing in the [CI Setup](ci-setup.md) guide.
- When things go wrong, check the [Debugging](debugging.md) guide.
- Moving tests over from another tool? See the migration guides for [Maestro](migrating-from-maestro.md), [Detox](migrating-from-detox.md) and [Appium](migrating-from-appium.md).
