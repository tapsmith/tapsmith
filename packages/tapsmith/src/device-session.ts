/**
 * Device sessions: the one implementation of "connect to a daemon, bind a
 * device, install the app, start the agent, launch, and keep it recoverable".
 *
 * Every run path used to carry its own copy of this sequence (the sequential
 * CLI, parallel workers, UI workers, watch/MCP run children), and each copy
 * drifted — a per-device concern added to one was silently missing from the
 * others. Device groups (`use.devices`) run the sequence N times
 * per worker, so it lives here once and the embedders only decide *which*
 * devices and daemons to hand it.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync, type ChildProcess, type StdioOptions } from 'node:child_process';
import { TapsmithGrpcClient } from './grpc-client.js';
import { Device } from './device.js';
import { deviceGroupSize, type TapsmithConfig } from './config.js';
import { isNetworkTracingEnabled, networkHostsForPac, networkPassthroughHosts, resolveTraceConfig } from './trace/types.js';
import { compareInstalledApk, packageInstallState, waitForPackageIndexed, type InstalledApkComparison } from './emulator.js';
import { installApp, installAppAsync, installedAppMatches, isAppInstalled, probeSimulatorHealth, rebootSimulator } from './ios-simulator.js';
import { findAgentApk, findAgentTestApk, missingAndroidAgentError } from './agent-resolve.js';
import {
  AGENT_START_RETRY_DELAY_MS,
  DEVICE_SELECT_UNREACHABLE_GRACE_MS,
  retryDeviceSelection,
  startAgentWithRetry,
} from './worker-protocol.js';
import {
  connectDevClient,
  loadsJsFromMetro,
  LINK_SETTLE_MS,
  ensureSessionReady,
  launchConfiguredApp,
  startAndroidLaunchEarly,
  type EarlyLaunch,
  checkMissingResetHooks,
  checkExpoGo,
  isExpoGo,
  probeResetCapabilities,
  type SessionPreflightContext,
} from './session-preflight.js';
import { watchForDevScreens } from './locator-miss-hint.js';
import { forgetBuildCapabilities, satisfies, type AppResetPolicy, type PreparedState, type ResetCapabilities } from './app-reset.js';
import { findDaemonBin } from './daemon-bin.js';
import { PhaseTimeline, timingLog } from './timing-log.js';
import { resolveAppArtifact } from './app-artifact.js';
import { installedApkStamp, installedSimulatorAppStamp, localBuildStamp } from './build-stamp.js';
import { verifiedBuilds } from './installed-builds.js';
import { describeGrpcStatus, startFailureMessage } from './start-failure.js';
import { awaitDaemonStart, captureDaemonOutput, daemonStartFailure, spawnDaemonBinary, type DaemonStartFailed, type DaemonStartOutcome } from './daemon-start.js';
import { DaemonClaimedError, claimDeviceOrThrow, daemonDriverElsewhere, releaseDeviceClaim, type SessionIdentity } from './device-claims.js';
import { carryFailureKind, tagFailureKind } from './telemetry.js';

/**
 * Budget for each idle wait of a fresh emulator's warm-up launch. An app that
 * goes idle ends the wait early; one that never does (a looping animation, a
 * spinner) holds the Android agent for the whole budget, which was the config
 * timeout, twice per session.
 */
const WARMUP_IDLE_TIMEOUT_MS = 5_000;

// ─── Types ───

/** Which device a session should hold, and the daemon that drives it. */
export interface DeviceSessionSpec {
  /**
   * Group entry name (`alice`, or `device-1` for unnamed groups). Tags every
   * trace event the device produces and names its failure screenshots.
   */
  name: string
  /** ADB serial / simulator UDID / physical iOS UDID. */
  serial: string
  /** `host:port` of the daemon dedicated to this device. */
  daemonAddress: string
}

/** An open device session: one daemon, one device, one app instance. */
export interface DeviceSession {
  name: string
  serial: string
  daemonAddress: string
  client: TapsmithGrpcClient
  device: Device
  /**
   * The effective config this device runs under — a copy of the embedder's
   * config with `device` and `daemonAddress` pointed at this session, so
   * consumers that read `config.device` (trace metadata, preflight) see the
   * right device without the embedder mutating a shared object.
   */
  config: TapsmithConfig
  /** Human label for errors and progress, e.g. `Worker 0 (emulator-5554)`. */
  label: string
  /**
   * Runtime reset capabilities (in-app hooks detected?). One mutable object
   * per device for the session's whole life: the preflight probe fills it and
   * every reset refreshes it, so `appReset: 'auto'` resolves per device.
   */
  capabilities: ResetCapabilities
  /**
   * A launch that already left the app in fresh state (startup, warmup,
   * recovery). The next file's runner consumes it to skip a redundant reset.
   */
  prepared?: PreparedState
  /** Preflight context for resets, readiness checks and recovery. */
  context: SessionPreflightContext
  /** Daemon process this session spawned and owns; absent when adopted. */
  daemonProcess?: ChildProcess
  /**
   * True when the session attached to a daemon another process owns and keeps
   * alive (`OpenDeviceSessionOptions.adopt`): closing it must not release
   * that daemon's network proxy, whose port the owner keeps stable across runs.
   */
  adopted?: boolean
  /** Agent host port the owned daemon forwards to the device (for cleanup). */
  agentPort?: number
  /**
   * False when the gRPC client was handed in by the caller
   * (`OpenDeviceSessionOptions.client`), who owns its lifetime;
   * `closeDeviceSession` then leaves it open.
   */
  ownsClient?: boolean
}

/** A setup step the sequential CLI shows as its own progress row. */
export type DeviceSessionPhase = 'install' | 'agent' | 'launch'
export type DeviceSessionPhaseState = 'start' | 'complete' | 'skip' | 'fail'

export interface OpenDeviceSessionOptions {
  /** Prefix for error messages and preflight labels, e.g. `Worker 0`. */
  label: string
  /**
   * The Tapsmith session this device is opened for (`currentSession()`), which
   * claims it in the machine-wide registry before selecting it. A
   * device or daemon another live session holds is refused, naming the holder.
   * Required so an embedder cannot open a device without claiming it.
   */
  claimSession: SessionIdentity
  /**
   * Start the network proxy before the app is installed and launched, because
   * the run's test files use the network APIs (`testFilesUseNetworkApis`):
   * connections the app opens before the proxy starts bypass it,
   * so a route registered later would never see them. `multiDevice` when the
   * device belongs to a group of two or more (the capture must then be
   * isolated per device). `false` when the run does not use them. With
   * `adopt` the app is already running, so the runner starts the proxy at
   * its first file instead; the open still tells the daemon a proxy will run,
   * and `startedBeforeLaunch` says whether whoever launched it started the
   * proxy first (so the runner's start is not named as a late one).
   * Required, like `claimSession`, so no embedder opens a device without
   * deciding.
   */
  startNetworkProxy: false | { multiDevice: boolean; startedBeforeLaunch?: boolean }
  onProgress?: (message: string) => void
  /**
   * Step-level progress for embedders with a step UI (the sequential CLI):
   * fired when the app install, the agent start and the app launch begin,
   * finish, are skipped or fail, with the detail the CLI has always shown
   * (`checking app.apk`, `com.x already installed (matching build)`,
   * `agent connected`, `launched com.x`, `no package configured`, …).
   */
  onPhase?: (phase: DeviceSessionPhase, state: DeviceSessionPhaseState, detail: string) => void
  /**
   * An already-connected client for `daemonAddress`, reused instead of opening
   * a second connection to the same daemon. The caller keeps ownership: a
   * failed open (and `closeDeviceSession`) leaves it for the caller to close.
   */
  client?: TapsmithGrpcClient
  /**
   * The emulator / simulator was provisioned for this run: reinstall the app
   * unconditionally (the snapshot may hold a stale build) and cycle the app
   * once after launch so JIT warmup does not land on the first test.
   */
  freshDevice?: boolean
  /**
   * The app under test was just installed, fresh, onto this iOS simulator by
   * whatever booted it (`installAppIfAbsent`). The session takes that install
   * as it is: no build check, no reinstall, and a fresh-install startup launch.
   */
  appInstalledFresh?: boolean
  /**
   * The daemon already holds this device with the agent running and the app
   * launched (the sequential CLI's primary setup). Skip install / agent /
   * launch: connect, re-select, verify the session and probe capabilities.
   */
  adopt?: boolean
  /**
   * With `adopt`: the launch that already happened has not been consumed by
   * any test, so it is this session's `clear · file` prepared state.
   */
  adoptPrepared?: boolean
  /**
   * With `adopt`: verify the session (agent alive, app in front) before
   * returning. Default true. A per-run child whose runner performs a reset —
   * which ends with its own readiness check — passes false to skip the
   * duplicate round trip.
   */
  adoptVerify?: boolean
  /**
   * Sticky reset-capability knowledge from a parent process (in-app hooks
   * detected on this device by an earlier run). Seeds the session's own
   * capabilities so `appReset: 'auto'` resolves warm from the first file, and
   * the hooks probe is skipped when the answer is already known.
   */
  seedCapabilities?: ResetCapabilities
  /** Reinstall the app even when the installed build matches. */
  forceInstall?: boolean
  /**
   * With `adopt`: told when the open reinstalled a build that changed since
   * the daemon installed it ({@link reinstallChangedBuild}).
   */
  onReinstalled?: (serial: string, outcome: BuildCheckOutcome) => void
  /** Headless CI emulators have no lockscreen — skip the wake/unlock RPCs. */
  skipWakeUnlock?: boolean
  /**
   * Ask the daemon to refresh its device listing before selecting. A daemon
   * that (re)connects later than its listing (a respawned UI worker) may not
   * know the device yet.
   */
  refreshDeviceList?: boolean
  connectTimeoutMs?: number
  /** `launchConfiguredApp` readiness attempts for the startup launch. */
  readinessAttempts?: number
  /** Name of the startup launch in traces/errors (default `startup launch`). */
  launchPhase?: string
  /**
   * Daemon process and agent port to record on the session when the caller
   * spawned the daemon itself (so `closeDeviceSession` tears it down).
   */
  daemonProcess?: ChildProcess
  agentPort?: number
  /**
   * Stamp this device's group name on every trace event it produces. Set for
   * groups of two or more; a single-device run records untagged events, as
   * it always has.
   */
  tagTraceEvents?: boolean
  /**
   * Pre-resolved agent artifacts. A group opens its sessions concurrently,
   * and resolving per device would race two simulator-agent builds against
   * each other — resolve once for the group and pass the result in.
   */
  artifacts?: AgentArtifacts
}

