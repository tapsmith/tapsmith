/**
 * `tapsmith doctor` — system health check for Tapsmith dependencies.
 *
 * Runs a non-interactive checklist of core, platform-specific, and network
 * capture prerequisites. Each check is wrapped in try/catch so one failure
 * doesn't prevent subsequent checks from running.
 *
 * Exit code 0 when all checks pass (warnings are OK), 1 when any hard error.
 * The --json schema is documented in docs/api-reference.md (CLI → JSON output).
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findDaemonBin } from './daemon-bin.js';
import { findAgentApk, findAgentTestApk, missingAndroidAgentAdvice, type AndroidAgentAdvice } from './agent-resolve.js';
import { formatJson, jsonError, stripAnsi, type JsonCheck } from './cli-json.js';
import { PLAY_IMAGE_CAPTURE_EFFECT, avdCaptureSupport, captureAvdFix, scanAvdImageTags, type AvdImageInfo } from './avd-images.js';
import { parseSimctlDevicesJson, runningAvds, scanAndroidDevices, simulatorChoices, tryExec } from './env-scan.js';
import { androidUnusableDeviceFix, parseAdbDevicesOutput, type AdbDevice } from './adb-devices.js';
import { isTapsmithNotInstalledError, primaryDevicePin, resolveDeviceGroup, resolveDeviceStrategy, type TapsmithConfig } from './config.js';
import { MIN_NODE_VERSION, isSupportedNodeVersion } from './node-runtime.js';
import { emulatorNotFoundMessage, getRunningAvdName, resolveEmulatorBinary, type EmulatorBinary } from './emulator.js';
import { hostArch, nodeUnderRosetta, ROSETTA_NODE_FIX } from './host-arch.js';
import { adbFromSdkDetail, adbMissingFix, androidHomeUnsetFix, XCODE_FIX } from './toolchain.js';
import { mitmproxyRedirectorSource } from './setup-ios.js';
import { readIosAppInfo, type IosAppInfo } from './ios-app-bundle.js';
import { isSimulatorUdid } from './ios-devicectl.js';
import { isYarnPnp, YARN_PNP_FIX } from './yarn-pnp.js';
import { appIdProblem } from './app-id.js';
import { appPresence, buildFirstStep } from './app-presence.js';
import { missingConfigFix } from './missing-config.js';
import { findAgentsSection } from './agent-plugins.js';

// ─── ANSI helpers ───

const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const RESET = '\x1b[0m';

const bold = (s: string): string => `${BOLD}${s}${RESET}`;
const dim = (s: string): string => `${DIM}${s}${RESET}`;
const green = (s: string): string => `${GREEN}${s}${RESET}`;
const yellow = (s: string): string => `${YELLOW}${s}${RESET}`;
const red = (s: string): string => `${RED}${s}${RESET}`;

// ─── Check result tracking ───

/** One check. Match on `id`: `label` may hold values (a version, a count) and its wording may change. */
export type CheckEntry = JsonCheck;

export type CheckList = CheckEntry[];

export interface DoctorInventory {
  avds: string[];
  simulators: Array<{ name: string; udid: string; state: string; runtime: string }>;
  connectedDevices: Array<{ serial: string; state: string }>;
}

export interface DoctorJson {
  ok: boolean;
  checks: CheckEntry[];
  inventory: DoctorInventory;
}

function plainCheck(check: CheckEntry): CheckEntry {
  const plain: CheckEntry = {
    ...check,
    label: stripAnsi(check.label),
  };
  if (check.detail !== undefined) plain.detail = stripAnsi(check.detail);
  if (check.fix !== undefined) plain.fix = stripAnsi(check.fix);
  return plain;
}

export function buildDoctorJson(checks: CheckList, inventory: DoctorInventory): DoctorJson {
  return {
    ok: !checks.some((c) => c.status === 'fail'),
    checks: checks.map(plainCheck),
    inventory,
  };
}

// Bundles the accumulating check list with whether to echo each check to
// stdout (suppressed in --json mode so stdout stays machine-clean). Passed
// explicitly rather than via module state so runDoctor is reentrant —
// concurrent or sequential invocations never share print state.
interface Reporter {
  checks: CheckList;
  print: boolean;
  /** Output of each command `run` has executed, null when it failed. */
  cache: Map<string, string | null>;
}

/**
 * Runs a command once per report: the planning, the checks and the inventory
 * all read the same `adb devices` / `simctl` output instead of re-executing
 * it. Undefined when the command failed or is not installed.
 */
const RUN_TIMEOUT_MS = 30_000;

function run(report: Reporter, cmd: string, args: string[]): string | undefined {
  const key = [cmd, ...args].join('\0');
  if (!report.cache.has(key)) {
    let out: string | null;
    try {
      // Bounded: a wedged adb server or CoreSimulator must not hang doctor.
      out = execFileSync(cmd, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: RUN_TIMEOUT_MS });
    } catch {
      out = null;
    }
    report.cache.set(key, out);
  }
  return report.cache.get(key) ?? undefined;
}

/** A dimmed line under a section heading saying why its checks did not run. */
function note(report: Reporter, text: string): void {
  if (report.print) console.log(dim(`  – ${text}`));
}

/** A check's line in the text output: the label, then its detail dimmed in parentheses. */
export function checkLine(label: string, detail: string | undefined): string {
  return detail ? `${label} ${dim(`(${detail})`)}` : label;
}

function record(report: Reporter, entry: CheckEntry): void {
  // Always the documented key order, and optional keys left out of the JSON
  // rather than printed as null.
  const ordered: CheckEntry = { id: entry.id, status: entry.status, label: entry.label };
  // An empty detail or fix is no detail or fix, in the JSON as in checkLine.
  if (entry.detail) ordered.detail = entry.detail;
  if (entry.fix) ordered.fix = entry.fix;
  report.checks.push(ordered);
}

function pass(report: Reporter, id: string, label: string, detail?: string): void {
  record(report, { status: 'pass', id, label, detail });
  if (report.print) console.log(`  ${green('✓')} ${checkLine(label, detail)}`);
}

function warn(report: Reporter, id: string, label: string, fix?: string, detail?: string): void {
  record(report, { status: 'warn', id, label, detail, fix });
  if (report.print) {
    console.log(`  ${yellow('⚠')} ${checkLine(label, detail)}`);
    if (fix) console.log(dim(fixLine(fix)));
  }
}

/** A fix under its check, each of its lines indented under the arrow. */
function fixLine(fix: string): string {
  return `    ↳ ${fix.replace(/\n/g, '\n      ')}`;
}

function fail(report: Reporter, id: string, label: string, fix?: string, detail?: string): void {
  record(report, { status: 'fail', id, label, detail, fix });
  if (report.print) {
    console.log(`  ${red('✗')} ${checkLine(label, detail)}`);
    if (fix) console.log(dim(fixLine(fix)));
  }
}

// ─── Individual checks ───

function checkNodeVersion(report: Reporter): void {
  try {
    const version = process.versions.node;
    if (isSupportedNodeVersion(version)) {
      pass(report, 'node', `Node.js ${version}`);
    } else {
      fail(report, 'node', `Node.js ${version} — requires >= ${MIN_NODE_VERSION}`, `Install Node.js ${MIN_NODE_VERSION} or newer (https://nodejs.org)`);
    }
  } catch {
    fail(report, 'node', 'Node.js version check failed', `Install Node.js ${MIN_NODE_VERSION} or newer (https://nodejs.org)`);
  }
}

/**
 * An x64 Node on Apple Silicon (PILOT-559). Tapsmith picks arm64 simulator
 * agents and emulator images anyway, but npm installed the x64 builds of its
 * packages, which run translated, and the prebuilt simulator agent among
 * them cannot run on arm64 simulators. Nothing to say for a native Node.
 */
function checkNodeArch(report: Reporter): void {
  if (!nodeUnderRosetta()) return;
  warn(report, 'node-arch',
    'Node.js is x64, running under Rosetta on Apple Silicon — Tapsmith\'s packages run translated and the prebuilt iOS simulator agent cannot be used',
    ROSETTA_NODE_FIX);
}

/**
 * Yarn Plug'n'Play (PILOT-560): `test`, `verify` and `mcp-server` refuse to
 * run there, so say so before the user gets that far.
 */
function checkYarnPnp(report: Reporter): void {
  if (!isYarnPnp()) return;
  fail(report, 'yarn-pnp', "Yarn Plug'n'Play install — Tapsmith can't run tests from zip archives", YARN_PNP_FIX);
}

function checkDaemonBin(report: Reporter): void {
  try {
    const bin = findDaemonBin();
    pass(report, 'daemon', 'Tapsmith daemon found', bin);
  } catch {
    fail(report, 'daemon', 'Tapsmith daemon not found — try reinstalling: npm install tapsmith', 'Reinstall tapsmith: npm install tapsmith (or set TAPSMITH_DAEMON_BIN)');
  }
}

/**
 * Whether there is a config file, found exactly as `loadConfig` finds it:
 * `-c` when given, else every supported name in the working directory. A
 * `-c` path that does not exist is left to the `config-load` failure. With a
 * config, the next check is whether coding agents get Tapsmith's section.
 */
function checkConfigFile(report: Reporter, configFile: string | undefined, cli: string, findConfigFile: (dir: string, file?: string) => string | undefined): void {
  try {
    const found = findConfigFile(process.cwd(), configFile);
    if (found && fs.existsSync(found)) {
      pass(report, 'config', 'Config file found', path.relative(process.cwd(), found) || found);
      checkAgentsMd(report, path.dirname(path.resolve(found)), cli);
    } else if (!configFile) {
      warn(report, 'config', 'No tapsmith.config.ts (or .js, .mjs) found in current directory', missingConfigFix(process.cwd(), cli));
    }
  } catch {
    warn(report, 'config', 'Could not check for config file');
  }
}

/**
 * Whether the project's coding agents get Tapsmith's instructions. A
 * hand-written config skips init, and with it the AGENTS.md section
 * (PILOT-1442). Looks from the working directory, where the fix writes, and
 * from the config's folder.
 */
