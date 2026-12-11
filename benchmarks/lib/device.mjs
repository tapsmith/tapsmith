// Untimed device work between runs: installing the right build, resetting the app, stopping
// every tool's on-device agent so none starts warm from another tool's run, and recording.
import { execFileSync, spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import { APP_ID, appBuild } from "./tools.mjs"

export const sh = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts })
const quiet = (cmd, args) => {
  try {
    return sh(cmd, args)
  } catch {
    return ""
  }
}

// On-device agents and test runners of every tool. Stopping them all before each run means no
// tool inherits a warm agent (its own from the last run, or another tool's).
const ANDROID_AGENTS = [
  "dev.tapsmith.agent",
  "dev.tapsmith.agent.test",
  "dev.mobile.maestro",
  "dev.mobile.maestro.test",
  "io.appium.uiautomator2.server",
  "io.appium.uiautomator2.server.test",
  "io.appium.settings",
  "com.callstack.agentdevice",
  "com.callstack.agentdevice.test",
  "com.callstack.agentdevice.snapshothelper",
  "com.callstack.agentdevice.imehelper",
  "com.mobilenext.devicekit",
]
const ANDROID_SHELL_SERVERS = ["com.mobilenext.mobilecli.DeviceServer"]
const IOS_RUNNERS = [
  "dev.tapsmith.agent.xctrunner",
  "dev.mobile.maestro-driver-iosUITests.xctrunner",
  "com.facebook.WebDriverAgentRunner.xctrunner",
  "com.callstack.AgentDeviceRunnerUITests.xctrunner",
  "com.mobilenext.devicekit-iosUITests.xctrunner",
]