/** Agent / app artifact paths a session needs to (re)start its agent. */
export interface AgentArtifacts {
  agentApkPath?: string
  agentTestApkPath?: string
  iosXctestrunPath?: string
  iosAppPath?: string
}

// ─── Daemon processes ───

export interface SpawnDaemonOptions {
  daemonBin?: string
  port: number
  agentPort: number
  platform?: string
  stdio?: StdioOptions
  /** Anchor a relative `daemonBin` here (the config's rootDir). */
  rootDir?: string
}

/** Resolve the daemon binary the same way every embedder does. */
export function resolveDaemonBin(config: Pick<TapsmithConfig, 'daemonBin' | 'rootDir'>): string {
  const raw = process.env.TAPSMITH_DAEMON_BIN ?? config.daemonBin ?? findDaemonBin();
  return raw.includes(path.sep) || raw.startsWith('.') ? path.resolve(config.rootDir, raw) : raw;
}

/** A daemon on `port`, forwarding its agent on `agentPort`. */
function daemonArgs(opts: SpawnDaemonOptions): string[] {
  const args = ['--port', String(opts.port), '--agent-port', String(opts.agentPort)];
  if (opts.platform) args.push('--platform', opts.platform);
  return args;
}

/** Wait for a daemon to answer on `address`; false when it does not. */
export async function waitForDaemon(address: string, timeoutMs = 10_000): Promise<boolean> {
  const client = new TapsmithGrpcClient(address);
  try {
    return await client.waitForReady(timeoutMs);
  } finally {
    client.close();
  }
}

/**
 * Spawn a daemon and wait for it. Kills the process and throws when it does
 * not come up, so callers never hold a handle to a daemon that is not there.
 */
export async function startDaemon(
  opts: SpawnDaemonOptions & { timeoutMs?: number; describe?: string },
): Promise<{ process: ChildProcess; address: string }> {
  // Its stderr, unless the caller routes its output elsewhere: a daemon that
  // does not come up is reported in its own words (PILOT-463).
  const output = opts.stdio === undefined ? captureDaemonOutput(undefined, () => {}) : undefined;
  const startFailure = (outcome: DaemonStartFailed): Error => {
    const message = daemonStartFailure(`${opts.describe ?? 'daemon'} on port ${opts.port} did not start`, {
      ...outcome,
      recentOutput: output?.recentOutput() ?? '',
    });
    output?.dispose();
    return new Error(message);
  };
  let spawned: ReturnType<typeof spawnDaemonBinary>;
  try {
    spawned = spawnDaemonBinary(opts.daemonBin ?? 'tapsmith-core', daemonArgs(opts), { stdio: output?.stdio ?? opts.stdio ?? 'ignore' });
  } finally {
    output?.closeParentFds();
  }
  if (!spawned.ok) throw startFailure(spawned);
  const child = spawned.child;
  const address = `localhost:${opts.port}`;
  const client = new TapsmithGrpcClient(address);
  let started: DaemonStartOutcome;
  try {
    started = await awaitDaemonStart(spawned, client, {
      budgetMs: opts.timeoutMs ?? 10_000,
      address,
    });
  } finally {
    client.close();
  }
  if (!started.ok) {
    try { child.kill(); } catch { /* already dead */ }
    throw startFailure(started);
  }
  output?.dispose();
  child.unref();
  return { process: child, address };
}

// ─── Artifact resolution ───

/**
 * Resolve agent APK / xctestrun / device-signed .app paths for a device. The
 * xctestrun is auto-detected like every embedder did: the device slice under
 * `ios-agent/.build-device` (a checkout's, or the npm install's under
 * `~/.tapsmith/ios-agent`) for physical devices; for simulators
 * `ensureSimulatorAgent` also rebuilds on SDK mismatch instead of handing the
 * daemon a stale xctestrun that xcodebuild rejects at startup.
 */
export async function resolveAgentArtifacts(
  config: TapsmithConfig,
  serial: string,
  onProgress?: (message: string) => void,
  options: {
    /**
     * Fail when a physical iOS device has no device-slice xctestrun to run
     * (the agent cannot start without one). Off for adopting sessions, whose
     * agent is already running.
     */
    requireXctestrun?: boolean
  } = {},
): Promise<AgentArtifacts> {
  const agentApkPath = config.agentApk
    ? path.resolve(config.rootDir, config.agentApk)
    : findAgentApk();
  const agentTestApkPath = config.agentTestApk
    ? path.resolve(config.rootDir, config.agentTestApk)
    : findAgentTestApk();

  if (config.platform !== 'ios') {
    return { agentApkPath, agentTestApkPath };
  }

  // TAPSMITH_IOS_XCTESTRUN pins a locally built agent for any config that does
  // not set `iosXctestrun` — CI configs read it explicitly.
  let iosXctestrunPath = config.iosXctestrun
    ? path.resolve(config.rootDir, config.iosXctestrun)
    : process.env.TAPSMITH_IOS_XCTESTRUN || undefined;
  if (iosXctestrunPath && options.requireXctestrun) {
    // A path to nothing would only fail later, deep inside xcodebuild. Name
    // it here, with the likely cause (PILOT-264).
    const resolve = await import('./ios-device-resolve.js');
    if (!fs.existsSync(iosXctestrunPath)) {
      // The resolved path shows the rootDir a relative `iosXctestrun` was
      // resolved against.
      const source = config.iosXctestrun ? '`iosXctestrun`' : 'TAPSMITH_IOS_XCTESTRUN';
      throw tagFailureKind(new Error(resolve.describeMissingExplicitXctestrun(iosXctestrunPath, source)), 'config');
    }
    const stale = resolve.staleExplicitXctestrunWarning(iosXctestrunPath);
    if (stale) process.stderr.write(`[tapsmith] ${stale}\n`);
  }
  const { isPhysicalDevice } = await import('./ios-devicectl.js');
  const physical = isPhysicalDevice(serial);
  if (!iosXctestrunPath) {
    if (physical) {
      const { findDeviceXctestrun, describeMissingDeviceXctestrun } = await import('./ios-device-resolve.js');
      iosXctestrunPath = findDeviceXctestrun(config.rootDir);
      if (!iosXctestrunPath && options.requireXctestrun) {
        throw tagFailureKind(new Error(describeMissingDeviceXctestrun(config.rootDir)), 'infrastructure');
      }
    } else {
      const { ensureSimulatorAgent } = await import('./ios-simulator-build.js');
      onProgress?.('resolving iOS simulator agent');
      iosXctestrunPath = await ensureSimulatorAgent();
    }
    if (iosXctestrunPath) onProgress?.(`auto-detected xctestrun: ${path.basename(iosXctestrunPath)}`);
  }
  // The daemon caches the .app path so physical-device `clearAppData` can
  // reinstall via devicectl; simulators and Android ignore it.
  const iosAppPath = config.app ? path.resolve(config.rootDir, config.app) : undefined;
  return { agentApkPath, agentTestApkPath, iosXctestrunPath, iosAppPath };
}