function checkAgentsMd(report: Reporter, configDir: string, cli: string): void {
  const cwd = process.cwd();
  const found = findAgentsSection(cwd) ?? findAgentsSection(configDir);
  if (found) {
    pass(report, 'agents-md', 'Tapsmith section for coding agents found', path.relative(cwd, found));
  } else {
    warn(report, 'agents-md',
      'No Tapsmith section in AGENTS.md or CLAUDE.md, so coding agents don\'t get how to find locators, run and debug tests',
      `Run: ${cli} init --agents-md-only (adds the section to AGENTS.md and leaves the config alone)`);
  }
}

// ─── Android checks ───

/** Passes with the version, or reports the missing adb (see `planPlatforms`) and returns false. */
function checkAdb(report: Reporter, required: boolean, targeted: boolean): boolean {
  const versionOutput = run(report, 'adb', ['--version']);
  if (versionOutput !== undefined) {
    const versionMatch = versionOutput.match(/Version\s+([\d.]+)/);
    const version = versionMatch ? versionMatch[1] : 'unknown';
    // Found in an SDK rather than on PATH (PILOT-516): say where, since the user's shell still lacks it.
    pass(report, 'adb', `ADB ${version}`, adbFromSdkDetail());
    return true;
  }
  // Install an SDK, install platform-tools, or add them to PATH: whichever is missing.
  const fix = adbMissingFix();
  if (required) fail(report, 'adb', 'ADB not found on PATH', fix);
  else if (targeted) warn(report, 'adb', 'ADB not found on PATH — the config\'s Android projects cannot run on this machine', `${fix}. Meanwhile, select the other projects with --project`);
  else warn(report, 'adb', 'ADB not found on PATH — Android checks skipped', `To test on Android: ${fix}`);
  return false;
}

/** The Android SDK variable doctor reports: ANDROID_HOME, else the older ANDROID_SDK_ROOT. */
export function androidSdkVariable(env: NodeJS.ProcessEnv): { name: string; path: string } | undefined {
  if (env.ANDROID_HOME) return { name: 'ANDROID_HOME', path: env.ANDROID_HOME };
  if (env.ANDROID_SDK_ROOT) return { name: 'ANDROID_SDK_ROOT', path: env.ANDROID_SDK_ROOT };
  return undefined;
}

function checkAndroidHome(report: Reporter): void {
  try {
    const sdk = androidSdkVariable(process.env);
    if (sdk) {
      pass(report, 'android-home', sdk.name, sdk.path);
    } else {
      warn(report, 'android-home', 'ANDROID_HOME not set', androidHomeUnsetFix());
    }
  } catch {
    warn(report, 'android-home', 'Could not check ANDROID_HOME');
  }
}

export interface AndroidDevicesSummary {
  status: 'pass' | 'warn' | 'fail';
  label: string;
  detail?: string;
  fix?: string;
}

/** The AVDs Tapsmith would boot for this config, and whether it can: their absence on disk, and the emulator binary. */
export interface AvdSelfLaunch {
  avds: readonly string[];
  missing: readonly string[];
  emulatorFound: boolean;
}

/**
 * Judge `adb devices`: a device adb lists but cannot use (unauthorized,
 * offline, no permissions) is named with its state and the fix, never
 * counted as "no devices" — the inventory lists it, so doctor must too.
 */
export function summarizeAndroidDevices(devices: AdbDevice[], launch?: AvdSelfLaunch): AndroidDevicesSummary {
  const ready = devices.filter((d) => d.state === 'device');
  const unusable = devices.filter((d) => d.state !== 'device');
  const unusableList = unusable.map((d) => `${d.serial} (${d.state})`).join(', ');
  const readyLabel = `${ready.length} device${ready.length === 1 ? '' : 's'} connected`;
  if (ready.length > 0 && unusable.length === 0) {
    return { status: 'pass', label: readyLabel, detail: ready.map((d) => d.serial).join(', ') };
  }
  if (unusable.length > 0) {
    const fix = unusable.map((d) => androidUnusableDeviceFix(d.state, d.serial)).filter((f, i, arr) => arr.indexOf(f) === i).join('; ');
    // A usable device beside it keeps tests running, so still only a warning;
    // but the broken one is named with its fix — it may be the one wanted.
    return ready.length > 0
      ? { status: 'warn', label: `${readyLabel}, ${unusable.length} not usable`, detail: `${ready.map((d) => d.serial).join(', ')}; not usable: ${unusableList}`, fix }
      : {
        status: 'warn',
        label: `${unusable.length} Android device${unusable.length === 1 ? ' is' : 's are'} attached but not usable`,
        detail: unusableList,
        fix,
      };
  }
  // Nothing to start by hand when Tapsmith boots the configured AVD itself —
  // once the AVD exists. Without an emulator binary, the android-emulator row
  // beside this one says so, and this one stays the plain warning.
  if (launch && launch.avds.length > 0 && launch.emulatorFound) {
    if (launch.missing.length > 0) {
      return {
        status: 'warn',
        label: `No Android devices connected, and ${launch.missing.join(', ')} ${launch.missing.length === 1 ? 'is' : 'are'} not on this machine for Tapsmith to launch`,
        fix: `Run: ${launch.missing.map((name) => `npx tapsmith create-avd --name ${name}`).join(' && ')}`,
      };
    }
    return { status: 'pass', label: `No Android device running — Tapsmith launches ${launch.avds.join(', ')} when a run needs it` };
  }
  return { status: 'warn', label: 'No Android devices connected', fix: 'Start an emulator or connect a device with USB debugging enabled' };
}

/**
 * The AVDs Tapsmith boots itself, when that covers every Android scope (each
 * names an `avd` with `launchEmulators` on and pins no primary device, which a
 * run would use as given); empty when any Android scope needs a device
 * someone else starts.
 */
function selfLaunchedAvds(scopes: readonly TapsmithConfig[]): string[] {
  const android = scopes.filter((scope) => scopePlatform(scope) === 'android');
  if (android.length === 0 || android.some((scope) => !scope.avd || scope.launchEmulators === false || primaryDevicePin(scope) !== undefined)) return [];
  return [...new Set(android.map((scope) => scope.avd as string))];
}

/** What launching `avds` needs on this machine: the AVDs on disk and the emulator binary. */
function avdSelfLaunch(avds: readonly string[]): AvdSelfLaunch | undefined {
  if (avds.length === 0) return undefined;
  try {
    const onDisk = new Set(scanAvdImageTags().map((a) => a.name));
    return { avds, missing: avds.filter((name) => !onDisk.has(name)), emulatorFound: resolveEmulatorBinary().found };
  } catch {
    return undefined;
  }
}

function checkConnectedDevices(report: Reporter, scopes: readonly TapsmithConfig[]): void {
  const output = run(report, 'adb', ['devices']);
  if (output === undefined) {
    warn(report, 'android-devices', 'Could not list Android devices', 'Run `adb devices` to see the error; `adb kill-server` restarts a stuck adb server');
    return;
  }
  const devices = parseAdbDevicesOutput(output);
  // Only consulted with nothing attached, so the scans run only then.
  const launch = devices.length === 0 ? avdSelfLaunch(selfLaunchedAvds(scopes)) : undefined;
  const summary = summarizeAndroidDevices(devices, launch);
  if (summary.status === 'pass') pass(report, 'android-devices', summary.label, summary.detail);
  else warn(report, 'android-devices', summary.label, summary.fix, summary.detail);
}

/** The install command, and where to run it when that is not here. */
function agentInstallFix(advice: AndroidAgentAdvice): string {
  return advice.where ? `${advice.install} (in ${advice.where})` : advice.install;
}

/**
 * The Android agent APKs the runner would hand the daemon. Missing ones get
 * the reason and the project's own install command (PILOT-709: pnpm 11+
 * skipped the package, and the old advice was `npm install` regardless).
 */
async function checkAgentApks(report: Reporter, projectDir: string): Promise<void> {
  try {
    const apk = findAgentApk();
    const testApk = findAgentTestApk();
    if (apk && testApk) {
      pass(report, 'android-agent', 'Android agent', apk.includes(path.join('@tapsmith', 'agent-android')) ? '@tapsmith/agent-android' : 'monorepo build');
      return;
    }
    const advice = await missingAndroidAgentAdvice(projectDir);
    if (apk || testApk) {
      warn(report, 'android-agent', 'Android agent incomplete — one APK found but not both', agentInstallFix(advice));
    } else {
      warn(report, 'android-agent', `Android agent not found — ${advice.why}`, agentInstallFix(advice));
    }
  } catch {
    warn(report, 'android-agent', 'Could not locate Android agent');
  }
}

/** One `app-apk` row for every APK the config installs, so a consumer matching on the id reads the verdict. */
function checkAppApk(report: Reporter, config: TapsmithConfig | undefined, required: boolean): void {
  if (!config) return;
  try {
    const apks = [...new Set(configAndroidApks(config).map((apk) => path.resolve(config.rootDir ?? process.cwd(), apk)))];
    if (apks.length === 0) return;
    const missing = apks.filter((apk) => !fs.existsSync(apk));
    if (missing.length === 0) {
      pass(report, 'app-apk', `App APK${apks.length === 1 ? '' : 's'} exist${apks.length === 1 ? 's' : ''}`, apks.map((apk) => path.basename(apk)).join(', '));
    } else {
      // A mixed config's machine may run only its iOS projects (see planPlatform).
      const mark = required ? fail : warn;
      mark(report, 'app-apk', `App APK not found at ${missing.join(', ')}`, 'Build your app APK, or fix the apk path in your Tapsmith config');
    }
  } catch {
    warn(report, 'app-apk', 'Could not check app APK path');
  }
}

// ─── App build (PILOT-1533) ───

/**
 * One `app-build` row for the Android scopes that name a `package` but no
 * `apk`: Tapsmith installs nothing for them, so their app must already be on
 * the device. Installed on a device the run could use: a pass (a
 * package-only config is legitimate). On none of them: an error, since the
 * run stops at its install step there (it runs only with adb, as `app-apk`
 * fails then too), whose fix is the one build step. No device to ask, or
 * none that could answer: a warning with the same fix, since doctor cannot
 * tell.
 */