export function createDevice(platform, id) {
  let installed = null // which build variant is on the device now

  const adb = (...args) => sh("adb", ["-s", id, ...args])
  // The keyboard in use when the harness started, restored before every run: a tool that
  // switches to its own input method must not change how the next tool's typing behaves.
  const keyboard = platform === "android" ? quiet("adb", ["-s", id, "shell", "settings", "get", "secure", "default_input_method"]).trim() : null

  return {
    platform,
    id,

    // Installs `variant` ("plain" or "detox") if another build is on the device.
    ensureBuild(variant) {
      if (installed === variant) return
      const build = appBuild(platform, variant)
      if (!existsSync(build)) throw new Error(`missing ${build}: run app/build.sh ${platform}${variant === "detox" ? " detox" : ""}`)
      if (platform === "android") {
        quiet("adb", ["-s", id, "uninstall", APP_ID])
        adb("install", "-r", build)
        if (variant === "detox") {
          const testApk = build.replace("app-release.apk", "app-release-androidTest.apk")
          adb("install", "-r", "-t", testApk)
        }
      } else {
        quiet("xcrun", ["simctl", "uninstall", id, APP_ID])
        sh("xcrun", ["simctl", "install", id, build])
      }
      installed = variant
    },

    // The app's data and permissions back to a fresh install, the app not running, every tool's
    // agent stopped, system animations at normal speed. Call ensureBuild() first.
    reset() {
      if (platform === "android") {
        // Android lets one UiAutomation client in at a time: stop every instrumentation installed
        // (each tool's test runner), and the packages they drive.
        const instrumented = quiet("adb", ["-s", id, "shell", "pm", "list", "instrumentation"])
          .split("\n")
          .flatMap((line) => {
            const m = line.match(/^instrumentation:([^/]+)\/\S+ \(target=([^)]+)\)/)
            return m ? [m[1], m[2]] : []
          })
        for (const pkg of new Set([...ANDROID_AGENTS, ...instrumented])) {
          if (pkg !== APP_ID) quiet("adb", ["-s", id, "shell", "am", "force-stop", pkg])
        }
        // Device servers started with app_process (Mobilewright's mobilecli) outlive their test and
        // keep UiAutomation, which locks every other tool out.
        for (const server of ANDROID_SHELL_SERVERS) quiet("adb", ["-s", id, "shell", "pkill", "-f", server])
        adb("shell", "pm", "clear", APP_ID)
        // pm clear resets runtime permissions too; make sure the location prompt shows again.
        quiet("adb", ["-s", id, "shell", "pm", "revoke", APP_ID, "android.permission.ACCESS_FINE_LOCATION"])
        quiet("adb", ["-s", id, "shell", "pm", "revoke", APP_ID, "android.permission.ACCESS_COARSE_LOCATION"])
        if (keyboard) quiet("adb", ["-s", id, "shell", "ime", "set", keyboard])
        for (const k of ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"]) {
          adb("shell", "settings", "put", "global", k, "1")
        }
      } else {
        for (const bundle of IOS_RUNNERS) quiet("xcrun", ["simctl", "terminate", id, bundle])
        // A reinstall is the reliable fresh state on a simulator (deleting a container's files
        // can leave the app unreadable to accessibility on its next launch).
        const variant = installed
        installed = null
        quiet("xcrun", ["simctl", "privacy", id, "reset", "all", APP_ID])
        this.ensureBuild(variant ?? "plain")
        quiet("xcrun", ["simctl", "spawn", id, "defaults", "write", "com.apple.Accessibility", "ReduceMotionEnabled", "-bool", "false"])
      }
    },

    // Starts a screen recording; returns stop(), which resolves once the file is complete.
    record(file) {
      if (platform === "android") {
        const remote = `/sdcard/bench-${Date.now()}.mp4`
        const child = spawn("adb", ["-s", id, "shell", "screenrecord", "--bit-rate", "8000000", remote], { stdio: "ignore" })
        return async () => {
          quiet("adb", ["-s", id, "shell", "pkill", "-INT", "screenrecord"])
          await new Promise((r) => child.on("exit", r))
          await new Promise((r) => setTimeout(r, 1000))
          adb("pull", remote, file)
          quiet("adb", ["-s", id, "shell", "rm", remote])
        }
      }
      const child = spawn("xcrun", ["simctl", "io", id, "recordVideo", "--codec", "h264", "--force", file], { stdio: "ignore" })
      return async () => {
        child.kill("SIGINT")
        await new Promise((r) => child.on("exit", r))
      }
    },

    describe() {
      if (platform === "android") {
        const prop = (p) => quiet("adb", ["-s", id, "shell", "getprop", p]).trim()
        const avd = prop("ro.boot.qemu.avd_name") || prop("ro.kernel.qemu.avd_name")
        return `Emulator${avd ? ` (${avd})` : ""}, Android ${prop("ro.build.version.release")} (API ${prop("ro.build.version.sdk")}), ${prop("ro.product.cpu.abi")}`
      }
      const list = JSON.parse(sh("xcrun", ["simctl", "list", "devices", "--json"]))
      for (const [runtime, devices] of Object.entries(list.devices)) {
        const d = devices.find((x) => x.udid === id)
        if (d) return `Simulator, ${d.name}, ${runtime.replace(/^.*SimRuntime\./, "").replace(/-(\d+)-(\d+)$/, " $1.$2")}`
      }
      return `Simulator ${id}`
    },
  }
}

export function describeHost() {
  const model = quiet("sysctl", ["-n", "hw.model"]).trim()
  const chip = quiet("sysctl", ["-n", "machdep.cpu.brand_string"]).trim()
  const gb = Math.round(os.totalmem() / 2 ** 30)
  const macos = quiet("sw_vers", ["-productVersion"]).trim()
  const xcode = quiet("xcodebuild", ["-version"]).split("\n")[0]?.trim() ?? ""
  return { machine: `${model} (${chip}, ${gb} GB)`, os: `macOS ${macos}`, xcode }
}

export function loadAverage() {
  return os.loadavg()[0]
}

export const readJson = (file) => JSON.parse(readFileSync(file, "utf8"))