// ─── App install ───

interface InstallOutcome {
  /** Whether this check installed the app (a fresh install or a reinstall). */
  installed: boolean
  /**
   * Whether the install was a *fresh* one — onto a device with no data
   * container for the app — which is the only case the startup launch may
   * skip its clear (a reinstall keeps the data).
   */
  freshInstall: boolean
  /** It reinstalled because the installed build could not be compared with the one on disk. */
  uncompared?: boolean
  /**
   * An iOS simulator install still running. It is started here and awaited by
   * the caller right before the agent starts, so agent-artifact resolution
   * (possibly an xcodebuild) overlaps with the install instead of waiting
   * behind it. Resolves once the install is complete and reported.
   */
  pending?: Promise<void>
}

/**
 * The error for a package-only Android config whose app the device lacks,
 * worded as the iOS agent's for a simulator without the app.
 */
export function absentAndroidAppMessage(pkg: string, serial: string): string {
  return `${pkg} is not installed on ${serial}, and the config has no \`apk\`, so Tapsmith has nothing to install. `
    + 'Set `apk` in your Tapsmith config to the built APK so Tapsmith installs it, or install it yourself '
    + `(adb -s ${serial} install <path/to/app.apk>), and check that \`package\` is the app's applicationId.`;
}

/**
 * Install the app under test unless the device already holds this exact
 * build. Progress lines keep the wording the parallel workers always emitted
 * (the dispatcher's launch-phase tracker parses them); `onPhase` carries the
 * sequential CLI's step details.
 */
async function installAppUnderTest(
  config: TapsmithConfig,
  device: Device,
  serial: string,
  opts: {
    /**
     * An Android app with no `apk` to install that the device definitely
     * lacks: `refuse` stops here, naming the device (a test session, whose
     * launch would only fail with pm's bare "Failed"); `allow` goes on (the
     * MCP server's agent start, which has uses without the app).
     */
    absentApp: 'refuse' | 'allow'
    freshDevice?: boolean
    forceInstall?: boolean
    appInstalledFresh?: boolean
    onProgress?: (m: string) => void
    onPhase?: OpenDeviceSessionOptions['onPhase']
    /** Android: the device reads of this check, already started ({@link startAndroidInstallReads}). */
    reads?: AndroidInstallReads
  },
): Promise<InstallOutcome> {
  const progress = opts.onProgress ?? (() => {});
  const phase = withReadableFailures(opts.onPhase);
  // Session-start breakdown (PILOT-1134): one timing line per install check,
  // in the daemon's timing log. `check_ms` is the installed-build comparison,
  // the rest the install itself.
  const started = Date.now();
  let checkMs: number | undefined;
  const checked = (): void => { checkMs = Date.now() - started; };
  const timing = (result: string): void => {
    const check = checkMs === undefined ? '' : ` check_ms=${checkMs}`;
    timingLog(`kind=boot name=app_install dur_ms=${Date.now() - started} result=${result}${check} platform=${config.platform}`);
  };

  // Before anything looks at the device: with the build missing, an app
  // already installed would otherwise stand in for it (PILOT-1381).
  let artifact: string | undefined;
  try {
    artifact = resolveAppArtifact(config);
  } catch (err) {
    // Started first, as every other install failure is: a step that fails
    // without starting leaves the device step open, and the sequential CLI
    // would report the healthy device as failing to set up.
    const configured = (config.platform === 'ios' ? config.app : config.apk) ?? '';
    phase('install', 'start', `checking ${path.basename(configured)}`);
    phase('install', 'fail', err instanceof Error ? err.message : String(err));
    throw err;
  }

  if (config.platform !== 'ios') {
    if (!artifact) {
      // Only a definite "not installed": a device that cannot say goes on,
      // and the launch reports whatever is wrong.
      if (opts.absentApp === 'refuse' && config.package && packageInstallState(serial, config.package) === false) {
        const message = absentAndroidAppMessage(config.package, serial);
        phase('install', 'start', `checking whether ${config.package} is installed`);
        phase('install', 'fail', message);
        throw tagFailureKind(new Error(message), 'app_launch');
      }
      progress('app install skipped');
      phase('install', 'skip', 'no Android APK configured');
      return { installed: false, freshInstall: false };
    }
    const resolvedApk = artifact;
    phase('install', 'start', `checking ${path.basename(resolvedApk)}`);
    // One adb shell, and asynchronous: on Android this runs while the device
    // is selected and the agent starts, whose RPCs a blocking call would hold
    // back (PILOT-1642). A read made during the selection is used only when
    // it got a whole answer (not installed, or a match or mismatch): the
    // selection's CA install restarts adbd once per boot on a rootable image
    // that is not root yet, which can cut a read short, so anything less is
    // asked again now.
    // A match also needs the local build to be the one it was made against:
    // a rebuild that lands during the selection must not be skipped as the
    // build the device already holds, so the build on disk is stamped again.
    const early = opts.reads ? await opts.reads.comparison : undefined;
    let found = early;
    const sameBuild = async (): Promise<boolean> => {
      const [stampedBefore] = await opts.reads!.stamps;
      return stampedBefore !== undefined && stampedBefore === await localBuildStamp(resolvedApk);
    };
    const whole = found?.installed === false
      || found?.matches === false
      || (found?.matches === true && await sameBuild());
    if (!whole && config.package) {
      found = await compareInstalledApk(serial, config.package, resolvedApk);
      // An app the early read saw stays installed when the second read
      // cannot answer: taking it for absent would make the reinstall a
      // fresh install, which skips the startup clear.
      if (found.installed === undefined && early?.installed === true) found = { installed: true, matches: undefined };
    }
    const wasInstalled = found?.installed === true;
    // A rebuilt APK must replace the installed one; a freshly-launched AVD
    // snapshot may hold a stale build *with* data, so it is always reinstalled.
    // Only a definite match skips the install: a comparison that could not be
    // made (an adb timeout, an unreadable APK) reinstalls, as the simulator's
    // does — a false "matches" would test stale code.
    const comparison = wasInstalled ? found?.matches : undefined;
    const buildDiffers = wasInstalled && comparison !== true;
    const upToDate = !opts.freshDevice && wasInstalled && !buildDiffers;
    checked();
    if (upToDate && !opts.forceInstall) {
      progress(`app ${config.package} already installed (matching build), skipping APK install`);
      phase('install', 'complete', `${config.package} already installed (matching build)`);
      timing('matching');
      return { installed: false, freshInstall: false };
    }
    const why = !buildDiffers ? ''
      : comparison === false ? ' (installed build differs)'
        : ' (could not compare it with the installed build)';
    progress(`${wasInstalled ? 'reinstalling' : 'installing'} app APK ${path.basename(resolvedApk)}${why}`);
    try {
      await device.installApk(resolvedApk);
      if (config.package) await waitForPackageIndexed(serial, config.package);
    } catch (err) {
      phase('install', 'fail', `failed to install ${path.basename(resolvedApk)}`);
      timing('failed');
      throw carryFailureKind(err, new Error(`Failed to install app APK: ${err instanceof Error ? err.message : String(err)}`), 'app_launch');
    }
    progress('app install complete');
    phase('install', 'complete', `installed ${path.basename(resolvedApk)}`);
    timing(wasInstalled ? 'reinstalled' : 'installed');
    return { installed: true, freshInstall: !wasInstalled, ...(buildDiffers && comparison === undefined ? { uncompared: true } : {}) };
  }

  if (!artifact) {
    progress('app install skipped');
    phase('install', 'skip', 'no iOS app configured');
    return { installed: false, freshInstall: false };
  }
  const resolvedApp = artifact;
  phase('install', 'start', `checking ${path.basename(resolvedApp)}`);
  const { isPhysicalDevice, installAppOnDevice, isAppInstalledOnDevice } = await import('./ios-devicectl.js');
  if (isPhysicalDevice(serial)) {
    const wasInstalled = !!config.package && (await isAppInstalledOnDevice(serial, config.package));
    checked();
    if (wasInstalled && !opts.forceInstall && !opts.freshDevice) {
      progress(`app ${config.package} already installed, skipping app install`);
      phase('install', 'complete', `${config.package} already installed on device`);
      timing('present');
      return { installed: false, freshInstall: false };
    }
    progress(`${wasInstalled ? 'reinstalling' : 'installing'} ${path.basename(resolvedApp)} on device`);
    try {
      await installAppOnDevice(serial, resolvedApp);
    } catch (err) {
      phase('install', 'fail', `failed to install ${path.basename(resolvedApp)}`);
      timing('failed');
      throw carryFailureKind(err, new Error(`Failed to install iOS app: ${err instanceof Error ? err.message : String(err)}`), 'app_launch');
    }
    progress('app install complete');
    phase('install', 'complete', `installed ${path.basename(resolvedApp)} on ${serial}`);
    timing(wasInstalled ? 'reinstalled' : 'installed');
    return { installed: true, freshInstall: !wasInstalled };
  }
  if (opts.appInstalledFresh) {
    // Timed where it happened (installAppIfAbsent's `stage=boot` line).
    progress('app install complete');
    phase('install', 'complete', `installed ${path.basename(resolvedApp)} while booting the simulator`);
    return { installed: true, freshInstall: true };
  }
  // Skip only when the whole installed bundle is byte-identical — simulator
  // state can outlive a run, a presence-only skip silently tests a stale
  // build, and so does comparing one file (a Debug stub executable, PILOT-913).
  // With --force-install the build is not compared: it is reinstalled anyway.
  const wasInstalled = !!config.package && isAppInstalled(serial, config.package);
  const compared = !opts.freshDevice && !opts.forceInstall && wasInstalled;
  const matches = compared && await installedAppMatches(serial, config.package!, resolvedApp);
  checked();
  if (matches) {
    progress(`app ${config.package} already installed (matching build), skipping app install`);
    phase('install', 'complete', `${config.package} already installed (matching build)`);
    timing('matching');
    return { installed: false, freshInstall: false };
  }
  const why = compared ? ' (installed build differs)' : '';
  progress(`${wasInstalled ? 'reinstalling' : 'installing'} ${path.basename(resolvedApp)}${why}`);
  // Asynchronous: the caller resolves agent artifacts meanwhile and awaits
  // this before the agent starts (the iOS agent launches the app itself).
  const pending = installAppAsync(serial, resolvedApp).then(
    () => {
      progress('app install complete');
      phase('install', 'complete', `installed ${path.basename(resolvedApp)}`);
      timing(wasInstalled ? 'reinstalled' : 'installed');
    },
    (err: unknown) => {
      phase('install', 'fail', `failed to install ${path.basename(resolvedApp)}`);
      timing('failed');
      throw carryFailureKind(err, new Error(`Failed to install iOS app: ${err instanceof Error ? err.message : String(err)}`), 'app_launch');
    },
  );
  // The caller awaits this only after resolving the agent artifacts, which
  // can take minutes when the simulator agent has to build. A rejection in
  // that window must not surface as an unhandled rejection (the sequential
  // CLI's fatal handler would tear the run down and lose the message above),
  // so the promise is observed now; the caller's await still sees the error.
  pending.catch(() => {});
  return { installed: true, freshInstall: !wasInstalled, pending };
}