function checkAppBuild(report: Reporter, scopes: readonly TapsmithConfig[], cli: string, configFile?: string): void {
  const packageOnly = scopes.filter((scope) => scopePlatform(scope) === 'android' && scope.package && !scope.apk);
  if (packageOnly.length === 0) return;
  try {
    const output = run(report, 'adb', ['devices']);
    // With the AVD each emulator runs: an avd-only scope runs on its AVD alone.
    const connected = output === undefined ? [] : scanAndroidDevices(output, getRunningAvdName, () => []);
    const rows: Array<{ status: 'pass' | 'warn' | 'fail'; label: string; fix?: string }> = [];
    const seen = new Set<string>();
    for (const scope of packageOnly) {
      const pkg = scope.package as string;
      // Only the devices the run could use, as it picks them: the pinned
      // device, else the emulators running the scope's AVD under avd-only,
      // else any connected device.
      const pin = primaryDevicePin(scope);
      const avdOnly = !pin && !!scope.avd && resolveDeviceStrategy(scope) === 'avd-only';
      const targets = connected
        .filter((d) => (pin ? d.serial === pin : avdOnly ? d.avd === scope.avd : true))
        .map((d) => d.serial);
      const key = `${pkg}\0${targets.join(',')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const presence = appPresence('android', pkg, targets);
      const fix = buildFirstStep('android', { rootDir: scope.rootDir ?? process.cwd(), cli, configFile }).sentence;
      if (presence.installedOn.length > 0) {
        rows.push({ status: 'pass', label: `${pkg} installed on ${presence.installedOn.join(', ')}` });
      } else if (targets.length === 0) {
        const none = pin ? `${pin}, the config's device, is not connected`
          : avdOnly ? `no emulator running AVD ${scope.avd} is connected` : 'no Android device is connected';
        rows.push({ status: 'warn', label: `No app build configured — the config has no apk, and ${none} to check for ${pkg}`, fix });
      } else if (presence.unknown.length === 0) {
        rows.push({ status: 'fail', label: `No app build configured — the config has no apk, and ${pkg} isn't installed on ${presence.absentFrom.join(', ')}`, fix });
      } else {
        rows.push({ status: 'warn', label: `No app build configured — the config has no apk, and Tapsmith could not tell whether ${pkg} is installed on ${presence.unknown.join(', ')}`, fix });
      }
    }
    const label = rows.map((r) => r.label).join('; ');
    const fix = [...new Set(rows.flatMap((r) => (r.fix ? [r.fix] : [])))].join(' ');
    if (rows.some((r) => r.status === 'fail')) fail(report, 'app-build', label, fix);
    else if (rows.some((r) => r.status === 'warn')) warn(report, 'app-build', label, fix);
    else pass(report, 'app-build', label, 'no apk set: Tapsmith launches the build already there');
  } catch {
    warn(report, 'app-build', 'Could not check whether the app is installed');
  }
}

// ─── Emulator binary (PILOT-417) ───

/** An Android scope's AVD and whether Tapsmith will launch it (`launchEmulators`, on by default with `avd`). */
export interface AvdLaunch {
  avd: string;
  launch: boolean;
}

/**
 * Judge the emulator binary for the configured AVDs. Missing is a failure
 * when Tapsmith will launch one — the run would otherwise wait out the boot
 * timeout for a process that never started — and a warning when only an
 * already-running emulator is used (`launchEmulators: false`), or when this
 * machine is not expected to run the Android projects (`required` false).
 */
export function summarizeEmulatorBinary(bin: EmulatorBinary, avds: AvdLaunch[], required: boolean): AndroidDevicesSummary {
  if (bin.found) {
    return { status: 'pass', label: 'Android emulator found', detail: path.isAbsolute(bin.command) ? bin.command : `${bin.command} (on PATH)` };
  }
  const launched = avds.filter((a) => a.launch).map((a) => a.avd);
  const names = [...new Set((launched.length > 0 ? launched : avds.map((a) => a.avd)))].join(', ');
  const detail = `tried: ${bin.tried.join(', ')}`;
  const fix = emulatorNotFoundMessage(bin.tried);
  if (launched.length === 0) {
    return { status: 'warn', label: `Android emulator not found — only an already-running emulator of ${names} can be used (launchEmulators is off)`, detail, fix };
  }
  return { status: required ? 'fail' : 'warn', label: `Android emulator not found — Tapsmith cannot launch ${names}`, detail, fix };
}

function checkEmulatorBinary(report: Reporter, avds: AvdLaunch[], required: boolean): void {
  if (avds.length === 0) return;
  try {
    const summary = summarizeEmulatorBinary(resolveEmulatorBinary(), avds, required);
    if (summary.status === 'pass') pass(report, 'android-emulator', summary.label, summary.detail);
    else if (summary.status === 'warn') warn(report, 'android-emulator', summary.label, summary.fix, summary.detail);
    else fail(report, 'android-emulator', summary.label, summary.fix, summary.detail);
  } catch {
    warn(report, 'android-emulator', 'Could not check for the Android emulator');
  }
}

// ─── AVD system image check ───

export interface AvdImageSummary {
  status: 'pass' | 'warn';
  label: string;
  detail?: string;
  fix?: string;
}

/**
 * Judge the scanned AVDs for HTTPS-capture capability.
 *
 * When the tapsmith config names an `avd`, that AVD is what test runs will
 * actually boot, so the verdict follows it: a capture-capable configured AVD
 * passes even if unrelated Play-image AVDs exist on the machine (they're
 * mentioned as context, not warned about). Without a configured AVD, any
 * Play-image AVD produces a warning since Tapsmith may pick up a matching
 * running emulator.
 */
export function summarizeAvdImages(avds: AvdImageInfo[], configuredAvd?: string | string[], running: readonly string[] = []): AvdImageSummary | undefined {
  const playStore = avds.filter((a) => avdCaptureSupport(a) === 'play-image');
  const unreadable = avds.filter((a) => avdCaptureSupport(a) === 'unknown');

  const configuredNames = (Array.isArray(configuredAvd) ? configuredAvd : configuredAvd ? [configuredAvd] : [])
    .filter((name, i, arr) => arr.indexOf(name) === i);
  // With no AVDs and nothing configured there is nothing to judge — but a
  // configured AVD on an AVD-less machine must still be reported as missing.
  if (avds.length === 0 && configuredNames.length === 0) return undefined;
  if (configuredNames.length > 0) {
    const missing = configuredNames.filter((name) => !avds.some((a) => a.name === name));
    const configured = avds.filter((a) => configuredNames.includes(a.name));
    const configuredPlay = configured.filter((a) => avdCaptureSupport(a) === 'play-image');
    const configuredUnreadable = configured.filter((a) => avdCaptureSupport(a) === 'unknown');
    const issues: string[] = [
      ...missing.map((name) => `Configured AVD ${name} not found on this machine`),
      ...configuredPlay.map((a) => `Configured AVD ${a.name} uses a Google Play system image — ${PLAY_IMAGE_CAPTURE_EFFECT}`),
      ...configuredUnreadable.map((a) => `Could not read the system image tag of configured AVD ${a.name}`),
    ];
    if (issues.length > 0) {
      // Every fix is non-destructive (PILOT-404): a missing AVD is created
      // under its configured name (nothing exists to overwrite), and an
      // existing AVD that can't capture is never recreated in place — that
      // would wipe its data — so the fix points `avd` elsewhere instead.
      const fixes: string[] = [];
      if (missing.length > 0) fixes.push(`Run: ${missing.map((name) => `npx tapsmith create-avd --name ${name}`).join(' && ')}`);
      const bad = [...configuredPlay, ...configuredUnreadable];
      if (bad.length > 0) {
        fixes.push(captureAvdFix(avds, { replacing: bad.map((a) => a.name), apiLevel: bad[0].apiLevel, reserved: missing }));
      }
      return {
        status: 'warn',
        label: issues.join('; '),
        fix: fixes.join('; '),
      };
    }
    const otherPlay = playStore.filter((a) => !configuredNames.includes(a.name));
    const context = otherPlay.length > 0
      ? `; ${otherPlay.length} other AVD${otherPlay.length === 1 ? '' : 's'} on this machine use${otherPlay.length === 1 ? 's' : ''} a Play image (${otherPlay.map((a) => a.name).join(', ')})`
      : '';
    const tags = configured.map((a) => a.tagId).filter((t, i, arr) => arr.indexOf(t) === i).join(', ');
    return {
      status: 'pass',
      label: `Configured AVD${configuredNames.length === 1 ? '' : 's'} ${configuredNames.join(', ')} support${configuredNames.length === 1 ? 's' : ''} HTTPS capture`,
      detail: `${tags}${context}`,
    };
  }

  if (playStore.length > 0) {
    const capable = avds.length - playStore.length - unreadable.length;
    const context = capable > 0 ? `; ${capable} other AVD${capable === 1 ? ' is' : 's are'} capture-capable` : '';
    return {
      status: 'warn',
      label: `${playStore.length} of ${avds.length} AVD${avds.length === 1 ? '' : 's'} use${playStore.length === 1 ? 's' : ''} a Google Play system image — ${PLAY_IMAGE_CAPTURE_EFFECT}`,
      detail: `${playStore.map((a) => a.name).join(', ')}${context}`,
      // The AVD `init` would write (PILOT-1201): a running one, else the
      // newest capable one. The Play image's API level only names the AVD
      // to create when none is capable.
      fix: captureAvdFix(avds, avds.some((a) => avdCaptureSupport(a) === 'capable') ? { running } : { apiLevel: playStore[0].apiLevel }),
    };
  }

  // Don't silently vouch for AVDs whose config.ini couldn't be read.
  const detail = unreadable.length > 0
    ? `${avds.length - unreadable.length} of ${avds.length} AVDs verified — could not read: ${unreadable.map((a) => a.name).join(', ')}`
    : `${avds.length} AVD${avds.length === 1 ? '' : 's'} checked`;
  return { status: 'pass', label: 'AVD system images support HTTPS capture', detail };
}

/** The AVDs of the running emulators no other Tapsmith session holds, as init reads them. */
function runningAvdNames(report: Reporter): string[] {
  const devices = run(report, 'adb', ['devices']);
  return devices ? runningAvds(scanAndroidDevices(devices)) : [];
}

