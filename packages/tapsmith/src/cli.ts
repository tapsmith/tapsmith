#!/usr/bin/env -S node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON

/**
 * The CLI. `npx tapsmith` runs `bin.ts`, which checks the Node.js version
 * and then imports this file; the shebang here serves only running dist/cli.js
 * directly. The command tree, flags and help live in `cli-program.ts`; this
 * file holds what the commands do, above all the `tapsmith test` run body.
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import { claimBanner, printsBanner, runCli, type CliHandlers, type TestCommandArgs } from './cli-program.js';
import { loadConfig, configPathOf, tapsmithExecCommand, normalizeGrep, resolveDeviceGroup, primaryDevicePin, pinnedDeviceSerials, deviceGroupSize, assignGroupMemberDevices, isExplicitWorkers, isTapsmithNotInstalledError, isConfigValidationError, configLoadFailureOf, configDependenciesOf, evaluatedTelemetryOf, type DeviceGroupEntry, type TapsmithConfig } from './config.js';
import figlet from 'figlet';
import { TapsmithGrpcClient } from './grpc-client.js';
import { Device } from './device.js';
import { runTestFile, loadFailureResult, collectResults, type RunDevice, type TestResult, type SuiteResult } from './runner.js';
import { runFileWithSessionRecovery } from './file-recovery.js';
import { runnerClaimsUnhandledRejection } from './unhandled-errors.js';
import { telemetry, readSdkVersion, ensureSessionEnv, classifySetupFailure, tagFailureKind, telemetryPlatformOf, type FailureKind, type RunMode } from './telemetry.js';
import { beginOutputRun } from './output-ledger.js';
import { createReporters, ReporterDispatcher, ReporterLoadError, type FullResult } from './reporter.js';
import { ensureSessionReady } from './session-preflight.js';
import {
  closeDeviceSession,
  sessionsForRun,
  consumePrepared,
  openDeviceGroup,
  openDeviceSession,
  recoverDeviceSessions,
  resolveAgentArtifacts,
  resolveDaemonBin,
  startDaemon,
  type DeviceSession,
} from './device-session.js';
import type { PreparedState, ResetCapabilities } from './app-reset.js';
import { claimDeviceOrThrow, claimFirstFree, claimUpTo, currentSession, ensureClaimSession, devicesHeldByThisProcess, devicesHeldElsewhere, heldDevicesNote, listDeviceClaims, releaseDeviceClaim, skippedHeldDeviceMessage, withoutHeldDevices } from './device-claims.js';
import { installActionProgressPrinter } from './action-progress-renderer.js';
import { noConfigFoundMessage, relativeTestPath } from './test-file-discovery.js';
import { applyCliConfigOverrides, resolveTestSelection } from './test-selection.js';
import { cloneDeclaredConfig } from './config-change.js';
import { canRegisterTsxInProcess, passTsxToChildren, registerTsxInProcess, resolveTsxBin, tsxIpcPathProblem } from './child-scripts.js';
import { filterRanNothing } from './test-filter.js';
import { FailureTracker, stoppedEarlyMessage } from './failure-tracker.js';
import { readLastRun, selectLastFailed, writeLastRun } from './last-run.js';
import { formatTestListing, type ListedTest } from './test-listing.js';
import {
  resolveTraceConfig,
  isNetworkTracingEnabled,
} from './trace/types.js';
import { resolveVideoConfig } from './video/types.js';
import { retryOnlyModeWarning } from './trace/trace-mode.js';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';

import {
  clearOfflineEmulatorTransports,
  preserveEmulatorsForReuse,
  emulatorsLaunchedThisProcess,
  filterHealthyDevices,
  listAdbDevices,
  cleanupStaleEmulators,
  resolveEmulatorLaunchSettings,
  prefilterDevicesForStrategy,
  resolveAndroidDeviceTarget,
  probeDeviceHealth,
  probeDeviceHealthIfSettled,
  provisionEmulators,
  type DeviceHealthResult,
  type LaunchedEmulator,
  selectDevicesForStrategy,
  waitForDeviceStability,
  ensureAdbRoot,
} from './emulator.js';
import { isRecoverableInfrastructureError, serializeConfig } from './worker-protocol.js';
import { connectionRefused, DEFAULT_AGENT_PORT, daemonsOnAgentPort, findPidsOnPort, freeStaleAgentPortIfListening, pickFreePort } from './port-utils.js';
import { findDaemonBin } from './daemon-bin.js';
import { awaitDaemonStart, captureDaemonOutput, daemonStartFailure, planDaemonPort, spawnDaemonBinary } from './daemon-start.js';
import { splitHeadline } from './error-detail.js';
import { attachedDeviceAdvice, moreDevicesAdvice, noOnlineDeviceMessage } from './device-advice.js';
import { checkPinnedDeviceHealth } from './adb-recovery.js';
import { rosettaNodeWarning } from './host-arch.js';
import { yarnPnpRefusal } from './yarn-pnp.js';
import { androidToolchainBlocker, assertAdbForEmulatorLaunch, ensureAdbOnPath, iosToolchainBlocker, toolchainBlocker } from './toolchain.js';
import {
  createUiLaunchSteps,
  UiLaunchProgress,
  launchRowsShareStderr,
  unshownPart,
  withoutShownHeadline,
  type LaunchProgressSink,
  type LaunchStepId,
} from './launch-progress.js';
import { killAgentRunnersForSimulators } from './ios-simulator.js';
import { PhaseTimeline, timingLog } from './timing-log.js';

// ─── ANSI helpers ───

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';

let activeLaunchProgress: LaunchProgressSink | undefined;

// ─── Setup-failure telemetry (PILOT-1633) ───

/**
 * What the `test` command knows, so far, for a `tapsmith setup failed` event:
 * a run that ends before its first test file. Undefined outside a run (any
 * other command, `--list`). `started` is set once a file runs — or, for UI
 * and watch mode, once the session is up — after which a failure is no
 * longer a setup failure.
 */
let runSetup: {
  mode: RunMode;
  config?: TapsmithConfig;
  platform?: 'android' | 'ios';
  /** The category of the setup step under way, for an error nothing recognises (see `classifySetupFailure`). */
  fallback?: FailureKind;
  started: boolean;
} | undefined;

/**
 * Report this run's setup failure, if it is one: the `test` command is
 * running and no file has started. Once per invocation (the client keeps
 * the count). Never throws. Without a loaded config, the `telemetry` value
 * the failing config was evaluated with, if any, decides the opt-out.
 */
function reportSetupFailure(err: unknown, platform?: 'android' | 'ios'): void {
  const setup = runSetup;
  if (!setup || setup.started) return;
  try {
    const event = { mode: setup.mode, platform: platform ?? setup.platform, failureKind: classifySetupFailure(err, setup.fallback) };
    if (setup.config) {
      telemetry.recordSetupFailed(setup.config, event);
    } else {
      const evaluated = evaluatedTelemetryOf(err);
      telemetry.recordSetupFailed(undefined, event, evaluated ? { unloadedConfig: { telemetry: evaluated.value } } : {});
    }
  } catch {
    // Telemetry never surfaces.
  }
}

function red(s: string): string {
  return `${RED}${s}${RESET}`;
}
function yellow(s: string): string {
  return `${YELLOW}${s}${RESET}`;
}
function green(s: string): string {
  return `${GREEN}${s}${RESET}`;
}
function bold(s: string): string {
  return `${BOLD}${s}${RESET}`;
}
function dim(s: string): string {
  return `${DIM}${s}${RESET}`;
}

function printTapsmithBanner(): void {
  if (!claimBanner()) return;
  console.log();
  const banner = figlet.textSync('Tapsmith', { font: 'Three Point' });
  console.log(banner.split('\n').map((line) => `${GREEN}${line}${RESET}`).join('\n'));
  console.log(dim(`v${getVersion()}`));
  console.log();
}

function warnSequentialUnhealthyDevices(devices: DeviceHealthResult[], progress?: LaunchProgressSink): void {
  for (const device of devices) {
    const message = `Skipping unhealthy device ${device.serial}: ${device.reason ?? 'unknown health check failure'}.`;
    if (progress) progress.note(message);
    else process.stderr.write(`${YELLOW}${message}${RESET}\n`);
  }
}

function warnSequentialSkippedDevices(
  devices: Array<{ serial: string; reason: string }>,
  progress?: LaunchProgressSink,
): void {
  for (const device of devices) {
    const message = `Skipping device ${device.serial}: ${device.reason}.`;
    if (progress) progress.note(message);
    else process.stderr.write(`${YELLOW}${message}${RESET}\n`);
  }
}

// ─── Version ───

function getVersion(): string {
  return readSdkVersion();
}

// ─── TSX re-exec ───

/**
 * If test files are TypeScript and we're not already running under tsx,
 * re-exec the CLI using tsx as the loader. This allows `import from "tapsmith"`
 * and TypeScript syntax in test files.
 */
function needsTsx(testFiles: string[]): boolean {
  return testFiles.some((f) => f.endsWith('.ts') || f.endsWith('.tsx'));
}

/**
 * Register tsx in this process for the TypeScript test files, instead of
 * re-running the whole CLI under the tsx binary: that cost two more processes
 * and loading the CLI a second time, through tsx's hooks, ~0.4 s before every
 * run (PILOT-1647). False when tsx cannot be imported from here (a tsx on
 * PATH only): the caller then re-execs as before. Refuses, as the re-exec
 * does, a temp directory tsx cannot start in: the children forked later
 * (workers, UI mode, watch) still start under tsx.
 */
async function loadTsxInProcess(): Promise<boolean> {
  if (!canRegisterTsxInProcess()) return false;
  const ipcProblem = tsxIpcPathProblem();
  if (ipcProblem) {
    console.error(red(ipcProblem));
    process.exit(1);
  }
  if (!await registerTsxInProcess(path.resolve(import.meta.dirname, '..'))) return false;
  // The children this process forks from its built scripts (parallel
  // workers, watch runs) pick no loader of their own: they inherited the tsx
  // binary's flags from the re-exec'd CLI, and get the same flags from here.
  passTsxToChildren();
  return true;
}

function reExecWithTsx(args: string[]): never {
  // The same lookup the UI-mode and MCP children use: our own node_modules,
  // then the hoisted `<project>/node_modules/.bin` a normal npm install puts
  // it in, then the package itself, then PATH. Checking only our own
  // node_modules missed the hoisted copy whenever the CLI ran outside
  // npx/npm scripts (which put `.bin` on PATH) — `spawn tsx ENOENT`.
  const tapsmithPkgDir = path.resolve(import.meta.dirname, '..');
  const tsxBin = resolveTsxBin(tapsmithPkgDir);
  if (!tsxBin) {
    // tsx is one of our dependencies, so a missing one means a broken install.
    console.error(red('TypeScript test files were found, but Tapsmith could not find the tsx loader it runs them with.'));
    console.error(dim('tsx ships as a dependency of tapsmith; reinstall it (npm install tapsmith), or install tsx: npm install -D tsx'));
    process.exit(1);
  }

  // tsx would crash on its own socket before running anything (PILOT-569).
  const ipcProblem = tsxIpcPathProblem();
  if (ipcProblem) {
    console.error(red(ipcProblem));
    process.exit(1);
  }

  const cliPath = process.argv[1];
  const result = spawn(tsxBin, [cliPath, ...args, '--__tsx-reexec'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      // Tell Node to resolve "tapsmith" to our package
      NODE_PATH: path.join(tapsmithPkgDir, '..'),
    },
  });

  result.on('close', (code) => {
    process.exit(code ?? 1);
  });

  // Keep alive until child exits
  result.on('error', (err) => {
    console.error(red(`Failed to start tsx (${tsxBin}): ${err.message}`));
    console.error(dim('tsx ships as a dependency of tapsmith; reinstall it (npm install tapsmith), or install tsx: npm install -D tsx'));
    process.exit(1);
  });

  // Prevent the current process from continuing
  // This is a "never" return since we rely on the child process
  return undefined as never;
}

// ─── Device health check ───

/**
 * Verify the target device is responsive before running tests, recovering it
 * if it is not — targeted `adb reconnect` first, an ADB server restart only
 * as a last resort (PILOT-475, `adb-recovery.ts`). Throws if not recoverable
 * (the caller decides whether the run can go on without this device).
 */