/**
 * Install the config's app on `serial` unless it already holds it — the
 * check every test run makes: the exact build on a simulator or emulator,
 * the bundle's presence on a physical iOS device — and wait for the install
 * to end.
 * For a caller that starts the agent itself (the MCP server): the iOS agent
 * launches the app as soon as it is up, so it must be in place first.
 * `client`'s daemon must already be pointed at `serial`.
 */
export async function installConfiguredApp(
  config: TapsmithConfig,
  client: TapsmithGrpcClient,
  serial: string,
  opts: { onProgress?: (m: string) => void } = {},
): Promise<void> {
  const device = new Device(client, config);
  const install = await checkInstallAndRemember(config, device, serial, { absentApp: 'allow', onProgress: opts.onProgress });
  if (install.pending) await install.pending;
}

// ─── Rebuilt apps in long-lived sessions (PILOT-1397) ───

/** The stamp of the copy installed on an emulator or simulator (`build-stamp.ts`). */
async function installedBuildStamp(config: TapsmithConfig, serial: string, artifact: string): Promise<string | undefined> {
  if (!config.package) return undefined;
  return config.platform === 'ios'
    // Where the last proof of this same build found the bundle: a watch or
    // MCP child is a fresh process, and asking simctl again costs most of a
    // second per run. Never another app's: the token must name this bundle
    // id and artifact.
    ? installedSimulatorAppStamp(serial, config.package, simulatorContainerOf(verifiedBuilds.get(serial), config.package, artifact))
    : installedApkStamp(serial, config.package);
}

/**
 * The record of a passed check: the app's id, the build's path, and the
 * stamps of the build on disk and of the device's copy. The id is part of
 * it, so a config that names another app with the same build path never
 * matches (or reuses the other app's simulator container).
 */
function verifiedBuildToken(config: TapsmithConfig, artifact: string, local: string | undefined, installed: string | undefined): string | undefined {
  return config.package && local && installed ? `${config.package}\n${artifact}\n${local}\n${installed}` : undefined;
}

/** The simulator container path a verified-build token for `bundleId` and `artifact` holds (`<bundleId>\n<artifact>\n…\napp:<container>:<hash>`), if any. */
function simulatorContainerOf(token: string | undefined, bundleId: string, artifact: string): string | undefined {
  const [tokenBundleId, tokenArtifact, , installed] = token?.split('\n') ?? [];
  if (tokenBundleId !== bundleId || tokenArtifact !== artifact || !installed?.startsWith('app:')) return undefined;
  const end = installed.lastIndexOf(':');
  return end > 4 ? installed.slice(4, end) : undefined;
}

/**
 * The startup install check, recording a matching build as the device's
 * verified one, so the first check of a long-lived session that follows is
 * the cheap one. Both stamps are read before the check starts, so a build
 * another tool installs while the check runs never gets recorded. A build this check installs is not
 * recorded: nothing ties the copy found after the install to the install,
 * so the session's first check compares it in full once (unless the copy
 * cannot be compared at all, see below).
 */
function readBuildStamps(config: TapsmithConfig, serial: string, artifact: string): Promise<[string | undefined, string | undefined]> {
  return Promise.all([localBuildStamp(artifact), installedBuildStamp(config, serial, artifact).catch(() => undefined)]);
}

/**
 * The Android install check's device reads, started before the check itself
 * (PILOT-1642): the build stamps, then the comparison of the installed APK
 * with the local build. Neither promise rejects.
 */
interface AndroidInstallReads {
  stamps: Promise<[string | undefined, string | undefined]>
  comparison: Promise<InstalledApkComparison>
}

/**
 * Starts the reads of the Android install check, so they run while the
 * daemon selects the device (about 0.25 s, mostly the CA install) instead of
 * after it. Only reads: whatever they find, the check itself decides and
 * installs, as it always has. The stamps are read before the comparison
 * starts, as {@link checkInstallAndRemember} reads them.
 */
function startAndroidInstallReads(config: TapsmithConfig, serial: string, apk: string): AndroidInstallReads {
  const stamps = readBuildStamps(config, serial, apk).catch((): [undefined, undefined] => [undefined, undefined]);
  const pkg = config.package;
  const comparison = stamps.then(() => (pkg
    ? compareInstalledApk(serial, pkg, apk)
    : { installed: undefined, matches: undefined }));
  return { stamps, comparison };
}

/** The config's APK, when it names one that exists; never throws (the install check reports a missing one). */
function apkToInstallFrom(config: TapsmithConfig): string | undefined {
  if (!config.package) return undefined;
  try {
    return resolveAppArtifact(config);
  } catch {
    return undefined;
  }
}

async function checkInstallAndRemember(
  config: TapsmithConfig,
  device: Device,
  serial: string,
  opts: Parameters<typeof installAppUnderTest>[3],
): Promise<InstallOutcome> {
  let artifact: string | undefined;
  try {
    artifact = config.package ? resolveAppArtifact(config) : undefined;
  } catch {
    // installAppUnderTest refuses it, with the phases the CLI shows.
  }
  // A physical iPhone has no simulator container: it stamps as `undefined`,
  // and nothing is recorded (its later checks never run).
  // Both stamps are read before the comparison starts (together, so the
  // tree walk and the device query overlap): one read during it could see a
  // rebuild, or another tool's install, that the comparison never saw.
  const [localBefore, installedBefore] = opts.reads
    ? await opts.reads.stamps
    : artifact ? await readBuildStamps(config, serial, artifact) : [undefined, undefined];
  const install = await installAppUnderTest(config, device, serial, opts);
  if (artifact && !install.installed) {
    const verified = verifiedBuildToken(config, artifact, localBefore, installedBefore);
    if (verified !== undefined) verifiedBuilds.set(serial, verified);
  } else if (artifact && localBefore && install.uncompared) {
    // A device whose copy cannot be compared reinstalls on every full check:
    // the copy found after this install is the best evidence there is.
    const built = localBefore;
    const verifiedArtifact = artifact;
    void (install.pending ?? Promise.resolve()).then(async () => {
      const verified = verifiedBuildToken(config, verifiedArtifact, built, await installedBuildStamp(config, serial, verifiedArtifact));
      if (verified !== undefined) verifiedBuilds.set(serial, verified);
    }).catch(() => {});
  }
  return install;
}

