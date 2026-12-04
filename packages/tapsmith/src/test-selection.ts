/**
 * The command line's part in a session's config and test selection.
 *
 * `tapsmith test` applies its flags over the loaded config and picks the
 * projects and files to run from it. A UI session that reloads its config
 * does both again over the new config, so the flags it was started with keep
 * winning and `--project` and the file arguments select as they did.
 */

import { EXPLICIT_WORKERS, type TapsmithConfig } from './config.js';
import type { TestCommandArgs } from './cli-program.js';
import {
  applyDeviceFlag,
  collectTransitiveDeps,
  findProjectsForFile,
  resolveProjects,
  topologicalSort,
  validateProjectNames,
  deviceSignature,
  type ResolvedProject,
} from './project.js';
import { discoverTestFiles, noTestFilesFoundMessage, relativeTestPath, resolveTestFileArgs } from './test-file-discovery.js';

/** The flags that override config keys. */
export type ConfigOverrideArgs = Pick<
  TestCommandArgs,
  'device' | 'workers' | 'shard' | 'trace' | 'video' | 'grep' | 'grepInvert' | 'reporter' | 'retries' | 'maxFailures'
>;

/** Apply the command line's flags over a loaded config, in place. */
export function applyCliConfigOverrides(config: TapsmithConfig, args: ConfigOverrideArgs): void {
  if (args.device) {
    // Over a project's `use.device` pin too, not just the root's (PILOT-1558).
    applyDeviceFlag(config, args.device);
  }
  if (args.workers !== undefined) {
    config.workers = args.workers;
    Object.defineProperty(config, EXPLICIT_WORKERS, {
      value: true,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }
  if (args.shard) {
    config.shard = args.shard;
  }
  if (args.trace) {
    config.trace = args.trace;
  }
  if (args.video) {
    config.video = args.video;
  }
  if (args.grep !== undefined) {
    config.grep = args.grep;
  }
  if (args.grepInvert !== undefined) {
    config.grepInvert = args.grepInvert;
  }
  if (args.reporter) {
    config.reporter = args.reporter;
  }
  if (args.retries !== undefined) {
    config.retries = args.retries;
    // Every project's too, as in Playwright: only a test file's own
    // `retries` (describe.configure(), test.use()) is more specific.
    const { retries } = args;
    config.projects = config.projects?.map((p) =>
      (p.use?.retries !== undefined ? { ...p, use: { ...p.use, retries } } : p));
  }
  if (args.maxFailures !== undefined) {
    config.maxFailures = args.maxFailures;
  }
}

/** The flags that select tests. */
export type SelectionArgs = Pick<TestCommandArgs, 'files' | 'project'>;

export interface TestSelection {
  projects: ResolvedProject[];
  projectWaves: ResolvedProject[][];
  /** Every selected file, deduplicated and sorted. */
  testFiles: string[];
  /** File arguments that selected nothing. */
  unmatchedFileArgs: string[];
  /** File arguments read as a regular expression because they globbed nothing. */
  regexReadFileArgs: string[];
  /** Files named outright that no (selected) project's testMatch matches. */
  filesOutsideProjects: string[];
}

export type TestSelectionResult = { selection: TestSelection; refusal?: undefined } | { refusal: string; selection?: undefined };

/**
 * The projects, their dependency waves and their files that the config and
 * the selection flags select — or why they select nothing usable: `--project`
 * without projects, a project name the config does not declare, or no test
 * file at all.
 */
export async function resolveTestSelection(config: TapsmithConfig, args: SelectionArgs): Promise<TestSelectionResult> {
  const hasProjects = config.projects !== undefined && config.projects.length > 0;
  const hasExplicitFiles = args.files.length > 0;
  const selectedProjects = args.project && args.project.length > 0 ? args.project : undefined;

  // `--project` requires a configured `projects` array (the only exception is
  // explicitly selecting the synthetic "default" project).
  if (selectedProjects && !hasProjects && !selectedProjects.every((n) => n === 'default')) {
    return {
      refusal: `--project requires a "projects" array in your config. `
        + `Requested: ${selectedProjects.map((n) => `"${n}"`).join(', ')}`,
    };
  }

  let projects: ResolvedProject[];
  let projectWaves: ResolvedProject[][];
  // What the positional arguments failed to select, for "No tests found".
  let unmatchedFileArgs: string[] = [];
  let regexReadFileArgs: string[] = [];
  const filesOutsideProjects: string[] = [];
  const discoveredByProject = new Map<string, string[]>();
  // The testMatch patterns the selection was drawn from, for that message.
  let selectionTestMatch: string[] = config.testMatch;

  if (hasProjects && !hasExplicitFiles) {
    // Full project mode — discover all files per project
    projects = resolveProjects(config);
    if (selectedProjects) {
      try {
        validateProjectNames(selectedProjects, projects);
      } catch (err) {
        return { refusal: (err as Error).message };
      }
      // Run the selected projects plus their transitive dependencies.
      const required = collectTransitiveDeps(new Set(selectedProjects), projects);
      projects = projects.filter((p) => required.has(p.name));
    }
    projectWaves = topologicalSort(projects);
    selectionTestMatch = [...new Set(projects.flatMap((p) => p.testMatch))];
    for (const project of projects) {
      project.testFiles = await discoverTestFiles(project.testMatch, config.rootDir, project.testIgnore);
    }
  } else if (hasProjects && hasExplicitFiles) {
    // Explicit files with projects — auto-run dependencies
    const allProjects = resolveProjects(config);
    if (selectedProjects) {
      try {
        validateProjectNames(selectedProjects, allProjects);
      } catch (err) {
        return { refusal: (err as Error).message };
      }
    }
    const selectedSet = selectedProjects ? new Set(selectedProjects) : undefined;
    // Directories, globs and filters select among the files the (selected)
    // projects discover; a file named outright is kept even if none does,
    // and is then reported below rather than silently dropped.
    for (const project of allProjects) {
      if (selectedSet && !selectedSet.has(project.name)) continue;
      const files = await discoverTestFiles(project.testMatch, config.rootDir, project.testIgnore);
      discoveredByProject.set(project.name, files);
    }
    selectionTestMatch = [...new Set(allProjects
      .filter((p) => discoveredByProject.has(p.name))
      .flatMap((p) => p.testMatch))];
    const resolution = resolveTestFileArgs(
      args.files,
      [...new Set([...discoveredByProject.values()].flat())].sort(),
      [config.rootDir, process.cwd()],
    );
    unmatchedFileArgs = resolution.unmatched;
    regexReadFileArgs = resolution.readAsRegex;
    const explicitPaths = resolution.files;

    // Find which projects the explicit files belong to
    const targetProjectNames = new Set<string>();
    const filesByProject = new Map<string, string[]>();
    for (const filePath of new Set(explicitPaths)) {
      // The projects whose discovery found it — `testMatch` may be shaped
      // (`./…`) so only glob reads it — else, for a file named outright that
      // none discovered, the projects whose patterns match it.
      const discoveredBy = [...discoveredByProject].filter(([, files]) => files.includes(filePath)).map(([name]) => name);
      const owners = (discoveredBy.length > 0 ? discoveredBy : findProjectsForFile(filePath, allProjects, config.rootDir))
        .filter((name) => !selectedSet || selectedSet.has(name));
      if (owners.length === 0) filesOutsideProjects.push(filePath);
      for (const name of owners) {
        targetProjectNames.add(name);
        let list = filesByProject.get(name);
        if (!list) {
          list = [];
          filesByProject.set(name, list);
        }
        list.push(filePath);
      }
    }

    // Collect transitive dependencies
    const requiredNames = collectTransitiveDeps(targetProjectNames, allProjects);

    // Filter to only required projects
    projects = allProjects.filter((p) => requiredNames.has(p.name));
    projectWaves = topologicalSort(projects);

    // A project another project in this run depends on runs whole, as in
    // Playwright — even when an argument also selected some of its files, so
    // `auth` cannot cut a setup project down to auth.setup.ts while the tests
    // that need all of it run. Any other target runs only the selected files.
    const dependedOn = new Set(projects.flatMap((p) => p.dependencies));
    for (const project of projects) {
      if (targetProjectNames.has(project.name) && !dependedOn.has(project.name)) {
        project.testFiles = filesByProject.get(project.name) ?? [];
      } else {
        // Dependency project — run all its files
        project.testFiles = discoveredByProject.get(project.name)
          ?? await discoverTestFiles(project.testMatch, config.rootDir, project.testIgnore);
      }
    }
  } else {
    // No projects configured — single default project
    const defaultProject: ResolvedProject = {
      name: 'default',
      // Invented because the config declares no projects — the flag is what
      // stops the UI and MCP from presenting it as one the user can name.
      synthesized: true,
      testMatch: config.testMatch,
      testIgnore: [],
      dependencies: [],
      testFiles: [],
      effectiveConfig: config,
      deviceSignature: deviceSignature(config),
    };
    const discovered = await discoverTestFiles(config.testMatch, config.rootDir);
    if (hasExplicitFiles) {
      const resolution = resolveTestFileArgs(args.files, discovered, [config.rootDir, process.cwd()]);
      unmatchedFileArgs = resolution.unmatched;
      regexReadFileArgs = resolution.readAsRegex;
      defaultProject.testFiles = resolution.files;
    } else {
      defaultProject.testFiles = discovered;
    }
    projects = [defaultProject];
    projectWaves = [[defaultProject]];
  }

  // Flat list for backward-compatible code paths (reporters, tsx check, etc.)
  // Deduplicate (a file could match multiple projects' globs)
  const testFiles = [...new Set(projects.flatMap((p) => p.testFiles))].sort();

  if (testFiles.length === 0) {
    return {
      refusal: noTestFilesFoundMessage({
        args: hasExplicitFiles ? args.files : [],
        unmatched: unmatchedFileArgs,
        outsideProjects: filesOutsideProjects.map((f) => relativeTestPath(f, config.rootDir)),
        testMatch: selectionTestMatch,
        rootDir: config.rootDir,
        projectsSelected: selectedProjects !== undefined,
      }),
    };
  }

  return { selection: { projects, projectWaves, testFiles, unmatchedFileArgs, regexReadFileArgs, filesOutsideProjects } };
}