async function checkDeviceHealth(serial: string, progress?: LaunchProgressSink): Promise<void> {
  const note = (message: string): void => (progress ? progress.note(message) : console.log(yellow(message)));
  // A progress note renders dim; the restart warning keeps its colour.
  const warn = (message: string): void => (progress ? progress.note(yellow(message)) : console.log(yellow(message)));
  await checkPinnedDeviceHealth(serial, {
    adb: (args, timeoutMs) => execFileSync('adb', [...args], {
      timeout: timeoutMs,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
    probeIfSettled: async (s) => probeDeviceHealthIfSettled(s),
    waitForStable: (s) => waitForDeviceStability(s, 20_000, probeDeviceHealth),
    heldElsewhere: () => {
      const session = currentSession();
      return listDeviceClaims().filter((c) => c.live && c.session.id !== session.id);
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    note,
    warn,
  });
}

// ─── Daemon management ───


/** Track the daemon process we spawned so we can kill it on exit. */
let spawnedDaemonProcess: ReturnType<typeof spawn> | undefined;
/**
 * Daemons this process started and has since stopped, by pid. SIGTERM does
 * not wait: an iOS daemon stays alive for a few seconds after closing its
 * port while it stops its agent, and the next target's daemon start must not
 * mistake it for another session's (PILOT-550).
 */
const stoppedOwnDaemons = new Set<number>();

/** Stop this target's daemon (SIGTERM) and forget its handle. */
function stopSpawnedDaemon(): void {
  if (!spawnedDaemonProcess) return;
  if (spawnedDaemonProcess.pid !== undefined) stoppedOwnDaemons.add(spawnedDaemonProcess.pid);
  try { spawnedDaemonProcess.kill(); } catch { /* already gone */ }
  spawnedDaemonProcess = undefined;
}

let sequentialFatalHandlersInstalled = false;
// The handler is registered once, but the active run context is refreshed on
// every install call so a crash always tears down the CURRENT run rather than a
// stale first-run closure (matters if main() runs more than once in a process).
let activeSequentialConfig: TapsmithConfig | undefined;
let activeSequentialDeviceGetter: (() => string | undefined) | undefined;
/** Sessions of the current device group beyond the primary (their daemons are ours to kill). */
let activeSequentialMembersGetter: (() => DeviceSession[]) | undefined;

/**
 * Install process-wide handlers so a *crash* in single-worker (sequential) mode
 * still tears down its daemon and the daemon's xcodebuild XCUITest runner,
 * instead of orphaning them and loading the host (PILOT-230, sequential variant
 * of the dispatcher fix). Idempotent. The sim itself is left booted — sequential
 * mode reuses a named simulator rather than cloning, so deleting it would be
 * wrong; killing the runner is enough to stop it holding the host hot.
 */
function installSequentialFatalHandlers(
  config: TapsmithConfig,
  getActiveDevice?: () => string | undefined,
  getActiveMembers?: () => DeviceSession[],
): void {
  activeSequentialConfig = config;
  activeSequentialDeviceGetter = getActiveDevice;
  activeSequentialMembersGetter = getActiveMembers;

  if (sequentialFatalHandlersInstalled) return;
  sequentialFatalHandlersInstalled = true;
  let teardownDone = false;
  const runFatalTeardown = (label: string, err: unknown) => {
    if (teardownDone) return;
    teardownDone = true;
    process.stderr.write(`\n${DIM}Fatal ${label} — shutting down daemon and agent...${RESET}\n`);
    // Print the stack, not just the message — async crashes are undebuggable otherwise.
    process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    // Read the active config/device lazily at crash time: in heterogeneous
    // project runs the sequential device switches mid-run, so this reflects the
    // currently-active sim/device. Fall back to config.device before setup ran.
    const activeConfig = activeSequentialConfig ?? config;
    const activeDevice = activeSequentialDeviceGetter?.() ?? activeConfig.device;
    if (activeConfig.platform === 'ios' && activeDevice) {
      try { killAgentRunnersForSimulators([activeDevice]); } catch { /* best effort */ }
    }
    if (spawnedDaemonProcess) {
      try { spawnedDaemonProcess.kill(); } catch { /* already gone */ }
    }
    for (const member of activeSequentialMembersGetter?.() ?? []) {
      if (activeConfig.platform === 'ios') {
        try { killAgentRunnersForSimulators([member.serial]); } catch { /* best effort */ }
      }
      closeDeviceSession(member);
    }
    setImmediate(() => process.exit(1));
  };
  process.on('uncaughtException', (err) => runFatalTeardown('error', err));
  // While a test file runs, the runner owns unhandled rejections: it fails
  // the test the rejection happened in and the run carries on (PILOT-543).
  // It also reports a late leftover of a test that has already ended.
  process.on('unhandledRejection', (reason) => {
    if (!runnerClaimsUnhandledRejection(reason)) runFatalTeardown('rejection', reason);
  });
}

/**
 * Start (or attach to) the daemon and return the client together with the
 * address actually used — which differs from the requested one when another
 * live Tapsmith session already owns that port.
 */
async function ensureDaemonRunning(
  requestedAddress: string,
  daemonBin?: string,
  platform?: string,
  progress?: LaunchProgressSink,
): Promise<{ client: TapsmithGrpcClient; address: string }> {
  let address = requestedAddress;
  let port = address.split(':').pop() ?? '50051';
  progress?.start('daemon', `starting tapsmith-core on ${address}`);

  // When TAPSMITH_REUSE_DAEMON is set (e.g. from MCP server's tapsmith_run_tests),
  // connect to the existing daemon without killing it. This avoids destroying
  // a daemon owned by UI mode or another long-lived session.
  if (process.env.TAPSMITH_REUSE_DAEMON) {
    const client = new TapsmithGrpcClient(address);
    const alive = await client.waitForReady(5_000);
    if (alive) {
      const version = (await client.ping()).version;
      if (progress) progress.complete('daemon', `connected to existing tapsmith-core v${version}`);
      else console.log(dim(`Connected to existing Tapsmith daemon v${version}`));
      return { client, address };
    }
    client.close();
    // Fall through to normal startup if no daemon is running
  }

  // A daemon that answers on the requested port belongs to another live
  // Tapsmith session (UI mode on the other platform, a watch, an MCP server).
  // Killing it would break that session — and worse, its workers would then
  // silently reconnect to *our* daemon and drive the wrong device. Start on a
  // free port instead; the resolved address is threaded to every consumer via
  // the config. So too for a listener that does not answer the short probe:
  // it may be another session's daemon still starting, or no daemon at all,
  // and neither is ours to stop (PILOT-914). Only this process's own earlier
  // daemons, still exiting, are stopped so their port can be reused.
  let sharingWithLiveSession = false;
  // The agent port the daemon forwards to (iOS: the port its runner listens
  // on). The default 18700 is the live session's too when we share the
  // machine with one, so ours takes a free port as well — the new daemon
  // would otherwise find that session's runner on 18700 and (rightly) refuse
  // to adopt it, or a second runner could not bind it (PILOT-381).
  let agentPort: number | undefined;
  // Set when the default agent port belongs to another live session.
  let agentPortInUse = false;
  // Daemons that may still be exiting and are not another session's: this
  // process's earlier targets' daemons, sent SIGTERM below.
  const stoppedStaleDaemons = new Set<number>(stoppedOwnDaemons);
  const requestedPort = requestedAddress.split(':').pop() ?? port;
  /** Leave the requested port (and the default agent port) to whoever holds them. */
  const moveToFreePorts = async (why: string): Promise<void> => {
    sharingWithLiveSession = true;
    const freePort = await pickFreePort();
    address = `localhost:${freePort}`;
    port = String(freePort);
    let freeAgentPort = await pickFreePort();
    while (freeAgentPort === freePort) freeAgentPort = await pickFreePort();
    agentPort = freeAgentPort;
    if (progress) progress.note(`${why}; starting on ${address}`);
    else console.log(dim(`Daemon ${why}; starting on ${address}`));
  };
  let answered = false;
  // Nothing listening is the usual case (no other session): a refused connect
  // says so at once, where the gRPC wait would retry for its whole second.
  const refused = await connectionRefused(address);
  if (!refused) try {
    const probe = new TapsmithGrpcClient(address);
    answered = await probe.waitForReady(1_000);
    probe.close();
  } catch {
    // Nothing answers
  }
  const portPlan = planDaemonPort({
    port: requestedPort,
    answered,
    listeners: answered || refused ? [] : findPidsOnPort(port),
    ownDaemons: stoppedOwnDaemons,
  });
  if (portPlan.kind === 'move') {
    await moveToFreePorts(portPlan.reason);
  } else if (portPlan.stopOwn.length > 0) {
    for (const pid of portPlan.stopOwn) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  // A live daemon of another session can use the default agent port without
  // answering on ours — a sequential run on another `daemonAddress`. Its
  // `adb forward` (Android) or runner (iOS) on that port is live: sweeping
  // it would cut that session off, and keeping it would shadow our agent
  // (PILOT-550). Take a free agent port instead, as for a shared daemon port;
  // so too when the processes cannot be read to tell.
  if (!sharingWithLiveSession) {
    const owners = daemonsOnAgentPort(DEFAULT_AGENT_PORT, stoppedStaleDaemons);
    if (owners === undefined || owners.length > 0) {
      agentPortInUse = true;
      agentPort = await pickFreePort();
      while (agentPort === Number(port)) agentPort = await pickFreePort();
      const why = owners === undefined
        ? `could not check whether another Tapsmith session uses agent port ${DEFAULT_AGENT_PORT}`
        : `agent port ${DEFAULT_AGENT_PORT} is in use by another Tapsmith session (daemon pid ${owners.join(', ')})`;
      if (progress) progress.note(`${why}; using agent port ${agentPort}`);
      else console.log(dim(`${why[0].toUpperCase()}${why.slice(1)}; using agent port ${agentPort}`));
    }
  }

  // Remove stale ADB port forwards whose HOST side is the default agent port
  // (18700). A previous Android instance may have left a forward that hijacks
  // traffic meant for the iOS XCUITest agent. Each line is "<serial> <local>
  // <remote>" — match `local === tcp:18700` exactly so we don't try to remove
  // forwards whose remote side happens to be 18700 but whose host port is not
  // (which would print "listener 'tcp:18700' not found").
  //
  // Skipped entirely when another live Tapsmith session owns the requested
  // port or the default agent port: its agent forward and agent process are
  // not stale, they are that session's — sweeping them would cut it off from
  // its device, which is exactly what starting on a free port above set out
  // to avoid.
  if (!sharingWithLiveSession && !agentPortInUse) try {
    const fwdList = execFileSync('adb', ['forward', '--list'], { encoding: 'utf-8' }).trim();
    for (const line of fwdList.split('\n')) {
      const [serial, local] = line.split(/\s+/);
      if (!serial || local !== 'tcp:18700') continue;
      try {
        execFileSync('adb', ['-s', serial, 'forward', '--remove', 'tcp:18700']);
      } catch { /* already gone */ }
    }
  } catch {
    // ADB not available or no forwards — safe to ignore
  }

  // Free the agent host port from any leftover process (stale iOS TapsmithAgent
  // from a previous run, or a stuck tapsmith-core daemon). If we leave a stale
  // listener squatting on this port, the new daemon's `adb forward` is
  // shadowed by the stale socket and every command silently routes to the
  // wrong device — see freeStaleAgentPort for the full rationale.
  if (!sharingWithLiveSession && !agentPortInUse) {
    await freeStaleAgentPortIfListening(DEFAULT_AGENT_PORT, progress
      ? ({ port, pid }) => progress.update('daemon', {
        state: 'running',
        detail: `cleared stale agent port ${port} (pid ${pid})`,
      })
      : undefined);
  }

  // Start a fresh daemon
  const resolvedBin = process.env.TAPSMITH_DAEMON_BIN ?? daemonBin ?? findDaemonBin();
  // A daemon of another session can take the port between the check above
  // and ours binding it. Ours then exits, and what answers is theirs:
  // `awaitDaemonStart` refuses it, and we start once more on a free port.
  let newClient: TapsmithGrpcClient;
  for (let attempt = 1; ; attempt++) {
    const started = await spawnDaemonAndWait(resolvedBin, address, port, agentPort, platform, progress);
    if (started.ok) {
      newClient = started.client;
      break;
    }
    if (started.portTaken && attempt === 1) {
      await moveToFreePorts(started.cause.replace(/, so the one this session started could not take that port$/, ''));
      continue;
    }
    progress?.fail('daemon', started.cause);
    // Thrown, not exited: a multi-target run goes on without this target.
    throw tagFailureKind(new Error(started.message), 'infrastructure');
  }

  const version = (await newClient.ping()).version;
  if (progress) progress.complete('daemon', `connected to tapsmith-core v${version}`);
  else console.log(dim(`Connected to Tapsmith daemon v${version}`));
  return { client: newClient, address };
}

/**
 * Spawn a daemon on `port` and wait for it — and only it — to answer. A
 * failure comes back with its message; `portTaken` when another daemon
 * answered there instead, and the one spawned has been stopped.
 */
async function spawnDaemonAndWait(
  resolvedBin: string,
  address: string,
  port: string,
  agentPort: number | undefined,
  platform: string | undefined,
  progress: LaunchProgressSink | undefined,
): Promise<{ ok: true; client: TapsmithGrpcClient } | { ok: false; cause: string; message: string; portTaken: boolean }> {
  const daemonArgs = ['--port', port];
  if (agentPort !== undefined) daemonArgs.push('--agent-port', String(agentPort));
  if (platform) daemonArgs.push('--platform', platform);
  // `TAPSMITH_DAEMON_LOG=<path>` sends the daemon's stdout and stderr to a
  // file, for debugging daemon-side behaviour (MITM proxy pre-start,
  // `/tapsmith.pac` serves, agent startup). Without it only stderr is kept,
  // and only while it starts: that is where its start failures go.
  const output = captureDaemonOutput(process.env.TAPSMITH_DAEMON_LOG, (message) => {
    if (progress) progress.note(message);
    else console.error(yellow(message));
  });
  let spawned: ReturnType<typeof spawnDaemonBinary>;
  try {
    spawned = spawnDaemonBinary(resolvedBin, daemonArgs, { stdio: output.stdio });
  } finally {
    output.closeParentFds();
  }
  if (spawned.ok) {
    spawned.child.unref();
    spawnedDaemonProcess = spawned.child;
  }

  // Wait for daemon to be ready. First-exec of a freshly-downloaded unsigned
  // binary on a loaded CI runner can take ~30s before the listener binds
  // (macOS scans the binary), and grpc-js reconnect backoff grows ~1.6x per
  // attempt so a single 10s window can skip right past the moment the server
  // comes up. Retry in bounded windows up to 60s total, bailing early if the
  // daemon process exited (crash — no point waiting out the budget).
  const client = new TapsmithGrpcClient(address);
  const outcome = spawned.ok
    ? await awaitDaemonStart(spawned, client, {
      budgetMs: 60_000,
      windowMs: 10_000,
      address,
    })
    : spawned;
  if (outcome.ok) {
    output.dispose();
    return { ok: true, client };
  }
  client.close();
  if (outcome.portTaken && spawned.ok) {
    // Ours lost the port; it is on its way out, or would serve nobody.
    stopSpawnedDaemon();
  }
  const message = daemonStartFailure('Failed to start Tapsmith daemon', {
    ...outcome,
    recentOutput: output.recentOutput(),
    logPath: output.logPath,
  });
  output.dispose();
  return { ok: false, cause: outcome.cause, message, portTaken: outcome.portTaken === true };
}

// ─── Sequential per-project device setup ───

interface SequentialDeviceState {
  effectiveConfig: TapsmithConfig
  /**
   * The group this state's sessions form, primary first — the largest
   * `use.devices` group among the projects on this device target
   * (`sharedDeviceGroup`), which is what `sessions` holds. A project
   * declaring a smaller group runs on the first N of them.
   */
  deviceGroup: DeviceGroupEntry[]
  client: TapsmithGrpcClient
  device: Device
  deviceSerial: string
  launchedEmulators: LaunchedEmulator[]
  resolvedAgentApk?: string
  resolvedAgentTestApk?: string
  resolvedIosXctestrun?: string
  resolvedIosAppPath?: string
  signature: string
  /** Reset capabilities probed after the startup launch (in-app hooks, …).
   * One object per device, shared into every file's sessionContext so the
   * runner resolves `appReset: 'auto'` from it and warm resets refresh it. */
  capabilities: ResetCapabilities
  /** What the startup launch left the app in — consumed by the first file's
   * reset so it can skip work the launch already did. Absent when there is
   * no package to launch. */
  prepared?: PreparedState
  /**
   * The device group, primary first. The primary's session wraps the fields
   * above; the others (`use.devices` projects) each run on a daemon this
   * state spawned and owns.
   */
  sessions: DeviceSession[]
}

/**
 * Provision a device, start the daemon + agent, install + launch the app
 * for a given effective config. Used by sequential mode to set up the
 * initial device and to switch devices between projects whose
 * `deviceSignature` differs.
 *
 * A setup that fails gives back the devices it claimed (PILOT-381): a session
 * that goes on — a multi-target run without this target, a UI session — must
 * not hold a device it is not driving.
 */
async function setupSequentialDevice(
  ...args: SequentialSetupArgs
): Promise<SequentialDeviceState> {
  const session = currentSession();
  // This process's holds, not the session's: another process of the session
  // (an MCP server whose run_tests child this is) may claim meanwhile.
  const heldBefore = devicesHeldByThisProcess(session);
  // The sequential setup's steps, as `scope=setup` lines in the timing log
  // (the session's own steps follow as `scope=session`). Here, so a failure
  // at any step ends the step it was in.
  const timeline = new PhaseTimeline('setup', `platform=${args[0].platform}`);
  try {
    return await setupSequentialDeviceClaimed(timeline, ...args);
  } catch (err) {
    timeline.end('failed');
    for (const device of devicesHeldByThisProcess(session)) {
      if (!heldBefore.has(device)) releaseDeviceClaim(device, session);
    }
    throw err;
  }
}

type SequentialSetupArgs = Parameters<typeof setupSequentialDeviceClaimed> extends [PhaseTimeline, ...infer Rest] ? Rest : never;

async function setupSequentialDeviceClaimed(
  timeline: PhaseTimeline,
  cfg: TapsmithConfig,
  forceInstall: boolean,
  signature: string,
  /** The run's test files use the network APIs: start the proxy before the app launches (PILOT-1013). */
  networkApisInRun: boolean,
  progress?: LaunchProgressSink,
  /** The group to open (`sharedDeviceGroup` of the target's projects); defaults to what `cfg` declares. */
  deviceGroup?: DeviceGroupEntry[],
): Promise<SequentialDeviceState> {
  progress?.start('primary-device');
  timeline.phase('target');
  const target = await ensureSequentialTargetDevice(cfg, progress);
  const launchedEmulators = target.launched;

  if (!target.selectedSerial) {
    progress?.fail('primary-device', 'no online device found');
    // Devices that are there but held by other sessions are named: the user
    // stops one, rather than looking for a device problem they do not have.
    throw tagFailureKind(new Error(noOnlineDeviceMessage({ ...cfg, avdMissingOnCi: target.avdMissingOnCi }, listAdbDevices(), androidToolchainBlocker()) + heldDevicesNote(withoutHeldDevices(listConnectedDeviceSerials()).held)), 'device');
  }

  cfg.device = target.selectedSerial;
  const deviceSerial = cfg.device;
  // Which simulator this run drives, by name and UDID (PILOT-1517).
  const selectedLine = target.selectedName && target.selectedName !== deviceSerial
    ? `${target.selectedName} (${deviceSerial}) selected`
    : `${deviceSerial} selected`;

  // CI=false (string) must be treated as falsy — some systems export CI=false
  // for "not in CI" which is truthy in JavaScript. Normalise once here.
  const isCI = !!(process.env.CI && process.env.CI !== 'false');

  // Pre-flight: verify device is responsive before doing anything slow (Android only).
  // Skip in CI — the workflow already verified boot_completed=1 and disabled animations.
  if (cfg.platform !== 'ios' && !isCI) {
    progress?.update('primary-device', { state: 'running', detail: `checking ${deviceSerial}` });
    await checkDeviceHealth(deviceSerial, progress);
  }

  timeline.phase('daemon');
  const { client, address: daemonAddress } = await ensureDaemonRunning(cfg.daemonAddress, cfg.daemonBin, cfg.platform, progress);
  timeline.phase('preflight');
  // Workers, the UI server and recovery all read the address from the config.
  cfg.daemonAddress = daemonAddress;

  // Determine whether this UDID targets a physical device or a simulator.
  let targetIsPhysical = false;
  if (cfg.platform === 'ios') {
    const { isPhysicalDevice } = await import('./ios-devicectl.js');
    targetIsPhysical = isPhysicalDevice(deviceSerial);
  }

  // Physical-iOS fast-fail checks. Fire BEFORE the 8-second installAppOnDevice
  // so the user gets an immediate, actionable error instead of a mid-test hang.
  if (cfg.platform === 'ios' && targetIsPhysical) {
    // Cert-trust probe. The devicectl launch is ~1s and pattern-matches
    // cleanly on "cert not trusted". Only helpful when the runner is
    // already installed (i.e. second-and-subsequent runs on the device)
    // — on a fresh device the probe returns 'runner-not-installed' and
    // we proceed silently so xcodebuild can install it via the normal
    // path and trigger the iOS trust prompt. A runner that is refused may
    // be a stale one from an older build, profile or team: it is replaced
    // with the local build and probed again before the run fails.
    const { checkRunnerTrust, describeRunnerTrustFailure } = await import('./ios-trust-probe.js');
    const trust = await checkRunnerTrust(
      deviceSerial,
      async () => {
        // requireXctestrun throws the "build the agent" error when there is no build.
        const { iosXctestrunPath } = await resolveAgentArtifacts(cfg, deviceSerial, undefined, { requireXctestrun: true });
        if (!iosXctestrunPath) throw tagFailureKind(new Error(`No iOS agent build found for ${deviceSerial}. Run \`tapsmith ios build-agent\` first.`), 'infrastructure');
        return iosXctestrunPath;
      },
      undefined,
      (message) => {
        if (progress) progress.update('primary-device', { state: 'running', detail: message });
        else console.log(dim(`${message[0].toUpperCase()}${message.slice(1)}…`));
      },
    );
    const failure = describeRunnerTrustFailure(trust);
    if (failure) {
      progress?.fail('primary-device', failure.error);
      console.error();
      console.error(`\x1b[31m✗ ${failure.lines[0]}\x1b[0m`);
      for (const line of failure.lines.slice(1)) console.error(`  ${line}`);
      console.error();
      throw tagFailureKind(new Error(failure.error), 'device');
    }
    if (trust.outcome === 'ok' && trust.replaced) {
      const note = 'Replaced a Tapsmith runner on the device that could not launch with the local build.';
      if (progress) progress.note(note);
      else console.log(dim(note));
    }
    // Host-IP drift when tracing is enabled. A stale sidecar means the
    // mobileconfig points at the Mac's old LAN IP and the device will
    // silently fail to route through the proxy.
    if (isNetworkTracingEnabled(cfg.trace)) {
      const { checkHostIpDrift } = await import('./ios-host-ip-check.js');
      const drift = checkHostIpDrift(deviceSerial);
      if (!drift.ok && drift.sidecarHostIp && drift.currentHostIp) {
        if (progress) {
          progress.note(
            `Host IP drift detected: profile points at ${drift.sidecarHostIp}, Mac is now ${drift.currentHostIp}.`,
          );
          progress.note(`Run \`tapsmith ios network configure ${deviceSerial} --refresh\` and reinstall the updated profile.`);
        } else {
          console.log();
          console.log('\x1b[33m⚠ Host IP drift detected.\x1b[0m');
          console.log(
            dim(`  Installed profile points at ${drift.sidecarHostIp}, Mac is now ${drift.currentHostIp}.`),
          );
          console.log(
            dim(`  Run \`tapsmith ios network configure ${deviceSerial} --refresh\` and reinstall the updated`),
          );
          console.log(dim('  profile on the device, otherwise traces will come back empty.'));
          console.log();
        }
      }
    }
  }

  const traceConfig = resolveTraceConfig(cfg.trace);
  // PILOT-182: iOS network capture no longer needs sudo — the daemon uses
  // a macOS Network Extension redirector for per-simulator isolation. If
  // the legacy sudoers file is still on disk from an older Tapsmith version,
  // print a one-time deprecation notice.
  if (cfg.platform === 'ios') {
    const { notifyLegacySudoersIfPresent } = await import('./legacy-cleanup.js');
    notifyLegacySudoersIfPresent();
  }
  if (cfg.platform !== 'ios' && traceConfig.mode !== 'off' && traceConfig.network) {
    const restarted = ensureAdbRoot(deviceSerial);
    if (restarted) {
      if (progress) progress.note('Enabled adb root for network capture.');
      else console.log(dim('Enabled adb root for network capture.'));
    }
  }

  // The shared session module does the rest — select, wake, install, agent,
  // launch — exactly as it does for every worker. Its phase callbacks drive
  // the step rows below; its progress lines fill in the running detail.
  const group = deviceGroup ?? resolveDeviceGroup(cfg);
  const deviceJustLaunched = launchedEmulators.some((e) => e.serial === deviceSerial);
  const phaseSteps: Record<'install' | 'agent' | 'launch', LaunchStepId> = {
    install: 'app-install', agent: 'agent', launch: 'app-launch',
  };
  let currentStep: LaunchStepId = 'primary-device';
  let primaryCompleted = false;
  const completePrimary = (detail: string): void => {
    if (primaryCompleted) return;
    primaryCompleted = true;
    progress?.complete('primary-device', detail);
  };
  let session: DeviceSession;
  timeline.phase('session');
  try {
    session = await openDeviceSession(
      { name: group[0].name, serial: deviceSerial, daemonAddress },
      cfg,
      {
        claimSession: currentSession(),
        startNetworkProxy: networkApisInRun && { multiDevice: group.length > 1 },
        label: 'Device',
        client,
        forceInstall,
        freshDevice: deviceJustLaunched,
        appInstalledFresh: target.appInstalledFresh,
        // Headless CI emulators have no lockscreen; iOS never needed it here.
        skipWakeUnlock: cfg.platform !== 'ios' && isCI,
        readinessAttempts: 3,
        launchPhase: 'startup launch',
        onProgress: (message) => {
          if (message === 'waking and unlocking device') {
            progress?.update('primary-device', { state: 'running', detail: `waking ${deviceSerial}` });
            return;
          }
          // Lines the phase callbacks already turn into step completions.
          if (
            message === 'app launched' || message === 'session ready' || message === 'agent connected'
            || message === 'app install complete' || message === 'app install skipped'
            || message.includes('already installed')
          ) return;
          progress?.update(currentStep, { state: 'running', detail: message });
        },
        onPhase: (phase, state, detail) => {
          const step = phaseSteps[phase];
          if (state === 'start') {
            // Selecting and waking are done once the install begins.
            completePrimary(selectedLine);
            currentStep = step;
            progress?.start(step, detail);
            if (!progress && phase === 'agent' && cfg.platform === 'ios') {
              console.log(dim(`Starting iOS agent (${detail.replace(/^starting iOS agent \(|\)$/g, '')})`));
            }
          } else if (state === 'complete') {
            progress?.complete(step, detail);
            if (!progress) console.log(dim(phaseLine(phase, detail)));
          } else if (state === 'skip') {
            completePrimary(selectedLine);
            progress?.skip(step, detail);
          } else {
            progress?.fail(step, detail);
          }
        },
      },
    );
  } catch (err) {
    if (!primaryCompleted) progress?.fail('primary-device', `failed to set up ${deviceSerial}`);
    // A multi-target run goes on without this target (PILOT-400); don't
    // leave a channel reconnecting to a daemon that is about to be killed.
    try { client.close(); } catch { /* already closed */ }
    throw err;
  }
  timeline.end();
  completePrimary(selectedLine);
  if (!progress) console.log(dim(`Using device: ${deviceSerial}`));

  // Physical-iOS provisioning-profile expiry warning, now that the xctestrun
  // is resolved. Three-point surfacing (here + ios build-agent tail +
  // ios setup-device preflight) so users hit the warning whichever path they
  // took to get to this point.
  if (cfg.platform === 'ios' && targetIsPhysical && session.context.iosXctestrunPath) {
    const { getProfileExpiryInfo, formatExpiryWarning } = await import('./ios-profile-expiry.js');
    const info = getProfileExpiryInfo(session.context.iosXctestrunPath);
    if (info) {
      const warning = formatExpiryWarning(info);
      if (warning) {
        if (progress) progress.note(warning);
        else console.log(`  \x1b[33m⚠\x1b[0m ${warning}`);
      }
    }
  }

  const primarySession = session;
  const device = primarySession.device;
  let sessions: DeviceSession[] = [primarySession];
  if (group.length > 1) {
    device._traceDeviceId = group[0].name;
    try {
      const members = await openSequentialGroupMembers(cfg, group, launchedEmulators, forceInstall, networkApisInRun, progress);
      sessions = [primarySession, ...members];
    } catch (err) {
      // The primary is up; a group that cannot complete is a failed setup.
      try { device.close(); } catch { /* already closed */ }
      try { client.close(); } catch { /* already closed */ }
      throw err;
    }
  }

  return {
    effectiveConfig: cfg,
    deviceGroup: group,
    client,
    device,
    deviceSerial,
    launchedEmulators,
    resolvedAgentApk: primarySession.context.agentApkPath,
    resolvedAgentTestApk: primarySession.context.agentTestApkPath,
    resolvedIosXctestrun: primarySession.context.iosXctestrunPath,
    resolvedIosAppPath: primarySession.context.iosAppPath,
    signature,
    capabilities: primarySession.capabilities,
    prepared: primarySession.prepared,
    sessions,
  };
}

/** Plain-console line for a completed setup phase (no progress UI). */
function phaseLine(phase: 'install' | 'agent' | 'launch', detail: string): string {
  switch (phase) {
    case 'install': return detail.startsWith('installed') ? `Installed ${detail.slice('installed '.length)}` : `App ${detail}, skipping install. Use --force-install to reinstall.`;
    case 'agent': return 'Agent connected.';
    case 'launch': return detail.replace(/^launched /, 'Launched ');
  }
}

/**
 * Bring up the rest of a `use.devices` group next to the primary: provision
 * (or pin) a device per member, spawn a daemon for each on free ports, and
 * open a session on it — install, agent, cold launch. Members open
 * concurrently; any failure tears the opened ones down and fails setup.
 */
async function openSequentialGroupMembers(
  cfg: TapsmithConfig,
  group: DeviceGroupEntry[],
  launchedEmulators: LaunchedEmulator[],
  forceInstall: boolean,
  networkApisInRun: boolean,
  progress?: LaunchProgressSink,
): Promise<DeviceSession[]> {
  const members = group.slice(1);
  progress?.start('worker-devices', `preparing ${members.length} more device(s) for the group`);
  try {
    return await openGroupMembersOnFreshDaemons(cfg, group, launchedEmulators, forceInstall, networkApisInRun, progress);
  } catch (err) {
    // Whatever failed — provisioning, a daemon, a session — it is this step's
    // failure. The caller marks the primary failed only when the primary is;
    // a group failure used to leave this row spinning under a "✗ Primary
    // device" that had in fact come up fine.
    const { startFailureMessage } = await import('./start-failure.js');
    progress?.fail('worker-devices', startFailureMessage(err));
    throw err;
  }
}

async function openGroupMembersOnFreshDaemons(
  cfg: TapsmithConfig,
  group: DeviceGroupEntry[],
  launchedEmulators: LaunchedEmulator[],
  forceInstall: boolean,
  networkApisInRun: boolean,
  progress?: LaunchProgressSink,
): Promise<DeviceSession[]> {
  const members = group.slice(1);
  const provisioned = await provisionGroupMemberDevices(cfg, group, progress);
  launchedEmulators.push(...provisioned.launched);
  // Before `adb root` below: a member another session drives is refused
  // without touching it (PILOT-381). openDeviceGroup re-claims them as its own.
  for (const serial of provisioned.serials) claimDeviceOrThrow(serial, currentSession());

  const daemonBin = resolveDaemonBin(cfg);
  const traceConfig = resolveTraceConfig(cfg.trace);
  const specs: Array<Parameters<typeof openDeviceGroup>[0][number] & { daemonProcess: ChildProcess }> = [];
  const killSpawned = () => {

    for (const spec of specs) {
      try { spec.daemonProcess.kill(); } catch { /* already gone */ }
    }
  };
  // Every port handed out so far. A daemon port leaves circulation once its
  // daemon binds, but an agent port is only ever forwarded (never bound by
  // this process), so nothing else stops a later pick from repeating it.
  const taken = new Set<number>();
  const pickUnusedPort = async (): Promise<number> => {
    let port = await pickFreePort();
    while (taken.has(port)) port = await pickFreePort();
    taken.add(port);
    return port;
  };
  try {
    for (const [i, entry] of members.entries()) {
      const serial = provisioned.serials[i];
      if (cfg.platform !== 'ios' && traceConfig.mode !== 'off' && traceConfig.network) {
        // Same as the primary: capture needs adb root on Android.
        ensureAdbRoot(serial);
      }
      const port = await pickUnusedPort();
      const agentPort = await pickUnusedPort();
      progress?.update('worker-devices', { state: 'running', detail: `${entry.name}: starting daemon on localhost:${port} for ${serial}` });
      const daemon = await startDaemon({
        daemonBin, port, agentPort, platform: cfg.platform,
        describe: `daemon for ${entry.name}`,
      });
      specs.push({
        name: entry.name,
        serial,
        daemonAddress: daemon.address,
        daemonProcess: daemon.process,
        agentPort,
        freshDevice: provisioned.fresh.has(serial),
      });
    }
  } catch (err) {
    // A daemon that failed to start for member n must not orphan the ones
    // already running for members 0..n-1 (they would keep their ports).
    killSpawned();
    throw err;
  }

  try {

    const sessions = await openDeviceGroup(specs, cfg, {
      claimSession: currentSession(),
      // Members only, but always of a group.
      startNetworkProxy: networkApisInRun && { multiDevice: true },
      label: 'Device',
      forceInstall,
      launchPhase: 'startup launch',
      // Tag the primary too (done by the caller) — a group's trace tells its
      // devices apart by name.
      onProgress: (message) => progress?.update('worker-devices', { state: 'running', detail: message }),
    });
    for (const s of sessions) s.device._traceDeviceId = s.name;
    progress?.complete('worker-devices', `${sessions.length} more device(s): ${sessions.map((s) => `${s.name}=${s.serial}`).join(', ')}`);
    if (!progress) console.log(dim(`Device group: ${[group[0].name, ...sessions.map((s) => s.name)].join(', ')}`));
    return sessions;
  } catch (err) {
    killSpawned();
    throw err;
  }
}


/**
 * A device for every member of the group beyond the primary (`cfg.device`),
 * in member order. Pinned members (`{ device }`) use their serial; the rest
 * are provisioned like extra worker devices — booted emulators/simulators
 * first, then launched/cloned ones. Physical iOS members must be pinned:
 * there is no way to auto-pick a second USB device.
 */
async function provisionGroupMemberDevices(
  cfg: TapsmithConfig,
  group: DeviceGroupEntry[],
  progress?: LaunchProgressSink,
): Promise<{ serials: string[]; launched: LaunchedEmulator[]; fresh: Set<string> }> {
  const members = group.slice(1);
  const pinned = members.flatMap((m) => (m.device ? [m.device] : []));
  const unpinned = members.filter((m) => !m.device);
  if (unpinned.length === 0) {
    return { serials: members.map((m) => m.device!), launched: [], fresh: new Set() };
  }
  if (cfg.platform === 'ios' && !cfg.simulator) {
    throw new Error(
      `Device group members on physical iOS must be pinned: set \`device\` on ${unpinned.map((m) => `"${m.name}"`).join(', ')} `
      + '(a paired UDID from `xcrun devicectl list devices`). Tapsmith can auto-pick only one physical device.',
    );
  }
  const provision = await provisionMultiWorkerDevices(cfg, 'Device group', {
    quiet: true,
    progress,
    // The caller owns the "Device group" launch row (openSequentialGroupMembers).
    reportProgress: false,
    wanted: group.length,
    pinned,
  });
  const primary = cfg.device;
  const provisionedSerials = provision.deviceSerials ?? [];
  const serials = assignGroupMemberDevices(group, primary, provisionedSerials);
  if (!serials) {
    const pool = provisionedSerials.filter((s) => s !== primary && !pinned.includes(s));
    throw new Error(
      `use.devices asks for ${group.length} device(s) but only ${pool.length + pinned.length + 1} could be provisioned `
      + `(${[primary, ...pinned, ...pool].filter(Boolean).join(', ')}). `
      + moreDevicesAdvice(cfg, toolchainBlocker(cfg.platform)),
    );
  }
  return { serials, launched: provision.launched, fresh: provision.freshSerials };
}

/**
 * Tear down a sequential device state when switching projects to a
 * different device. Closes the gRPC client and Device, kills the
 * spawned daemon process, and preserves any launched emulators for reuse.
 */
function teardownSequentialDevice(state: SequentialDeviceState): void {
  for (const member of state.sessions.slice(1)) closeDeviceSession(member);
  // The run moves to another target: give its devices back (PILOT-381).
  for (const serial of new Set([state.deviceSerial, ...state.sessions.map((s) => s.serial)])) {
    releaseDeviceClaim(serial, currentSession());
  }
  try { state.device.close(); } catch { /* already closed */ }
  try { state.client.close(); } catch { /* already closed */ }
  stopSpawnedDaemon();
  // Its emulators are left running for reuse, and named at the end of the
  // run (emulatorsLaunchedThisProcess): a notice here would read as if the
  // run had ended.
}

function listConnectedDeviceSerials(): string[] {
  return listAdbDevices()
    .filter((d) => d.state === 'device')
    .map((d) => d.serial);
}

async function ensureSequentialTargetDevice(
  config: Awaited<ReturnType<typeof loadConfig>>,
  progress?: LaunchProgressSink,
): Promise<{
  selectedSerial?: string
  launched: LaunchedEmulator[]
  /** The iOS simulator was booted here and the app installed onto it fresh. */
  appInstalledFresh?: boolean
  /** The selected iOS simulator's name, for the `<name> (<udid>) selected` line (PILOT-1517). */
  selectedName?: string
  /** On CI the configured AVD is not on the machine, so nothing was booted. */
  avdMissingOnCi?: true
}> {
  // The first `use.devices` member's pin, or root `device` — not `config.device`
  // alone, which left a group pinning both members with its primary auto-picked.
  const pinned = primaryDevicePin(config);
  if (pinned) {
    // Claimed before anything touches it (the health check may restart adb,
    // network capture restarts adbd as root): a device another session drives
    // is refused here, not after its run has been disturbed (PILOT-381).
    claimDeviceOrThrow(pinned, currentSession());
    // If the device is an iOS simulator that's already booted, log reuse
    if (config.platform === 'ios') {
      const { listBootedSimulators } = await import('./ios-simulator.js');
      const booted = listBootedSimulators();
      const sim = booted.find((s) => s.udid === pinned);
      if (sim) {
        // "Already booted" and nothing more — the boot may have come from a
        // previous tapsmith run OR from something else entirely (e.g. a CI
        // workflow step that pre-boots the simulator).
        const message = `Reusing already-booted simulator ${sim.udid} (${sim.name}).`;
        if (progress) progress.update('primary-device', { state: 'running', detail: `reusing already-booted ${sim.name} (${sim.udid})` });
        else process.stderr.write(`${DIM}${message}${RESET}\n`);
        return { selectedSerial: pinned, launched: [], selectedName: sim.name };
      }
    }
    return { selectedSerial: pinned, launched: [] };
  }

  // ─── iOS: use simulator instead of ADB device ───
  if (config.platform === 'ios') {
    const { listSimulators, provisionSimulator, cleanupStaleSimulators, staleSimulatorsDeletedMessage, installAppIfAbsent, otherBootedSimulatorsWarning } = await import('./ios-simulator.js');
    // If no simulator is configured, try to auto-resolve a single paired
    // physical device. Mirrors how simulators are picked by name — the
    // user should not have to hand-parse `devicectl` JSON in their config.
    if (!config.simulator) {
      try {
        const { resolvePhysicalIosDevice } = await import('./ios-device-resolve.js');
        const udid = resolvePhysicalIosDevice();
        claimDeviceOrThrow(udid, currentSession());
        const message = `Auto-detected physical iOS device ${udid}.`;
        if (progress) progress.note(message);
        else process.stderr.write(`${DIM}${message}${RESET}\n`);
        return { selectedSerial: udid, launched: [] };
      } catch (e) {
        // Thrown, not exited: the caller decides whether the run can go on
        // without this device target (a multi-target run can — PILOT-400).
        throw new Error(
          `No simulator specified and physical device auto-detect failed: ${(e as Error).message}\n` +
            `Set \`simulator\` (e.g. simulator: "iPhone 16") or \`device\` in your config.`,
        );
      }
    }
    const simulatorName = config.simulator;

    // Clean up stale clones from previous runs
    const staleResult = cleanupStaleSimulators(simulatorName);
    const message = staleSimulatorsDeletedMessage(staleResult);
    if (message) {
      if (progress) progress.note(message);
      else process.stderr.write(`${DIM}${message}${RESET}\n`);
    }

    // Check for already-booted simulators
    // Not one another live Tapsmith session holds (PILOT-381):
    // provisionSimulator below passes over those too.
    // Claimed as it is picked, so a session starting at the same moment
    // takes another one rather than this one.
    const booted = (staleResult.simulators ?? listSimulators()).filter((s) => s.state === 'Booted');
    const matchingUdid = claimFirstFree(
      booted.filter((s) => s.name === simulatorName || s.udid === simulatorName).map((s) => s.udid),
    );
    const matching = booted.find((s) => s.udid === matchingUdid);
    if (matching) {
      const message = `Reusing already-booted simulator ${matching.udid} (${matching.name}).`;
      if (progress) progress.update('primary-device', { state: 'running', detail: `reusing already-booted ${matching.name} (${matching.udid})` });
      else process.stderr.write(`${DIM}${message}${RESET}\n`);
      // Adopted by name, booted by someone else: with other simulators booted
      // it may not be the one the developer means (PILOT-1517). A UDID in the
      // config is a choice, not a guess: nothing to say then.
      const othersBooted = matching.udid === simulatorName
        ? undefined
        : otherBootedSimulatorsWarning([matching], booted, [...pinnedDeviceSerials(config), ...devicesHeldElsewhere()]);
      if (othersBooted) {
        if (progress) progress.note(othersBooted);
        else process.stderr.write(`${YELLOW}${othersBooted}${RESET}\n`);
      }
      return { selectedSerial: matching.udid, launched: [], selectedName: matching.name };
    }

    // Boot the simulator
    try {
      progress?.update('primary-device', { state: 'running', detail: `booting ${simulatorName}` });
      const { udid, bootComplete } = provisionSimulator(simulatorName);
      claimDeviceOrThrow(udid, currentSession());
      // Installed now, while the simulator is still settling, rather than
      // right before the agent starts: on a hosted runner the first launch
      // of a just-installed app then pushed the agent past its startup bound.
      // Reported as fresh so the session neither re-checks it nor clears it.
      // Not on a simulator whose boot wait timed out: one still booting can
      // report an installed app as absent.
      let appInstalledFresh = false;
      if (config.app && config.package) {
        const app = path.resolve(config.rootDir, config.app);
        if (!bootComplete) {
          progress?.update('primary-device', { state: 'running', detail: `${simulatorName} is still booting; the app is installed after selection` });
        } else {
          progress?.update('primary-device', { state: 'running', detail: `installing ${path.basename(app)} on the booted ${simulatorName}` });
          const early = installAppIfAbsent(udid, app, config.package);
          appInstalledFresh = early.installed;
          progress?.update('primary-device', { state: 'running', detail: `${path.basename(app)}: ${early.outcome}` });
        }
      }
      return { selectedSerial: udid, launched: [], appInstalledFresh, selectedName: simulatorName };
    } catch (e) {
      throw new Error(`Failed to provision iOS simulator: ${(e as Error).message}`);
    }
  }

  const clearedOfflineEmulators = clearOfflineEmulatorTransports();
  for (const serial of clearedOfflineEmulators) {
    const message = `Cleared stale offline emulator transport ${serial} before device selection.`;
    if (progress) progress.note(message);
    else process.stderr.write(`${YELLOW}${message}${RESET}\n`);
  }

  // Reclaim healthy emulators from previous runs, kill unhealthy ones.
  // cleanupStaleEmulators logs details about each action internally.
  const staleResult = cleanupStaleEmulators(config.avd, {}, resolveEmulatorLaunchSettings(config.emulatorLaunchOptions).headless);
  if (staleResult.killed.length > 0) {
    const message = `Cleaned up ${staleResult.killed.length} stale emulator(s).`;
    if (progress) progress.note(message);
    else process.stderr.write(`${DIM}${message}${RESET}\n`);
  }

  const onlineSerials = listConnectedDeviceSerials();
  // Devices another live Tapsmith session holds are skipped, not taken
  // (PILOT-381). They stay "occupied" for the emulator launch below.
  const unheldOnline = withoutHeldDevices(onlineSerials);
  for (const claim of unheldOnline.held) {
    if (progress) progress.note(skippedHeldDeviceMessage(claim));
    else process.stderr.write(`${DIM}${skippedHeldDeviceMessage(claim)}${RESET}\n`);
  }
  const { strategy: deviceStrategy, launchEmulators, notice: ciTargetNotice, avdMissingOnCi } = resolveAndroidDeviceTarget(config, unheldOnline.free);
  if (ciTargetNotice) {
    if (progress) progress.note(ciTargetNotice);
    else process.stderr.write(`${YELLOW}${ciTargetNotice}${RESET}\n`);
  }
  const prefilteredOnline = prefilterDevicesForStrategy(
    unheldOnline.free,
    deviceStrategy,
    config.avd,
  );
  warnSequentialSkippedDevices(prefilteredOnline.skippedDevices, progress);
  const healthyOnline = filterHealthyDevices(prefilteredOnline.candidateSerials);
  warnSequentialUnhealthyDevices(healthyOnline.unhealthyDevices, progress);
  const selectedOnline = selectDevicesForStrategy(
    healthyOnline.healthySerials,
    deviceStrategy,
    config.avd,
  );
  warnSequentialSkippedDevices(
    selectedOnline.skippedDevices.filter(
      (device) => !prefilteredOnline.skippedDevices.some((prefiltered) => prefiltered.serial === device.serial),
    ),
    progress,
  );

  // Claimed as it is picked: a session starting at the same moment, which
  // saw the same free devices, takes the next one instead of this one.
  const pickedOnline = claimFirstFree(selectedOnline.selectedSerials);
  if (pickedOnline) {
    return { selectedSerial: pickedOnline, launched: [] };
  }

  if (!launchEmulators) {
    return { selectedSerial: undefined, launched: [], ...(avdMissingOnCi ? { avdMissingOnCi } : {}) };
  }

  assertAdbForEmulatorLaunch();
  progress?.update('primary-device', { state: 'running', detail: 'launching Android emulator' });
  const provision = await provisionEmulators({
    existingSerials: [],
    occupiedSerials: onlineSerials,
    workers: 1,
    avd: config.avd,
    launchOptions: config.emulatorLaunchOptions,
    onProgress: (message, level) => {
      // Without a progress display a warning (an emulator's early-exit reason,
      // how to stop it) still has to reach the user.
      if (!progress) {
        if (level === 'warning') process.stderr.write(`${YELLOW}${message}${RESET}\n`);
        return;
      }
      if (level === 'warning') progress.note(message);
      else progress.update('primary-device', { state: 'running', detail: message });
    },
  });
  const healthyProvisioned = filterHealthyDevices(provision.allSerials);
  warnSequentialUnhealthyDevices(healthyProvisioned.unhealthyDevices, progress);
  const selectedProvisioned = selectDevicesForStrategy(
    healthyProvisioned.healthySerials,
    deviceStrategy,
    config.avd,
  );
  warnSequentialSkippedDevices(selectedProvisioned.skippedDevices, progress);

  return {
    selectedSerial: claimFirstFree(selectedProvisioned.selectedSerials),
    launched: provision.launched,
  };
}

/**
 * Provision additional device serials for multi-worker iOS/Android modes.
 * Returns the full list of device serials (including the primary), or
 * undefined if fewer than 2 devices are available.
 */
async function provisionMultiWorkerDevices(
  config: Awaited<ReturnType<typeof loadConfig>>,
  modeName: string,
  opts?: {
    quiet?: boolean
    progress?: LaunchProgressSink
    /** Devices wanted in total, primary included. Defaults to `config.workers`. */
    wanted?: number
    /** Serials that must be part of the set (pinned group members), after the primary. */
    pinned?: string[]
    /**
     * Whether this call owns the `worker-devices` launch row (start / skip /
     * complete). `false` when the caller reports that row itself and only
     * wants the intermediate `update`s; defaults to `true`.
     */
    reportProgress?: boolean
  },
): Promise<{ deviceSerials: string[] | undefined; launched: LaunchedEmulator[]; freshSerials: Set<string> }> {
  let launched: LaunchedEmulator[] = [];
  const freshSerials = new Set<string>();
  const wanted = opts?.wanted ?? config.workers;
  if (wanted <= 1) return { deviceSerials: undefined, launched, freshSerials };
  const pinned = (opts?.pinned ?? []).filter((s) => s !== config.device);
  // A pinned member another session drives is refused by name, not dropped.
  for (const serial of pinned) claimDeviceOrThrow(serial, currentSession());
  const rowProgress = opts?.reportProgress === false ? undefined : opts?.progress;
  rowProgress?.start('worker-devices', `preparing ${wanted} worker device(s)`);

  let serials: string[];
  let reusedSimulatorCount = 0;
  if (config.platform === 'ios') {
    const { listAdoptableBootedSimulators, provisionSimulators, cleanupStaleSimulators } = await import('./ios-simulator.js');
    let reusableUdids: string[] = [];
    if (config.simulator) {
      const staleResult = cleanupStaleSimulators(config.simulator);
      reusableUdids = staleResult.reusable;
      if (staleResult.reusable.length > 0 && opts?.progress) {
        opts.progress.update('worker-devices', {
          state: 'running',
          detail: `found ${staleResult.reusable.length} reusable simulator(s) from previous run`,
        });
      }
    }
    // Only booted simulators the config names and Tapsmith's clones of them,
    // on the primary's runtime: any other may be one the developer is using
    // (PILOT-511). No `simulator` (a physical primary) → nothing to adopt.
    const adoptable = config.simulator
      ? listAdoptableBootedSimulators(config.simulator, { compatibleWith: config.device })
      : [];
    const others = adoptable
      .filter((s) => s.udid !== config.device && !pinned.includes(s.udid))
      .slice(0, Math.max(0, wanted - 1 - pinned.length));
    if (others.length > 0) {
      reusedSimulatorCount += others.length;
      if (opts?.progress) {
        opts.progress.update('worker-devices', {
          state: 'running',
          detail: `reusing ${others.length} already-booted ${config.simulator} simulator(s)`,
        });
      } else {
        for (const sim of others) {
          process.stderr.write(`${DIM}Reusing already-booted simulator ${sim.udid} (${sim.name}).${RESET}\n`);
        }
      }
    }
    serials = [config.device!, ...pinned, ...others.map((s) => s.udid)].filter(Boolean);

    if (serials.length < wanted && config.simulator) {
      const provision = provisionSimulators({
        simulatorName: config.simulator,
        workers: wanted,
        existingUdids: serials,
        appPath: config.app ? path.resolve(config.rootDir, config.app) : undefined,
        reusableUdids,
        onProgress: (message, level) => {
          if (!opts?.progress) return;
          if (level === 'warning') opts.progress.note(message);
          else opts.progress.update('worker-devices', { state: 'running', detail: message });
        },
      });
      reusedSimulatorCount += provision.reusedUdids.length;
      for (const u of provision.freshUdids) freshSerials.add(u);
      serials = provision.allUdids;
    }
  } else {
    const allConnected = listConnectedDeviceSerials();
    // Never another live session's device (PILOT-381, PILOT-328).
    const unheld = withoutHeldDevices(allConnected);
    for (const claim of unheld.held) {
      if (opts?.progress) opts.progress.note(skippedHeldDeviceMessage(claim));
      else if (!opts?.quiet) process.stderr.write(`${DIM}${skippedHeldDeviceMessage(claim)}${RESET}\n`);
    }
    const others = unheld.free.filter((s) => s !== config.device && !pinned.includes(s));
    serials = [config.device!, ...pinned, ...others].filter(Boolean);

    if (serials.length < wanted && config.launchEmulators) {
      assertAdbForEmulatorLaunch();
      const provision = await provisionEmulators({
        existingSerials: serials,
        occupiedSerials: allConnected,
        workers: wanted,
        avd: config.avd,
        launchOptions: config.emulatorLaunchOptions,
        onProgress: (message, level) => {
          // Without a progress display a warning (an emulator's early-exit reason,
          // how to stop it) still has to reach the user.
          if (!opts?.progress) {
            if (level === 'warning') process.stderr.write(`${YELLOW}${message}${RESET}\n`);
            return;
          }
          if (level === 'warning') opts.progress.note(message);
          else opts.progress.update('worker-devices', { state: 'running', detail: message });
        },
      });
      launched = provision.launched;
      for (const e of provision.launched) freshSerials.add(e.serial);
      serials = provision.allSerials;
    }
  }

  // Claimed as they are picked, and only as many as wanted (PILOT-381): two
  // sessions provisioning at once then divide the free devices instead of
  // both taking the first ones, and the run holds nothing it will not use.
  serials = claimUpTo(serials, wanted).claimed;

  if (serials.length < 2) {
    rowProgress?.skip('worker-devices', `${serials.length} device(s) available; using single-worker mode`);
    if (!opts?.quiet && !opts?.progress) {
      process.stderr.write(
        `${YELLOW}Only ${serials.length} device(s) available. ${modeName} needs 2+ devices for parallel. Using single-worker mode.${RESET}\n`,
      );
    }
    return { deviceSerials: undefined, launched, freshSerials };
  }

  const reuseSuffix = reusedSimulatorCount > 0 ? ` (${reusedSimulatorCount} reused)` : '';
  rowProgress?.complete('worker-devices', `${serials.length} device(s)${reuseSuffix}: ${serials.join(', ')}`);
  return { deviceSerials: serials, launched, freshSerials };
}

/**
 * Worker device groups for a single-bucket UI / watch session: worker 0 is
 * the group the sequential setup already opened (primary + `use.devices`
 * members); further workers get `groupSize` devices each, provisioned like
 * extra worker devices. `undefined` when the session stays single-worker.
 */
async function provisionWorkerGroups(
  state: SequentialDeviceState,
  modeName: string,
  opts?: { quiet?: boolean; progress?: LaunchProgressSink },
): Promise<{ workerGroups: string[][] | undefined; launched: LaunchedEmulator[] }> {
  const config = state.effectiveConfig;
  const groupSize = state.deviceGroup.length;
  const firstGroup = state.sessions.map((s) => s.serial);
  // Any pin — `--device` or root `device` on the primary included — fixes
  // the session to the one group the setup opened. Extra workers used to be
  // spread onto every other connected device beside a `--device` primary
  // (PILOT-313). `state.deviceGroup` predates the setup's auto-pick.
  const pinned = state.deviceGroup.some((e) => e.device);
  if (config.workers <= 1 || pinned) return { workerGroups: undefined, launched: [] };
  const provision = await provisionMultiWorkerDevices(config, modeName, {
    ...opts,
    wanted: config.workers * groupSize,
    pinned: firstGroup.slice(1),
  });
  if (!provision.deviceSerials) return { workerGroups: undefined, launched: provision.launched };
  const rest = provision.deviceSerials.filter((s) => !firstGroup.includes(s));
  const groups = [firstGroup];
  for (let i = 0; i + groupSize <= rest.length && groups.length < config.workers; i += groupSize) {
    groups.push(rest.slice(i, i + groupSize));
  }
  if (groups.length < 2) {
    // Enough devices for one group but not two: the row above completed, so
    // downgrade it to the same skip a plain device shortfall reports.
    opts?.progress?.skip('worker-devices', `${provision.deviceSerials.length} device(s) available; using single-worker mode`);
    if (!opts?.quiet && !opts?.progress) {
      process.stderr.write(
        `${YELLOW}Only ${provision.deviceSerials.length} device(s) available. ${modeName} needs ${2 * groupSize}+ for parallel. Using single-worker mode.${RESET}\n`,
      );
    }
    return { workerGroups: undefined, launched: provision.launched };
  }
  return { workerGroups: groups, launched: provision.launched };
}

interface PerProjectProvisionResult {
  deviceSerials: string[]
  /** One entry per worker: its device group, primary first. */
  workerGroups: string[][]
  /**
   * Each device's worker config: its bucket's effective config with `devices`
   * reset to the root's, so a child sizes a run from the *project's* group
   * (`use.devices`, else this) rather than the bucket's largest.
   */
  configByDevice: Map<string, import('./worker-protocol.js').SerializedConfig>
  /** Each device's worker group, primary first — the bucket's largest, pinned to that device. */
  deviceGroupByDevice: Map<string, DeviceGroupEntry[]>
  bucketByDevice: Map<string, string>
  bucketByProject: Map<string, string>
  launched: LaunchedEmulator[]
  reusedSimulatorCount: number
  /**
   * The targets that could not start, and how to try one again: the session
   * goes on with the others (PILOT-415).
   */
  unavailableTargets: import('./unavailable-targets.js').UnavailableTargets
}

/**
 * Provision devices for a single bucket using its effective config and a
 * fixed worker count. Returns the device serials successfully provisioned
 * (may be fewer than requested if hardware constraints prevent it).
 */
/**
 * {@link provisionDevicesForBucketUnclaimed}, with the devices it hands back
 * claimed as they are picked — no more than `desiredWorkers` of them, and none
 * another session holds (PILOT-381).
 */
async function provisionDevicesForBucket(
  ...args: Parameters<typeof provisionDevicesForBucketUnclaimed>
): Promise<{ serials: string[]; launched: LaunchedEmulator[]; reusedSimulatorCount: number }> {
  const provisioned = await provisionDevicesForBucketUnclaimed(...args);
  return { ...provisioned, serials: claimUpTo(provisioned.serials, args[1]).claimed };
}

async function provisionDevicesForBucketUnclaimed(
  effectiveConfig: TapsmithConfig,
  desiredWorkers: number,
  progress?: LaunchProgressSink,
  /**
   * The bucket's device group as it was before the sequential setup (see
   * `pinnedBucketSignatures`) when it pins anything. Never re-resolved from
   * `effectiveConfig`: that setup has since written its auto-picked serial
   * onto the root config `use`-less projects share.
   */
  pinnedGroup?: readonly DeviceGroupEntry[],
): Promise<{ serials: string[]; launched: LaunchedEmulator[]; reusedSimulatorCount: number }> {
  if (desiredWorkers <= 0) return { serials: [], launched: [], reusedSimulatorCount: 0 };
  const pinnedMembers = (pinnedGroup ?? []).flatMap((e) => (e.device ? [e.device] : []));
  if (pinnedGroup && pinnedMembers.length > 0) {
    // A pinned member another session drives is refused by name, not left to
    // surface as a device shortfall (PILOT-381).
    for (const serial of [pinnedGroup[0].device, ...pinnedMembers]) {
      if (serial) claimDeviceOrThrow(serial, currentSession());
    }
    // A pinned group is exactly one worker: the primary (pinned or the first
    // device found), then the members in order — each keeping its pin, the
    // unpinned ones taking the next free device provisioned here. Nothing to
    // provision when every entry is pinned.
    const group = pinnedGroup.map((e) => ({ ...e }));
    if (group.every((e) => e.device)) {
      // Every device named outright: the same pins-only group (and the same
      // refusal of an Android pin that is not connected) as the parallel path.
      const { pinnedWorkerDevices } = await import('./dispatcher.js');
      const isIos = effectiveConfig.platform === 'ios';
      // One adb snapshot for both lists, so a pin's state cannot change between them.
      const adb = isIos ? [] : listAdbDevices();
      const pins = pinnedWorkerDevices(group, adb.filter((d) => d.state === 'device').map((d) => d.serial), isIos, adb)!;
      return { serials: pins, launched: [], reusedSimulatorCount: 0 };
    }
    const pool = await provisionDevicesForBucketUnclaimed({ ...effectiveConfig, devices: undefined, device: undefined }, group.length, progress);
    const first = group[0].device ?? pool.serials.find((s) => !pinnedMembers.includes(s));
    const members = first ? assignGroupMemberDevices(group, first, pool.serials) : undefined;
    return {
      // Short of devices: hand back what there is, so the caller's
      // `< groupSize` check reports the shortfall with the real list.
      serials: members ? [first!, ...members] : first ? [first, ...pinnedMembers.filter((s) => s !== first)] : pinnedMembers,
      launched: pool.launched,
      reusedSimulatorCount: pool.reusedSimulatorCount,
    };
  }

  if (effectiveConfig.platform === 'ios') {
    // Physical-device bucket: no `simulator` set → resolve a paired USB
    // device. Parallel workers against one physical device aren't
    // supported, so we always return a single serial here regardless of
    // desiredWorkers; the caller's worker allocation is capped elsewhere.
    if (!effectiveConfig.simulator) {
      if (effectiveConfig.device) {
        return { serials: [effectiveConfig.device], launched: [], reusedSimulatorCount: 0 };
      }
      const { resolvePhysicalIosDevice } = await import('./ios-device-resolve.js');
      try {
        const udid = resolvePhysicalIosDevice();
        return { serials: [udid], launched: [], reusedSimulatorCount: 0 };
      } catch (e) {
        throw new Error(
          `iOS physical device bucket failed to resolve: ${(e as Error).message}`,
        );
      }
    }
    const { provisionSimulators, listSimulators, cleanupStaleSimulators } =
      await import('./ios-simulator.js');

    const stale = cleanupStaleSimulators(effectiveConfig.simulator);
    const reusableUdids = stale.reusable;
    if (reusableUdids.length > 0 && progress) {
      progress.update('worker-devices', {
        state: 'running',
        detail: `found ${reusableUdids.length} reusable simulator(s) from previous run`,
      });
    }

    // Find any already-booted matching simulators (no primary required)
    // Not one another live Tapsmith session holds (PILOT-381).
    const bootedNow = (stale.simulators ?? listSimulators()).filter((s) => s.state === 'Booted');
    const heldElsewhere = new Set(withoutHeldDevices(bootedNow.map((s) => s.udid)).held.map((c) => c.device));
    const booted = bootedNow.filter(
      (s) => (s.name === effectiveConfig.simulator || s.udid === effectiveConfig.simulator) && !heldElsewhere.has(s.udid),
    );
    const existing = booted.map((s) => s.udid).slice(0, desiredWorkers);

    if (existing.length >= desiredWorkers) {
      return { serials: existing, launched: [], reusedSimulatorCount: 0 };
    }

    const provision = provisionSimulators({
      simulatorName: effectiveConfig.simulator,
      workers: desiredWorkers,
      existingUdids: existing,
      appPath: effectiveConfig.app
        ? path.resolve(effectiveConfig.rootDir, effectiveConfig.app)
        : undefined,
      reusableUdids,
      onProgress: (message, level) => {
        if (!progress) {
          // A mid-session retry has no progress display; a warning still has
          // to reach the user, as on the Android path.
          if (level === 'warning') process.stderr.write(`${YELLOW}${message}${RESET}\n`);
          return;
        }
        if (level === 'warning') progress.note(message);
        else progress.update('worker-devices', { state: 'running', detail: message });
      },
    });
    return { serials: provision.allUdids, launched: [], reusedSimulatorCount: provision.reusedUdids.length };
  }

  // Android
  const allConnected = listConnectedDeviceSerials();
  // Devices another live Tapsmith session holds are skipped (PILOT-381), but
  // stay "occupied" for the emulator launch below.
  const unheld = withoutHeldDevices(allConnected);
  for (const claim of unheld.held) {
    if (progress) progress.note(skippedHeldDeviceMessage(claim));
    else process.stderr.write(`${DIM}${skippedHeldDeviceMessage(claim)}${RESET}\n`);
  }
  const { strategy: deviceStrategy, launchEmulators, notice: ciTargetNotice } = resolveAndroidDeviceTarget(effectiveConfig, unheld.free);
  if (ciTargetNotice) {
    if (progress) progress.note(ciTargetNotice);
    else process.stderr.write(`${YELLOW}${ciTargetNotice}${RESET}\n`);
  }
  const prefiltered = prefilterDevicesForStrategy(
    unheld.free,
    deviceStrategy,
    effectiveConfig.avd,
  );
  const healthy = filterHealthyDevices(prefiltered.candidateSerials);
  const selected = selectDevicesForStrategy(
    healthy.healthySerials,
    deviceStrategy,
    effectiveConfig.avd,
  );
  let serials = selected.selectedSerials.slice(0, desiredWorkers);

  if (serials.length >= desiredWorkers) {
    return { serials, launched: [], reusedSimulatorCount: 0 };
  }

  if (!launchEmulators) {
    return { serials, launched: [], reusedSimulatorCount: 0 };
  }

  assertAdbForEmulatorLaunch();
  const provision = await provisionEmulators({
    existingSerials: serials,
    occupiedSerials: allConnected,
    workers: desiredWorkers,
    avd: effectiveConfig.avd,
    launchOptions: effectiveConfig.emulatorLaunchOptions,
    onProgress: (message, level) => {
      // Without a progress display a warning (an emulator's early-exit reason,
      // how to stop it) still has to reach the user.
      if (!progress) {
        if (level === 'warning') process.stderr.write(`${YELLOW}${message}${RESET}\n`);
        return;
      }
      if (level === 'warning') progress.note(message);
      else progress.update('worker-devices', { state: 'running', detail: message });
    },
  });
  const healthyLaunched = filterHealthyDevices(provision.allSerials);
  const selectedAfter = selectDevicesForStrategy(
    healthyLaunched.healthySerials,
    deviceStrategy,
    effectiveConfig.avd,
  );
  serials = selectedAfter.selectedSerials.slice(0, desiredWorkers);
  return { serials, launched: provision.launched, reusedSimulatorCount: 0 };
}

/**
 * Provision devices per project bucket. Each bucket (set of projects sharing
 * a deviceSignature) gets its own devices and serialized config. Used by
 * UI mode and watch mode to support multi-device-target projects.
 *
 * A bucket that cannot be provisioned does not fail the session while
 * another can (PILOT-415): it comes back in `unavailableTargets`, which can
 * provision it again for a later run. Only every bucket failing throws.
 */
async function provisionPerProjectDevices(
  rootConfig: TapsmithConfig,
  projects: import('./project.js').ResolvedProject[],
  budgetCap: number | undefined,
  /** Buckets that pin a device, taken before the sequential setup ran (see `allocateBucketWorkers`). */
  pinnedSignatures: import('./project.js').PinnedBuckets,
  /** Targets whose primary setup already failed: not tried again at startup, only on a later run. */
  alreadyFailed: ReadonlyMap<string, unknown>,
  /**
   * The root config's own `device` before the primary setup wrote its serial
   * there. A retry of a `use`-less target (whose config is the root) puts it
   * back: the primary may since be another target's device.
   */
  rootDeviceBeforeSetup: string | undefined,
  progress?: LaunchProgressSink,
): Promise<PerProjectProvisionResult> {
  progress?.start('worker-devices', 'preparing devices across project targets');
  const result: Omit<PerProjectProvisionResult, 'unavailableTargets'> = {
    deviceSerials: [],
    workerGroups: [],
    configByDevice: new Map(),
    deviceGroupByDevice: new Map(),
    bucketByDevice: new Map(),
    bucketByProject: new Map(),
    launched: [],
    reusedSimulatorCount: 0,
  };

  const { allocateBucketWorkers, bucketizeProjects, sharedDeviceGroup } = await import('./project.js');
  const bucketEntries = bucketizeProjects(projects);
  for (const b of bucketEntries) {
    for (const p of b.projects) {
      result.bucketByProject.set(p.name, b.signature);
    }
  }

  // Allocate workers across buckets
  const allocation = allocateBucketWorkers(rootConfig.workers, bucketEntries, budgetCap, pinnedSignatures);

  /** Provision one bucket's devices; null when it was allocated no worker. */
  const provisionBucket = async (
    { signature, projects: bucketProjects }: (typeof bucketEntries)[number],
    sink: LaunchProgressSink | undefined,
    retrying = false,
  ) => {
    const desiredWorkers = allocation.get(signature) ?? 0;
    if (desiredWorkers === 0) return null;

    // The bucket's projects share its devices: provision for the largest
    // group any of them declares (a smaller project runs on the first N).
    const shared = sharedDeviceGroup(bucketProjects).config;
    const bucketEffective = retrying && shared === rootConfig ? { ...shared, device: rootDeviceBeforeSetup } : shared;
    const groupSize = deviceGroupSize(bucketEffective);
    // Every pin, the primary's included, from the snapshot taken before the
    // sequential setup: that setup has since written its auto-picked serial
    // onto the root config `use`-less projects share, which is not a pin.
    const snapshot = pinnedSignatures.get(signature);
    const pinned = [...(snapshot?.pins ?? [])];
    const workersWanted = pinned.length > 0 ? 1 : desiredWorkers;
    const desiredDevices = workersWanted * groupSize;
    sink?.update(
      'worker-devices',
      { state: 'running', detail: `preparing ${desiredDevices} device(s) for ${bucketProjects.map((p) => p.name).join(', ')}` },
    );
    const provisioned = await provisionDevicesForBucket(bucketEffective, desiredDevices, sink, snapshot?.group);

    if (provisioned.serials.length === 0) {
      const iosBucketBlocker = bucketEffective.platform === 'ios' ? iosToolchainBlocker() : undefined;
      throw new Error(
        `Failed to provision any devices for bucket "${signature.split('|').slice(0, 2).join(' ')}".`
        + (bucketEffective.platform === 'ios'
          ? (iosBucketBlocker ? ` ${iosBucketBlocker}.` : '')
          : ` ${attachedDeviceAdvice(bucketEffective, listAdbDevices(), androidToolchainBlocker())}`)
        // Devices other sessions hold are named, not left to read as missing.
        + (bucketEffective.platform === 'ios' ? '' : heldDevicesNote(withoutHeldDevices(listConnectedDeviceSerials()).held)),
      );
    }
    if (provisioned.serials.length < groupSize) {
      throw new Error(
        `Bucket "${bucketProjects.map((p) => p.name).join(',')}" needs ${groupSize} device(s) per worker (use.devices) but only `
        + `${provisioned.serials.length} could be provisioned (${provisioned.serials.join(', ')}).`,
      );
    }
    if (provisioned.serials.length < desiredDevices) {
      const message = `Bucket "${bucketProjects.map((p) => p.name).join(',')}" requested ${workersWanted} workers but only ${Math.floor(provisioned.serials.length / groupSize)} could be provisioned.`;
      if (sink) sink.note(message);
      else process.stderr.write(`${YELLOW}${message}${RESET}\n`);
    }

    const bucketSerialized = serializeConfig({ ...bucketEffective, devices: rootConfig.devices });
    // Whole groups only: a trailing partial group has no worker to serve.
    const usable = provisioned.serials.slice(0, Math.floor(provisioned.serials.length / groupSize) * groupSize);
    const target: import('./unavailable-targets.js').ProvisionedTarget = {
      workerGroups: [],
      configByDevice: new Map(),
      deviceGroupByDevice: new Map(),
      launched: provisioned.launched,
    };
    for (const serial of usable) {
      target.configByDevice.set(serial, bucketSerialized);
      target.deviceGroupByDevice.set(serial, resolveDeviceGroup({ devices: bucketEffective.devices, device: serial }));
    }
    for (let i = 0; i < usable.length; i += groupSize) {
      target.workerGroups.push(usable.slice(i, i + groupSize));
    }
    return { signature, target, reusedSimulatorCount: provisioned.reusedSimulatorCount };
  };

  // Provision each bucket's devices in parallel — Android emulators and
  // iOS simulators both have multi-second cold-start costs, and there's
  // no cross-bucket dependency. Every bucket settles, so none is left
  // provisioning behind a failure, and results keep bucket order.
  const settled = await Promise.allSettled(bucketEntries.map((entry) => (alreadyFailed.has(entry.signature)
    ? Promise.reject(alreadyFailed.get(entry.signature))
    : provisionBucket(entry, progress))));
  const { deviceTargetLabel, isProgrammingError, noTargetCouldStart, targetStartNotice, targetStartWarning } = await import('./dispatcher.js');
  const { startFailureMessage } = await import('./start-failure.js');
  const messageOf = startFailureMessage;
  // A bug in Tapsmith surfaces as itself, with its stack.
  const bug = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected' && isProgrammingError(r.reason));
  if (bug) throw bug.reason;
  const failures = settled.flatMap((r, i) => (r.status === 'rejected'
    ? [{ signature: bucketEntries[i].signature, label: deviceTargetLabel(bucketEntries[i].signature), err: r.reason as unknown }]
    : []));
  const outcomes = settled.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
  if (outcomes.length === 0 && failures.length > 0) {
    const error = noTargetCouldStart(failures);
    progress?.fail('worker-devices', error.message.split('\n')[0]);
    throw error;
  }

  for (const { signature, target, reusedSimulatorCount } of outcomes) {
    result.launched.push(...target.launched);
    result.reusedSimulatorCount += reusedSimulatorCount;
    for (const group of target.workerGroups) {
      result.workerGroups.push(group);
      for (const serial of group) {
        result.deviceSerials.push(serial);
        result.configByDevice.set(serial, target.configByDevice.get(serial)!);
        result.deviceGroupByDevice.set(serial, target.deviceGroupByDevice.get(serial)!);
        result.bucketByDevice.set(serial, signature);
      }
    }
  }

  const { UnavailableTargets } = await import('./unavailable-targets.js');
  const unavailableTargets = new UnavailableTargets(
    async (signature) => {
      const entry = bucketEntries.find((b) => b.signature === signature);
      const outcome = entry ? await provisionBucket(entry, undefined, true) : null;
      if (!outcome) throw new Error(`internal: device target ${deviceTargetLabel(signature)} has no worker planned`);
      return outcome.target;
    },
    failures.map((f) => [f.signature, f.err] as [string, unknown]),
  );

  const reuseSuffix = result.reusedSimulatorCount > 0 ? ` (${result.reusedSimulatorCount} reused)` : '';
  const ready = `${result.deviceSerials.length} device(s)${reuseSuffix}: ${result.deviceSerials.join(', ')}`;
  if (failures.length > 0) {
    progress?.update('worker-devices', {
      state: 'warning',
      detail: `${ready}; ${failures.map((f) => `${f.label} could not start: ${messageOf(f.err).split('\n')[0]}`).join('; ')}`,
    });
    // A target whose primary setup failed was announced then.
    for (const f of failures.filter((x) => !alreadyFailed.has(x.signature))) {
      const fileCount = bucketEntries.find((b) => b.signature === f.signature)!.projects.reduce((n, p) => n + p.testFiles.length, 0);
      process.stderr.write(`${YELLOW}${targetStartNotice(targetStartWarning(f.label, fileCount, true), messageOf(f.err))}${RESET}\n`);
    }
  } else {
    progress?.complete('worker-devices', ready);
  }
  return { ...result, unavailableTargets };
}

// ─── Main ───

/** What each command does. Heavy modules load only when their command runs. */
const cliHandlers: CliHandlers = {
  test: (args) => runTestCommand(args),

  showReport: async ({ dir }) => {
    const reportPath = path.resolve(process.cwd(), dir ?? 'tapsmith-report', 'index.html');
    if (!fs.existsSync(reportPath)) {
      console.error(red(`No report found at ${reportPath}`));
      process.exit(1);
    }
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
    console.log(bold('Opening HTML report'));
    console.log(dim(reportPath));
    try {
      spawn(cmd, [reportPath], { detached: true, stdio: 'ignore' }).unref();
      console.log(green('✓ opened default browser'));
    } catch (err) {
      console.error(red(`Failed to open report: ${err instanceof Error ? err.message : String(err)}`));
      process.exit(1);
    }
  },

  showTrace: async ({ file }) => {
    const { showTrace } = await import('./trace/show-trace-server.js');
    try {
      console.log(bold('Opening trace viewer'));
      console.log(dim(path.resolve(file)));
      const server = await showTrace({ tracePath: file });
      console.log(green('✓ trace viewer ready'));
      console.log(`Trace viewer running at ${server.url}`);
      console.log(dim('Press Ctrl+C to stop.'));
      // Keep alive until Ctrl+C
      process.on('SIGINT', () => {
        server.close();
        process.exit(0);
      });
      // Prevent Node from exiting
      await new Promise(() => {});
    } catch (err) {
      console.error(red(`${err instanceof Error ? err.message : String(err)}`));
      process.exit(1);
    }
  },

  mergeReports: async ({ dir, config: configFile, reporter }) => {
    const { runMergeReports } = await import('./merge-reports.js');
    const config = await loadConfig(undefined, configFile);
    const code = await runMergeReports(dir ?? 'blob-report', config, { reporter });
    if (code !== 0) process.exit(code);
  },

  listDevices: async (opts) => (await import('./list-devices.js')).runListDevices(opts),
  iosSetupDevice: async (opts) => (await import('./setup-ios-device.js')).runSetupIosDevice(opts),
  iosBuildAgent: async (opts) => (await import('./build-ios-agent.js')).runBuildIosAgent(opts),
  iosNetworkSetupSimulator: async () => (await import('./setup-ios.js')).runSetupIos(),
  iosNetworkConfigure: async (opts) => (await import('./configure-ios-network.js')).runConfigureIosNetwork(opts),
  iosNetworkVerify: async (opts) => (await import('./verify-ios-network.js')).runVerifyIosNetwork(opts),
  createAvd: async (opts) => (await import('./create-avd.js')).runCreateAvd(opts),
  init: async (opts) => (await import('./init.js')).runInit(opts),
  verify: async (opts) => (await import('./verify.js')).runVerify(opts),
  doctor: async (opts) => (await import('./doctor.js')).runDoctor(opts),
  mcpServer: async ({ config, preferUi }) => {
    // The flag, or the variable the Tapsmith plugin sets: a Tapsmith too old
    // to know the variable then simply runs headless, where an unknown flag
    // would stop it.
    const { PREFER_UI_ENV, runMcpBridge } = await import('./mcp/bridge.js');
    if (preferUi || ['1', 'true'].includes(process.env[PREFER_UI_ENV] ?? '')) return runMcpBridge({ configFile: config });
    return (await import('./mcp/index.js')).runMcpServer({ configFile: config });
  },
  telemetry: async (opts) => (await import('./telemetry-cli.js')).runTelemetryCommand(opts),
};

async function main(): Promise<void> {
  // Stamp one telemetry session id into the environment before any child is
  // forked (the tsx re-exec, workers, watch/MCP run children all inherit it),
  // so every per-file event of this invocation shares one session (PILOT-330).
  ensureSessionEnv();
  // Likewise the device-claim session (PILOT-381): every process this
  // invocation forks claims devices as this one session, and this process's
  // exit releases them.
  ensureClaimSession(claimSessionCommand(process.argv.slice(2)));
  // And adb: Android Studio installs the SDK without putting platform-tools
  // on PATH, and Tapsmith, its daemon and every child run `adb` by name
  // (PILOT-516).
  ensureAdbOnPath();

  const code = await runCli(process.argv.slice(2), {
    handlers: cliHandlers,
    version: getVersion(),
    beforeAction: (command, opts) => {
      if (printsBanner(command, opts)) printTapsmithBanner();
    },
    refuse: (command) => yarnPnpRefusal(command),
  });
  // A handler that set process.exitCode itself returns nothing: keep its code.
  if (code !== 0) process.exitCode = code;
}

/**
 * How a session is named to other sessions it holds a device against:
 * `tapsmith test --ui`, `tapsmith mcp-server`. The subcommand and the flags
 * that say which kind of run it is — nothing else from the command line.
 */
function claimSessionCommand(argv: readonly string[]): string {
  const subcommand = argv.find((a) => !a.startsWith('-'));
  const modes = argv.filter((a) => a === '--ui' || a === '--watch' || a === '--prefer-ui' || a === '--workers' || a.startsWith('--workers='));
  return ['tapsmith', ...(subcommand ? [subcommand] : []), ...modes.map((m) => (m.startsWith('--workers') ? '--workers' : m))].join(' ');
}

/**
 * The failed-to-load result of each file of the run that the preflight child
 * could not load, one per project that runs it, as the run itself would have
 * reported them.
 */
async function preflightLoadFailures(
  projects: import('./project.js').ResolvedProject[],
  found: Map<string, import('./selection-preflight.js').FilePreflight | undefined>,
): Promise<TestResult[]> {
  const { preflightLoadError } = await import('./selection-preflight.js');
  const { projectLabel } = await import('./project.js');
  const results: TestResult[] = [];
  for (const project of projects) {
    for (const file of project.testFiles) {
      const result = found.get(file);
      if (!result || !('error' in result)) continue;
      results.push(loadFailureResult(
        { testFilePath: file, projectName: projectLabel(project) },
        preflightLoadError(result.error),
      ));
    }
  }
  return results;
}

/** Print `--list`'s listing and end the command. */
async function listAndExit(tests: ListedTest[], rootDir: string, code = 0): Promise<never> {
  // Exiting before a piped stdout has drained would cut the listing short.
  await new Promise<void>((resolve) => process.stdout.write(`${formatTestListing(tests, rootDir)}\n`, () => resolve()));
  process.exit(code);
}

/**
 * End a shard that has no file to run, with exit code 0. It still leaves its
 * (empty) blob, or merge-reports would report the shard as missing whenever
 * there are fewer files than shards.
 */
async function exitEmptyShard(config: TapsmithConfig): Promise<never> {
  const { writeEmptyShardBlob } = await import('./merge-reports.js');
  const refusal = await writeEmptyShardBlob(config);
  if (refusal) {
    console.error(red(refusal));
    process.exit(1);
  }
  beginOutputRun(config, { clear: true });
  process.exit(0);
}

/** Reporters `--list`'s plain listing stands in for, as Playwright's list mode does. */
const LISTING_REPORTERS = new Set(['list', 'line', 'dot']);

/**
 * Load the config again for a UI session, as the session was started: fresh
 * (so edits to it and its local imports are seen), with the command line's
 * flags over it and its test selection resolved. Every failure is a result
 * for the session to show, never an exit.
 */
async function reloadUiConfig(args: TestCommandArgs, configPath: string): Promise<import('./ui-mode/ui-server.js').UIConfigReloadResult> {
  let config: TapsmithConfig;
  try {
    config = await loadConfig(undefined, args.config, { fresh: true });
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      filePath: configLoadFailureOf(err)?.configPath ?? configPath,
      dependencies: configDependenciesOf(err) ?? [configPath],
    };
  }
  const dependencies = configDependenciesOf(config) ?? [configPath];
  const loadedFrom = configPathOf(config);
  if (loadedFrom === undefined) {
    return { error: `The config file ${configPath} is gone. The session keeps running on the config it loaded.`, filePath: configPath, dependencies };
  }
  try {
    applyCliConfigOverrides(config, args);
    const declared = cloneDeclaredConfig(config);
    const resolved = await resolveTestSelection(config, args);
    if (resolved.refusal !== undefined) return { error: resolved.refusal, filePath: loadedFrom, dependencies };
    // As the session's setup did, so the projects keep the targets it set up.
    const { scopeRootDevicePin } = await import('./project.js');
    scopeRootDevicePin(resolved.selection.projects, config.device);
    return { config, declared, selection: resolved.selection, dependencies };
  } catch (err) {
    // A project the config cannot resolve (a dependency cycle, a duplicate name).
    return { error: err instanceof Error ? err.message : String(err), filePath: loadedFrom, dependencies };
  }
}

/**
 * `tapsmith test`'s own steps before the device setup, as `scope=cli` lines in
 * the timing log: how long the host takes before any device work starts.
 * `at_ms` counts from this process's start, so the first line's start shows
 * Node's own start and the CLI's module loading (PILOT-1647).
 */
const cliTimeline = new PhaseTimeline('cli');

async function runTestCommand(args: TestCommandArgs): Promise<void> {
  cliTimeline.phase('config');
  // `--list` runs nothing, so it has no setup to fail.
  if (!args.list) {
    runSetup = {
      mode: args.ui ? 'ui' : args.watch ? 'watch' : (args.workers ?? 1) > 1 ? 'test-parallel' : 'test',
      started: false,
    };
  }
  // Load config
  // UI mode reloads the config when it changes: a fresh load records the
  // files to watch.
  const config = await loadConfig(undefined, args.config, { fresh: args.ui });
  if (runSetup) runSetup.config = config;
  const configPath = configPathOf(config);
  // No config file: a project not set up yet, with no app to test. Say how
  // to set it up, before finding files or a device the defaults would send
  // the run looking for (PILOT-784). A missing --config file already threw.
  if (configPath === undefined) {
    console.error(red(noConfigFoundMessage(config.rootDir, await tapsmithExecCommand(config.rootDir))));
    // A setup failure (PILOT-1633): with no config file there is no config
    // opt-out to honour, only the environment and the machine switch.
    reportSetupFailure(tagFailureKind(new Error('no config file'), 'config'));
    await telemetry.flush();
    process.exit(1);
  }
  applyCliConfigOverrides(config, args);
  // What a UI session's config reloads are compared to, before the session
  // writes its devices and daemon onto the config.
  const declaredConfig = args.ui ? cloneDeclaredConfig(config) : undefined;
  if (args.ui || args.watch) {
    const mode = args.ui ? '--ui' : '--watch';
    const refused = args.list ? '--list'
      : args.lastFailed ? '--last-failed'
        : args.maxFailures !== undefined ? '--max-failures (or -x)' : undefined;
    if (refused) {
      console.error(red(`${mode} cannot be combined with ${refused}`));
      process.exit(1);
    }
  }
  if (args.list && args.reporter?.some((name) => !LISTING_REPORTERS.has(name))) {
    console.error(red(`--list cannot be combined with --reporter ${args.reporter.join(',')}: it prints a plain listing, and runs no reporter`));
    process.exit(1);
  }

  // Validate watch mode constraints
  if (args.watch) {
    if (args.shard) {
      console.error(red('--watch cannot be combined with --shard'));
      process.exit(1);
    }
    // Watch mode supports parallel workers when multiple devices are available.
    // config.workers is left as-is; the watch coordinator handles multi-device setup.
  }

  // Validate UI mode constraints
  if (args.ui) {
    if (args.shard) {
      console.error(red('--ui cannot be combined with --shard'));
      process.exit(1);
    }
    if (args.watch) {
      // UI mode has its own watch — ignore --watch
      args.watch = false;
    }
    // A busy --ui-port is known now; the UI server would only find out after
    // the daemon, device, agent and app had all started.
    if (args.uiPort) {
      const { isUiPortBusy, uiPortInUseMessage } = await import('./ui-port-check.js');
      if (await isUiPortBusy(args.uiPort)) {
        console.error(red(`UI server: ${uiPortInUseMessage(args.uiPort)}`));
        process.exit(1);
      }
    }
    // UI mode supports parallel workers when multiple devices are available.
    // config.workers is left as-is; the UI server handles multi-device setup.
  }

  // ─── Project resolution & test file discovery ───
  cliTimeline.phase('select');
  const { projectLabel, shardProjects } = await import('./project.js');
  const hasProjects = config.projects && config.projects.length > 0;
  const selectedProjects = args.project && args.project.length > 0 ? args.project : undefined;
  // Before any daemon, device or tsx work: an argument that selects nothing
  // must not cost a device boot to find out (PILOT-553).
  const resolved = await resolveTestSelection(config, args);
  if (resolved.refusal !== undefined) {
    console.error(red(resolved.refusal));
    process.exit(1);
  }
  const { projects, projectWaves, unmatchedFileArgs, regexReadFileArgs, filesOutsideProjects } = resolved.selection;
  let { testFiles } = resolved.selection;

  // `--device` names one device, so it needs a project on its platform and a
  // device the Mac knows. Before any daemon or device work, as the refusal
  // above; not again in the tsx re-exec's child, where the parent has checked.
  if (args.device && !args.tsxReexec) {
    const { deviceFlagPlatformRefusal, unknownIosDeviceRefusal, platformOfSerial: serialPlatform } = await import('./project.js');
    let refusal = deviceFlagPlatformRefusal(projects, args.device);
    if (!refusal && process.platform === 'darwin' && serialPlatform(args.device) === 'ios') {
      const { listSimulatorsChecked } = await import('./ios-simulator.js');
      const { listPhysicalDevicesChecked } = await import('./ios-devicectl.js');
      const simulators = listSimulatorsChecked();
      // devicectl only asked when simctl answered without the UDID: it
      // decides nothing otherwise.
      refusal = simulators && !simulators.some((d) => d.udid === args.device)
        ? unknownIosDeviceRefusal(args.device, simulators, listPhysicalDevicesChecked())
        : undefined;
    }
    if (refusal) {
      console.error(red(refusal));
      process.exit(1);
    }
  }

  // Every project's files before sharding: whether a grep selects anything is
  // a question about the whole suite, so every shard with files answers it the
  // same way (a shard left with none still exits 0 below, as it always has).
  const unshardedFiles = projects.map((p) => ({ project: p, files: [...p.testFiles] }));

  let shardMessage: string | undefined;
  // Apply sharding — a deterministic split within each project, the default
  // one included, since the run iterates the projects' lists (PILOT-596).
  if (config.shard) {
    const { current, total } = config.shard;
    testFiles = shardProjects(projects, config.shard);
    if (testFiles.length === 0) {
      if (args.list) await listAndExit([], config.rootDir);
      console.log(dim(`Shard ${current}/${total}: no test files in this shard.`));
      await exitEmptyShard(config);
    }
    shardMessage = `Shard ${current}/${total}: running ${testFiles.length} file(s)`;
  }

  // TypeScript test files load through tsx: registered in this process when
  // tsx can be imported from here, else by re-running the CLI under the tsx
  // binary, as it always did. Either way, from here on this process loads
  // TypeScript (PILOT-1647).
  cliTimeline.phase('tsx');
  let underTsx = args.tsxReexec;
  if (needsTsx(testFiles) && !args.tsxReexec) {
    if (!await loadTsxInProcess()) {
      const forwardArgs = process.argv.slice(2).filter((a) => a !== '--__tsx-reexec');
      reExecWithTsx(forwardArgs);
      return;
    }
    underTsx = true;
  }
  cliTimeline.phase('preflight');

  // A coding agent's MCP server that follows this project's UI session
  // (`mcp-server --prefer-ui`) may be holding the device this session is about
  // to pick, from before there was a UI session to work in: ask it to let go
  // (PILOT-1164). After the tsx re-exec, so it is asked once.
  if (args.ui) {
    const { requestHeadlessYield } = await import('./ui-yield.js');
    await requestHeadlessYield(
      { cwd: process.cwd(), rootDir: config.rootDir, configPath },
      { log: (line) => { console.error(dim(line)); } },
    );
  }

  // An x64 Node under Rosetta (PILOT-559) runs, translated, but should not
  // pass unremarked. After the tsx re-exec, so it prints once.
  const rosettaWarning = rosettaNodeWarning();
  if (rosettaWarning) console.error(yellow(`⚠ ${rosettaWarning}`));

  // After the tsx re-exec, so each prints once.
  for (const arg of unmatchedFileArgs) {
    console.error(yellow(`Warning: "${arg}" matched no test file — running the files the other arguments selected.`));
  }
  for (const arg of regexReadFileArgs) {
    // A glob that globbed nothing can select far more as a regex (`tests/*`).
    console.error(yellow(`Note: "${arg}" matched no file as a glob, so it was read as a regular expression over the test file paths.`));
  }
  for (const file of filesOutsideProjects) {
    console.error(yellow(`Warning: ${relativeTestPath(file, config.rootDir)} is not matched by any${selectedProjects ? ' selected' : ''} project's testMatch, so it does not run.`));
  }

  // A selection filter (grep / grep-invert, at root or any project) is active.
  const selectionFilterActive =
    config.grep !== undefined || config.grepInvert !== undefined ||
    (hasProjects && projects.some((p) => p.grep !== undefined || p.grepInvert !== undefined));

  // Every file the run imports is loaded first, in a child process, so a
  // grep that selects no test (PILOT-553) and a file that fails to load
  // (PILOT-784) fail before the daemon and the device: a syntax error must
  // not cost an emulator boot to find out, as in Playwright, which loads
  // every file before launching a browser. A child, so no test file's
  // top-level code runs in this process before the run imports it. Not in UI
  // mode, which shows the tree (load failures included) to pick from, nor in
  // watch mode, which waits for the edit that fixes the file, or adds the
  // test a pattern is waiting for.
  let preflight: Map<string, import('./selection-preflight.js').FilePreflight | undefined> | undefined;
  if (!args.ui && !args.watch) {
    const { preflightTestFiles } = await import('./selection-preflight.js');
    // A grep and a `.only` are answered from the whole suite, so every shard
    // answers them the same way; load failures are reported for this
    // shard's files.
    preflight = await preflightTestFiles([...new Set([
      ...unshardedFiles.flatMap(({ files }) => files),
      ...testFiles,
    ])]);
  }
  cliTimeline.phase('prepare');

  // A `.only` anywhere in the suite focuses the whole run on the focused
  // tests, as in Playwright: a file without one runs nothing (PILOT-572).
  // Unknown when the preflight could not load the files: each file then
  // still applies its own `.only`.
  const { runIsFocused, focusProjects } = await import('./project.js');
  const focusedFile = (file: string): boolean => {
    const result = preflight?.get(file);
    return !!result && 'names' in result && result.focusedNames !== undefined;
  };
  // Not for a listing, which lists every test, as Playwright's does.
  const focusedRun = !args.list && runIsFocused(unshardedFiles, focusedFile);
  // Setup projects: a `.only` there neither focuses the run nor drops their files.
  const setupProjects = new Set(projects.flatMap((p) => p.dependencies));
  // The files a focused run runs, from the whole suite.
  const focusFiles = focusedRun
    ? [...new Set(unshardedFiles
      .filter(({ project }) => !setupProjects.has(project.name))
      .flatMap(({ files }) => files.filter(focusedFile)))]
    : [];
  const focusFileList = focusFiles.map((f) => relativeTestPath(f, config.rootDir)).join(', ');

  // A grep that selects no test fails here, before the reporters too.
  if (selectionFilterActive && preflight) {
    const found = preflight;
    const { findSelectionMiss, grepFiltersFor, noTestsMatchFilterMessage } = await import('./test-filter.js');
    const miss = findSelectionMiss(
      unshardedFiles.flatMap(({ project, files }) => {
        const filters = grepFiltersFor(config, project);
        // A focused run runs no file of a top-level project that has no `.only`.
        const kept = focusedRun && !setupProjects.has(project.name) ? files.filter(focusedFile) : files;
        return kept.map((file) => ({ file, filters }));
      }),
      (file) => {
        const result = found.get(file);
        if (!result || !('names' in result)) return undefined;
        // A file with a `.only` runs only its focused tests, in any run.
        return args.list ? result.names : result.focusedNames ?? result.names;
      },
    );
    if (miss) {
      console.error(red(noTestsMatchFilterMessage(
        miss,
        config.grep,
        config.grepInvert,
        hasProjects && projects.some((p) => p.grep !== undefined || p.grepInvert !== undefined),
      ) + (focusedRun
        ? `\nOnly the tests marked .only were checked: ${focusFiles.length === 1 ? `the .only in ${focusFileList} focuses` : `the .only marks in ${focusFileList} focus`} the run.`
        : '')));
      process.exit(1);
    }
  }

  // Found before the run is focused, so a broken file is reported even when
  // it holds no `.only`: as in Playwright, a file that fails to load fails
  // the run.
  const loadFailures = preflight ? await preflightLoadFailures(projects, preflight) : [];

  if (focusedRun && loadFailures.length === 0) {
    // Marks that select nothing (an empty describe.only) would otherwise
    // leave every other file out and pass with no test run: fail, as
    // Playwright does. Decided from the whole suite, so every shard agrees.
    const selectsNothing = focusFiles.every((file) => {
      const result = preflight?.get(file);
      return !!result && 'names' in result && result.focusedNames?.length === 0;
    });
    if (selectsNothing) {
      const marks = focusFiles.length === 1 ? 'the .only in' : 'the .only marks in';
      console.error(red(`No tests found: ${marks} ${focusFileList} ${focusFiles.length === 1 ? 'selects' : 'select'} no test, and a run with a .only runs nothing else.`));
      process.exit(1);
    }
    // Said out loud: with no forbidOnly yet, a .only left in by mistake would
    // otherwise pass a CI run that ran one file.
    const suiteFiles = new Set(unshardedFiles
      .filter(({ project }) => !setupProjects.has(project.name))
      .flatMap(({ files }) => files));
    const leftOut = suiteFiles.size - focusFiles.length;
    if (leftOut > 0) {
      const notice = `Running only the tests marked .only, in ${focusFiles.length} of ${suiteFiles.size} test files: `
        + `the other ${leftOut === 1 ? 'file does' : `${leftOut} files do`} not run.`;
      console.error(yellow(`⚠ ${notice}`));
      if (process.env.GITHUB_ACTIONS) console.log(`::warning title=.only::${notice}`);
    }
    testFiles = focusProjects(projects, focusedFile);
    if (config.shard) {
      const { current, total } = config.shard;
      if (testFiles.length === 0) {
        console.log(dim(`Shard ${current}/${total}: no test file in this shard holds a focused (.only) test.`));
        await exitEmptyShard(config);
      }
      shardMessage = `Shard ${current}/${total}: running ${testFiles.length} file(s)`;
    }
  }

  // The tests of a file a run under `project` selects; undefined when the
  // preflight could not read them.
  const selectableNames = async (file: string, project: import('./project.js').ResolvedProject): Promise<string[] | undefined> => {
    const result = preflight?.get(file);
    if (!result || !('names' in result)) return undefined;
    const { grepFiltersFor, passesSelectionFilters } = await import('./test-filter.js');
    const filters = { ...grepFiltersFor(config, project), fullNames: project.fullNamesByFile?.get(file) };
    const names = args.list ? result.names : result.focusedNames ?? result.names;
    return names.filter((name) => passesSelectionFilters(name, filters));
  };

  // After the shard split, as in Playwright: each shard re-runs the failures
  // that fall to it.
  let lastFailedApplied = false;
  if (args.lastFailed && loadFailures.length === 0) {
    const failed = readLastRun(config);
    if (!failed) {
      console.error(yellow('Note: there is no record of a last run in outputDir, so --last-failed runs every test.'));
    } else {
      lastFailedApplied = true;
      const names = new Map<import('./project.js').ResolvedProject, Map<string, string[] | undefined>>();
      for (const project of projects) {
        const byFile = new Map<string, string[] | undefined>();
        for (const file of project.testFiles) byFile.set(file, await selectableNames(file, project));
        names.set(project, byFile);
      }
      testFiles = selectLastFailed(projects, failed, config, (file, project) => names.get(project)?.get(file));
      if (testFiles.length === 0) {
        const why = failed.length === 0
          ? 'no test failed in the last run'
          : 'none of the tests that failed in the last run is in this selection';
        if (config.shard) {
          if (args.list) await listAndExit([], config.rootDir);
          console.log(dim(`Shard ${config.shard.current}/${config.shard.total}: ${why}.`));
          await exitEmptyShard(config);
        }
        console.error(red(`No tests found: ${why}.`));
        process.exit(1);
      }
      if (shardMessage && config.shard) {
        shardMessage = `Shard ${config.shard.current}/${config.shard.total}: running ${testFiles.length} file(s)`;
      }
    }
  }

  if (args.list) {
    const listed: ListedTest[] = [];
    let unread = false;
    for (const project of projectWaves.flat()) {
      for (const file of project.testFiles) {
        const result = preflight?.get(file);
        if (!result) unread = true;
        if (!result || !('names' in result)) continue;
        const selected = new Set(await selectableNames(file, project));
        result.names.forEach((fullName, i) => {
          if (selected.has(fullName)) listed.push({ project: projectLabel(project), file, fullName, location: result.locations[i] });
        });
      }
    }
    for (const { filePath, error } of new Map(loadFailures.map((r) => [r.filePath, r])).values()) {
      console.error(red(`${relativeTestPath(filePath!, config.rootDir)} failed to load: ${error?.message ?? ''}`));
    }
    if (unread) console.error(red('Some test files could not be read in time to list their tests.'));
    if (listed.length === 0 && loadFailures.length === 0 && !unread && !config.shard) {
      console.error(red('No tests found.'));
      process.exit(1);
    }
    await listAndExit(listed, config.rootDir, loadFailures.length > 0 || unread ? 1 : 0);
  }

  // Retry-only video/trace modes start no recorder on attempt 0, so with
  // `retries: 0` they can never produce an artifact. Warn at run start —
  // one line per misconfigured project and artifact — rather than letting
  // the run silently record nothing (PILOT-240; same caveat Playwright
  // documents for its `on-first-retry` video mode). Placed after the tsx
  // re-exec so each warning prints exactly once.
  // UI mode never retries, and records a retry-only trace mode as `on`
  // (PILOT-1175): `retryOnlyModeWarning` knows both.
  for (const project of projects) {
    const cfg = project.effectiveConfig;
    const scope = projects.length > 1 ? ` in project "${project.name}"` : '';
    for (const [artifact, mode] of [
      ['video', resolveVideoConfig(cfg.video).mode],
      ['trace', resolveTraceConfig(cfg.trace).mode],
    ] as const) {
      const warning = retryOnlyModeWarning(artifact, mode, cfg.retries, !!args.ui, scope);
      if (warning) console.error(yellow(warning));
    }
  }

  // Initialize reporters
  const reporters = await createReporters(config.reporter, { rootDir: config.rootDir });
  // Auto-add GitHub Actions reporter when running in GitHub Actions
  if (process.env.GITHUB_ACTIONS) {
    const hasGithub = reporters.some((r) => r.constructor.name === 'GitHubActionsReporter');
    if (!hasGithub) {
      const { GitHubActionsReporter } = await import('./reporters/github.js');
      reporters.push(new GitHubActionsReporter());
    }
  }
  // Auto-add blob reporter when sharding (for merge-reports)
  if (config.shard) {
    const hasBlob = reporters.some((r) => r.constructor.name === 'BlobReporter');
    if (!hasBlob) {
      const { BlobReporter } = await import('./reporters/blob.js');
      reporters.push(new BlobReporter());
    }
  }
  const failureTracker = config.maxFailures && !args.ui && !args.watch ? new FailureTracker(config.maxFailures) : undefined;
  const reporter = new ReporterDispatcher(failureTracker ? [...reporters, failureTracker] : reporters);

  // A file that failed to load: report it, as the run would have, to every
  // reporter, and run nothing (PILOT-784).
  if (loadFailures.length > 0) {
    beginOutputRun(config, { clear: true });
    const fileCount = new Set(loadFailures.map((r) => r.filePath)).size;
    reporter.onRunStart(config, fileCount);
    for (const result of loadFailures) {
      reporter.onTestFileStart(result.filePath!);
      reporter.onTestEnd(result);
      reporter.onTestFileEnd(result.filePath!, [result]);
    }
    await reporter.onRunEnd({
      status: 'failed',
      duration: 0,
      tests: loadFailures,
      suites: loadFailures.map((result) => ({ name: '', tests: [result], suites: [], durationMs: 0 })),
    });
    console.error(red(`No tests ran: ${fileCount} test file${fileCount === 1 ? '' : 's'} failed to load.`));
    // Nothing ran: a setup failure, categorised by the first file's error.
    // The platform of the project the file belongs to: a config may set it only in its projects.
    const failedFile = loadFailures[0]!;
    const owner = projects.find((p) => failedFile.filePath && p.testFiles.includes(failedFile.filePath));
    reportSetupFailure(failedFile.error, telemetryPlatformOf(owner?.effectiveConfig ?? config));
    await telemetry.flush();
    process.exit(1);
  }

  // Compute the effective parallelism BEFORE handing config to the reporter,
  // so reporters can correctly suppress file headings / show project tags
  // when buckets or per-project `workers:` push the actual concurrency above
  // the global `config.workers` value.
  const { allocateBucketWorkers, bucketizeProjects, pinnedBucketSignatures, sharedDeviceGroup, targetSessionConfig, workerPlanNote, scopeRootDevicePin, devicePinWorkersConflict, devicesPinnedByManyBuckets } = await import('./project.js');
  // A root `device` (from `--device` or the config) reached every project,
  // the other platform's too, whose bucket then counted as pinned to a serial
  // it cannot drive. Keep it on the projects of the device's own platform.
  scopeRootDevicePin(projects, config.device);
  const budgetCap = isExplicitWorkers(config) ? config.workers : undefined;
  const runBuckets = bucketizeProjects(projects);
  // Before any device setup: the sequential setup writes the device it
  // auto-picks onto the effective config, which would read as a pin later.
  const pinnedSignatures = pinnedBucketSignatures(runBuckets);
  // The root's own `device` (the user's pin, or none) as it is before any
  // setup writes an auto-picked serial onto it — see the project switch.
  const rootDeviceBeforeSetup = config.device;
  const allocation = allocateBucketWorkers(config.workers, runBuckets, budgetCap, pinnedSignatures);
  // The group a device target's sessions form: the largest `use.devices`
  // among the projects sharing that signature. A single-device project on a
  // target that also hosts a group project runs on the group's primary.
  const bucketGroup = (signature: string): DeviceGroupEntry[] =>
    sharedDeviceGroup(projects.filter((p) => p.deviceSignature === signature)).group;
  // The one-worker cap is per device, not per bucket: projects for two apps
  // inheriting one `--device` are two buckets, and each got a worker on it.
  // The sequential path runs them one after another on the device; UI and
  // watch keep a worker per target alive, so they cannot share one.
  const sharedPins = devicesPinnedByManyBuckets(runBuckets, pinnedSignatures);
  const describeSharedPins = sharedPins.map((p) => `${p.serial} (${p.projects.join(', ')})`).join('; ');
  if (sharedPins.length > 0 && (args.ui || args.watch)) {
    console.error(red(
      `${args.ui ? 'UI mode' : 'Watch mode'} runs each device target on a worker of its own, but these devices are pinned by `
      + `more than one: ${describeSharedPins}. Pass --project to run one of them, or pin each project to its own device.`,
    ));
    process.exit(1);
  }
  const totalWorkers = sharedPins.length > 0 ? 1 : [...allocation.values()].reduce((s, n) => s + n, 0);
  const maxFilesInAnyWave = Math.max(...projectWaves.map((wave) =>
    wave.reduce((sum, p) => sum + p.testFiles.length, 0),
  ));
  // A pinned device hosts one worker, so `--device` with a `--workers N` the
  // pin leaves unusable asks for two different runs. Both are explicit on this
  // command line: refuse rather than pick one — silently dropping either used
  // to run on devices the user never named (PILOT-261, PILOT-313). A `workers`
  // from the config file is a default, and the pin caps it with a note.
  const pinConflict = devicePinWorkersConflict(args.device, args.workers, totalWorkers, maxFilesInAnyWave);
  if (pinConflict) {
    console.error(red(pinConflict));
    process.exit(1);
  }
  const effectiveWorkers = Math.min(totalWorkers, maxFilesInAnyWave);

  // Warn only when the irreducible minimum (one worker per active bucket)
  // exceeds the user's explicit --workers value. Per-project `workers:`
  // inflation is now capped by the budget, so this only fires when there
  // are genuinely more device buckets than workers.
  // A pin capping the count is explained too, or a `workers: 4` config run
  // with `--device` looks like parallelism silently stopped working.
  // The shared-pin note only when it changed something: a one-worker run
  // already runs its projects one after another.
  const workerPlanWarning = sharedPins.length > 0
    ? (config.workers > 1
      ? `running one worker: ${describeSharedPins} — a device pinned by several projects runs them one after another`
      : undefined)
    : workerPlanNote({
    requested: config.workers,
    explicit: isExplicitWorkers(config),
    fromCli: args.workers !== undefined,
    running: totalWorkers,
    activeBuckets: [...allocation.values()].filter((n) => n > 0).length,
    pins: [...new Set(runBuckets
      .filter((b) => (allocation.get(b.signature) ?? 0) > 0)
      .flatMap((b) => pinnedSignatures.get(b.signature)?.pins ?? []))],
  });

  // Reflect the effective parallelism on the config so reporters see the
  // real worker count. Downstream dispatcher paths pass `workers` explicitly,
  // so this mutation is safe.
  config.workers = totalWorkers;

  // Pick the first project's effective config as the initial setup target.
  // For single-bucket runs this is identical to the root config.
  const initialProject = projects.find((p) => p.testFiles.length > 0) ?? projects[0];
  const initialEffectiveConfig = initialProject.effectiveConfig;
  if (runSetup) {
    // The workers the run will actually use decide parallel or not.
    if (!args.ui && !args.watch) runSetup.mode = effectiveWorkers > 1 ? 'test-parallel' : 'test';
    runSetup.platform = telemetryPlatformOf(initialEffectiveConfig);
  }
  const shouldShowLaunchProgress = args.ui || !args.watch;
  // Empty blob output directories here: after every argument refusal (a
  // refused run must not cost the previous blob) and before any device
  // launch (a run that dies launching must not leave the previous blob
  // posing as its own). UI mode reports through its own server, never these
  // reporters, so it must not empty a directory it will not rewrite.
  if (!args.ui) {
    const { prepareBlobOutputDirs } = await import('./merge-reports.js');
    const refusal = prepareBlobOutputDirs(reporters, config);
    if (refusal) {
      console.error(red(refusal));
      process.exit(1);
    }
  }
  // The previous runs' output goes at the same point, for the same reasons; a
  // UI or watch session keeps everything it writes until it ends.
  beginOutputRun(config, { clear: true });
  // Whether any file this session can run uses route(), waitForRequest(),
  // waitForResponse() or on('request' | 'response'): if so every device
  // session starts the network proxy before the app launches (PILOT-1013).
  // UI and watch scan every discovered file, since any of them may run in
  // the session, and scan again for each run.
  const { testFilesUseNetworkApis } = await import('./network-api-scan.js');
  const networkApisInRun = await testFilesUseNetworkApis(testFiles);
  printTapsmithBanner();
  // After the tsx re-exec, so it prints exactly once, and before any worker
  // is forked, so no child ever races it (PILOT-330).
  telemetry.printNoticeIfFirstRun(config);
  // Persist the anonymous id here too, before forking workers, so a fresh
  // machine's first parallel run shares one id instead of each worker minting
  // its own (PILOT-330 review).
  telemetry.ensureIdentity(config);
  if (shardMessage) console.log(dim(shardMessage));
  // App source edited since the build the run installs (PILOT-1398): said
  // once, here, rather than on a result in every worker. UI and watch say it
  // per run instead.
  if (!args.ui && !args.watch) {
    const { checkStaleBuilds, staleBuildMessage } = await import('./stale-build.js');
    const used = projects.filter((p) => p.testFiles.length > 0);
    for (const stale of await checkStaleBuilds(used.map((p) => p.effectiveConfig))) {
      console.log(yellow(`⚠ ${staleBuildMessage(stale)}`));
    }
  }
  const launchProgress = shouldShowLaunchProgress
    ? new UiLaunchProgress(createUiLaunchSteps({
      config: initialEffectiveConfig,
      deviceGroupSize: bucketGroup(initialProject.deviceSignature).length,
      testFileCount: testFiles.length,
      workerCount: args.ui ? totalWorkers : effectiveWorkers,
      mode: args.ui ? 'ui' : 'test',
      projects: hasProjects ? projects : undefined,
      workerPlanWarning,
      networkApisInRun,
    }), {
      title: args.ui ? 'UI mode' : '',
    })
    : undefined;
  activeLaunchProgress = launchProgress;
  if (!launchProgress && workerPlanWarning) {
    process.stderr.write(`Note: ${workerPlanWarning}.\n`);
  }

  if (args.watch) {
    console.log(`\nStarting watch mode for ${testFiles.length} test file(s)...\n`);
  }

  // When a selection filter selects zero runnable tests — none reported, or
  // only skipped ones — that's a usage error (typically a typo'd
  // pattern), not a green run. The exit paths below fail loud rather than
  // reporting success.
  const zeroMatchFilterMessage = lastFailedApplied
    ? 'No tests ran: every test that failed in the last run was filtered out, or has another title now.'
    : 'No tests ran: every selected test was filtered out. Check your --grep / --grep-invert pattern (it matches against the full "describe > test" name).';

  // From here the run sets its devices up: an error nothing recognises is a
  // device failure (the daemon, agent, install and launch steps mark theirs).
  if (runSetup) runSetup.fallback = 'device';

  // ─── Parallel mode ───
  // UI and watch modes handle their own execution — skip the dispatcher path.
  // Fall back to sequential when parallelism wouldn't help — either there's
  // only one test file, or all files are in sequential waves (e.g. setup → dependent).
  if (!args.ui && !args.watch) {

    if (effectiveWorkers > 1) {
      // The dispatcher manages its own daemons — one per worker — each with
      // exclusive ADB access to its assigned device. No discovery daemon needed.
      const { runParallel } = await import('./dispatcher.js');
      cliTimeline.end();
      let fullResult: Awaited<ReturnType<typeof runParallel>>;
      try {
        fullResult = await runParallel({
          // One device target: its workers run under the target's config, not
          // the root, which may lack the device keys its projects' `use` holds
          // (PILOT-654). A multi-target run gives each bucket its own.
          config: runBuckets.length === 1 ? targetSessionConfig(initialEffectiveConfig, config) : config,
          reporter,
          testFiles,
          workers: totalWorkers,
          forceInstall: args.forceInstall,
          networkApisInRun,
          failureTracker,
          fullNamesByFile: projects[0].fullNamesByFile,
          workerCap: budgetCap,
          projects: hasProjects ? projects : undefined,
          projectWaves: hasProjects ? projectWaves : undefined,
          launchProgress,
        });
      } catch (err) {
        // A run that fails to start after booting emulators still leaves them
        // running: name them before the error ends the process.
        preserveEmulatorsForReuse(emulatorsLaunchedThisProcess());
        throw err;
      }

      await reporter.onRunEnd(fullResult);
      preserveEmulatorsForReuse(emulatorsLaunchedThisProcess());
      if (failureTracker?.reached) console.error(red(stoppedEarlyMessage(failureTracker.maxFailures)));
      const zeroMatch = filterRanNothing(!!selectionFilterActive, fullResult.tests)
        || (lastFailedApplied && fullResult.tests.length === 0);
      if (zeroMatch) console.error(red(zeroMatchFilterMessage));
      else writeLastRun(config, fullResult);
      process.exit((fullResult.status === 'failed' || zeroMatch) ? 1 : 0);
    }
  }

  // ─── Sequential mode (workers: 1, default) ───
  let launchedEmulators: LaunchedEmulator[] = [];
  let client: TapsmithGrpcClient | undefined;
  let device: Device | undefined;
  let disposeActionProgressPrinter: (() => void) | undefined;
  let currentSequentialState: SequentialDeviceState | undefined;
  let sequentialExitCode = 1;
  let sequentialErrorEscaping = false;
  const sequentialStart = Date.now();
  cliTimeline.end();

  // Route a crash through teardown so we don't orphan the daemon + its
  // xcodebuild runner (PILOT-230). Mutually exclusive with the parallel
  // dispatcher path, so it won't double-install with runParallel's handlers.
  installSequentialFatalHandlers(
    config,
    () => currentSequentialState?.deviceSerial,
    () => currentSequentialState?.sessions.slice(1) ?? [],
  );

  // Detect heterogeneous device-targeting projects. When projects share a
  // single signature, sequential mode runs unchanged. When they differ,
  // we tear down + re-provision between projects.
  const uniqueSignatures = new Set(projects.map((p) => p.deviceSignature));
  const isMultiBucketSequential = uniqueSignatures.size > 1;
  // Hint about --workers only when:
  //   - plain `tapsmith test` (UI/watch already provision per bucket)
  //   - the user did not pass --workers explicitly
  //   - config.workers is 1 (so we'd otherwise tear down + re-provision between buckets)
  //   - NO project has an explicit `workers:` value (otherwise parallelism is already happening)
  const anyExplicitWorkers = projects.some((p) => typeof p.workers === 'number' && p.workers > 0);
  if (
    isMultiBucketSequential
    && config.workers === 1
    && args.workers === undefined
    && !args.ui
    && !args.watch
    && !anyExplicitWorkers
    // A device pinned by several targets runs them one after another whatever
    // --workers says, so the tip would be advice that cannot help.
    && sharedPins.length === 0
  ) {
    process.stderr.write(
      dim(`Multiple device targets detected (${uniqueSignatures.size}). Tip: pass --workers ${uniqueSignatures.size} to run them in parallel.\n`),
    );
  }

  // A multi-target run goes on without a target that cannot start: its
  // files are reported failed and the other targets run (PILOT-400). UI and
  // watch set their primary device up on the next target instead (PILOT-415).
  // Targets with files to run: a target whose projects were all filtered
  // down to no files is not a target this run needs (a single effective
  // target keeps the single-target behaviour).
  const targetsWithFiles = new Set(projects.filter((p) => p.testFiles.length > 0).map((p) => p.deviceSignature));
  const toleratesTargetFailure = targetsWithFiles.size > 1;
  /** Device targets (by signature) that could not start, with the error. */
  const failedTargets = new Map<string, unknown>();
  const { deviceTargetLabel, isProgrammingError, noTargetCouldStart, targetStartWarning } = await import('./dispatcher.js');
  const warnTargetFailed = (signature: string) => {
    const fileCount = projects
      .filter((p) => p.deviceSignature === signature)
      .reduce((n, p) => n + p.testFiles.length, 0);
    process.stderr.write(yellow(`${targetStartWarning(deviceTargetLabel(signature), fileCount, !!(args.ui || args.watch))}\n`));
  };
  /** `announce: false` when the caller only knows later whether the others run. */
  const noteFailedTarget = (signature: string, err: unknown, announce = true) => {
    failedTargets.set(signature, err);
    // A TypeError and the like is a Tapsmith bug, not a missing device:
    // keep its stack, as the parallel path does.
    if (isProgrammingError(err) && err.stack) process.stderr.write(dim(`${err.stack}\n`));
    // The failed setup may have spawned this target's daemon. Nothing will
    // use it, and the next target's setup would overwrite the handle the
    // final teardown kills, orphaning it.
    stopSpawnedDaemon();
    if (announce) warnTargetFailed(signature);
  };

  // Plain `tapsmith test` reports a failed first target and switches to the
  // next between projects. UI and watch need a primary device to start on,
  // so they try each target in turn (PILOT-415).
  const { firstProjectPerTarget, UnavailableTargets } = await import('./unavailable-targets.js');
  const primaryCandidates = args.ui || args.watch
    ? [initialProject, ...firstProjectPerTarget(projects).filter((p) => p.deviceSignature !== initialProject.deviceSignature)]
    : [initialProject];

  try {
    for (const candidate of primaryCandidates) {
      // The setup writes the device it picks onto the config before steps
      // that can still fail; a failed target must not stay pinned to it.
      const { device: deviceBefore, daemonAddress: daemonAddressBefore } = candidate.effectiveConfig;
      try {
        currentSequentialState = await setupSequentialDevice(
          candidate.effectiveConfig,
          args.forceInstall,
          candidate.deviceSignature,
          networkApisInRun,
          launchProgress,
          bucketGroup(candidate.deviceSignature),
        );
        break;
      } catch (err) {
        // The setup marks the step that actually failed (primary, install,
        // agent, launch, device group); this only catches a failure that
        // happened before any step was reached. Re-labelling the primary here
        // used to print "✗ Primary device" for a group member that failed.
        // Any gRPC status in words (PILOT-1591); the run may end here, short of main()'s printer.
        const { startFailureMessage } = await import('./start-failure.js');
        const message = startFailureMessage(err);
        if (!launchProgress?.hasFailure()) launchProgress?.fail('primary-device', message.split('\n')[0]);
        // Only what the ✗ row above does not already say (PILOT-569) — when
        // the run ends here. Another target's setup would redraw the rows,
        // taking this target's reason with them.
        const rowsAreFinal = !toleratesTargetFailure && launchRowsShareStderr();
        const unshown = launchProgress && rowsAreFinal ? unshownPart(message, launchProgress.shownFailures()) : message;
        if (unshown) console.error(red(unshown));
        if (!toleratesTargetFailure) {
          reportSetupFailure(err, telemetryPlatformOf(candidate.effectiveConfig));
          sequentialExitCode = 1;
          return;
        }
        // A Tapsmith bug is not a device that cannot start: surface it now,
        // not after setting up the next target.
        if ((args.ui || args.watch) && isProgrammingError(err)) throw err;
        const failedDaemon = spawnedDaemonProcess;
        // Whether the others still run is known only once one starts.
        noteFailedTarget(candidate.deviceSignature, err, !(args.ui || args.watch));
        // Let the failed target's daemon go before the next setup probes its
        // port: one still answering reads as another live session there, and
        // that skips the stale adb-forward sweep.
        if (failedDaemon && failedDaemon.exitCode === null && failedDaemon.signalCode === null) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 3_000);
            failedDaemon.once('exit', () => { clearTimeout(timer); resolve(); });
          });
        }
        // The failed setup may have pinned the config to the device it picked
        // — the root config, for a `use`-less project — so neither the next
        // target nor a later retry of this one inherits it.
        candidate.effectiveConfig.device = deviceBefore;
        // And its daemon address, which may name the daemon just stopped.
        candidate.effectiveConfig.daemonAddress = daemonAddressBefore;
      }
    }
    if (args.ui || args.watch) {
      if (!currentSequentialState) {
        throw noTargetCouldStart([...failedTargets].map(([signature, err]) => ({ label: deviceTargetLabel(signature), err })));
      }
      for (const signature of failedTargets.keys()) warnTargetFailed(signature);
    }

    if (currentSequentialState) {
      client = currentSequentialState.client;
      device = currentSequentialState.device;
      launchedEmulators = currentSequentialState.launchedEmulators;
      // Mirror the chosen device serial onto the root config so any code path
      // still reading from `config.device` (UI/watch handoff) sees it.
      config.device = currentSequentialState.deviceSerial;
    }

    // ─── UI mode ───
    // If --ui is set, start the interactive UI server. It keeps the
    // daemon, emulator, and agent alive and serves a Preact SPA.
    // When workers > 1, the UI server manages its own daemons and workers.
    if (args.ui) {
      // UI and watch throw above when no target can start, so they always have one.
      if (!currentSequentialState || !client || !device) throw new Error('internal: UI mode without a started device');
      const { startUIServer } = await import('./ui-mode/ui-server.js');

      const uiScreenshotDir =
        config.screenshot !== 'never'
          ? path.resolve(config.rootDir, config.outputDir, 'screenshots')
          : undefined;

      let uiWorkerGroups: string[][] | undefined;
      let uiConfigByDevice: Map<string, import('./worker-protocol.js').SerializedConfig> | undefined;
      let uiDeviceGroupByDevice: Map<string, DeviceGroupEntry[]> | undefined;
      let uiBucketByDevice: Map<string, string> | undefined;
      let uiBucketByProject: Map<string, string> | undefined;
      let uiWorkersOverride: number | undefined;
      let uiUnavailableTargets = new UnavailableTargets(undefined);

      if (isMultiBucketSequential) {
        // Multi-device-target projects: provision per-bucket devices.
        const perBucket = await provisionPerProjectDevices(config, projects, budgetCap, pinnedSignatures, failedTargets, rootDeviceBeforeSetup, launchProgress);
        uiUnavailableTargets = perBucket.unavailableTargets;
        uiWorkerGroups = perBucket.workerGroups;
        uiConfigByDevice = perBucket.configByDevice;
        uiDeviceGroupByDevice = perBucket.deviceGroupByDevice;
        uiBucketByDevice = perBucket.bucketByDevice;
        uiBucketByProject = perBucket.bucketByProject;
        uiWorkersOverride = perBucket.workerGroups.length;
        launchedEmulators = [...launchedEmulators, ...perBucket.launched];
      } else {
        const uiProvision = await provisionWorkerGroups(currentSequentialState, 'UI mode', {
          quiet: !underTsx,
          progress: launchProgress,
        });
        uiWorkerGroups = uiProvision.workerGroups;
        launchedEmulators = [...launchedEmulators, ...uiProvision.launched];
        if (uiWorkerGroups) uiWorkersOverride = uiWorkerGroups.length;
      }
      // Every UI session runs through persistent workers. With one device the
      // single worker adopts the primary daemon/agent set up above (and the
      // group members opened beside it), so the server always gets a group
      // list to build workers from.
      if (!uiWorkerGroups || uiWorkerGroups.length === 0) {
        if (!config.device) {
          throw new Error(
            'UI mode: no device selected after setup — the primary device setup should have set config.device. ' +
              'Re-run with a --device/serial, or report this as a bug.',
          );
        }
        uiWorkerGroups = [currentSequentialState.sessions.map((s) => s.serial)];
        uiWorkersOverride = 1;
      }

      const uiServer = await startUIServer({
        config,
        // The primary target's config, which carries the device keys a config
        // may keep only in its projects' `use` (PILOT-654).
        targetConfig: targetSessionConfig(currentSequentialState.effectiveConfig, config),
        configPath,
        device,
        client,
        deviceSerial: config.device!,
        // The primary setup may have moved the daemon to a free port; that
        // landed on the project's effective config (a copy when any project
        // declares `use`), not on `config`.
        daemonAddress: currentSequentialState?.effectiveConfig.daemonAddress ?? config.daemonAddress,
        testFiles,
        screenshotDir: uiScreenshotDir,
        launchedEmulators,
        forceInstall: args.forceInstall,
        networkApisInRun,
        projects: hasProjects ? projects : undefined,
        projectWaves: hasProjects ? projectWaves : undefined,
        workers: uiWorkersOverride,
        workerGroups: uiWorkerGroups,
        // `use.devices` lives on the project; `config` is the root and never
        // declares it.
        deviceGroup: currentSequentialState.deviceGroup,
        primaryGroupMembers: currentSequentialState.sessions.slice(1).map((s) => ({
          name: s.name, serial: s.serial, daemonAddress: s.daemonAddress,
        })),
        configByDevice: uiConfigByDevice,
        deviceGroupByDevice: uiDeviceGroupByDevice,
        bucketByDevice: uiBucketByDevice,
        bucketByProject: uiBucketByProject,
        unavailableTargets: uiUnavailableTargets,
        configReload: declaredConfig && {
          declared: declaredConfig,
          dependencies: configDependenciesOf(config) ?? [configPath],
          load: () => reloadUiConfig(args, configPath),
        },
      }, {
        port: args.uiPort,
        devUrl: args.uiDevUrl ?? process.env.TAPSMITH_UI_DEV_URL,
        launchProgress,
      });

      // The session is up: what goes wrong from here is not a setup failure.
      if (runSetup) runSetup.started = true;
      // Keep alive until user exits
      const cleanupAndExit = () => {
        uiServer.close();
        // The group members the sequential setup opened beside the primary run
        // on daemons this process spawned; the server only releases its own.
        for (const member of currentSequentialState?.sessions.slice(1) ?? []) closeDeviceSession(member);
        if (spawnedDaemonProcess) {
          try { spawnedDaemonProcess.kill(); } catch { /* already gone */ }
        }
        process.exit(0);
      };
      process.on('SIGINT', cleanupAndExit);
      process.on('SIGTERM', cleanupAndExit);
      await new Promise<void>(() => { /* never resolves */ });
    }

    // ─── Watch mode ───
    // If --watch is set, hand off to the watch coordinator. It keeps the
    // daemon, emulator, and agent alive and re-runs tests on file changes.
    // The watch coordinator handles its own cleanup and never returns.
    if (args.watch) {
      if (!currentSequentialState || !client || !device) throw new Error('internal: watch mode without a started device');
      const { runWatchMode } = await import('./watch.js');
      // The session is up: what goes wrong from here is not a setup failure.
      if (runSetup) runSetup.started = true;

      const watchScreenshotDir =
        config.screenshot !== 'never'
          ? path.resolve(config.rootDir, config.outputDir, 'screenshots')
          : undefined;

      let watchWorkerGroups: string[][] | undefined;
      let watchConfigByDevice: Map<string, import('./worker-protocol.js').SerializedConfig> | undefined;
      let watchDeviceGroupByDevice: Map<string, DeviceGroupEntry[]> | undefined;
      let watchBucketByDevice: Map<string, string> | undefined;
      let watchBucketByProject: Map<string, string> | undefined;
      let watchWorkersOverride: number | undefined;
      let watchUnavailableTargets = new UnavailableTargets(undefined);

      if (isMultiBucketSequential) {
        const perBucket = await provisionPerProjectDevices(config, projects, budgetCap, pinnedSignatures, failedTargets, rootDeviceBeforeSetup);
        watchUnavailableTargets = perBucket.unavailableTargets;
        watchWorkerGroups = perBucket.workerGroups;
        watchConfigByDevice = perBucket.configByDevice;
        watchDeviceGroupByDevice = perBucket.deviceGroupByDevice;
        watchBucketByDevice = perBucket.bucketByDevice;
        watchBucketByProject = perBucket.bucketByProject;
        watchWorkersOverride = perBucket.workerGroups.length;
        launchedEmulators = [...launchedEmulators, ...perBucket.launched];
      } else {
        const watchProvision = await provisionWorkerGroups(currentSequentialState, 'Watch mode', { quiet: !underTsx });
        watchWorkerGroups = watchProvision.workerGroups;
        launchedEmulators = [...launchedEmulators, ...watchProvision.launched];
        if (watchWorkerGroups) watchWorkersOverride = watchWorkerGroups.length;
      }

      await runWatchMode({
        config,
        // As UI mode: the primary target's config, not the root (PILOT-654).
        targetConfig: targetSessionConfig(currentSequentialState.effectiveConfig, config),
        device,
        client,
        deviceSerial: config.device!,
        // The primary setup may have moved the daemon to a free port; that
        // landed on the project's effective config (a copy when any project
        // declares `use`), not on `config`.
        daemonAddress: currentSequentialState?.effectiveConfig.daemonAddress ?? config.daemonAddress,
        testFiles,
        screenshotDir: watchScreenshotDir,
        launchedEmulators,
        forceInstall: args.forceInstall,
        networkApisInRun,
        // The startup launch already probed for in-app hooks into this shared
        // object; watch-run children seed from it and report back, so warm
        // per-policy resets survive the fresh-child-per-run boundary.
        resetCapabilities: currentSequentialState?.capabilities ?? {},
        // The CLI keeps the group members' daemons alive across re-runs; each
        // child attaches to them the way it attaches to the primary's.
        groupMembers: currentSequentialState.sessions.slice(1).map((s) => ({
          name: s.name, deviceSerial: s.serial, daemonAddress: s.daemonAddress, resetCapabilities: s.capabilities,
          close: () => closeDeviceSession(s),
        })),
        deviceGroup: currentSequentialState.deviceGroup,
        closePrimaryDaemon: () => {
          if (spawnedDaemonProcess) {
            try { spawnedDaemonProcess.kill(); } catch { /* already gone */ }
          }
        },
        projects: hasProjects ? projects : undefined,
        projectWaves: hasProjects ? projectWaves : undefined,
        workers: watchWorkersOverride,
        workerGroups: watchWorkerGroups,
        configByDevice: watchConfigByDevice,
        deviceGroupByDevice: watchDeviceGroupByDevice,
        bucketByDevice: watchBucketByDevice,
        bucketByProject: watchBucketByProject,
        unavailableTargets: watchUnavailableTargets,
      });
      // runWatchMode never returns — exits via cleanup()
    }

    if (!args.ui && !args.watch) {
      launchProgress?.finish();
      reporter.onRunStart(config, testFiles.length);
      // Print live progress lines for slow device actions (app-state
      // save/restore, between-file resets, …) so long silent stretches are
      // visibly forward motion rather than a hang (PILOT-232). Installed
      // after launchProgress.finish() — startup has its own progress UI.
      disposeActionProgressPrinter = installActionProgressPrinter();
    }

    // Run tests
    const allResults: TestResult[] = [];
    const allSuites: SuiteResult[] = [];
    const setupDuration = Date.now() - sequentialStart;
    // The summary's "setup", with when it ended since the process started.
    timingLog(`kind=boot name=setup dur_ms=${setupDuration} at_ms=${Math.round(performance.now())} platform=${config.platform}`);

    const screenshotDir =
      config.screenshot !== 'never'
        ? path.resolve(config.rootDir, config.outputDir, 'screenshots')
        : undefined;

    const failedProjects = new Set<string>();
    /** Report a project on a target that could not start: each file failed. */
    const reportTargetStartFailure = async (project: import('./project.js').ResolvedProject, err: unknown) => {
      const { deviceTargetLabel, standInSuite, targetStartFailureResults } = await import('./dispatcher.js');
      for (const result of targetStartFailureResults(deviceTargetLabel(project.deviceSignature), [project], err)) {
        reporter.onTestFileStart(result.filePath!);
        reporter.onTestEnd(result);
        allResults.push(result);
        allSuites.push(standInSuite(result));
        reporter.onTestFileEnd(result.filePath!, [result]);
      }
      failedProjects.add(project.name);
    };
    const projectsWithFiles = projects.filter((p) => p.testFiles.length > 0);
    const showProjectHeaders = projectsWithFiles.length > 1;

    for (const wave of projectWaves) {
      for (const project of wave) {
        if (failureTracker?.reached) break;
        // A target that could not start: its files fail with the reason —
        // before the dependency check, so a dependent on the same target
        // fails too, as in the parallel path, rather than being skipped.
        if (project.testFiles.length > 0 && failedTargets.has(project.deviceSignature)) {
          await reportTargetStartFailure(project, failedTargets.get(project.deviceSignature));
          continue;
        }

        // Skip projects whose dependencies failed
        const blockedBy = project.dependencies.find((d) => failedProjects.has(d));
        if (blockedBy) {
          console.log(dim(`Skipping project "${project.name}" — dependency "${blockedBy}" failed`));
          const { dependencySkipResult, standInSuite } = await import('./dispatcher.js');
          // Mark all tests in this project as skipped
          for (const file of project.testFiles) {
            reporter.onTestFileStart(file);
            const skippedResult = dependencySkipResult(project.name, file);
            allResults.push(skippedResult);
            allSuites.push(standInSuite(skippedResult));
            reporter.onTestFileEnd(file, [skippedResult]);
          }
          failedProjects.add(project.name);
          continue;
        }

        let projectFailed = false;

        // ─── Per-project device switching ───
        // When this project's device signature differs from the currently
        // bound device (or none is, the first target having failed to
        // start), tear down the previous state and provision the new device
        // before running its files.
        if (project.testFiles.length > 0
          && currentSequentialState?.signature !== project.deviceSignature) {
          process.stdout.write(
            dim(`\nSwitching device for project "${project.name}" (target: ${project.deviceSignature.split('|').slice(0, 2).join(' ')})\n`),
          );
          if (currentSequentialState) teardownSequentialDevice(currentSequentialState);
          currentSequentialState = undefined;
          client = undefined;
          device = undefined;
          // Reset emulator tracking — the new state owns its own list
          launchedEmulators = [];
          // A `use`-less project's config *is* the root config, which now holds
          // the previous target's device (mirrored after the first setup for
          // the UI/watch handoff, which never reaches this loop). Put the
          // root's own device back, or this project is set up pinned to the
          // other target's serial — another platform's, even — and a scoped
          // `--device` for this platform is lost.
          if (project.effectiveConfig === config) config.device = rootDeviceBeforeSetup;
          try {
            currentSequentialState = await setupSequentialDevice(
              project.effectiveConfig,
              args.forceInstall,
              project.deviceSignature,
              networkApisInRun,
              undefined,
              bucketGroup(project.deviceSignature),
            );
          } catch (err) {
            const { startFailureMessage } = await import('./start-failure.js');
            console.error(red(`Failed to set up device for project "${project.name}": ${startFailureMessage(err)}`));
            // Only a multi-target run switches devices, so the run goes on
            // without this target (PILOT-400): its projects fail here, and
            // any later ones on it through failedTargets above.
            noteFailedTarget(project.deviceSignature, err);
            await reportTargetStartFailure(project, err);
            continue;
          }
          client = currentSequentialState.client;
          device = currentSequentialState.device;
          launchedEmulators = currentSequentialState.launchedEmulators;
        }

        if (showProjectHeaders && project.testFiles.length > 0) {
          process.stdout.write(`\n${dim(`  ── Project: ${project.name} ──`)}\n`);
        }

        // Effective config for this project — only differs from root config
        // when projects override device-shaping fields via `use:`.
        const projectConfig = currentSequentialState?.effectiveConfig ?? config;

        for (const file of project.testFiles) {
          if (failureTracker?.reached) break;
          // The between-file app reset is the runner's job (declared policy,
          // recorded in the trace as fixture setup). The first file after a
          // device launch inherits what that launch actually did as its
          // prepared state — never a hand-built claim. Each session's
          // prepared state is consumed exactly once, by the first file.
          reporter.onTestFileStart(file);
          if (runSetup) runSetup.started = true;

          const projectGrepRe = normalizeGrep(project.grep);
          const projectGrepInvertRe = normalizeGrep(project.grepInvert);
          const suiteResult = await runTestFileWithRecovery(file, {
            // The run's `devices` is this project's own group (`use.devices`,
            // else the root's): the state's config carries whichever project
            // set the device up, and its group may be larger than this one's.
            config: { ...projectConfig, devices: project.effectiveConfig.devices },
            // The state holds the target's largest group; this project runs
            // on the first N of it (the runner checks the count).
            sessions: sessionsForRun(currentSequentialState!.sessions, project.effectiveConfig),
            networkApisInRun,
            screenshotDir,
            reporter,
            projectUseOptions: project.use,
            projectName: projectLabel(project),
            projectGrep: projectGrepRe.length > 0 ? projectGrepRe : undefined,
            projectGrepInvert: projectGrepInvertRe.length > 0 ? projectGrepInvertRe : undefined,
            fullNames: project.fullNamesByFile?.get(file),
            stopRequested: failureTracker && (() => failureTracker.reached),
          });

          const fileResults = collectResults(suiteResult);
          allResults.push(...fileResults);
          allSuites.push(suiteResult);

          reporter.onTestFileEnd(file, fileResults);

          if (fileResults.some((r) => r.status === 'failed')) {
            projectFailed = true;
          }
        }

        if (projectFailed) {
          failedProjects.add(project.name);
        }
      }
    }

    // Every target failed to start, so no file ran: the run never got past
    // its setup (a multi-target run reports each file failed instead of
    // ending, PILOT-400).
    const firstFailedTarget = [...failedTargets][0];
    if (firstFailedTarget) {
      const failedProject = projects.find((p) => p.deviceSignature === firstFailedTarget[0]);
      reportSetupFailure(firstFailedTarget[1], failedProject && telemetryPlatformOf(failedProject.effectiveConfig));
    }
    const totalDurationMs = Date.now() - sequentialStart;
    const hasFailed = allResults.some((r) => r.status === 'failed');
    const fullResult: FullResult = {
      status: hasFailed ? 'failed' : 'passed',
      duration: totalDurationMs,
      setupDuration,
      tests: allResults,
      suites: allSuites,
    };
    await reporter.onRunEnd(fullResult);
    if (failureTracker?.reached) console.error(red(stoppedEarlyMessage(failureTracker.maxFailures)));
    const zeroMatch = filterRanNothing(!!selectionFilterActive, allResults)
      || (lastFailedApplied && allResults.length === 0);
    if (zeroMatch) console.error(red(zeroMatchFilterMessage));
    else writeLastRun(config, fullResult);
    sequentialExitCode = (hasFailed || zeroMatch) ? 1 : 0;
  } catch (err) {
    // Let main().catch own the exit for escaping errors. Its handler needs
    // async work (dynamic imports) before printing, so the exit timer in
    // the finally block below would kill the process before any error
    // message appears (PILOT-253).
    sequentialErrorEscaping = true;
    throw err;
  } finally {
    disposeActionProgressPrinter?.();
    for (const member of currentSequentialState?.sessions.slice(1) ?? []) closeDeviceSession(member);
    device?.close();
    client?.close();
    if (spawnedDaemonProcess) {
      try { spawnedDaemonProcess.kill(); } catch { /* already gone */ }
    }
    // Leave emulators running for reuse by the next run, naming every one this
    // run launched — including a target whose setup failed after the boot.
    preserveEmulatorsForReuse(emulatorsLaunchedThisProcess());
    // Defer process.exit so any pending error handlers (unhandledRejection
    // etc.) in the current microtask queue run first — process.exit() in a
    // finally block swallows them. Skipped when an error is escaping:
    // main().catch prints it and exits with code 1 itself.
    if (!sequentialErrorEscaping) {
      // The last file's telemetry event is still in flight here; give it a
      // bounded moment rather than systematically dropping it (PILOT-330).
      setTimeout(() => {
        void telemetry.flush().finally(() => process.exit(sequentialExitCode));
      }, 0);
    }
  }
}