function checkAvdImages(report: Reporter, configuredAvd?: string | string[]): void {
  try {
    const summary = summarizeAvdImages(scanAvdImageTags(), configuredAvd, runningAvdNames(report));
    if (!summary) return;
    if (summary.status === 'pass') {
      pass(report, 'avd-images', summary.label, summary.detail);
    } else {
      warn(report, 'avd-images', summary.label, summary.fix, summary.detail);
    }
  } catch {
    warn(report, 'avd-images', 'Could not check AVD system images');
  }
}

// ─── No usable platform ───

/** The machine has neither platform's toolchain, so no test can run (PILOT-558). */
function checkNoPlatform(report: Reporter): void {
  if (process.platform === 'darwin') {
    fail(report, 'no-platform', 'Neither Android nor iOS tests can run on this machine: ADB is not on PATH and Xcode is not installed',
      `Set up at least one. Android: ${adbMissingFix()}. iOS: ${XCODE_FIX}`);
  } else {
    fail(report, 'no-platform', 'Android tests cannot run on this machine, and iOS testing needs macOS: ADB is not on PATH',
      adbMissingFix());
  }
}

// ─── iOS checks ───

/** Passes with the version, or reports the missing Xcode (see `planPlatforms`) and returns false. */
function checkXcode(report: Reporter, required: boolean, targeted: boolean): boolean {
  const output = run(report, 'xcodebuild', ['-version']);
  if (output !== undefined) {
    const versionMatch = output.match(/Xcode\s+(\S+)/);
    const version = versionMatch ? versionMatch[1] : 'unknown';
    pass(report, 'xcode', `Xcode ${version}`);
    return true;
  }
  if (required) fail(report, 'xcode', 'Xcode not installed', XCODE_FIX);
  else if (targeted) warn(report, 'xcode', 'Xcode not installed — the config\'s iOS projects cannot run on this machine', `${XCODE_FIX}. Meanwhile, select the other projects with --project`);
  else warn(report, 'xcode', 'Xcode not installed — iOS checks skipped', `To test on iOS: ${XCODE_FIX}`);
  return false;
}

/**
 * The iOS simulators in `xcrun simctl list devices available -j` output,
 * counted as init counts them (`simulatorChoices`: iOS runtimes only, no
 * Tapsmith worker clones, one per name), so doctor and init agree on "none"
 * (PILOT-777). Undefined when the output is not simctl's device JSON.
 */
function countIosSimulators(simctlJson: string): number | undefined {
  let data: unknown;
  try {
    data = JSON.parse(simctlJson);
  } catch {
    return undefined;
  }
  const devices = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)['devices'] : undefined;
  if (typeof devices !== 'object' || devices === null || Array.isArray(devices)) return undefined;
  return simulatorChoices(parseSimctlDevicesJson(simctlJson)).length;
}

/**
 * Xcode 26+ installs without the iOS simulator runtime (a separate
 * download), which leaves simctl working with nothing to boot.
 */
const NO_SIMULATOR_FIX = 'Install the iOS simulator runtime: Xcode → Settings → Components, or run: xcodebuild -downloadPlatform iOS. '
  + 'If it is installed, create a simulator in Xcode → Window → Devices and Simulators';

/**
 * `required`: the config targets iOS, so a failing simctl is an error.
 * `named`: whether an iOS scope names a `simulator` to run on, and if so
 * whether this machine must run it (`planPlatform`'s `required`). Having no
 * simulator is an error only then: an iOS config without one may run on a
 * physical device (docs/ios-physical-devices.md), and a mixed config whose
 * Android projects run here is let off as for a missing Xcode.
 */
function checkSimctl(report: Reporter, required: boolean, named: 'required' | 'optional' | 'none'): void {
  const output = run(report, 'xcrun', ['simctl', 'list', 'devices', 'available', '-j']);
  if (output !== undefined) {
    const count = countIosSimulators(output);
    if (count === undefined) {
      warn(report, 'simctl', 'Could not read the iOS simulator list', 'Run: xcrun simctl list devices available to see it');
    } else if (count > 0) {
      pass(report, 'simctl', 'iOS simulators available', `${count} iOS simulator${count === 1 ? '' : 's'}`);
    } else if (named === 'required') {
      fail(report, 'simctl', 'No iOS simulators available', NO_SIMULATOR_FIX);
    } else if (named === 'optional') {
      warn(report, 'simctl', 'No iOS simulators available — the config\'s iOS simulator projects cannot run on this machine', `${NO_SIMULATOR_FIX}. Meanwhile, select the other projects with --project`);
    } else {
      warn(report, 'simctl', 'No iOS simulators available', NO_SIMULATOR_FIX);
    }
    return;
  }
  // It fails for a missing command-line tools install, but also for a slow or
  // wedged CoreSimulator, so the fix starts with seeing the real error.
  const label = 'xcrun simctl failed or timed out';
  const fix = 'Run: xcrun simctl list devices to see the error (xcode-select --install if the command-line tools are missing)';
  if (required) fail(report, 'simctl', label, fix);
  else warn(report, 'simctl', label, fix);
}

/**
 * Each distinct `simulator` the config's iOS scopes boot, with the projects
 * that name it. A scope whose every device is pinned is left out: the run
 * never looks its `simulator` up (a pinned device hosts one worker, and every
 * group member has its device).
 */
function configuredSimulators(scopes: TapsmithConfig[], projects: Array<string | undefined>): Map<string, string[]> {
  const bySimulator = new Map<string, string[]>();
  scopes.forEach((scope, i) => {
    if (scopePlatform(scope) !== 'ios' || !scope.simulator) return;
    if (resolveDeviceGroup(scope).every((e) => e.device)) return;
    const names = bySimulator.get(scope.simulator) ?? [];
    const project = projects[i];
    if (project !== undefined) names.push(project);
    bySimulator.set(scope.simulator, names);
  });
  return bySimulator;
}

/** How many of this Mac's simulators a not-found fix lists, best first. */
const MAX_LISTED_SIMULATORS = 12;

/**
 * Looks each configured simulator up as the runner does (`findSimulator`):
 * an exact UDID, else an exact name, among the available simulators of any
 * runtime — a booted one of that name first, else the first simctl lists.
 * Nothing to add when simctl failed or lists no iOS simulator: the `simctl`
 * row already says so. `required`: as `checkSimctl`'s `named` — a mixed
 * config whose Android projects run here only warns.
 */
function checkConfiguredSimulators(report: Reporter, configured: Map<string, string[]>, required: boolean): void {
  if (configured.size === 0) return;
  const output = run(report, 'xcrun', ['simctl', 'list', 'devices', 'available', '-j']);
  if (output === undefined || !countIosSimulators(output)) return;
  const all = parseSimctlDevicesJson(output);
  for (const [simulator, projects] of configured) {
    const quoted = `"${simulator}"`;
    const owner = projects.length === 0 ? '' : ` (project${projects.length === 1 ? '' : 's'} ${projects.join(', ')})`;
    const byUdid = all.find((s) => s.udid === simulator);
    if (byUdid) {
      pass(report, 'simulator', `Simulator ${quoted} found${owner}`, `${byUdid.name}, ${byUdid.runtime}`);
      continue;
    }
    const byName = all.filter((s) => s.name === simulator);
    if (byName.length === 1) {
      pass(report, 'simulator', `Simulator ${quoted} found${owner}`, `${byName[0].runtime}, ${byName[0].udid}`);
      continue;
    }
    if (byName.length > 1) {
      const runtimes = [...new Set(byName.map((s) => s.runtime))]
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(', ');
      const booted = byName.find((s) => s.state === 'Booted');
      // simctl's JSON order, which the runner reads — its text listing can differ.
      const first = `the first in xcrun simctl list devices -j (${byName[0].runtime}, ${byName[0].udid})`;
      const picks = !booted
        ? `tapsmith test uses a booted one, else ${first}`
        : booted === byName[0]
          ? `tapsmith test uses the booted one (${booted.runtime}, ${booted.udid}), which is also the first in xcrun simctl list devices -j`
          : `tapsmith test uses the booted one (${booted.runtime}, ${booted.udid}); with none booted, ${first}`;
      warn(report, 'simulator', `${byName.length} simulators are named ${quoted}${owner} (${runtimes})`,
        `${picks}, so a run may not get the iOS version you expect. `
        + `To pin one, set simulator to its UDID: ${byName.map((s) => `${s.udid} (${s.runtime})`).join(', ')}`);
      continue;
    }
    const lower = simulator.toLowerCase();
    const near = all.find((s) => s.udid.toLowerCase() === lower) ?? all.find((s) => s.name.toLowerCase() === lower);
    const suggestion = near ? `Did you mean "${near.udid.toLowerCase() === lower ? near.udid : near.name}"? Simulator names and UDIDs match case-sensitively. ` : '';
    const choices = simulatorChoices(all).map((s) => s.name);
    const label = `Simulator ${quoted}${owner} not found — tapsmith test cannot boot it`;
    const listed = choices.length > MAX_LISTED_SIMULATORS
      ? `${choices.slice(0, MAX_LISTED_SIMULATORS).join(', ')} and ${choices.length - MAX_LISTED_SIMULATORS} more (xcrun simctl list devices available)`
      : choices.join(', ');
    const fix = `${suggestion}Set simulator to the name or UDID of one of this Mac's iOS simulators: ${listed} — or create it in Xcode → Window → Devices and Simulators`;
    if (required) fail(report, 'simulator', label, fix);
    else warn(report, 'simulator', label, `${fix}. Meanwhile, select the other projects with --project`);
  }
}

// ─── App ids ───

/**
 * Each scope's `package` against its platform's app-id rule (`app-id.ts`,
 * the daemon's own), in one row naming the projects: an id the daemon
 * refuses fails every launch, so it is an error. No row when every id is
 * valid — the `app-apk` and `ios-app` rows already name the app.
 */
