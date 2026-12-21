# React Native and Expo

Tapsmith tests React Native and Expo apps the way it tests any native app: it installs a build on an emulator, simulator or device, launches it, and drives it through the platform's accessibility tree. Nothing runs inside your JavaScript except the optional [warm reset hooks](warm-reset.md). This page collects what is specific to React Native: which builds to test, and how build variants, the JavaScript engine, over-the-air updates and Expo Go fit in. [Getting Started](getting-started.md#react-native-and-expo) has the Release build commands; [Building an Expo app](#building-an-expo-app) and [Debug and dev-client builds with Metro](#debug-and-dev-client-builds-with-metro) below cover the rest. New to end-to-end testing in React Native? [Testing React Native and Expo apps](react-native-e2e-testing.md) walks through a first suite step by step.

## Supported versions

| | Range |
|---|---|
| Tapsmith itself (`tapsmith`) | Any React Native or Expo version: it reads the native accessibility tree and does not depend on React Native |
| [`@tapsmith/react-native`](warm-reset.md) (warm reset hooks, optional) | Peer dependencies `react` 18 or later and `react-native` 0.72 or later |
| Debug and dev-client builds with Metro | Checked on Expo SDK 54 to 58 and on bare React Native 0.88 ([details](#debug-and-dev-client-builds-with-metro)) |

The device requirements (Android 8.0 / API 26 or later, iOS 17 or later) are in [Prerequisites](getting-started.md#prerequisites).

## Which build to test

Tapsmith tests the build your config names (`apk` for Android, `app` for iOS), not your source code. A Release build bundles your JavaScript and runs on its own, so it suits CI. A Debug or Expo development build loads the JavaScript from Metro, so Metro must be running while the tests run; it suits writing tests locally. [Build the app under test](getting-started.md#react-native-and-expo) shows both, and [After you change the app](getting-started.md#after-you-change-the-app) says when a change needs a rebuild.

### Expo Go

Tapsmith tests a build of your app, not Expo Go. Expo Go is Expo's own app: it loads your JavaScript inside itself, so a test that launches it sees Expo Go, not your project, and with `package` set to Expo Go Tapsmith warns that it is. (Expo Go is `host.exp.exponent` on Android and `host.exp.Exponent` on iOS.) Make a build instead (`npx expo run:android`, `npx expo run:ios`, or an EAS build) and point `apk` or `app` at it. A Release build has your JavaScript bundled inside it, so saving a file changes nothing on the device until you rebuild. A [development build](#debug-and-dev-client-builds-with-metro) keeps the edit-and-reload loop you had in Expo Go.

### Build variants and flavors

Any Android variant your device can install works. Point `apk` at that variant's output (for example `android/app/build/outputs/apk/staging/release/app-staging-release.apk` for a `staging` flavor) and set `package` to that variant's application ID, including any `applicationIdSuffix` (`com.example.myapp.staging`). On iOS, point `app` at the `.app` built for the scheme and configuration you test, and set `package` to its bundle identifier.

To test several variants, give each its own [project](configuration.md#projects-with-per-device-targeting) with its own `apk` or `app` and `package`, and pick one with `--project`.

### Hermes

Nothing changes. Tapsmith never talks to the JavaScript engine, so Hermes and JavaScriptCore builds are tested the same way.

### Over-the-air updates (EAS Update, CodePush)

Tapsmith knows nothing about over-the-air updates: the tests drive whatever JavaScript the app runs. A build that downloads an update when it launches can therefore run a newer bundle than the one it was built with, and a test run can change behaviour without a new build. For repeatable runs, test a build with updates turned off (for `expo-updates`, `"updates": { "enabled": false }` in the app config of the test build), or one that only receives updates from a channel you control.

## Building an Expo app

An Expo project has no `android/` or `ios/` folder until you generate it (`tapsmith init` recognises an Expo project and suggests these commands when it finds no build). The Release build commands are in [Getting Started](getting-started.md#react-native-and-expo):

- `npx expo prebuild` generates the native projects; then build them with those commands.
- `npx expo run:android --variant release` generates, builds and installs in one step, leaving the APK in `android/app/build/outputs/apk/release/`. `npx expo run:ios --configuration Release` does the same for iOS, but builds into Xcode's default DerivedData folder (`~/Library/Developer/Xcode/DerivedData/<MyApp>-<hash>/…`), where `tapsmith init` looks only when the project holds no simulator build: enter that path, or build with the `xcodebuild … -derivedDataPath build` command after `expo prebuild`.
- With EAS, use a build profile that produces simulator and installable builds, for example `"e2e": { "ios": { "simulator": true }, "android": { "buildType": "apk" } }` in `eas.json`, then `eas build --profile e2e --platform ios --local` (or download the build). An iOS simulator build arrives as a `.tar.gz`; extract it and point `app` at the `.app` inside.

If the app mounts [`@tapsmith/react-native`](warm-reset.md), its reset hooks are on in Debug builds but switched off in Release builds unless you turn them on for your test build. In an Expo project, mount it with `enabled={__DEV__ || process.env.EXPO_PUBLIC_TAPSMITH_HOOKS === "1"}` and set `EXPO_PUBLIC_TAPSMITH_HOOKS=1` at build time. The check has to be in your app's code, because Expo inlines `EXPO_PUBLIC_*` variables only there, never inside `node_modules`. A bare React Native app does not inline that variable, so pass the hooks' `enabled` prop from a build-time flag of your own instead.

## Debug and dev-client builds with Metro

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
  testMatch: ["**/*.tapsmith.ts"],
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
        simulator: "iPhone 17",
      },
    },
  ],
});
```

For other ways to build, such as Xcode or EAS, see [Which build to name in the config](#which-build-to-name-in-the-config).

Then start Metro in the app's folder and keep it running, before `tapsmith verify` or `tapsmith test`. Run Tapsmith from another terminal:

```bash
npx expo start          # or: npx react-native start
npx tapsmith verify     # once, after `tapsmith init`
npx tapsmith test       # or: npx tapsmith test --watch / --ui
```

Tests need nothing special. They start on your app, not on Expo's dev launcher:

```ts
// tests/home.tapsmith.ts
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

### Which build to name in the config

| How you build | What to set |
|---|---|
| Android: `npx expo run:android`, or Gradle's `assembleDebug` | `apk: "android/app/build/outputs/apk/debug/app-debug.apk"` |
| iOS: `xcodebuild … -configuration Debug -derivedDataPath build`, in `ios/` | `app: "ios/build/Build/Products/Debug-iphonesimulator/MyApp.app"` |
| iOS: `npx expo run:ios --output …` as above (SDK 56 and later) | The same `app` path |
| iOS: `npx expo run:ios` without `--output`, or Xcode | The build is in DerivedData. Build one of the two ways above instead, or, on your own machine only, [leave `app` out](#testing-the-build-already-on-the-device) |
| EAS development build | The APK, or the `.app` extracted from the `.tar.gz`, in a folder of the project. The build profile needs `"developmentClient": true`, with `"ios": { "simulator": true }` for a simulator (not checked with Tapsmith yet) |
| CI | A [Release build](getting-started.md#react-native-and-expo), not a Debug one |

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

### Testing the build already on the device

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

### Skipping the dev launcher in the build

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

## Warm reset

Between test files, Tapsmith resets the app by clearing its data and relaunching it. With [`@tapsmith/react-native`](warm-reset.md) mounted in your app, it resets the app in-process instead, in about a second (2–3 s for a Debug build on an Android emulator). A Release build keeps the hooks only when built with the flag described in [Release builds for e2e](warm-reset.md#release-builds-for-e2e). A bare React Native app must register the URL scheme the reset links use; [Warm App Reset](warm-reset.md#add-the-in-app-hooks) shows how.

## Monorepos

Install Tapsmith in the package that holds your `tapsmith.config.ts`, and run `tapsmith` from there. [Package manager notes](getting-started.md#package-manager-notes) covers pnpm workspaces and Yarn's Plug'n'Play linker.