// ─── Infrastructure error recovery for single-worker mode ───

/**
 * Run a test file with automatic retry on infrastructure errors (agent
 * disconnection, gRPC unavailability, etc.). Mirrors the recovery logic
 * in worker-runner.ts for multi-worker mode.
 */
async function runTestFileWithRecovery(
  file: string,
  opts: {
    config: TapsmithConfig
    /** The device group, primary first. */
    sessions: DeviceSession[]
    /** `RunOptions.networkApisInRun`. */
    networkApisInRun: boolean
    screenshotDir: string | undefined
    reporter: ReporterDispatcher
    projectUseOptions?: Record<string, unknown>
    projectName?: string
    projectGrep?: RegExp[]
    projectGrepInvert?: RegExp[]
    fullNames?: readonly string[]
    stopRequested?: () => boolean
  },
): Promise<SuiteResult> {
  const grep = normalizeGrep(opts.config.grep);
  const grepInvert = normalizeGrep(opts.config.grepInvert);
  const { sessions } = opts;
  return runFileWithSessionRecovery({
    fileName: path.basename(file),
    runAttempt: (finalFileAttempt) => runTestFile(file, {
      config: opts.config,
      // Each session's prepared state (the startup launch on the first
      // file, a recovery relaunch on a retry — itself a fresh `clear`) is
      // consumed here, exactly once.
      devices: sessions.map((s): RunDevice => ({
        name: s.name,
        device: s.device,
        serial: s.serial,
        sessionContext: { ...s.context, config: { ...opts.config, device: s.serial } },
        prepared: consumePrepared(s),
      })),
      screenshotDir: opts.screenshotDir,
      reporter: opts.reporter,
      beforeEachTest: async (fullName) => {
        // Mirror the worker path: a recovery here relaunched the app, so any
        // beforeAll-established state (navigation, auth) is gone. Throw the
        // infra-shaped error so the file retries and beforeAll re-runs —
        // otherwise the test runs against the recovered app's home screen
        // and fails with a misleading assertion error. Every device of the
        // group is checked; a recovery on any of them retries the file.
        const recoveries: string[] = [];
        await Promise.all(sessions.map((s) => ensureSessionReady(
          { ...s.context, config: { ...opts.config, device: s.serial } },
          `before test ${fullName}`,
          undefined,
          {
            onRecovery: (err) => {
              const reason = err instanceof Error ? err.message : String(err);
              recoveries.push(sessions.length > 1 ? `${s.name}: ${reason}` : reason);
            },
          },
        )));
        if (recoveries.length > 0) {
          throw new Error(
            `session recovered during before test ${fullName}; retrying file so beforeAll hooks run against the recovered app: ${recoveries.join('; ')}`,
          );
        }
      },
      abortFileOnError: isRecoverableInfrastructureError,
      finalFileAttempt,
      resetCapabilities: sessions[0].capabilities,
      runMode: 'test',
      networkApisInRun: opts.networkApisInRun,
      projectUseOptions: opts.projectUseOptions,
      projectName: opts.projectName,
      grep: grep.length > 0 ? grep : undefined,
      grepInvert: grepInvert.length > 0 ? grepInvert : undefined,
      projectGrep: opts.projectGrep,
      projectGrepInvert: opts.projectGrepInvert,
      fullNames: opts.fullNames,
      stopRequested: opts.stopRequested,
    }),
    recover: () => recoverDeviceSessions(sessions, `recovery for ${path.basename(file)}`),
    onTestEnd: (result) => opts.reporter.onTestEnd(result),
    stopped: opts.stopRequested,
    log: (message) => process.stderr.write(dim(`${message}\n`)),
  });
}