function checkAppIds(report: Reporter, scopes: TapsmithConfig[], projects: Array<string | undefined>): void {
  const problems = new Map<string, string[]>();
  scopes.forEach((scope, i) => {
    if (!scope.package) return;
    const problem = appIdProblem(scope.package, scopePlatform(scope));
    if (!problem) return;
    const owners = problems.get(problem) ?? [];
    const project = projects[i];
    if (project !== undefined && !owners.includes(project)) owners.push(project);
    problems.set(problem, owners);
  });
  if (problems.size === 0) return;
  const label = [...problems].map(([problem, owners]) => (owners.length === 0 ? problem : `${problem} (project${owners.length === 1 ? '' : 's'} ${owners.join(', ')})`)).join('; ');
  fail(report, 'app-id', `${label} — tapsmith test cannot launch the app`,
    'Set package to the id the app is built with: the applicationId in android/app/build.gradle, or CFBundleIdentifier in the iOS app\'s Info.plist');
}

// ─── iOS app under test (PILOT-918) ───

type IosTarget = 'simulator' | 'device';

/**
 * What an iOS scope's devices are, as the runner picks them: a pinned
 * `device` is a simulator when it has a simulator's UDID shape, else a
 * physical device; an unpinned one boots `simulator`, or without it the
 * runner auto-detects a paired physical device.
 */
function iosScopeTargets(scope: Pick<TapsmithConfig, 'devices' | 'device' | 'simulator'>): Set<IosTarget> {
  return new Set(resolveDeviceGroup(scope).map((entry): IosTarget => (entry.device
    ? (isSimulatorUdid(entry.device) ? 'simulator' : 'device')
    : (scope.simulator ? 'simulator' : 'device'))));
}

/** How a build's `CFBundleSupportedPlatforms` reads in a label. */
function describeBuild(platforms: string[]): string {
  if (platforms.includes('iPhoneSimulator')) return 'a simulator build';
  if (platforms.includes('iPhoneOS')) return 'a device (iphoneos) build';
  return `built for ${platforms.join(', ') || 'no platform'}`;
}

const SIMULATOR_BUILD_FIX = 'Build it for the iOS Simulator (xcodebuild … -sdk iphonesimulator, or npx expo run:ios) and set app to the .app under Build/Products/<Configuration>-iphonesimulator';
const DEVICE_BUILD_FIX = 'Build it for iOS devices (xcodebuild … -sdk iphoneos, signed for the device) and set app to the .app under Build/Products/<Configuration>-iphoneos — see https://tapsmith.dev/platform/ios-physical-devices/';

/**
 * The `app` and `package` of every iOS scope, as one `ios-app` row: the
 * bundle must exist, be a built `.app` directory, be built for where the
 * scope runs (an iphoneos build cannot install on a simulator, nor a
 * simulator build on a phone), and carry `package` as its bundle id —
 * failures, since the run fails on each (or `required` false: warnings, as
 * for `app-apk` in a mixed config). An unset `app` or `package` is a
 * warning: the run goes on, but installs nothing or launches nothing.
 */
function checkIosApp(report: Reporter, scopes: TapsmithConfig[], projects: Array<string | undefined>, required: boolean): void {
  const ios = scopes.map((scope, i) => ({ scope, project: projects[i] })).filter(({ scope }) => scopePlatform(scope) === 'ios');
  if (ios.length === 0) return;
  try {
    const mark: 'fail' | 'warn' = required ? 'fail' : 'warn';
    // Keyed by label, so a problem several projects share is one entry naming them all.
    // A fix is its sentences, so one two problems share (a build hint) is printed once.
    const issues = new Map<string, { status: 'fail' | 'warn'; fix: string[]; owners: string[] }>();
    const found = new Map<string, string>();
    const infos = new Map<string, IosAppInfo>();
    for (const { scope, project } of ios) {
      const add = (status: 'fail' | 'warn', label: string, ...fix: string[]): void => {
        const entry = issues.get(label) ?? { status, fix, owners: [] };
        if (project !== undefined && !entry.owners.includes(project)) entry.owners.push(project);
        issues.set(label, entry);
      };
      let bundleId: string | undefined;
      let name = 'the app';
      if (!scope.app) {
        add('warn', 'No app set — Tapsmith does not install the app, so tests run whatever build is already on the device',
          'Set app to your app\'s built .app bundle (npx tapsmith init finds it once the app is built)');
      } else {
        const app = path.resolve(scope.rootDir ?? process.cwd(), scope.app);
        name = path.basename(app);
        const targets = iosScopeTargets(scope);
        const buildFix = targets.has('simulator') ? SIMULATOR_BUILD_FIX : DEVICE_BUILD_FIX;
        let stat: fs.Stats | undefined;
        try {
          stat = fs.statSync(app);
        } catch { /* reported below */ }
        if (!stat) {
          add(mark, `iOS app not found at ${app}`, 'Fix the app path in your Tapsmith config, or build the app', buildFix);
        } else if (!stat.isDirectory()) {
          add(mark, `${app} is not an .app bundle — app must be the .app directory Xcode builds, not a file`, buildFix);
        } else if (!fs.existsSync(path.join(app, 'Info.plist'))) {
          add(mark, `${app} has no Info.plist — not a built .app bundle`, buildFix);
        } else {
          let info = infos.get(app);
          if (!info) {
            info = readIosAppInfo(app);
            infos.set(app, info);
          }
          bundleId = info.bundleId;
          let ok = true;
          const flag = (label: string, fix: string): void => {
            ok = false;
            add(mark, label, fix);
          };
          if (!bundleId) {
            ok = false;
            add('warn', `Could not read ${name}'s Info.plist — its bundle id and build were not checked`, `Run: plutil -p "${path.join(app, 'Info.plist')}" to see why`);
          }
          const platforms = info.platforms;
          if (platforms) {
            if (targets.has('simulator') && !platforms.includes('iPhoneSimulator')) {
              flag(`${name} is ${describeBuild(platforms)}, but it runs on an iOS simulator`, SIMULATOR_BUILD_FIX);
            }
            if (targets.has('device') && !platforms.includes('iPhoneOS')) {
              flag(`${name} is ${describeBuild(platforms)}, but it runs on a physical iOS device`, DEVICE_BUILD_FIX);
            }
          }
          if (bundleId && scope.package && scope.package !== bundleId) {
            flag(`${name}'s bundle identifier is ${bundleId}, but package is ${scope.package} — Tapsmith would install one app and launch another`,
              `Set package: '${bundleId}', or set app to the build of ${scope.package}`);
          }
          if (ok) {
            const kind = platforms?.includes('iPhoneSimulator') ? ', simulator build' : platforms?.includes('iPhoneOS') ? ', device build' : '';
            found.set(app, `${name} (${bundleId}${kind})`);
          }
        }
      }
      if (!scope.package) {
        add('warn', 'No package (bundle identifier) set — Tapsmith never launches the app or resets it between test files, so tests start on whatever is on screen',
          bundleId ? `Set package: '${bundleId}' (${name}'s bundle identifier)` : 'Set package to your app\'s bundle identifier (CFBundleIdentifier in its Info.plist)');
      }
    }
    if (issues.size === 0) {
      pass(report, 'ios-app', `iOS app${found.size === 1 ? '' : 's'} found`, [...found.values()].join(', '));
      return;
    }
    const entries = [...issues];
    const label = entries.map(([text, { owners }]) => (owners.length === 0 ? text : `${text} (project${owners.length === 1 ? '' : 's'} ${owners.join(', ')})`)).join('; ');
    const fix = [...new Set(entries.flatMap(([, { fix: f }]) => f))].join('; ');
    if (entries.some(([, e]) => e.status === 'fail')) fail(report, 'ios-app', label, fix);
    else warn(report, 'ios-app', label, fix);
  } catch {
    warn(report, 'ios-app', 'Could not check the iOS app');
  }
}

async function checkSimulatorXctestrun(report: Reporter): Promise<void> {
  try {
    const {
      describeStaleSimulatorAgentCache, extractSdkVersion, findSimulatorXctestrun, getInstalledSimulatorSdkVersion,
      inspectSimulatorAgentCache,
    } = await import('./ios-device-resolve.js');
    const found = findSimulatorXctestrun();
    const installedSdk = getInstalledSimulatorSdkVersion();
    // An auto-build cache from another Tapsmith version is skipped (PILOT-485):
    // name it, or "found" would silently mean a different build than last time.
    const cache = inspectSimulatorAgentCache(installedSdk);
    const staleCache = cache?.stale === 'version' ? describeStaleSimulatorAgentCache(cache) : undefined;
    if (!found && staleCache) {
      warn(report, 'ios-sim-agent', `Simulator xctestrun out of date: ${staleCache}`, 'Nothing to run now: your next iOS simulator test run rebuilds it from this version\'s agent source (a few minutes, needs Xcode)');
      return;
    }
    if (!found) {
      // The first simulator run builds it (ensureSimulatorAgent); the npm
      // package is an optional dependency for Node's arch only, so under
      // Rosetta npm cannot install the arm64 one the simulators need.
      const skip = nodeUnderRosetta()
        ? 'To skip the build, use an arm64 Node (see the Node.js warning above)'
        : `To skip the build: npm install @tapsmith/agent-ios-simulator-${hostArch()}`;
      warn(report, 'ios-sim-agent', 'No simulator xctestrun found', `Nothing to run now: your first iOS simulator test run builds it from source (a few minutes, needs Xcode). ${skip}`);
      return;
    }

    const xctestrunSdk = extractSdkVersion(found);
    const sdkLabel = xctestrunSdk ? `, SDK ${xctestrunSdk}` : '';
    const source = found.includes(path.join('.tapsmith', 'ios-simulator-agent'))
      ? 'auto-build cache'
      : found.includes('agent-ios-simulator')
        ? '@tapsmith/agent-ios-simulator'
        : 'DerivedData';
    const builtBy = found === cache?.xctestrun && cache.builtBy ? `, built by Tapsmith ${cache.builtBy}` : '';
    const skipped = staleCache ? ` (not the auto-build cache: ${staleCache})` : '';

    if (installedSdk && xctestrunSdk && xctestrunSdk !== installedSdk) {
      warn(report, 'ios-sim-agent', `Simulator xctestrun built for iOS ${xctestrunSdk} but installed SDK is ${installedSdk} — will auto-build on first test run${skipped}`);
    } else {
      pass(report, 'ios-sim-agent', 'Simulator xctestrun found', `${source}${sdkLabel}${builtBy}${skipped}`);
    }
  } catch {
    warn(report, 'ios-sim-agent', 'Could not check for simulator xctestrun');
  }
}