/** What {@link reinstallChangedBuild} did. */
export interface BuildCheckOutcome {
  /** The app was reinstalled and relaunched; `session.prepared` is that launch. */
  reinstalled: boolean
  /** One line for the user, when it reinstalled, e.g. `Reinstalled app-release.apk (build changed since the last run)`. */
  message?: string
  /** How long the reinstall and relaunch took. */
  durationMs?: number
}

/**
 * Before a run in a session that outlives one (UI mode, watch, MCP): make
 * sure the device still holds the configured build, and reinstall it when
 * it does not — a rebuild since the session started, or a different build
 * someone else put on the device. The same check `tapsmith test` makes at
 * startup (`installAppUnderTest`: a missing build is refused, a comparison
 * that cannot be made reinstalls), run only when the build on disk or the
 * copy on the device changed since it last passed.
 *
 * A reinstall replaces the running app, so it is relaunched from cleared
 * data right away, and that launch becomes `session.prepared`: the next file
 * starts from a fresh launch of the new build. The user hears of it as a
 * preflight notice (a warning on the next test) and through `onProgress`.
 *
 * Physical iPhones are left alone: their startup check is presence only
 * (a devicectl round trip of seconds), so there is nothing cheaper to repeat.
 * Without a `package` there is nothing to compare against.
 */
export async function reinstallChangedBuild(
  session: DeviceSession,
  opts: { onProgress?: (m: string) => void } = {},
): Promise<BuildCheckOutcome> {
  const { config, serial } = session;
  if (!config.package) return { reinstalled: false };
  if (config.platform === 'ios') {
    // By the UDID's shape, not devicectl: a listing takes seconds, and this
    // runs before every file.
    const { isSimulatorUdid } = await import('./ios-devicectl.js');
    if (!isSimulatorUdid(serial)) return { reinstalled: false };
  }
  // Refuses a build that has gone (a `gradle clean`), as the startup check does.
  const artifact = resolveAppArtifact(config);
  if (!artifact) return { reinstalled: false };

  // Stamped before the check, so a build written while it runs is never
  // recorded as the one it compared.
  const [local, before] = await Promise.all([localBuildStamp(artifact), installedBuildStamp(config, serial, artifact)]);
  const token = (installed: string | undefined): string | undefined => verifiedBuildToken(config, artifact, local, installed);
  const known = token(before);
  if (known !== undefined && verifiedBuilds.get(serial) === known) return { reinstalled: false };

  verifiedBuilds.delete(serial);
  const started = Date.now();
  const install = await installAppUnderTest(config, session.device, serial, { absentApp: 'allow', onProgress: opts.onProgress });
  if (install.pending) await install.pending;
  // Only a match is recorded, with the stamps taken before the comparison:
  // a copy stamped after an install might be another tool's install that
  // landed since, so the next check compares the reinstalled build in full.
  if (!install.installed) {
    const verified = token(before);
    if (verified !== undefined) verifiedBuilds.set(serial, verified);
    return { reinstalled: false };
  }
  // The exception is a device whose copy cannot be compared at all: every
  // full check would reinstall, so the copy found after this install is
  // recorded as the best evidence there is.
  if (install.uncompared) {
    const verified = token(await installedBuildStamp(config, serial, artifact));
    if (verified !== undefined) verifiedBuilds.set(serial, verified);
  }

  const name = path.basename(artifact);
  // "No longer on the device" only when the device's copy could not be
  // stamped either: a presence lookup that timed out on a busy host also
  // reads as "not installed", and the stamp before the check saw it there.
  const message = install.freshInstall && before === undefined ? `Installed ${name} (the app was no longer on the device)`
    : install.uncompared ? `Reinstalled ${name} (could not compare it with the installed build)`
      : `Reinstalled ${name} (build changed since the last run)`;
  opts.onProgress?.(`relaunching ${config.package} after the reinstall`);
  // Hook detection and what restores learnt described the old build, and
  // only ever upgrade: the relaunch probes the new one afresh (in place, as
  // the runner shares the object).
  if (session.context.capabilities) forgetBuildCapabilities(session.context.capabilities);
  try {
    // Always from cleared data: a reinstall keeps the old build's data, and
    // the agent that launches a freshly installed app at its own start is
    // already running.
    session.prepared = await launchConfiguredApp(session.context, 'launch after reinstall', { freshInstall: false });
  } catch (err) {
    session.prepared = undefined;
    throw carryFailureKind(err, new Error(`${session.label}: ${message}, but failed to launch it: ${err instanceof Error ? err.message : String(err)}`), 'app_launch');
  }
  session.context.notices.push({ kind: 'app-reinstalled', title: name, message: `${message}.`, timestamp: Date.now() });
  return { reinstalled: true, message, durationMs: Date.now() - started };
}

/**
 * Launch the configured app on a simulator. Best-effort: the app may already
 * be running. Physical devices are skipped — `simctl launch` is simulator-only.
 */
async function launchSimulatorApp(config: TapsmithConfig, serial: string): Promise<void> {
  if (config.platform !== 'ios' || !config.package) return;
  const { isPhysicalDevice } = await import('./ios-devicectl.js');
  if (isPhysicalDevice(serial)) return;
  try {
    execFileSync('xcrun', ['simctl', 'launch', serial, config.package], { stdio: 'ignore' });
  } catch {
    // App may already be running
  }
}

// ─── Session lifecycle ───

/**
 * Claim `spec.serial` for `session`, refusing when another live session holds
 * the device, or drives a device through this very daemon.
 *
 * The daemon check compares the daemon's *active* device with the other
 * session's claim: an address alone is not proof, since a port a dead daemon
 * left behind can be reused by an unrelated, freshly started one.
 */
async function claimForSession(
  client: TapsmithGrpcClient,
  spec: DeviceSessionSpec,
  session: SessionIdentity,
): Promise<void> {
  const daemonHolder = await daemonDriverElsewhere(
    spec.daemonAddress,
    () => client.listDevices().then((res) => res.devices.find((d) => d.state === 'Active')?.serial),
    session,
  );
  if (daemonHolder) throw new DaemonClaimedError(spec.daemonAddress, daemonHolder);
  claimDeviceOrThrow(spec.serial, session, { daemonAddress: spec.daemonAddress });
}

/**
 * Open a session on one device: connect to its daemon, select the device,
 * wake it, install the app, start the agent and cold-launch (or, with
 * `adopt`, verify what the daemon already holds). Throws with the session
 * label in the message when any step fails; the caller decides whether that
 * retires a worker or fails the run.
 */