main().catch(async (err) => {
  // If a SIGINT/SIGTERM handler is already in the middle of shutting down
  // the dispatcher, swallow the resulting "All workers became unavailable"
  // rejection — it's a consequence of our own cleanup, not a real failure.
  // The dispatcher's scheduleShutdownExit will exit the process with the
  // correct signal code momentarily.
  try {
    const { isDispatcherShuttingDown } = await import('./dispatcher.js');
    if (isDispatcherShuttingDown()) return;
  } catch { /* dispatcher not loaded — fall through */ }

  // An error that ends a run before its first test file is a setup failure
  // (PILOT-1633): a config that will not load, no device, a parallel run
  // whose workers could not start. Bounded: the flush waits at most 750 ms.
  if (runSetup && !runSetup.started) {
    let parallelStarted = false;
    try {
      const { dispatcherHasStartedAFile } = await import('./dispatcher.js');
      parallelStarted = dispatcherHasStartedAFile();
    } catch { /* dispatcher not loaded — no parallel run started */ }
    if (!parallelStarted) {
      reportSetupFailure(err);
      await telemetry.flush();
    }
  }

  activeLaunchProgress?.finish();
  const shownFailures = launchRowsShareStderr() ? activeLaunchProgress?.shownFailures() : undefined;
  activeLaunchProgress = undefined;

  let isLaunchFailure = false;
  try {
    const { isLaunchSetupError } = await import('./dispatcher.js');
    isLaunchFailure = isLaunchSetupError(err);
  } catch { /* dispatcher not loaded — fall through */ }

  // A gRPC status (a daemon call that timed out under load) in words (PILOT-1591).
  const { startFailureMessage } = await import('./start-failure.js');
  const message = startFailureMessage(err);
  if (isLaunchFailure) {
    // What a ✗ launch row already showed is not repeated (PILOT-569).
    // Only the headline: the lines under it name each worker or target, and
    // a row may still show another target's reason.
    const unshown = shownFailures ? withoutShownHeadline(message, shownFailures) : message;
    if (!unshown) {
      console.error(red('Test run failed to start.'));
      if (process.env.TAPSMITH_DEBUG || process.env.DEBUG) console.error((err as Error)?.stack ?? err);
      process.exit(1);
    }
    const { headline: summary, detail: details } = splitHeadline(unshown);
    console.error(red(`Test run failed to start: ${summary}`));
    if (details) console.error(dim(details));
    if (process.env.TAPSMITH_DEBUG || process.env.DEBUG) {
      console.error((err as Error)?.stack ?? err);
    }
    process.exit(1);
  }

  // A reporter that could not be created: an unknown name's message lists
  // the built-in reporters, and Tapsmith's own frames would only bury it. A
  // custom reporter that threw shows its error's stack, which points into
  // the user's code.
  if (err instanceof ReporterLoadError) {
    console.error(red(err.message));
    const cause = err.cause instanceof Error ? err.cause : undefined;
    if (err.kind === 'load-failed' && cause?.stack) console.error(dim(cause.stack));
    else if (process.env.TAPSMITH_DEBUG || process.env.DEBUG) console.error(err.stack);
    process.exit(1);
  }

  // Tapsmith missing from the project (PILOT-551): the message is the whole
  // story and the fix; a stack of loader frames would bury it.
  // A bad key or value in the config (PILOT-552): the message names the file
  // and every problem; the loader's stack would bury them.
  // Only one traced to the config file: a test.use() error needs its stack to
  // point at the spec that made it.
  if (isTapsmithNotInstalledError(err) || (isConfigValidationError(err) && err.configPath)) {
    console.error(red(message));
    if (process.env.TAPSMITH_DEBUG || process.env.DEBUG) console.error(err.stack);
    process.exit(1);
  }

  // A config that could not be imported (PILOT-569): its message once, with
  // a code frame, not the message three times over tsx's loader frames.
  const configFailure = configLoadFailureOf(err);
  if (configFailure) {
    const { formatConfigLoadFailure } = await import('./config-load-report.js');
    console.error(formatConfigLoadFailure(err as Error, configFailure));
    if (process.env.TAPSMITH_DEBUG || process.env.DEBUG) console.error((err as Error).stack);
    process.exit(1);
  }

  console.error(red(`Fatal error: ${message}`));
  console.error((err as Error)?.stack ?? err);
  process.exit(1);
});
// throwaway PILOT-1674 path-filter proof
