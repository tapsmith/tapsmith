// What the harness knows about each tool: where its suite lives, the command that runs one
// scenario, which build of the app it needs, and how to read its version.
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

export const BENCH = path.resolve(import.meta.dirname, "..")
const suite = (name) => path.join(BENCH, "suites", name)
const pkgVersion = (dir, pkg) => {
  const file = path.join(dir, "node_modules", pkg, "package.json")
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).version : null
}

export const APP_ID = "dev.tapsmith.bench"

// A native arm64 JDK for Maestro (see its entry in TOOLS). BENCH_MAESTRO_JAVA_HOME overrides it.
const MAESTRO_JAVA_HOME = process.env.BENCH_MAESTRO_JAVA_HOME ?? "/opt/homebrew/opt/openjdk"
const javaProp = (settings, name) => settings.match(new RegExp(`^\\s*${name.replace(".", "\\.")} = (.*)$`, "m"))?.[1]?.trim() ?? "?"

// Every scenario, in the order the page shows them. `file` is the base name each suite uses.
export const SCENARIOS = [
  { id: "S1", file: "s1-launch", kind: "speed", title: "Launch to first assertion", description: "Cold app launch, then the first query." },
  { id: "S2", file: "s2-taps", kind: "speed", title: "20 sequential taps", description: "The round trip of one tap, twenty times." },
  { id: "S3", file: "s3-typing", kind: "speed", title: "Type 50 characters", description: "Text entry into a field." },
  { id: "S4", file: "s4-scroll", kind: "speed", title: "Scroll to row 420 of 500", description: "Finding an element in a virtualised list." },
  { id: "S5", file: "s5-navigation", kind: "speed", title: "10 tab switches, 5 pushes and 5 pops", description: "Waiting out screen transitions." },
  { id: "S6", file: "s6-async", kind: "speed", title: "Wait for slow content", description: "Content that arrives 2 s after a tap." },
  { id: "S7", file: "s7-permission", kind: "speed", title: "Accept a permission dialog", description: "A system dialog outside the app's own UI." },
  { id: "R1", file: "r1-carousel", kind: "reliability", title: "Taps beside an auto-paging carousel", description: "Taps a scroll can cancel." },
  { id: "R2", file: "r2-toast", kind: "reliability", title: "A toast shown for 1.5 s", description: "Seeing short-lived UI in time." },
  { id: "R3", file: "r3-keyboard", kind: "reliability", title: "A button the keyboard covers", description: "Dismissing the keyboard, then tapping what it covered." },
  { id: "R4", file: "r4-overlay", kind: "reliability", title: "A loading overlay", description: 'A "Please wait" overlay covers the button for 4 s and swallows taps.' },
  { id: "R5", file: "r5-pin", kind: "reliability", title: "A PIN pad that animates in", description: "Input during a transition." },
  { id: "J1", file: "j1-journey", kind: "journey", title: "Shop journey", description: "Sign in, search, pick options, check out: about 40 steps." },
  // Several of the tests above run by one command, as a suite would be: startup is paid once rather
  // than per file. J1 is listed last so its sign-in can't change the screens the others start
  // from, but only Tapsmith, Maestro and Appium keep that order: Detox, e2e and Mobilewright pick
  // their own, and can run J1 first.
  {
    id: "M1",
    files: ["s1-launch", "s2-taps", "s3-typing", "s5-navigation", "s6-async", "j1-journey"],
    kind: "suite",
    title: "Six tests in one run",
    description: "S1, S2, S3, S5, S6 and J1 run by one command, so startup is paid once.",
  },
]

// The base names of the files a scenario runs: one for most, several for a suite run.
export const scenarioFiles = (scenario) => scenario.files ?? [scenario.file]

const telemetryOff = { DO_NOT_TRACK: "1", TAPSMITH_TELEMETRY: "0", MAESTRO_CLI_NO_ANALYTICS: "1", E2E_TELEMETRY_DISABLED: "1", MOBILEWRIGHT_DISABLE_TELEMETRY: "1" }

const tapsmith = (trace) => ({
  id: trace ? "tapsmith-trace" : "tapsmith",
  name: trace ? "Tapsmith (tracing on)" : "Tapsmith",
  url: "https://tapsmith.dev",
  license: "Apache-2.0",
  highlight: true,
  dir: suite("tapsmith"),
  build: "plain",
  command: ({ scenario }) => ["npx", ["tapsmith", "test", ...scenarioFiles(scenario).map((f) => `tests/${f}.test.ts`), ...(trace ? ["--trace", "on"] : [])]],
  // An unreleased build (TAPSMITH_BENCH_LOCAL_STACK, see tapsmith.config.ts) is named by its commit:
  // its package.json still carries the last release's number.
  version: (run) => {
    const local = process.env.TAPSMITH_BENCH_LOCAL_STACK
    if (!local) return pkgVersion(suite("tapsmith"), "tapsmith")
    // The checkout may be a branch with main merged in: name the main commit its code comes from.
    const base = run("git", ["-C", local, "merge-base", "HEAD", "origin/main"]).trim()
    const sha = run("git", ["-C", local, "rev-parse", "--short=8", base]).trim()
    const released = JSON.parse(readFileSync(path.join(local, "packages", "tapsmith", "package.json"), "utf8")).version
    // The release commit itself is that release, even before it reaches npm.
    const tags = run("git", ["-C", local, "tag", "--points-at", base]).split("\n").map((t) => t.trim())
    if (tags.includes(`v${released}`)) return released
    return `main @ ${sha} (unreleased, after ${released})`
  },
})