export async function openDeviceSession(
  spec: DeviceSessionSpec,
  baseConfig: TapsmithConfig,
  opts: OpenDeviceSessionOptions,
): Promise<DeviceSession> {
  const progress = opts.onProgress ?? (() => {});
  const phase = withReadableFailures(opts.onPhase);
  const label = `${opts.label} (${spec.serial})`;
  const config: TapsmithConfig = { ...baseConfig, device: spec.serial, daemonAddress: spec.daemonAddress };

  // Each step of the open, as `scope=session` lines in the timing log.
  const timeline = new PhaseTimeline('session', `platform=${config.platform}`);
  timeline.phase('connect');
  progress(`connecting to daemon on ${spec.daemonAddress}`);
  const client = opts.client ?? new TapsmithGrpcClient(spec.daemonAddress);
  const ready = await client.waitForReady(opts.connectTimeoutMs ?? 10_000);
  if (!ready) {
    timeline.end('failed');
    if (!opts.client) client.close();
    throw tagFailureKind(new Error(`${label}: Failed to connect to daemon at ${spec.daemonAddress}`), 'infrastructure');
  }

  const device = new Device(client, config);
  if (opts.tagTraceEvents) device._traceDeviceId = spec.name;
  // Whether this session's app runs behind the network proxy: the trace
  // records network, or the run's tests use the network APIs (PILOT-1013).
  // The daemon prepares for it (on an iOS simulator, gRPC's DNS resolver at
  // every launch; on a physical iPhone, the Wi-Fi proxy) only when told.
  const networkTracingEnabled = isNetworkTracingEnabled(config.trace) || opts.startNetworkProxy !== false;
  const capabilities: ResetCapabilities = {};
  const session: DeviceSession = {
    name: spec.name,
    serial: spec.serial,
    daemonAddress: spec.daemonAddress,
    client,
    device,
    config,
    label,
    capabilities,
    context: {
      label,
      config,
      device,
      client,
      deviceSerial: spec.serial,
      networkTracingEnabled,
      capabilities,
      notices: [],
      relaunches: { count: 0 },
      freshInAppReset: { pending: false },
    },
    daemonProcess: opts.daemonProcess,
    agentPort: opts.agentPort,
    ownsClient: !opts.client,
    adopted: !!opts.adopt,
  };

  // A test's own launches of the app land where the session's do: on the app,
  // not on an Expo development build's dev launcher or dev menu.
  device._afterAppLaunch = (pkg) => (pkg === config.package ? connectDevClient(session.context, { launchedAt: Date.now() }) : Promise.resolve(false));
  // A locator that misses on such a build says so when the app is on React
  // Native's red screen (or a load error) rather than suggesting a scroll.
  watchForDevScreens(client, () => loadsJsFromMetro(session.context));
  device._afterOpenLink = () => connectDevClient(session.context, {
    // Android reports a link delivered once the app is in front, drawn or not.
    ...(config.platform === 'ios' ? { settleMs: LINK_SETTLE_MS } : {}),
    ifInFront: true,
  });

  // Whether this open holds the session's claim on the device. A failed open
  // gives back this process's hold, so a long-lived session (UI, watch, an MCP
  // server) does not go on holding a device it never got to drive. The claim
  // itself ends only if no other process of the session holds it: a device
  // the session's root provisioned for a worker stays the session's while it
  // lives, since that worker may be respawned onto it. Not an adopting open: the device
  // is one the session set up and goes on driving elsewhere (a watch re-run
  // child, a UI worker adopting the primary), and its failure here says
  // nothing about that.
  let claimed = false;
  try {
    timeline.phase('claim');
    progress(`claiming device ${spec.serial}`);
    await claimForSession(client, spec, opts.claimSession);
    claimed = true;
    // Android with an APK to install from: the install check's device reads
    // start now and run while the device is selected, and the agent starts
    // ahead of the check (below). Not when adopting, nor on an emulator this
    // run just booted, which gets the whole sequence one step at a time.
    const earlyApk = config.platform !== 'ios' && !opts.adopt && !opts.freshDevice ? apkToInstallFrom(config) : undefined;
    const installReads = earlyApk ? startAndroidInstallReads(config, spec.serial, earlyApk) : undefined;
    timeline.phase('select');
    progress(`selecting device ${spec.serial}`);
    if (opts.refreshDeviceList) await device.listDevices();
    let unreachableSince: number | undefined;
    await retryDeviceSelection(
      () => device.setDevice(
        spec.serial,
        networkTracingEnabled,
        networkHostsForPac(config.trace),
        networkPassthroughHosts(config.trace),
      ),
      async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        // A physical iPhone devicectl only remembers is absent from the
        // daemon's list, so its "not found" would be retried for minutes.
        // Checked only on "not found" (a healthy selection never pays for the
        // devicectl call), and given up on once the phone has looked
        // unreachable for the grace period, so one that is re-enumerating is
        // still picked up (PILOT-386).
        if (config.platform === 'ios' && message.includes('not found. Run ListDevices')) {
          const { describeUnreachablePhysicalDevice } = await import('./ios-devicectl.js');
          const unreachable = await describeUnreachablePhysicalDevice(spec.serial);
          // Not reset when a probe comes back empty: that is as likely a slow
          // devicectl as a phone that came back, and one that came back is
          // selected by the next attempt anyway.
          if (unreachable) {
            unreachableSince ??= Date.now();
            if (Date.now() - unreachableSince >= DEVICE_SELECT_UNREACHABLE_GRACE_MS) throw new Error(unreachable);
          }
        }
        progress(`device selection failed transiently, retrying: ${describeGrpcStatus(message)}`);
      },
    );

    if (!opts.skipWakeUnlock) {
      timeline.phase('wake');
      try {
        progress('waking and unlocking device');
        await device.wake();
        await device.unlock();
      } catch {
        // Non-fatal — the device may already be awake and unlocked.
      }
    }

    // Before the install, the agent and the launch, so the connections the
    // app opens go through the proxy (on an iOS simulator, once the Network
    // Extension has picked up the app's process, within about 2 s of launch).
    // Silent: see `Device._startNetworkProxyForSession`.
    if (opts.startNetworkProxy && !opts.adopt) {
      timeline.phase('proxy');
      progress('starting the network proxy');
      await device._startNetworkProxyForSession({
        requireIsolation: opts.startNetworkProxy.multiDevice,
        httpPorts: resolveTraceConfig(config.trace).networkHttpPorts,
      });
    }

    if (opts.adopt) {
      timeline.phase('adopt');
      // The daemon already installed, started the agent and launched (the
      // CLI's primary setup, or a previous run through the same daemon).
      // Resolve the artifact paths recovery needs, then verify and probe.
      Object.assign(session.context, opts.artifacts ?? await resolveAgentArtifacts(config, spec.serial, progress));
      if (opts.seedCapabilities) Object.assign(capabilities, opts.seedCapabilities);
      if (opts.startNetworkProxy && opts.startNetworkProxy.startedBeforeLaunch) device._launchedBehindProxy = true;
      // The build may have changed since the daemon installed it (a rebuild
      // between watch or MCP runs, PILOT-1397). A reinstall relaunches the
      // app, verifying and probing it: that launch is this session's.
      const build = await reinstallChangedBuild(session, { onProgress: progress });
      if (build.reinstalled) {
        opts.onReinstalled?.(spec.serial, build);
        timeline.end();
        return session;
      }
      if (opts.adoptVerify ?? true) {
        progress('attaching to the device session');
        await ensureSessionReady(session.context, `${opts.label} adopt`);
      }
      // Detection only ever upgrades: a session that already knows the app
      // has hooks has nothing to probe for.
      if (!capabilities.hooksDetected) await probeResetCapabilities(session.context);
      // A child that adopts may never run an inline reset (one file, the
      // first one satisfied by the parent's launch), and the parent's own
      // notice has no runner to show it: check here too.
      await checkMissingResetHooks(session.context);
      checkExpoGo(session.context);
      session.prepared = opts.adoptPrepared
        ? { policy: { mode: 'clear', scope: 'file' }, preparedAt: Date.now(), durationMs: 0, source: 'startup launch' }
        : undefined;
      timeline.end();
      return session;
    }

    const isIos = config.platform === 'ios';
    const resolveArtifacts = (): Promise<AgentArtifacts> => opts.artifacts
      ? Promise.resolve(opts.artifacts)
      : resolveAgentArtifacts(config, spec.serial, progress, { requireXctestrun: true });
    const startAgentWith = (artifacts: AgentArtifacts, clearAppDataFirst: boolean): Promise<{ appLaunchedFresh: boolean }> => startAgentWithRetry(
      () => device._startAgent({
        targetPackage: config.package ?? '',
        agentApkPath: artifacts.agentApkPath,
        agentTestApkPath: artifacts.agentTestApkPath,
        iosXctestrunPath: artifacts.iosXctestrunPath,
        iosAppPath: artifacts.iosAppPath,
        networkTracingEnabled,
        clearAppDataFirst,
      }),
      // A progress line is one line: the whole message comes with the final failure.
      (err) => progress(`agent startup failed, retrying once: ${startFailureMessage(err).split('\n')[0]}`),
      { delayMs: AGENT_START_RETRY_DELAY_MS },
    );

    // Android: start the agent first, and check the installed app while it
    // starts (PILOT-1642). The instrumentation targets the agent's own
    // package, so neither the install check nor an install of the app under
    // test touches it, and its start (about a second) no longer waits for
    // them. Everything is still awaited, and reported, in the usual order:
    // an install failure before an agent failure, and the agent's failure
    // only once the install has gone through. Only with an APK to install
    // from (`earlyApk`): without one (a missing build, or a package-only
    // config whose app may be absent) the check refuses before any agent
    // work, as it always has. And only when the device already has the app:
    // a fresh install gives the app a new Linux uid, and with the agent
    // starting alongside it (it installs its own packages when they are
    // missing or changed) which uid each gets would depend on timing. A
    // saved app state (`appState`) holds files owned by the app's uid, so a
    // fresh install keeps the old order — the app first, then the agent —
    // and gets the uid it always got. A reinstall (`install -r`) keeps the
    // uid.
    const installedBefore = installReads ? (await installReads.comparison).installed === true : false;
    let earlyArtifacts: { artifacts: AgentArtifacts } | { error: unknown } | undefined;
    let earlyAgent: Promise<{ appLaunchedFresh: boolean }> | undefined;
    if (earlyApk && installedBefore) {
      timeline.phase('artifacts');
      earlyArtifacts = await resolveArtifacts().then((artifacts) => ({ artifacts }), (error: unknown) => ({ error }));
      if ('artifacts' in earlyArtifacts) {
        earlyAgent = startAgentWith(earlyArtifacts.artifacts, false);
        // Awaited below, after the install check; until then a failure must
        // not surface as an unhandled rejection.
        earlyAgent.catch(() => {});
      }
    }

    timeline.phase('install');
    const checkStarted = Date.now();
    const install = await checkInstallAndRemember(config, device, spec.serial, {
      absentApp: 'refuse',
      freshDevice: opts.freshDevice,
      forceInstall: opts.forceInstall,
      appInstalledFresh: opts.appInstalledFresh,
      onProgress: progress,
      onPhase: phase,
      ...(installReads ? { reads: installReads } : {}),
    });
    let artifacts: AgentArtifacts;
    if (earlyArtifacts) {
      if ('error' in earlyArtifacts) {
        const err = earlyArtifacts.error;
        phase('agent', 'fail', err instanceof Error ? err.message : String(err));
        throw err;
      }
      artifacts = earlyArtifacts.artifacts;
    } else {
      // Resolving the agent artifacts may build the simulator agent; a pending
      // simulator install runs alongside it, and is awaited before the agent
      // starts because the iOS agent launches the app as soon as it is up.
      timeline.phase('artifacts');
      try {
        artifacts = await resolveArtifacts();
      } catch (err) {
        // Never leave the install dangling as an unhandled rejection.
        install.pending?.catch(() => {});
        phase('agent', 'fail', err instanceof Error ? err.message : String(err));
        throw err;
      }
    }
    Object.assign(session.context, artifacts);
    if (install.pending) {
      // A simulator install runs alongside the artifacts: what is left of it
      // once they are resolved is its own step, failure included.
      timeline.phase('install_wait');
      await install.pending;
    }
    // A long-lived parent that opens sessions itself (a UI worker respawned
    // on its own daemon) learns of a replaced build the same way as after an
    // adopt: it says so, and drops what it knew about the old build — once
    // the install has landed (a simulator's runs alongside the agent build).
    // A fresh install onto a device without the app, or a forced one, is no
    // news.
    if (opts.onReinstalled && install.installed && !install.freshInstall && !opts.forceInstall) {
      opts.onReinstalled(spec.serial, {
        reinstalled: true,
        message: `Reinstalled ${path.basename((config.platform === 'ios' ? config.app : config.apk) ?? 'the app')} (the device had a different build)`,
        durationMs: Date.now() - checkStarted,
      });
    }
    let freshInstall = install.freshInstall;
    // The iOS agent launches the app itself as it starts. Unless the app was
    // just installed (no data to clear), it is asked to wipe the app's data
    // first — while xcodebuild starts — so that launch can stand as the clean
    // startup launch instead of being cleared and relaunched after it.
    const clearAppDataFirst = isIos && !!config.package && !freshInstall;

    // Android: clear the app and start its launch now, so its cold start
    // overlaps the agent's start instead of following it. Not on an emulator
    // this run just booted, which gets the whole sequence and a warm-up below.
    // The launch never fails the open from here: if it did not go through,
    // the launch below runs the usual sequence after the agent.
    let earlyLaunch: EarlyLaunch | undefined;
    if (config.platform !== 'ios' && config.package && !opts.freshDevice) {
      timeline.phase('clear');
      progress(`launching ${config.package} while the agent starts`);
      earlyLaunch = await startAndroidLaunchEarly(session.context, { freshInstall });
    }

    timeline.phase('agent');
    progress('starting Tapsmith agent');
    phase('agent', 'start', isIos
      ? `starting iOS agent (${artifacts.iosXctestrunPath ? path.basename(artifacts.iosXctestrunPath) : 'xctestrun not set'})`
      : 'starting Android automation agent');
    let appLaunchedFresh = false;
    try {
      ({ appLaunchedFresh } = await (earlyAgent ?? startAgentWith(artifacts, clearAppDataFirst)));
    } catch (err) {
      let message = err instanceof Error ? err.message : String(err);
      // No agent on the device and no APKs to install it from: say why the
      // APKs are missing, with the project's own install command (PILOT-709).
      if (config.platform !== 'ios') {
        message = await missingAndroidAgentError(message, artifacts, config.rootDir).catch(() => undefined) ?? message;
      }
      phase('agent', 'fail', message);
      throw carryFailureKind(err, new Error(`Failed to start agent: ${message}`), 'infrastructure');
    }
    progress('agent connected');
    phase('agent', 'complete', 'agent connected');
    if (isIos && config.package) {
      if (appLaunchedFresh) {
        // The agent launched the app from wiped (or never-written) data: that
        // is the startup launch, verified and probed like a fresh install's.
        freshInstall = true;
      } else if (freshInstall) {
        // A runner that was already running never launched the app just
        // installed under it.
        await launchSimulatorApp(config, spec.serial);
      }
    }

    timeline.phase('launch');
    const launchPhase = opts.launchPhase ?? 'startup launch';
    if (config.package) {
      progress(`launching ${config.package}`);
      phase('launch', 'start', `launching ${config.package}`);
      try {
        const appLaunched = earlyLaunch ? await earlyLaunch.launched : false;
        session.prepared = await launchConfiguredApp(session.context, launchPhase, {
          freshInstall,
          ...(appLaunched ? { appLaunched } : {}),
          ...(opts.readinessAttempts !== undefined ? { readinessAttempts: opts.readinessAttempts } : {}),
        });
      } catch (err) {
        phase('launch', 'fail', `failed to launch ${config.package}`);
        throw carryFailureKind(err, new Error(`Failed to launch app: ${err instanceof Error ? err.message : String(err)}`), 'app_launch');
      }
      progress('app launched');
      // Said before any test waits on a locator (PILOT-1533); the notice gives the rest.
      phase('launch', 'complete', isExpoGo(config.package)
        ? `launched ${config.package} (Expo Go, which opens its own home screen, not your project)`
        : `launched ${config.package}`);
    } else {
      progress('validating session readiness');
      await ensureSessionReady(session.context, `${opts.label} initialization`);
      progress('session ready');
      phase('launch', 'skip', 'no package configured');
    }

    // Warm up freshly launched emulators by cycling the app once. The first
    // launch on a cold emulator triggers JIT compilation and DEX optimization
    // that makes the first few tests unreasonably slow or time out.
    if (opts.freshDevice && config.package) {
      const fresh = config.platform === 'ios' ? 'simulator' : 'emulator';
      timeline.phase('warmup');
      progress(`warming up fresh ${fresh}`);
      await device.waitForIdle(WARMUP_IDLE_TIMEOUT_MS);
      await device.terminateApp(config.package);
      session.prepared = await launchConfiguredApp(session.context, `${fresh} warmup launch`);
      await device.waitForIdle(WARMUP_IDLE_TIMEOUT_MS);
    }

    timeline.end();
    return session;
  } catch (err) {
    timeline.end('failed');
    await closeDeviceSession(session);
    if (claimed && !opts.adopt) releaseDeviceClaim(spec.serial, opts.claimSession);
    const message = err instanceof Error ? err.message : String(err);
    throw carryFailureKind(err, new Error(message.startsWith(label) ? message : `${label}: ${message}`));
  }
}