// ─── SpringBoard teardown crashes (PILOT-947) ───

/**
 * The frame every crash report of Apple's XCTest teardown race carries: when
 * the last XCTest session on a simulator ends, testmanagerd disables
 * Automation Mode, and SpringBoard sometimes crashes in
 * `-[XCTAutomationSession initWithAccessibilityFramework:dataSource:]`. Any
 * XCTest-based tool triggers it; Tapsmith does each time an iOS agent stops.
 */
const SPRINGBOARD_TEARDOWN_FRAME = 'XCTAutomationSession initWithAccessibilityFramework';

/** How far back doctor looks for those crash reports. */
export const SPRINGBOARD_CRASH_WINDOW_DAYS = 7;

/**
 * How many SpringBoard crash reports in `dir` (macOS keeps them in
 * `~/Library/Logs/DiagnosticReports`) from the last
 * {@link SPRINGBOARD_CRASH_WINDOW_DAYS} days are the XCTest teardown crash.
 * A report that cannot be read is not counted; a missing directory is 0.
 */
export function countSpringBoardTeardownCrashes(dir: string, nowMs: number = Date.now()): number {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const since = nowMs - SPRINGBOARD_CRASH_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  let count = 0;
  for (const name of names) {
    if (!name.startsWith('SpringBoard-') || !name.endsWith('.ips')) continue;
    try {
      const file = path.join(dir, name);
      // A file last written before the window cannot hold a crash inside it.
      const mtimeMs = fs.statSync(file).mtimeMs;
      if (mtimeMs < since) continue;
      const crash = readSpringBoardCrash(fs.readFileSync(file, 'utf-8'));
      const crashMs = crash.crashMs ?? mtimeMs;
      if (crash.teardown && crashMs >= since && crashMs <= nowMs) count++;
    } catch {
      // Unreadable or gone since the listing: not evidence either way.
    }
  }
  return count;
}

/**
 * What a SpringBoard `.ips` report says: whether its faulting thread crashed
 * in the XCTest teardown frame, and when it crashed. A report is a JSON header
 * line followed by a JSON body. The teardown frame is often on a second,
 * non-faulting thread too, so only the faulting thread counts. A report that
 * does not parse (another format) falls back to a text search and no time.
 */
function readSpringBoardCrash(text: string): { teardown: boolean; crashMs?: number } {
  const newline = text.indexOf('\n');
  try {
    const header = JSON.parse(text.slice(0, newline)) as { timestamp?: unknown };
    const body = JSON.parse(text.slice(newline + 1)) as {
      faultingThread?: unknown;
      threads?: Array<{ frames?: Array<{ symbol?: unknown }> }>;
    };
    if (typeof body.faultingThread === 'number' && Array.isArray(body.threads)) {
      const frames = body.threads[body.faultingThread]?.frames ?? [];
      return {
        teardown: frames.some((f) => typeof f.symbol === 'string' && f.symbol.includes(SPRINGBOARD_TEARDOWN_FRAME)),
        crashMs: parseIpsTimestamp(header.timestamp),
      };
    }
  } catch {
    // Not the JSON format: fall through to the text search.
  }
  return { teardown: text.includes(SPRINGBOARD_TEARDOWN_FRAME) };
}

/** An `.ips` header timestamp (`2026-10-30 18:50:19.00 +0000`) in ms, or undefined. */
function parseIpsTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?) ([+-]\d{2})(\d{2})$/.exec(value.trim());
  if (!m) return undefined;
  const ms = Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`);
  return Number.isNaN(ms) ? undefined : ms;
}

/** The doctor row for {@link countSpringBoardTeardownCrashes}; none when there were no such crashes. */
export function summarizeSpringBoardCrashes(count: number): { status: 'warn'; label: string; fix: string } | undefined {
  if (count === 0) return undefined;
  const times = count === 1 ? 'once' : `${count} times`;
  return {
    status: 'warn',
    label: `SpringBoard crashed in an iOS simulator ${times} in the last ${SPRINGBOARD_CRASH_WINDOW_DAYS} days as an XCTest session ended`,
    fix: 'Nothing to fix in your setup: this is a bug in Apple\'s XCTest support, which the simulator recovers from by '
      + 'restarting SpringBoard (https://tapsmith.dev/guides/debugging/#springboard-quit-unexpectedly-ios-simulator). '
      + 'To get a notification instead of the macOS crash dialog, run: defaults write com.apple.CrashReporter UseUNC 1',
  };
}

function checkSpringBoardCrashes(report: Reporter): void {
  try {
    const summary = summarizeSpringBoardCrashes(
      countSpringBoardTeardownCrashes(path.join(os.homedir(), 'Library', 'Logs', 'DiagnosticReports')),
    );
    if (summary) warn(report, 'ios-springboard-crashes', summary.label, summary.fix);
  } catch {
    // Informational only: a check that cannot run says nothing.
  }
}

// ─── Network Capture checks ───

function checkMitmCa(report: Reporter): void {
  try {
    const caPath = path.join(os.homedir(), '.tapsmith', 'ca.pem');
    if (fs.existsSync(caPath)) {
      pass(report, 'mitm-ca', 'MITM CA exists', '~/.tapsmith/ca.pem');
    } else {
      // Nothing to do: the daemon creates ~/.tapsmith/ca.pem the first time
      // it captures traffic, on either platform.
      pass(report, 'mitm-ca', 'MITM CA not created yet', 'created automatically on the first run with network capture');
    }
  } catch {
    warn(report, 'mitm-ca', 'Could not check for MITM CA');
  }
}

function checkMitmproxy(report: Reporter): void {
  try {
    const source = mitmproxyRedirectorSource();
    if (source) {
      pass(report, 'mitmproxy', 'mitmproxy installed', source);
    } else {
      warn(report, 'mitmproxy', 'mitmproxy redirector not found — needed for iOS simulator network capture', 'Run: brew install mitmproxy');
    }
  } catch {
    warn(report, 'mitmproxy', 'Could not check for mitmproxy');
  }
}

function checkNetworkExtension(report: Reporter): void {
  try {
    const output = execFileSync('systemextensionsctl', ['list'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const bundleId = 'org.mitmproxy.macos-redirector.network-extension';
    if (output.includes(bundleId) && output.includes('[activated enabled]')) {
      pass(report, 'network-extension', 'Network Extension enabled');
    } else if (output.includes(bundleId)) {
      warn(report, 'network-extension', 'Network Extension found but not fully enabled — check System Settings → General → Login Items & Extensions → Network Extensions', 'Run: npx tapsmith ios network setup-simulator, then enable it in System Settings → General → Login Items & Extensions → Network Extensions');
    } else {
      warn(report, 'network-extension', 'Network Extension not installed — required for iOS network capture', 'It registers on your first iOS simulator test run with network capture; approve it then. Run: npx tapsmith ios network setup-simulator for the steps');
    }
  } catch {
    warn(report, 'network-extension', 'Could not check Network Extension status');
  }
}

// ─── macOS system proxy (PILOT-319) ───

/** One service's `networksetup -getwebproxy` / `-getsecurewebproxy` reading. */
export interface ServiceProxySetting {
  service: string
  kind: 'HTTP' | 'HTTPS'
  enabled: boolean
  server: string
  port: number
}

/** `~/.tapsmith/ios-system-proxy.json`, written by the daemon that holds the fallback. */
export interface SystemProxyOwnerRecord {
  pid: number
  port: number
  service: string
  /** Owner's `ps -o lstart=` start time; absent in records from older daemons. */
  started?: string
}

export function parseNetworksetupProxy(stdout: string): { enabled: boolean; server: string; port: number } {
  const field = (name: string): string =>
    stdout.split('\n').find((l) => l.startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? '';
  return {
    enabled: field('Enabled').toLowerCase() === 'yes',
    server: field('Server'),
    port: Number.parseInt(field('Port'), 10) || 0,
  };
}

export type SystemProxyAssessment =
  | { status: 'pass'; label: string; detail?: string }
  | { status: 'warn'; label: string; fix: string };

/**
 * Judge the host's system proxy. Tapsmith's iOS fallback points the active
 * service at `127.0.0.1:<port>`; a daemon killed before shutdown leaves that
 * behind, and every app on the Mac then fails to connect until it's cleared.
 */
export function assessSystemProxy(
  settings: ServiceProxySetting[],
  record: SystemProxyOwnerRecord | undefined,
  ownerAlive: boolean,
): SystemProxyAssessment {
  const enabled = settings.filter((s) => s.enabled);
  const loopback = enabled.filter((s) => s.server === '127.0.0.1' || s.server === 'localhost');
  if (loopback.length === 0) {
    if (enabled.length > 0) {
      const s = enabled[0];
      return { status: 'pass', label: `macOS system proxy is ${s.server}:${s.port} on ${s.service}`, detail: 'not set by Tapsmith; the iOS fallback will not overwrite it' };
    }
    return { status: 'pass', label: 'macOS system proxy not set by Tapsmith' };
  }
  // The daemon always writes 127.0.0.1, so a `localhost` entry is never its.
  const ours = (s: ServiceProxySetting): boolean =>
    !!record && s.server === '127.0.0.1' && record.service === s.service && record.port === s.port;
  if (record && ownerAlive && loopback.every(ours)) {
    return { status: 'pass', label: 'macOS system proxy in use by a running Tapsmith daemon', detail: `pid ${record.pid}, iOS fallback` };
  }
  // A live daemon's own entries are never reported or offered for switching
  // off — only the others, even when both kinds are present.
  const flagged = record && ownerAlive ? loopback.filter((s) => !ours(s)) : loopback;
  return assessFlagged(flagged, flagged.every(ours));
}

function assessFlagged(loopback: ServiceProxySetting[], allOurs: boolean): SystemProxyAssessment {
  // One command per flagged (service, kind): turning off both kinds per
  // service would also switch off a live daemon's entry on the same service.
  const fix = [...new Set(loopback.map((s) =>
    `networksetup -${s.kind === 'HTTP' ? 'setwebproxystate' : 'setsecurewebproxystate'} "${s.service}" off`))]
    .join(' && ');
  const where = loopback.map((s) => `${s.kind} ${s.server}:${s.port} on ${s.service}`).join(', ');
  if (allOurs) {
    return {
      status: 'warn',
      label: `macOS system proxy left behind by an exited Tapsmith daemon (${where}) — host traffic is being sent to a dead port. The next Tapsmith run resets it automatically`,
      fix: `Run: ${fix}`,
    };
  }
  return {
    status: 'warn',
    label: `macOS system proxy points at ${where}, which Tapsmith does not own. If an earlier Tapsmith run left it behind, turn it off; if it is another local proxy (Charles, Proxyman), the iOS system-proxy fallback will refuse to run while it is set`,
    fix: `Run: ${fix}`,
  };
}

function listNetworkServices(): string[] {
  const out = execFileSync('/usr/sbin/networksetup', ['-listallnetworkservices'], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
  });
  return out
    .split('\n')
    .slice(1) // "An asterisk (*) denotes that a network service is disabled."
    .map((l) => l.replace(/^\*/, '').trim())
    .filter(Boolean);
}

function readServiceProxy(service: string, kind: 'HTTP' | 'HTTPS'): ServiceProxySetting {
  const flag = kind === 'HTTP' ? '-getwebproxy' : '-getsecurewebproxy';
  const out = execFileSync('/usr/sbin/networksetup', [flag, service], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
  });
  return { service, kind, ...parseNetworksetupProxy(out) };
}

function readOwnerRecord(): SystemProxyOwnerRecord | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tapsmith', 'ios-system-proxy.json'), 'utf-8')) as Partial<SystemProxyOwnerRecord>;
    if (typeof raw.pid === 'number' && typeof raw.port === 'number' && typeof raw.service === 'string') {
      return {
        pid: raw.pid, port: raw.port, service: raw.service,
        started: typeof raw.started === 'string' ? raw.started : undefined,
      };
    }
  } catch { /* no record */ }
  return undefined;
}

/**
 * Whether the record's owner is still running — the same process, not one
 * that reused its pid after the owner was killed (that must still read as
 * "left behind"). Mirrors the daemon's check: the recorded start time must
 * match, falling back to the process name for records without one. A `ps`
 * failure on a live pid counts as live, as in the daemon, so doctor never
 * tells the user to switch off a running daemon's proxy.
 */
function isLiveOwner(record: SystemProxyOwnerRecord): boolean {
  try {
    process.kill(record.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  const ps = (field: string): string | undefined => {
    try {
      return execFileSync('/bin/ps', ['-p', String(record.pid), '-o', `${field}=`], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
        // Same zone and locale the daemon records `started` in.
        env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
      }).trim();
    } catch {
      return undefined;
    }
  };
  if (record.started) {
    const started = ps('lstart');
    return started === undefined || started === record.started;
  }
  const comm = ps('comm');
  return comm === undefined || comm.includes('tapsmith');
}

function checkSystemProxy(report: Reporter): void {
  try {
    const settings: ServiceProxySetting[] = [];
    for (const service of listNetworkServices()) {
      try {
        settings.push(readServiceProxy(service, 'HTTP'));
      } catch { /* service without proxy settings (e.g. some VPNs) */ }
      try {
        settings.push(readServiceProxy(service, 'HTTPS'));
      } catch { /* read independently: one failing must not drop the other */ }
    }
    const record = readOwnerRecord();
    const result = assessSystemProxy(settings, record, record ? isLiveOwner(record) : false);
    if (result.status === 'pass') pass(report, 'system-proxy', result.label, result.detail);
    else warn(report, 'system-proxy', result.label, result.fix);
  } catch {
    warn(report, 'system-proxy', 'Could not check the macOS system proxy');
  }
}

// ─── Main entry point ───

/**
 * How doctor reports a config that `loadConfig` rejected.
 *
 * Always a failure: `tapsmith test` exits on the same error. There is no
 * "no config file" case to filter out — without one `loadConfig` returns the
 * defaults instead of rejecting — so an error that merely mentions ENOENT (a
 * config reading a missing file at the top level) is a real one too.
 *
 * @internal — exported for unit testing.
 */
export function configLoadFailure(err: unknown): { message: string; hint: string } {
  // A config written by `npx tapsmith init` in a project without Tapsmith
  // (PILOT-551): the fix is the install, not the config.
  if (isTapsmithNotInstalledError(err)) {
    return {
      message: `Tapsmith isn't installed in this project (${err.configPath} imports it)${err.installCommand.note ? `. ${err.installCommand.note}` : ''}`,
      hint: `Run: ${err.installCommand.display}`,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith('Config file not found')) {
    return { message, hint: 'Check the -c/--config path' };
  }
  return {
    message: `Config file has errors: ${message}`,
    hint: 'Fix the config error above; tapsmith test stops on it too',
  };
}

