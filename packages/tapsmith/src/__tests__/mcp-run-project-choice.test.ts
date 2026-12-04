import { describe, it, expect } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { registerRunTestsTool, validateProjectChoice } from '../mcp/tools/run-tests.js';
import type { ProjectInfo, TestDispatcher } from '../mcp/test-dispatcher.js';

// Which project a run belongs to decides which *device* it executes on. Both
// dispatchers resolve it name-first, file-second, and neither step could fail:
// an unknown name fell through to the file match, and a file belonging to two
// projects took whichever was declared first. On a multi-platform config that
// meant `run_tests` answered "All tests passed" for a platform the caller never
// chose — and never said which one it had picked.

type ToolCallback = (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>;

const extra = { _meta: undefined, sendNotification: async (): Promise<void> => {} };

const HOME = '/repo/e2e/tests/home.test.ts';
const AUTH = '/repo/e2e/tests/auth.setup.ts';

function project(name: string, platform: string | undefined, testFiles: string[]): ProjectInfo {
  return { name, platform, testFiles, dependencies: [] };
}

/** A dispatcher whose runs are observable, so a refusal can be told from a run. */
function makeDispatcher(projects: ProjectInfo[]): {
  dispatcher: TestDispatcher
  runs: Array<{ files: string[]; project?: string } | 'all'>
} {
  const runs: Array<{ files: string[]; project?: string } | 'all'> = [];
  const known = [...new Set(projects.flatMap((p) => p.testFiles))];
  const dispatcher: TestDispatcher = {
    runFiles: async (files, options) => {
      runs.push({ files, project: options?.project });
      return { status: 'passed', passed: 1, failed: 0, skipped: 0, duration: 5 };
    },
    runAll: async () => {
      runs.push('all');
      return { status: 'passed', passed: 1, failed: 0, skipped: 0, duration: 5 };
    },
    stop: () => {},
    isRunning: () => false,
    getResults: () => [],
    getTestFiles: () => known,
    getProjects: () => projects.map((p) => p.name),
    getTestTree: () => [],
    resolveRequestedFiles: (files) => files.filter((f) => known.includes(f)),
    getSessionInfo: () => ({ timeout: 0, retries: 0, projects }),
    resolveDeviceName: () => undefined,
    deviceChoiceError: async () => null,
    classifyUnmatchedFile: () => undefined,
    refreshTestFiles: async () => {},
    toggleWatch: () => ({ enabled: false }),
  };
  return { dispatcher, runs };
}

function runTool(dispatcher: TestDispatcher): ToolCallback {
  const tools = new Map<string, ToolCallback>();
  const server = {
    tool: (name: string, _d: string, _s: unknown, cb: ToolCallback): void => { tools.set(name, cb); },
  } as unknown as McpServer;
  registerRunTestsTool(server, dispatcher);
  return tools.get('tapsmith_run_tests')!;
}

const MULTI_PLATFORM = [
  project('android', 'android', [HOME, AUTH]),
  project('ios', 'ios', [HOME]),
];

const SINGLE_PLATFORM = [
  project('authentication', 'ios', [AUTH]),
  project('default', 'ios', [HOME]),
];

function textOf(result: CallToolResult): string {
  return (result.content ?? [])
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join('\n');
}

describe('validateProjectChoice', () => {
  it('refuses a file that runs under more than one project', async () => {
    const { dispatcher } = makeDispatcher(MULTI_PLATFORM);
    const msg = await validateProjectChoice(dispatcher, [HOME]);
    expect(msg).toContain('needs a `project`');
    // Both candidates named, with the platform that makes the choice matter.
    expect(msg).toContain('android (android)');
    expect(msg).toContain('ios (ios)');
  });

  it('accepts that same file once a project says which one', async () => {
    const { dispatcher } = makeDispatcher(MULTI_PLATFORM);
    expect(await validateProjectChoice(dispatcher, [HOME], 'ios')).toBeNull();
  });

  it('accepts a file that only one project runs', async () => {
    const { dispatcher } = makeDispatcher(MULTI_PLATFORM);
    expect(await validateProjectChoice(dispatcher, [AUTH])).toBeNull();
  });

  // The single-platform case is the common one, and nothing about it is
  // ambiguous — every project runs on the same device.
  it('leaves a single-platform config alone', async () => {
    const { dispatcher } = makeDispatcher(SINGLE_PLATFORM);
    expect(await validateProjectChoice(dispatcher, [HOME, AUTH])).toBeNull();
  });

  it('refuses a project the config does not declare, and lists what it does', async () => {
    const { dispatcher } = makeDispatcher(MULTI_PLATFORM);
    const msg = await validateProjectChoice(dispatcher, [HOME], 'iOS');
    expect(msg).toContain('Unknown project "iOS"');
    expect(msg).toContain('android, ios');
  });

  it('says a config declares no projects rather than ignoring the argument', async () => {
    const { dispatcher } = makeDispatcher([]);
    const msg = await validateProjectChoice(dispatcher, [HOME], 'ios');
    expect(msg).toContain('declares no projects');
  });

  // Only the files that actually resolve are judged: an argument matching
  // nothing has its own message, and reporting it as ambiguous would hide that.
  it('ignores arguments that match no discovered file', async () => {
    const { dispatcher } = makeDispatcher(MULTI_PLATFORM);
    expect(await validateProjectChoice(dispatcher, ['/repo/e2e/tests/nope.test.ts'])).toBeNull();
  });

  it('waits for discovery before judging, or every project looks empty', async () => {
    const { dispatcher } = makeDispatcher(MULTI_PLATFORM);
    let initialized = false;
    const lazy: TestDispatcher = {
      ...dispatcher,
      ensureInitialized: async () => { initialized = true; },
      getSessionInfo: () => ({
        timeout: 0,
        retries: 0,
        projects: initialized ? MULTI_PLATFORM : [],
      }),
    };
    expect(await validateProjectChoice(lazy, [HOME])).toContain('needs a `project`');
  });
});

describe('tapsmith_run_tests project routing', () => {
  it('refuses the run instead of picking the first project', async () => {
    const { dispatcher, runs } = makeDispatcher(MULTI_PLATFORM);
    const result = await runTool(dispatcher)({ files: [HOME] }, extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('needs a `project`');
    // The point of the guard: nothing ran on a device nobody chose.
    expect(runs).toEqual([]);
  });

  it('runs it once the caller names a project', async () => {
    const { dispatcher, runs } = makeDispatcher(MULTI_PLATFORM);
    const result = await runTool(dispatcher)({ files: [HOME], project: 'ios' }, extra);

    expect(result.isError).toBeFalsy();
    expect(runs).toEqual([{ files: [HOME], project: 'ios' }]);
  });

  it('refuses an unknown project rather than running under another one', async () => {
    const { dispatcher, runs } = makeDispatcher(MULTI_PLATFORM);
    const result = await runTool(dispatcher)({ files: [HOME], project: 'no-such-project' }, extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Unknown project "no-such-project"');
    expect(runs).toEqual([]);
  });

  it('still runs an unambiguous file with no project argument', async () => {
    const { dispatcher, runs } = makeDispatcher(SINGLE_PLATFORM);
    const result = await runTool(dispatcher)({ files: [HOME] }, extra);

    expect(result.isError).toBeFalsy();
    expect(runs).toEqual([{ files: [HOME], project: undefined }]);
  });
});

// PILOT-342: `device` was forwarded only on the CLI fallback branch, so a
// dispatcher-backed run went to whichever device the session held. The tool
// now asks the dispatcher first, and a refusal stops the run.
describe('run_tests `device`', () => {
  it('refuses the run with the dispatcher\'s reason, running nothing', async () => {
    const { dispatcher, runs } = makeDispatcher(SINGLE_PLATFORM);
    const asked: Array<{ files: string[]; device: string; project?: string }> = [];
    dispatcher.deviceChoiceError = async (files, device, project) => {
      asked.push({ files, device, project });
      return 'This session runs android tests on emulator-5556, not emulator-5560.';
    };
    const result = await runTool(dispatcher)({ files: [HOME], device: 'emulator-5560', project: 'default' }, extra);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not emulator-5560');
    expect(asked).toEqual([{ files: [HOME], device: 'emulator-5560', project: 'default' }]);
    expect(runs).toEqual([]);
  });

  it('runs when the dispatcher can honour it', async () => {
    const { dispatcher, runs } = makeDispatcher(SINGLE_PLATFORM);
    const result = await runTool(dispatcher)({ files: [HOME], device: 'emulator-5560' }, extra);
    expect(result.isError).toBeUndefined();
    expect(runs).toHaveLength(1);
  });

  // The headless dispatcher pins an unresolved target while answering, so the
  // question must come before anything that initializes the session (which
  // auto-picks a device first).
  it('asks before anything initializes the session', async () => {
    const { dispatcher } = makeDispatcher(SINGLE_PLATFORM);
    const order: string[] = [];
    dispatcher.ensureInitialized = async () => { order.push('init'); };
    dispatcher.deviceChoiceError = async () => { order.push('device'); return null; };
    await runTool(dispatcher)({ files: [HOME], device: 'emulator-5560' }, extra);
    expect(order[0]).toBe('device');
  });

  it('treats an empty device as none', async () => {
    const { dispatcher, runs } = makeDispatcher(SINGLE_PLATFORM);
    let asked = false;
    dispatcher.deviceChoiceError = async () => { asked = true; return 'refused'; };
    await runTool(dispatcher)({ files: [HOME], device: '' }, extra);
    expect(asked).toBe(false);
    expect(runs).toHaveLength(1);
  });

  it('does not ask when no device is given', async () => {
    const { dispatcher } = makeDispatcher(SINGLE_PLATFORM);
    let asked = false;
    dispatcher.deviceChoiceError = async () => { asked = true; return null; };
    await runTool(dispatcher)({ files: [HOME] }, extra);
    expect(asked).toBe(false);
  });
});

// `files` is optional, as the files of `tapsmith test` are: a call with none
// ran into a raw schema error (Playwright's default is every test).
describe('tapsmith_run_tests with no files', () => {
  const SETUP = '/repo/e2e/tests/auth.setup.ts';
  const WITH_SETUP = [
    { ...project('authentication', 'ios', [SETUP]) },
    { ...project('authenticated', 'ios', [HOME]), dependencies: ['authentication'] },
  ];

  it('runs the whole suite through the dispatcher run-all, which orders project dependencies', async () => {
    const { dispatcher, runs } = makeDispatcher(WITH_SETUP);
    const res = await runTool(dispatcher)({}, extra);
    expect(res.isError).toBeFalsy();
    expect(runs).toEqual(['all']);
  });

  it('treats an empty list as no files', async () => {
    const { dispatcher, runs } = makeDispatcher(SINGLE_PLATFORM);
    await runTool(dispatcher)({ files: [] }, extra);
    expect(runs).toEqual(['all']);
  });

  it('runs every file of the project named when it depends on nothing', async () => {
    const { dispatcher, runs } = makeDispatcher(MULTI_PLATFORM);
    const res = await runTool(dispatcher)({ project: 'android' }, extra);
    expect(res.isError).toBeFalsy();
    expect(runs).toEqual([{ files: [HOME, AUTH], project: 'android' }]);
  });

  it('runs every file with a test filter when no project has dependencies', async () => {
    const { dispatcher, runs } = makeDispatcher(SINGLE_PLATFORM);
    await runTool(dispatcher)({ test: 'login' }, extra);
    expect(runs).toEqual([{ files: [AUTH, HOME], project: undefined }]);
  });

  it('refuses a project that depends on another, naming the one to run first, and runs nothing', async () => {
    const { dispatcher, runs } = makeDispatcher(WITH_SETUP);
    const res = await runTool(dispatcher)({ project: 'authenticated' }, extra);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('depends on "authentication"');
    expect(textOf(res)).toContain('project "authentication"');
    expect(runs).toEqual([]);
  });

  it('refuses a dependent project even with a test filter', async () => {
    const { dispatcher, runs } = makeDispatcher(WITH_SETUP);
    const res = await runTool(dispatcher)({ project: 'authenticated', test: 'login' }, extra);
    expect(res.isError).toBe(true);
    expect(runs).toEqual([]);
  });

  it('refuses a test filter over projects with dependencies rather than skipping the setup', async () => {
    const { dispatcher, runs } = makeDispatcher(WITH_SETUP);
    const res = await runTool(dispatcher)({ test: 'login' }, extra);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('omit both `project` and `test`');
    expect(runs).toEqual([]);
  });

  it('runs the dependency project itself when named', async () => {
    const { dispatcher, runs } = makeDispatcher(WITH_SETUP);
    await runTool(dispatcher)({ project: 'authentication' }, extra);
    expect(runs).toEqual([{ files: [SETUP], project: 'authentication' }]);
  });

  it('asks for a project when files run under more than one, and runs nothing', async () => {
    const { dispatcher, runs } = makeDispatcher(MULTI_PLATFORM);
    const res = await runTool(dispatcher)({}, extra);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('needs a `project`');
    expect(textOf(res)).toContain('android (android), ios (ios)');
    expect(runs).toEqual([]);
  });

  it('refuses an unknown project by name', async () => {
    const { dispatcher, runs } = makeDispatcher(MULTI_PLATFORM);
    const res = await runTool(dispatcher)({ project: 'web' }, extra);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Unknown project "web"');
    expect(runs).toEqual([]);
  });

  it('says so when nothing was discovered', async () => {
    const { dispatcher, runs } = makeDispatcher([]);
    const res = await runTool(dispatcher)({}, extra);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('No test files were discovered');
    expect(runs).toEqual([]);
  });
});