/**
 * An `onPhase` sink whose failure details say any gRPC status in words: they
 * are the ✗ rows a slow start ends on. The thrown errors keep
 * gRPC's text for the retry and recovery checks.
 */
function withReadableFailures(
  onPhase: OpenDeviceSessionOptions['onPhase'],
): NonNullable<OpenDeviceSessionOptions['onPhase']> {
  if (!onPhase) return () => {};
  return (step, state, detail) => onPhase(step, state, state === 'fail' ? describeGrpcStatus(detail) : detail);
}

/**
 * Open every session of a device group concurrently, resolving the agent
 * artifacts once for all of them. If any member fails, the ones that opened
 * are closed again and the first failure is thrown — a group is atomic.
 */
export async function openDeviceGroup(
  specs: Array<DeviceSessionSpec & Partial<Pick<OpenDeviceSessionOptions, 'freshDevice' | 'adopt' | 'adoptPrepared' | 'seedCapabilities' | 'daemonProcess' | 'agentPort' | 'refreshDeviceList'>>>,
  config: TapsmithConfig,
  opts: Omit<OpenDeviceSessionOptions, 'freshDevice' | 'adopt' | 'adoptPrepared' | 'seedCapabilities' | 'daemonProcess' | 'agentPort' | 'artifacts' | 'onProgress'> & {
    /** Progress lines are prefixed with the member name for groups of two or more. */
    onProgress?: (message: string, member: DeviceSessionSpec) => void
  },
): Promise<DeviceSession[]> {
  if (specs.length === 0) return [];
  // Claimed before anything slow (the artifact resolution below may build the
  // simulator agent): a device another session holds is refused up front.
  // Without a daemon address — each member's open records it once its daemon
  // has passed the ownership check. Given back if the group does not open (a
  // group is atomic, and so is what it holds), except for adopting members:
  // see openDeviceSession.
  const claimedHere: string[] = [];
  try {
    for (const spec of specs) {
      claimDeviceOrThrow(spec.serial, opts.claimSession);
      if (!spec.adopt) claimedHere.push(spec.serial);
    }
    return await openClaimedDeviceGroup(specs, config, opts);
  } catch (err) {
    for (const serial of claimedHere) releaseDeviceClaim(serial, opts.claimSession);
    throw err;
  }
}

