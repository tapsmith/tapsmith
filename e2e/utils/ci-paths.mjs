/**
 * Which workflows and CI jobs a pull request's changed files start. GitHub
 * can't share one path list between workflows, so the lists live in the
 * workflow files and this module holds what they must agree on. Its test
 * (`utils/__tests__/ci-paths.test.mjs`, run by ci.yml's ungated
 * `path-filters` job on every pull request) fails when they drift apart, when a tracked file is not classified by any
 * CI job on purpose, or when a typical change starts the wrong jobs.
 *
 *   - The device E2E workflows (`e2e-android.yml`, `e2e-ios.yml`) take every
 *     path, then exclude what cannot reach a device run. Their `paths` lists
 *     must equal `e2ePaths(<platform>)`.
 *   - `ci.yml`'s jobs can't use `paths`, so its `changes` job runs
 *     dorny/paths-filter and each job runs on its own filter's output. Those
 *     filters are inclusion lists, so a new top-level directory starts no job
 *     until it is added to one, or to `NO_CI_JOB` below.
 */

import picomatch from "picomatch"
import { parse } from "yaml"

/** Paths no device E2E run can see: docs, the website, tooling, other workflows. */
export const SHARED_E2E_EXCLUSIONS = [
  "!**.md",
  "!docs/**",
  "!website/**",
  "!tools/**",
  "!web-tests/**",
  "!npm-packages/**",
  "!benchmarks/**",
  "!plugins/**",
  "!.claude/**",
  "!.agents/**",
  "!.claude-plugin/**",
  "!.cursor-plugin/**",
  "!.githooks/**",
  "!.vscode/**",
  "!LICENSE",
  "!DCO",
]

/** Paths only the Android run reads, so the iOS workflow excludes them. */
export const ANDROID_ONLY = [
  "!agent/**",
  "!e2e/**/*.android.test.ts",
  "!e2e/tapsmith.config.android*.mjs",
]

/** Paths only an iOS run reads, so the Android workflow excludes them. */
export const IOS_ONLY = [
  "!ios-agent/**",
  "!native-ios-test-app/**",
  "!e2e/native-ios/**",
  "!e2e/**/*.ios.test.ts",
  "!e2e/tapsmith.config.ios*.mjs",
  "!e2e/tapsmith.config.native-ios.mjs",
]

/**
 * The `paths` list a device E2E workflow must carry: everything, minus the
 * shared exclusions and the other platform's paths, minus every other
 * workflow file (a later positive pattern re-includes its own).
 *
 * @param {"android" | "ios"} platform
 * @returns {string[]}
 */
export function e2ePaths(platform) {
  return [
    "**",
    ...SHARED_E2E_EXCLUSIONS,
    ...(platform === "android" ? IOS_ONLY : ANDROID_ONLY),
    "!.github/**",
    `.github/workflows/e2e-${platform}.yml`,
  ]
}

/**
 * Tracked paths that start no `ci.yml` job, each on purpose. A file that no
 * filter matches and that is not listed here fails the test, so a new
 * top-level directory gets classified when it is added.
 */
export const NO_CI_JOB = [
  // The cross-framework benchmark is not in CI (benchmarks/README.md); its
  // results/ feed the website and are in the website filter.
  "benchmarks/**",
  // The plain SwiftUI fixture is not in CI yet (CLAUDE.md).
  "native-ios-test-app/**",
  // The promo pipeline has its own workflow (promo-video.yml); the typescript
  // filter takes tools/**/*.md, which cli-docs.test.ts reads.
  "tools/**",
  // Other workflows and repo settings have their own triggers. The typescript
  // filter takes .github/**/*.md, actionlint.yaml and the device E2E
  // workflows (its E2E helper tests read them); every filter takes ci.yml.
  ".github/**",
  // Local developer settings.
  ".githooks/**",
  ".vscode/**",
]

// GitHub's `paths` filters treat `**.md` as "any .md file at any depth";
// picomatch reads a `**` that shares a segment with other text as `*`.
const githubGlob = (pattern) => pattern.replace(/^\*\*(?=[^/])/, "**/*")

/**
 * Whether a workflow `on.<event>.paths` list includes `file`, the way GitHub
 * evaluates it: patterns in order, the last one that matches decides, and a
 * `!` pattern excludes.
 *
 * @param {string[]} patterns
 * @param {string} file repo-relative path
 * @returns {boolean}
 */
export function githubPathsInclude(patterns, file) {
  let included = false
  for (const raw of patterns) {
    const negated = raw.startsWith("!")
    const glob = githubGlob(negated ? raw.slice(1) : raw)
    if (picomatch(glob, { dot: true })(file)) included = !negated
  }
  return included
}

/**
 * Whether a workflow with this `paths` list runs for a change to `files`.
 *
 * @param {string[]} patterns
 * @param {string[]} files
 * @returns {boolean}
 */
export function workflowRuns(patterns, files) {
  return files.some((file) => githubPathsInclude(patterns, file))
}

/**
 * The dorny/paths-filter filters of `ci.yml`'s `changes` job, each flattened
 * to its patterns (the filters share their `.github/workflows/ci.yml` entry
 * through a YAML alias, which the action flattens the same way).
 *
 * @param {string} ciYaml the text of .github/workflows/ci.yml
 * @returns {Record<string, string[]>}
 */
export function ciFilters(ciYaml) {
  const step = parse(ciYaml).jobs.changes.steps.find((s) => String(s.uses ?? "").startsWith("dorny/paths-filter@"))
  if (!step) throw new Error("ci.yml: the changes job has no dorny/paths-filter step")
  /** @type {Record<string, unknown>} */
  const raw = parse(step.with.filters)
  return Object.fromEntries(Object.entries(raw).map(([name, patterns]) => [name, [patterns].flat(Infinity)]))
}

/**
 * The filters that match any of `files`, as dorny/paths-filter decides with
 * its default `some` quantifier: picomatch with `dot: true`, any pattern.
 *
 * @param {Record<string, string[]>} filters
 * @param {string[]} files
 * @returns {string[]} sorted filter names
 */
export function matchingFilters(filters, files) {
  return Object.entries(filters)
    .filter(([, patterns]) => {
      const isMatch = picomatch(patterns, { dot: true })
      return files.some((file) => isMatch(file))
    })
    .map(([name]) => name)
    .sort()
}