export const TOOLS = [
  tapsmith(false),
  tapsmith(true),
  {
    id: "maestro",
    name: "Maestro",
    url: "https://maestro.dev",
    license: "Apache-2.0",
    highlight: false,
    dir: suite("maestro"),
    build: "plain",
    command: ({ scenario, device }) => ["maestro", ["--device", device, "test", ...scenarioFiles(scenario).map((f) => `${f}.yaml`)]],
    // Its driver's start can outlast the 15 s default on a busy machine; a longer limit costs nothing
    // when it starts in time.
    // Maestro is a JVM program: it runs on the first Java it finds, and on this Mac every system-wide
    // JDK is x86_64, which Rosetta translates (its own startup takes 4.7 s instead of 1.9 s). Point
    // it at a native arm64 JDK, as an Apple Silicon user's would be.
    // Its update check (a network call on every command) is off, as every tool's telemetry is.
    env: { MAESTRO_DRIVER_STARTUP_TIMEOUT: "180000", JAVA_HOME: MAESTRO_JAVA_HOME, MAESTRO_DISABLE_UPDATE_CHECK: "true" },
    version: (run) => {
      // -XshowSettings prints to stderr.
      const java = run("/bin/sh", ["-c", `"${path.join(MAESTRO_JAVA_HOME, "bin", "java")}" -XshowSettings:properties -version 2>&1`])
      return `${run("maestro", ["--version"]).trim()} (Java ${javaProp(java, "java.version")}, ${javaProp(java, "os.arch")})`
    },
  },
  {
    id: "appium",
    name: "Appium (WebdriverIO)",
    url: "https://appium.io",
    license: "Apache-2.0",
    highlight: false,
    dir: suite("appium"),
    build: "plain",
    command: ({ scenario }) => ["npx", ["wdio", "run", "wdio.conf.ts", ...scenarioFiles(scenario).flatMap((f) => ["--spec", `tests/${f}.e2e.ts`])]],
    version: () => {
      const dir = suite("appium")
      const drivers = path.join(dir, ".appium", "node_modules")
      const driver = (name) => pkgVersion(path.join(dir, ".appium"), name) ?? (existsSync(drivers) ? "?" : null)
      return `Appium ${pkgVersion(dir, "appium")}, WebdriverIO ${pkgVersion(dir, "webdriverio")}, UiAutomator2 ${driver("appium-uiautomator2-driver")}, XCUITest ${driver("appium-xcuitest-driver")}`
    },
  },
  {
    id: "detox",
    name: "Detox",
    url: "https://wix.github.io/Detox/",
    license: "MIT",
    highlight: false,
    dir: suite("detox"),
    build: "detox",
    // --reuse: the harness has already installed the build, as it does for every tool.
    command: ({ scenario, platform }) => ["npx", ["detox", "test", "-c", platform, "--reuse", ...scenarioFiles(scenario).map((f) => `e2e/${f}.test.js`)]],
    version: () => pkgVersion(suite("detox"), "detox"),
  },
  {
    id: "e2e",
    name: "e2e (TesterArmy)",
    url: "https://e2e.com",
    license: "Apache-2.0",
    highlight: false,
    dir: suite("e2e"),
    build: "plain",
    command: ({ scenario }) => ["npx", ["e2e", "run", ...scenarioFiles(scenario).map((f) => `tests/${f}.e2e.ts`)]],
    version: () => `e2e ${pkgVersion(suite("e2e"), "e2e")}, @e2e-dev/mobile ${pkgVersion(suite("e2e"), "@e2e-dev/mobile")}`,
  },
  {
    id: "mobilewright",
    name: "Mobilewright",
    url: "https://mobilewright.dev",
    license: "Apache-2.0",
    highlight: false,
    dir: suite("mobilewright"),
    build: "plain",
    command: ({ scenario }) => ["npx", ["mobilewright", "test", ...scenarioFiles(scenario).map((f) => `tests/${f}.test.ts`)]],
    version: () => pkgVersion(suite("mobilewright"), "mobilewright"),
  },
]

export const TOOL_ENV = telemetryOff

// Scenarios a tool can't do, from its suite's unsupported.json.
export function unsupportedFor(tool) {
  const file = path.join(tool.dir, "unsupported.json")
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []
}

export function appBuild(platform, variant) {
  const dir = path.join(BENCH, "app", "build", variant === "detox" ? `${platform}-detox` : platform)
  return platform === "android" ? path.join(dir, "app-release.apk") : path.join(dir, "TapsmithBench.app")
}