export interface DoctorDeps {
  /** Runs every check, printing them unless `json`; swapped out by tests. */
  report: (opts: { json: boolean; config?: string }) => Promise<DoctorJson>;
  stdout: (text: string) => void;
}

/**
 * Runs the command and returns the process exit code: 1 when a check fails.
 * Under --json, stdout is the report, or — when doctor itself breaks — the
 * shared error envelope, never nothing.
 */
export async function runDoctor(opts: { json: boolean; config?: string }, overrides: Partial<DoctorDeps> = {}): Promise<number> {
  const deps: DoctorDeps = {
    report: doctorReport,
    stdout: (text) => { process.stdout.write(text); },
    ...overrides,
  };
  // Text mode lets an unexpected error reach the CLI's fatal-error handler,
  // stack and all.
  if (!opts.json) return (await deps.report(opts)).ok ? 0 : 1;
  let result: DoctorJson;
  try {
    result = await deps.report(opts);
  } catch (err) {
    deps.stdout(formatJson(jsonError(
      'UNEXPECTED_ERROR',
      `doctor could not finish: ${err instanceof Error ? err.message : String(err)}`,
      { fix: 'To see the full error, run the same command again without --json' },
    )));
    return 1;
  }
  deps.stdout(formatJson(result));
  return result.ok ? 0 : 1;
}

// ─── Platform gating ───

export type DoctorPlatform = 'android' | 'ios';

type PlatformScope = Pick<TapsmithConfig, 'platform' | 'app' | 'simulator' | 'iosXctestrun' | 'apk'>;
type PlatformConfig = PlatformScope & { projects?: Array<{ name?: string; use?: Partial<PlatformScope> }> };

/**
 * What each test scope runs with: every project's `use` over the root, or
 * the root alone when there are no projects (the root itself runs nothing
 * then, as in the runner).
 */
function platformScopes(config: PlatformConfig): Array<{ project?: string; scope: PlatformScope; platform: DoctorPlatform }> {
  const scopes = config.projects && config.projects.length > 0
    ? config.projects.map((p) => ({
      project: p.name,
      scope: {
        platform: p.use?.platform ?? config.platform,
        app: p.use?.app ?? config.app,
        simulator: p.use?.simulator ?? config.simulator,
        iosXctestrun: p.use?.iosXctestrun ?? config.iosXctestrun,
        apk: p.use?.apk ?? config.apk,
      },
    }))
    : [{ project: undefined, scope: config as PlatformScope }];
  return scopes.map(({ project, scope }) => ({ project, scope, platform: scopePlatform(scope) }));
}

/**
 * A scope's platform: its `platform`, else iOS when it sets an iOS-only
 * field (the runner refuses that without `platform: 'ios'` — see
 * `platformlessIosFields` — but the user clearly means iOS), else Android,
 * the runner's default.
 */
function scopePlatform(scope: PlatformScope): DoctorPlatform {
  if (scope.platform) return scope.platform === 'ios' ? 'ios' : 'android';
  if (scope.app != null || scope.simulator != null || scope.iosXctestrun != null) return 'ios';
  return 'android';
}

/** Whether an iOS scope of the config names a `simulator` to run on. */
function configNamesSimulator(config: PlatformConfig): boolean {
  return platformScopes(config).some((s) => s.platform === 'ios' && s.scope.simulator != null);
}

/** The platforms a loaded config runs tests on. */
export function configPlatformTargets(config: PlatformConfig): Set<DoctorPlatform> {
  return new Set(platformScopes(config).map((s) => s.platform));
}

/**
 * iOS-only fields set without `platform` — the runner refuses those
 * (`resolvePlatformFixture`), so doctor must too, rather than infer iOS and
 * report a config healthy that `tapsmith test` rejects. One entry per scope:
 * the project's name, or undefined for the root.
 */
export function platformlessIosFields(config: PlatformConfig): Array<{ project?: string; fields: string[] }> {
  const iosFields = ['app', 'simulator', 'iosXctestrun'] as const;
  const byOwner = new Map<string | undefined, Set<string>>();
  const projects = config.projects ?? [];
  for (const { project, scope } of platformScopes(config)) {
    if (scope.platform != null) continue;
    for (const field of iosFields) {
      if (scope[field] == null) continue;
      // A field a project inherits is the root's to fix, reported once.
      const own = projects.length === 0 || projects.find((p) => p.name === project)?.use?.[field] != null;
      const owner = own ? project : undefined;
      if (!byOwner.has(owner)) byOwner.set(owner, new Set());
      byOwner.get(owner)!.add(field);
    }
  }
  return [...byOwner].map(([project, fields]) => ({ project, fields: [...fields] }));
}

/** The app APKs the config's Android scopes install, each once (projects' `use.apk` included). */
export function configAndroidApks(config: PlatformConfig): string[] {
  const apks = platformScopes(config)
    .filter((s) => s.platform === 'android' && s.scope.apk)
    .map((s) => s.scope.apk as string);
  return [...new Set(apks)];
}

/**
 * Whether a platform's section runs, and what a missing toolchain costs.
 *
 * - The config targets only it: run, and a missing adb / Xcode is a
 *   failure — `tapsmith test` cannot run anything. iOS on a non-Mac too.
 * - The config targets it and another platform: run, but a missing
 *   toolchain is a warning — this machine can still run the other
 *   platform's projects (`--project`), as a Linux Android CI job does with
 *   a mixed config — unless that other platform cannot run either.
 * - A loaded config does not target it: skip, with a note saying why.
 * - No usable config (`targets` undefined): judge the machine. A missing
 *   toolchain is one warning ("… checks skipped") with its install fix,
 *   never an exit 1 — nothing says the user wants that platform.
 */