async function openClaimedDeviceGroup(
  specs: Parameters<typeof openDeviceGroup>[0],
  config: TapsmithConfig,
  opts: Parameters<typeof openDeviceGroup>[2],
): Promise<DeviceSession[]> {
  // The artifacts are resolved once, from the first member, and shared: on
  // iOS the simulator and device agents are different builds, so a group
  // mixing the two would hand one kind the other's xctestrun and fail deep
  // inside xcodebuild with nothing naming the mismatch. Refuse it here.
  if (config.platform === 'ios' && specs.length > 1) {
    const { isPhysicalDevice } = await import('./ios-devicectl.js');
    const physical = specs.filter((spec) => isPhysicalDevice(spec.serial));
    if (physical.length > 0 && physical.length < specs.length) {
      const describe = (list: typeof specs) => list.map((spec) => `${spec.name} (${spec.serial})`).join(', ');
      throw new Error(
        'A device group cannot mix iOS simulators and physical devices: '
        + `${describe(physical)} ${physical.length === 1 ? 'is a physical device' : 'are physical devices'} while `
        + `${describe(specs.filter((spec) => !isPhysicalDevice(spec.serial)))} ${specs.length - physical.length === 1 ? 'is a simulator' : 'are simulators'}. `
        + 'Pin every member of `use.devices` to the same kind of device.',
      );
    }
  }
  // Same fast-fail as a single session: a physical iOS group with no
  // device xctestrun stops here with the `ios build-agent` hint, not in
  // xcodebuild. Adopting members have a running agent and need none.
  const artifacts = await resolveAgentArtifacts(
    { ...config, device: specs[0].serial },
    specs[0].serial,
    (m) => opts.onProgress?.(m, specs[0]),
    { requireXctestrun: specs.some((spec) => !spec.adopt) },
  );
  const results = await Promise.allSettled(specs.map((spec) => openDeviceSession(spec, config, {
    ...opts,
    artifacts,
    tagTraceEvents: specs.length > 1,
    freshDevice: spec.freshDevice,
    adopt: spec.adopt,
    adoptPrepared: spec.adoptPrepared,
    seedCapabilities: spec.seedCapabilities,
    daemonProcess: spec.daemonProcess,
    agentPort: spec.agentPort,
    refreshDeviceList: spec.refreshDeviceList ?? opts.refreshDeviceList,
    onProgress: (m) => opts.onProgress?.(specs.length > 1 ? `[${spec.name}] ${m}` : m, spec),
  })));
  const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failure) {
    await Promise.all(results.flatMap((r) => (r.status === 'fulfilled' ? [closeDeviceSession(r.value)] : [])));
    throw failure.reason;
  }
  return results.map((r) => (r as PromiseFulfilledResult<DeviceSession>).value);
}

/**
 * Bring a session back after an infrastructure error (agent drop, ADB hiccup,
 * simulator wedge): reboot an unhealthy simulator (reinstalling the app it
 * may have lost), then relaunch. The relaunch is a fresh `clear`, recorded as
 * the session's prepared state for the retried file.
 */
export async function recoverDeviceSession(session: DeviceSession, phase: string): Promise<void> {
  const { config, serial } = session;
  if (config.platform === 'ios') {
    const health = probeSimulatorHealth(serial);
    if (!health.healthy) {
      process.stderr.write(`${session.label}: Simulator is unhealthy (${health.reason}), rebooting...\n`);
      rebootSimulator(serial);
      if (config.app) installApp(serial, path.resolve(config.rootDir, config.app));
      process.stderr.write(`${session.label}: Simulator rebooted and healthy.\n`);
    }
  }
  if (config.package) {
    session.prepared = await launchConfiguredApp(session.context, phase);
  } else {
    session.prepared = undefined;
    await ensureSessionReady(session.context, phase);
  }
}

/**
 * Recover every session of a group, concurrently — the devices are
 * independent, and a serial recovery doubles the cost of every retry.
 */
export async function recoverDeviceSessions(sessions: DeviceSession[], phase: string): Promise<void> {
  await Promise.all(sessions.map((s) => recoverDeviceSession(s, phase)));
}

/**
 * Close a session: the Device, the gRPC client, and — when this session owns
 * it — the daemon and the ADB forward it left on the device. Idempotent.
 */
export async function closeDeviceSession(session: DeviceSession): Promise<void> {
  // The Device holds the same client instance: a plain `device.close()`
  // would close a caller-owned one behind the guard below. The close's
  // teardown RPCs (proxy release, route stream) need the channel open until
  // they land, so the client is closed only once `_close` has settled —
  // callers that cannot wait still get the synchronous parts (log streams,
  // daemon kill, port forward) immediately.
  const ownsClient = session.ownsClient !== false;
  const closing = session.device._close({ closeClient: false, releaseNetwork: !session.adopted }).catch(() => { /* already closed */ });
  if (session.daemonProcess) {
    try { session.daemonProcess.kill(); } catch { /* already gone */ }
    session.daemonProcess = undefined;
  }
  removeAgentForward(session);
  await closing;
  if (ownsClient) {
    try { session.client.close(); } catch { /* already closed */ }
  }
}

function removeAgentForward(session: DeviceSession): void {
  if (session.agentPort !== undefined && session.config.platform !== 'ios') {
    try {
      execFileSync('adb', ['-s', session.serial, 'forward', '--remove', `tcp:${session.agentPort}`], {
        timeout: 5_000,
        stdio: 'ignore',
      });
    } catch { /* forward may already be gone */ }
  }
}

/**
 * The sessions one file runs on. A worker holds the largest group any project
 * of its device target declares; a project declaring a smaller `use.devices`
 * — or none — runs on the first N of them, the primary always included. The
 * group comes from the project's `use` when it declares one, else from the
 * run's config (a root-level `devices`, or none: a single device). Short of
 * sessions this hands back what there is, and the runner's group check names
 * the mismatch.
 */
export function sessionsForRun(
  sessions: DeviceSession[],
  config: Pick<TapsmithConfig, 'devices'>,
  useOptions?: { devices?: TapsmithConfig['devices'] },
): DeviceSession[] {
  return sessions.slice(0, runDeviceCount(config, useOptions));
}

/**
 * How many devices a file's run drives: the project's `use.devices` when it
 * declares one, else the run config's `devices`, else one. The same number
 * the children slice their sessions by (`sessionsForRun`) and the runner
 * checks (`assertDeviceGroupMatches`) — the UI server uses it to tell the
 * client which of a worker's devices a run leaves idle.
 */
export function runDeviceCount(
  config: Pick<TapsmithConfig, 'devices'>,
  useOptions?: { devices?: TapsmithConfig['devices'] },
): number {
  return deviceGroupSize({ devices: useOptions?.devices ?? config.devices });
}

/**
 * The sessions a background preparation for a file has to reset: the ones
 * that file's run will drive (`sessionsForRun`), minus any still holding a
 * prepared state that satisfies the policy — a member the last run left
 * untouched keeps its claim, so a single-device project's run followed by a
 * preparation for a group file resets only the device the run used.
 */
export function sessionsToPrepare(
  sessions: DeviceSession[],
  config: Pick<TapsmithConfig, 'devices'>,
  useOptions: { devices?: TapsmithConfig['devices'] } | undefined,
  policy: AppResetPolicy,
): DeviceSession[] {
  return sessionsForRun(sessions, config, useOptions)
    .filter((s) => !(s.prepared && satisfies(s.prepared.policy, policy)));
}

/** Consume a session's prepared state (once): the next file's reset uses it. */
export function consumePrepared(session: DeviceSession): PreparedState | undefined {
  const p = session.prepared;
  session.prepared = undefined;
  return p;
}
