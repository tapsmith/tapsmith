# Getting Started

This guide walks you through installing Tapsmith, writing your first test, and running it against an Android or iOS device/simulator.

## Quick start

You need **Node.js 22.12+**, plus ADB and an emulator or device for Android, or Xcode 15+ for iOS (details in [Prerequisites](#prerequisites)).

**1. Build your app.** Tapsmith installs and tests a build of your app; it doesn't build it for you. It needs an `.apk` for Android, or a `.app` built for the iOS Simulator. Build one the way you already do, and the setup wizard in step 2 finds it in the project (or enter its path if it is somewhere else). [Build the app under test](#build-the-app-under-test) has the commands for native, React Native, Expo and Flutter apps.

**2. Install Tapsmith and run the setup wizard**, which finds your build and devices and writes `tapsmith.config.ts` and an example test. In a native or Flutter project that has no `package.json` yet, run `npm init -y` first, so Tapsmith installs into this project and not into a parent folder's:

<!-- package-manager-tabs -->
```bash
npm install -D tapsmith
# yarn add -D tapsmith
# pnpm add -D tapsmith
# bun add -D tapsmith
```

```bash
npx tapsmith init      # interactive setup
npx tapsmith doctor    # check the environment
npx tapsmith verify    # run one real test end to end
```

Testing a React Native Debug build or an Expo development build? It loads your JavaScript from Metro, so start Metro (`npx expo start` or `npx react-native start`) and keep it running before `verify` and `test`.

**3. Run your tests:**

```bash
npx tapsmith test
```

Or `npx tapsmith test --ui` to watch the device, step through each test and pick locators.

The rest of this page covers each step in detail: [writing your first test](#write-your-first-test), [configuring by hand](#manual-configuration), and [package manager notes](#package-manager-notes), for an install that ends with a warning or error (pnpm 11 exits 1 even though Tapsmith installed).

> **Setting up with a coding agent?** Once the app is built, run `npx tapsmith init --yes --json` rather than writing `tapsmith.config.ts` by hand: it also adds the Tapsmith section to `AGENTS.md` (alongside what is already there), and its `nextSteps` include the Tapsmith plugin install for the agent (the MCP server and a test-writing skill), which the agent should pass on to the user. [Using Tapsmith with AI coding agents](agents.md) has the whole loop: `doctor --json`, build the app, `init --yes --json`, `verify --json`.

> **Moving an existing suite?** The migration guides map your current tool onto Tapsmith and port a test side by side: [from Maestro](migrating-from-maestro.md), [from Detox](migrating-from-detox.md) and [from Appium](migrating-from-appium.md).

## Prerequisites

Tapsmith runs on macOS and Linux. Android testing works on either; iOS testing needs a Mac. There is no Windows build.

Before you begin, make sure you have the following installed. Check Node.js first: on a version older than 22, npm can install an old Tapsmith release whose commands don't match this guide (or fail with `No matching version found`).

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

Build it to the paths the commands below write to, and `tapsmith init` finds it. A build anywhere else works too: enter its path in the wizard.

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

A React Native project keeps its native projects in `android/` and `ios/`. Tapsmith tests either kind of build:

- A **Release** build bundles your JavaScript into the app and runs on its own. Use one in CI, and wherever you want runs that do not depend on a dev server.
- A **Debug** build (including an Expo development build with `expo-dev-client`) loads your JavaScript from the Metro dev server, so Metro must be running while the tests run. It is the build you already develop with, which makes it the quick way to write tests locally: see [Debug and dev-client builds with Metro](#debug-and-dev-client-builds-with-metro) below.

To make a Release build:

```bash
# Android (the React Native template signs release builds with the debug keystore)
(cd android && ./gradlew assembleRelease)   # android/app/build/outputs/apk/release/app-release.apk

# iOS Simulator
(cd ios && xcodebuild -workspace MyApp.xcworkspace -scheme MyApp \
  -configuration Release -sdk iphonesimulator -derivedDataPath build build)
```

When a debug APK is also lying around, the wizard lists it first and `tapsmith init --yes` picks it over the release one: choose the release APK in the wizard, or pass `--apk android/app/build/outputs/apk/release/app-release.apk`.

**Expo** projects have no `android/` or `ios/` folder until you run `npx expo prebuild`; then build with the commands above. [Building an Expo app](react-native.md#building-an-expo-app) covers `npx expo run:android` and `run:ios`, EAS builds, and turning the [warm reset hooks](warm-reset.md) on in a Release build. The [React Native and Expo](react-native.md) guide also covers supported versions, build variants, Hermes, over-the-air updates and Expo Go.

#### Debug and dev-client builds with Metro

Build the Debug app to a path inside the project (an Expo project needs `npx expo prebuild` first):

```bash
# Android: writes android/app/build/outputs/apk/debug/app-debug.apk
(cd android && ./gradlew assembleDebug)

# iOS Simulator: writes ios/build/Build/Products/Debug-iphonesimulator/MyApp.app
(cd ios && xcodebuild -workspace MyApp.xcworkspace -scheme MyApp \
  -configuration Debug -sdk iphonesimulator -derivedDataPath build build)
```

Then start Metro in the app's folder and keep it running, before `tapsmith verify` or `tapsmith test`. Run Tapsmith from another terminal:

```bash
npx expo start          # or: npx react-native start
npx tapsmith verify     # once, after `tapsmith init`
npx tapsmith test       # or: npx tapsmith test --watch / --ui
```

Tests need nothing special: they start on your app, and when an Expo development build opens on its dev launcher, Tapsmith connects it to Metro itself. [Debug and dev-client builds with Metro](react-native.md#debug-and-dev-client-builds-with-metro) in the React Native guide covers which build path to name in the config, what to expect while you iterate, and how to skip the dev launcher.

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

Tapsmith tests the build your config names (`apk` or `app`), installed on the device, not your source code. A change to the app reaches the tests only after you rebuild it: run the build command for your project again ([native](#native-projects), [React Native and Expo](#react-native-and-expo), [Flutter](#flutter)). The next run installs the new build, and a UI mode, watch or MCP session reinstalls it before its next run. A [Debug build with Metro](#debug-and-dev-client-builds-with-metro) is the exception for JavaScript edits, which it loads from Metro without a rebuild.

When files in the app's project are newer than the build, Tapsmith warns before the run:

```text
⚠ src/app/todos.tsx changed after app-release.apk was built. Tapsmith tests the installed build, not your source: rebuild the app to test the change.
```

[Tests don't see your app changes](debugging.md#tests-dont-see-your-app-changes) explains which files the check counts.

## Quick Setup (Recommended)

Once the app is built, run the setup wizard at the root of the project:

```bash
npx tapsmith init
```

It checks your environment (ADB, Xcode, emulators and simulators), asks which platforms to test, offers the builds it finds in the project and reads each one's package name or bundle ID, and lets you pick the emulator or simulator to run on. It then writes `tapsmith.config.ts`, an example test (`tests/example.tapsmith.ts`), a Tapsmith section in `AGENTS.md` for coding agents if you want one, and `.gitignore` entries for its output, and ends with your next steps. No build yet? Skip the build question: the config gets a commented-out placeholder, and a next step says what to fill in once you have built the app. [`tapsmith init`](api-reference.md#tapsmith-init-options) in the CLI reference describes every question, and the flags that run it without questions.

Then check the environment:

```bash
npx tapsmith doctor
```

`tapsmith doctor` checks each prerequisite of the platforms your config targets. A warning (`⚠`) or error (`✗`) that Tapsmith knows how to fix is followed by a `↳` line saying how, often the exact command to run. Run it again whenever tests fail in unexpected ways, to rule out setup issues; [`tapsmith doctor`](debugging.md#tapsmith-doctor) shows example output.

Then prove the whole loop works before writing tests:

```bash
npx tapsmith verify
```

`tapsmith verify` runs one real test through `tapsmith test` (starting the daemon, launching the emulator or simulator, installing the app) and reports whether it passed. It runs `tests/example.tapsmith.ts` if the wizard created it, or your first test file; with no test files yet it runs a throwaway smoke test and removes it afterwards.

### Tapsmith tests and your unit tests

Jest and Vitest run every `*.test.ts` and `*.spec.ts` file in the project by default, so a Tapsmith test with one of those names would run in your unit-test suite too, and fail there. That's why `tapsmith init` names its example `tests/example.tapsmith.ts` and writes `testMatch: ['**/*.tapsmith.ts']` into the config: name your Tapsmith test files `*.tapsmith.ts` and each suite leaves the other's files alone. Keep them out of `__tests__` folders, though: Jest runs every file in one, whatever its name.

If you'd rather keep `*.test.ts` names, set `testMatch` in `tapsmith.config.ts` to `['tests/**/*.test.ts']` (or remove it to use the default, which also matches `*.test.ts` files outside `tests/`), and exclude the Tapsmith test directory from the unit-test runner: `testPathIgnorePatterns: ['/node_modules/', '<rootDir>/tests/']` in your Jest config, or `exclude: [...configDefaults.exclude, 'tests/**']` under `test` in your Vitest config (`configDefaults` comes from `vitest/config`). Re-running `tapsmith init` warns about any Tapsmith tests the new config's `testMatch` won't run.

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

Set `workers` to run test files on several devices at once. On Android, add `avd` and Tapsmith launches an emulator for each worker; on iOS, it clones the `simulator` for each worker. [Parallel Execution and Sharding](parallel-and-sharding.md) has the configs.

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
- Group related tests with `describe()`, and set options for a group with `test.use()` inside it: see [Test structure](writing-tests.md#test-structure).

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

## Make runs faster (optional)

Tapsmith resets your app between test files by wiping its data and cold-launching it, which takes several seconds per file. A React Native or Expo app can wrap its root navigator in `@tapsmith/react-native`'s `<TapsmithTestHooks>`, and Tapsmith then resets it inside the running app, in about a second, with no config change. [Warm App Reset](warm-reset.md) shows the setup and what a warm reset does and does not clear.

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
- Coming from Playwright? [Playwright for mobile apps](playwright-for-mobile.md) maps its concepts to Tapsmith's.
- Testing a React Native or Expo app? [Testing React Native and Expo apps](react-native-e2e-testing.md) walks through a whole suite, from the first test to CI.
- Moving tests over from another tool? See the migration guides for [Maestro](migrating-from-maestro.md), [Detox](migrating-from-detox.md) and [Appium](migrating-from-appium.md).