export type PlatformPlan =
  | { run: true; required: boolean }
  | { run: false; note: string };

export function planPlatform(
  platform: DoctorPlatform,
  targets: Set<DoctorPlatform> | undefined,
  host: NodeJS.Platform,
  /** Mixed configs only: whether the config's other platform can run here. */
  otherUsable = false,
): PlatformPlan {
  const name = platform === 'android' ? 'Android' : 'iOS';
  if (targets && !targets.has(platform)) {
    const others = [...targets].map((t) => (t === 'android' ? 'Android' : 'iOS')).join(' and ');
    return { run: false, note: `skipped: the config targets ${others} only` };
  }
  if (platform === 'ios' && host !== 'darwin' && !targets) {
    return { run: false, note: `skipped: ${name} testing needs macOS` };
  }
  // A mixed config is only let off when the other platform can run: a
  // machine that runs neither of its platforms must still fail.
  return { run: true, required: !!targets && (targets.size === 1 || !otherUsable) };
}

async function doctorReport(opts: { json: boolean; config?: string }): Promise<DoctorJson> {
  const printing = !opts.json;
  const configFile = opts.config;

  const checks: CheckList = [];
  const report: Reporter = { checks, print: printing, cache: new Map() };

  if (printing) {
    console.log();
    console.log(bold('Tapsmith Doctor'));
  }

  // Load the config the way `tapsmith test` does; it decides which platforms
  // are judged and feeds the APK path and AVD image checks.
  const { loadConfig, findConfigFile, configPathOf, effectiveConfigForProject, tapsmithExecCommand } = await import('./config.js');
  const { resolveProjects, projectLabel } = await import('./project.js');
  let config: TapsmithConfig | undefined;
  try {
    config = await loadConfig(undefined, configFile);
  } catch (err) {
    const failure = configLoadFailure(err);
    fail(report, 'config-load', failure.message, failure.hint);
  }

  // Only a config file the user wrote says which platforms they test; the
  // built-in defaults (no file) and a broken config say nothing.
  const targets = config && configPathOf(config) ? configPlatformTargets(config) : undefined;
  const mixed = !!targets && targets.size > 1;
  const adbUsable = (): boolean => run(report, 'adb', ['--version']) !== undefined;
  const xcodeUsable = (): boolean => process.platform === 'darwin' && run(report, 'xcodebuild', ['-version']) !== undefined;
  const androidPlan = planPlatform('android', targets, process.platform, mixed && xcodeUsable());
  const iosPlan = planPlatform('ios', targets, process.platform, mixed && adbUsable());

  // The scopes tests run in, resolved by the runner's own `resolveProjects`
  // (project `use` merged over the root), so doctor refuses exactly the
  // project problems `tapsmith test` refuses, with its message (PILOT-433).
  // A refused config still has its projects' platforms judged: each one the
  // per-project merge accepts.
  const scopes: TapsmithConfig[] = [];
  const projectNames: Array<string | undefined> = [];
  if (config && configPathOf(config)) {
    try {
      for (const project of resolveProjects(config)) {
        scopes.push(project.effectiveConfig);
        projectNames.push(projectLabel(project));
      }
    } catch (err) {
      const failure = configLoadFailure(err);
      fail(report, 'config-load', failure.message, failure.hint);
      for (const project of config.projects ?? []) {
        try {
          scopes.push(effectiveConfigForProject(config, project));
          projectNames.push(project.name);
        } catch {
          // Already in the config-load row.
        }
      }
    }
  }
  const avdLaunches: AvdLaunch[] = scopes
    .filter((scope) => scopePlatform(scope) === 'android' && !!scope.avd)
    .map((scope) => ({ avd: scope.avd as string, launch: scope.launchEmulators !== false }));

  // The AVDs Android runs boot — the same list the emulator check judges,
  // so the two never disagree about which AVDs the config uses.
  const configuredAvds = [...new Set(avdLaunches.map((a) => a.avd))];

  // ─── Core ───
  if (printing) {
    console.log();
    console.log(`  ${bold('Core')}`);
  }
  checkNodeVersion(report);
  checkNodeArch(report);
  checkYarnPnp(report);
  checkDaemonBin(report);
  checkConfigFile(report, configFile, await tapsmithExecCommand(process.cwd()), findConfigFile);
  // A config's own platforms already fail when none can run (planPlatform);
  // without one, a machine that runs neither must not pass either (PILOT-558).
  const noPlatform = !targets && !adbUsable() && !xcodeUsable();
  if (noPlatform) checkNoPlatform(report);
  if (config && configPathOf(config)) {
    // One row, so a consumer matching on the id sees every offending scope.
    const platformless = platformlessIosFields(config);
    if (platformless.length > 0) {
      const where = platformless.map(({ project, fields }) => `${project ? `project ${project}` : 'the config'} sets ${fields.join(', ')}`);
      const fixes = platformless.map(({ project }) => (project ? `project ${project}'s use` : 'the config'));
      fail(report, 'config-platform', `iOS-only fields without \`platform\` — ${where.join('; ')} — tapsmith test refuses it`,
        `Add platform: 'ios' to ${fixes.join(' and ')}`);
    }
  }
  checkAppIds(report, scopes, projectNames);

  // ─── Android ───
  if (printing) {
    console.log();
    console.log(`  ${bold('Android')}`);
  }
  let androidChecked = false;
  if (!androidPlan.run) {
    note(report, androidPlan.note);
  } else {
    const adbOk = checkAdb(report, androidPlan.required, !!targets);
    // Without a config asking for Android, a missing adb ends the section:
    // its other checks only matter to someone testing Android. A config
    // that targets Android (even alongside iOS) keeps its APK and AVD checks.
    androidChecked = adbOk || !!targets;
    if (androidChecked) {
      checkAndroidHome(report);
      if (adbOk) checkConnectedDevices(report, scopes);
      await checkAgentApks(report, config?.rootDir ?? process.cwd());
      // With adb here, Android runs on this machine, so its APK must exist.
      checkAppApk(report, config, androidPlan.required || (adbOk && !!targets));
      if (adbOk) {
        const configPath = config ? configPathOf(config) : undefined;
        checkAppBuild(report, scopes, await tapsmithExecCommand(process.cwd()), configPath ? path.basename(configPath) : undefined);
      }
      checkEmulatorBinary(report, avdLaunches, androidPlan.required || adbOk);
    }
  }

  // ─── iOS ───
  if (printing) {
    console.log();
    console.log(`  ${bold('iOS')}`);
  }
  let iosChecked = false;
  if (!iosPlan.run) {
    note(report, iosPlan.note);
  } else if (process.platform !== 'darwin') {
    if (iosPlan.required) {
      fail(report, 'xcode', 'iOS testing needs macOS, and the config targets iOS', 'Run the iOS tests on a Mac with Xcode installed');
    } else {
      warn(report, 'xcode', 'iOS testing needs macOS — the config\'s iOS projects cannot run on this machine', 'Run the iOS projects on a Mac with Xcode installed; select the others here with --project');
    }
  } else {
    iosChecked = true;
    const xcodeOk = checkXcode(report, iosPlan.required, !!targets);
    if (xcodeOk) {
      // With Xcode here, the config's iOS projects run on this machine.
      const named = !targets || !config || !configNamesSimulator(config) ? 'none' : iosPlan.required ? 'required' : 'optional';
      checkSimctl(report, !!targets, named);
      checkConfiguredSimulators(report, configuredSimulators(scopes, projectNames), iosPlan.required);
    }
    // Filesystem and plutil only, so it runs without Xcode too, as app-apk
    // runs without adb; with Xcode here the iOS projects run on this machine.
    checkIosApp(report, scopes, projectNames, iosPlan.required || xcodeOk);
    if (xcodeOk) {
      await checkSimulatorXctestrun(report);
      checkSpringBoardCrashes(report);
    } else {
      // A config that targets iOS still gets its capture guidance (mitmproxy,
      // Network Extension), as a targeted Android keeps its APK/AVD checks.
      iosChecked = iosPlan.required || !!targets;
    }
  }

  // ─── Network Capture ───
  if (printing) {
    console.log();
    console.log(`  ${bold('Network Capture')}`);
  }
  checkMitmCa(report);
  if (androidChecked) {
    // Filesystem-only, so it runs even when adb is missing: the
    // missing/Play-image diagnosis is still useful.
    checkAvdImages(report, configuredAvds);
  }
  if (process.platform === 'darwin') {
    // mitmproxy and its Network Extension capture iOS simulator traffic only.
    if (iosChecked) {
      checkMitmproxy(report);
      checkNetworkExtension(report);
    }
    // Host health: a left-behind proxy breaks the whole Mac, whatever the project.
    checkSystemProxy(report);
  }

  // ─── Summary ───
  const passed = checks.filter((c) => c.status === 'pass').length;
  const warnings = checks.filter((c) => c.status === 'warn').length;
  const errors = checks.filter((c) => c.status === 'fail').length;

  if (printing) {
    console.log();
    const parts: string[] = [];
    parts.push(green(`${passed} check${passed === 1 ? '' : 's'} passed`));
    if (warnings > 0) parts.push(yellow(`${warnings} warning${warnings === 1 ? '' : 's'}`));
    if (errors > 0) parts.push(red(`${errors} error${errors === 1 ? '' : 's'}`));
    console.log(parts.join(', ') + (noPlatform ? red(' — no platform can run tests on this machine') : ''));
    console.log();
  }

  // The inventory lists what is on the machine whatever the config targets,
  // reusing the checks' adb/simctl output where they already ran.
  const adbDevices = run(report, 'adb', ['devices']);
  const simctl = process.platform === 'darwin' ? run(report, 'xcrun', ['simctl', 'list', 'devices', 'available', '-j']) : undefined;
  const avdList = tryExec(resolveEmulatorBinary().command, ['-list-avds']);
  const inventory: DoctorInventory = {
    avds: avdList ? avdList.split('\n').map((l) => l.trim()).filter(Boolean) : [],
    simulators: simctl ? parseSimctlDevicesJson(simctl) : [],
    connectedDevices: adbDevices ? parseAdbDevicesOutput(adbDevices) : [],
  };

  return buildDoctorJson(checks, inventory);
}
