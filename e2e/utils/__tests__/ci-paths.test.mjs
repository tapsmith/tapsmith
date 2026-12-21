import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import picomatch from "picomatch"
import { parse } from "yaml"
import {
  NO_CI_JOB,
  ciFilters,
  e2ePaths,
  githubPathsInclude,
  matchingFilters,
  workflowRuns,
} from "../ci-paths.mjs"

const REPO = resolve(import.meta.dirname, "..", "..", "..")
const workflow = (name) => readFileSync(resolve(REPO, ".github", "workflows", name), "utf8")
const CI_YAML = workflow("ci.yml")
const FILTERS = ciFilters(CI_YAML)
const ANDROID = parse(workflow("e2e-android.yml")).on
const IOS = parse(workflow("e2e-ios.yml")).on

/** What a pull request changing `files` starts: ci.yml's jobs and the device E2E workflows. */
function started(...files) {
  return {
    ci: matchingFilters(FILTERS, files),
    e2eAndroid: workflowRuns(ANDROID.pull_request.paths, files),
    e2eIos: workflowRuns(IOS.pull_request.paths, files),
  }
}

const ALL_JOBS = ["android", "proto-lint", "react-native", "rust", "rust-macos", "test-app", "typescript", "ui-web", "website"]

// ─── The device E2E workflows' path lists ───

test("e2e-android.yml filters pull requests with the shared list; pushes to main run everything", () => {
  assert.deepEqual(ANDROID.pull_request.paths, e2ePaths("android"))
  assert.equal(ANDROID.push.paths, undefined)
  assert.equal(ANDROID.push["paths-ignore"], undefined)
})

test("e2e-ios.yml carries the shared list on both events", () => {
  assert.deepEqual(IOS.pull_request.paths, e2ePaths("ios"))
  assert.deepEqual(IOS.push.paths, e2ePaths("ios"))
})

test("githubPathsInclude follows GitHub's last-match-wins rule", () => {
  const paths = e2ePaths("ios")
  assert.equal(githubPathsInclude(paths, "packages/tapsmith/src/cli.ts"), true)
  assert.equal(githubPathsInclude(paths, "packages/tapsmith/README.md"), false)
  assert.equal(githubPathsInclude(paths, ".github/workflows/ci.yml"), false)
  assert.equal(githubPathsInclude(paths, ".github/workflows/e2e-ios.yml"), true)
  assert.equal(githubPathsInclude(paths, "e2e/tests/hooks-marker.android.test.ts"), false)
  assert.equal(githubPathsInclude(paths, "e2e/tests/typing.ios.test.ts"), true)
})

// ─── ci.yml's changes job ───

// Jobs that run on every event: the filter itself, and this test, which has to
// run on changes no filter matches (a new top-level directory).
const UNGATED = ["changes", "path-filters"]

test("every other ci.yml job is gated on its own filter, and pushes run them all", () => {
  const { jobs } = parse(CI_YAML)
  for (const id of UNGATED) {
    assert.equal(jobs[id].if, undefined, `${id}: if`)
    assert.equal(jobs[id].needs, undefined, `${id}: needs`)
  }
  const gated = Object.keys(jobs).filter((id) => !UNGATED.includes(id)).sort()
  assert.deepEqual(gated, ALL_JOBS)
  assert.deepEqual(Object.keys(FILTERS).sort(), ALL_JOBS)
  for (const id of gated) {
    assert.deepEqual([jobs[id].needs].flat(), ["changes"], `${id}: needs`)
    assert.equal(
      jobs[id].if,
      `github.event_name != 'pull_request' || needs.changes.outputs.${id} == 'true'`,
      `${id}: if`,
    )
    assert.equal(jobs.changes.outputs[id], `\${{ steps.filter.outputs.${id} }}`, `changes.outputs.${id}`)
  }
})

test("a change to ci.yml itself runs every job", () => {
  assert.deepEqual(started(".github/workflows/ci.yml").ci, ALL_JOBS)
})

test("the path-filters job runs this test file", () => {
  const { steps } = parse(CI_YAML).jobs["path-filters"]
  assert.ok(steps.some((step) => step["working-directory"] === "e2e" && /node --test utils\/__tests__\/ci-paths\.test\.mjs/.test(step.run ?? "")))
})

// NUL-separated: default `git ls-files` octal-quotes non-ASCII names ("docs/\346...md").
function trackedFiles(cwd) {
  return execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean)
}

test("tracked file names are read unquoted, including non-ASCII ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-paths-ls-"))
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir })
    mkdirSync(join(dir, "docs"))
    writeFileSync(join(dir, "docs", "日本語.md"), "x")
    execFileSync("git", ["add", "."], { cwd: dir })
    assert.deepEqual(trackedFiles(dir), ["docs/日本語.md"])
    assert.deepEqual(started("docs/日本語.md"), { ci: ["typescript", "website"], e2eAndroid: false, e2eIos: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("every tracked file starts a ci.yml job or is listed in NO_CI_JOB", () => {
  const tracked = trackedFiles(REPO)
  assert.ok(tracked.length > 1000, `git ls-files found ${tracked.length} files`)
  const unlisted = picomatch(NO_CI_JOB, { dot: true })
  const unclassified = tracked.filter((file) => matchingFilters(FILTERS, [file]).length === 0 && !unlisted(file))
  assert.deepEqual(unclassified, [], "add these paths to a ci.yml filter, or to NO_CI_JOB with the reason")
})

// ─── What typical pull requests start ───

test("a website-only change starts the website job (and typescript for the sources its tests read), no E2E", () => {
  assert.deepEqual(started("website/scripts/sync-docs.mjs", "website/package.json"), {
    ci: ["website"],
    e2eAndroid: false,
    e2eIos: false,
  })
  // no-ticket-refs.test.ts and cli-docs.test.ts read the site's pages and sources.
  assert.deepEqual(started("website/src/pages/index.astro", "website/astro.config.mjs"), {
    ci: ["typescript", "website"],
    e2eAndroid: false,
    e2eIos: false,
  })
})

test("a docs-only change starts website and typescript, no E2E", () => {
  assert.deepEqual(started("docs/locators.md", "docs/images/trace.png"), {
    ci: ["typescript", "website"],
    e2eAndroid: false,
    e2eIos: false,
  })
})

test("an SDK change starts typescript, ui-web and both E2E workflows", () => {
  assert.deepEqual(started("packages/tapsmith/src/cli.ts"), {
    ci: ["typescript", "ui-web"],
    e2eAndroid: true,
    e2eIos: true,
  })
})

test("a daemon change starts both Rust jobs, typescript and both E2E workflows", () => {
  assert.deepEqual(started("packages/tapsmith-core/src/main.rs"), {
    ci: ["rust", "rust-macos", "typescript"],
    e2eAndroid: true,
    e2eIos: true,
  })
})

test("a proto change starts every job that compiles or reads it, and both E2E workflows", () => {
  assert.deepEqual(started("proto/tapsmith.proto"), {
    ci: ["android", "proto-lint", "rust", "rust-macos", "typescript", "ui-web"],
    e2eAndroid: true,
    e2eIos: true,
  })
})

test("agent changes start their own platform's jobs", () => {
  assert.deepEqual(started("agent/app/src/main/kotlin/dev/tapsmith/agent/ElementFinder.kt"), {
    ci: ["android", "typescript"],
    e2eAndroid: true,
    e2eIos: false,
  })
  assert.deepEqual(started("ios-agent/TapsmithAgent/RoleName.swift"), {
    ci: ["rust-macos", "typescript"],
    e2eAndroid: false,
    e2eIos: true,
  })
})

test("test-app, React Native hooks and e2e changes start both E2E workflows", () => {
  assert.deepEqual(started("test-app/app/index.tsx"), { ci: ["test-app"], e2eAndroid: true, e2eIos: true })
  assert.deepEqual(started("packages/tapsmith-react-native/src/enabled.ts"), {
    ci: ["react-native", "test-app", "typescript"],
    e2eAndroid: true,
    e2eIos: true,
  })
  assert.deepEqual(started("e2e/tests/app-state.test.ts"), { ci: ["typescript"], e2eAndroid: true, e2eIos: true })
  assert.deepEqual(started("e2e/tests/typing.ios.test.ts"), { ci: ["typescript"], e2eAndroid: false, e2eIos: true })
  assert.deepEqual(started("e2e/tests/hooks-marker.android.test.ts"), {
    ci: ["typescript"],
    e2eAndroid: true,
    e2eIos: false,
  })
})

test("markdown and site config that the SDK's docs tests read start typescript", () => {
  // cli-docs.test.ts, no-ticket-refs.test.ts and docs-workflows.test.ts read these.
  for (const file of [
    "tools/promo/README.md",
    "web-tests/README.md",
    ".github/releasing.md",
    ".github/actionlint.yaml",
    "website/README.md",
    "website/astro.config.mjs",
    ".claude/skills/review-loop/SKILL.md",
    "README.md",
  ]) {
    assert.ok(started(file).ci.includes("typescript"), file)
  }
})

test("web-tests, benchmark results and promo changes start only their own jobs", () => {
  assert.deepEqual(started("web-tests/ui-mode/run.spec.ts"), { ci: ["ui-web"], e2eAndroid: false, e2eIos: false })
  assert.deepEqual(started("benchmarks/results/2026-12-01.json"), { ci: ["website"], e2eAndroid: false, e2eIos: false })
  assert.deepEqual(started("tools/promo/film/index.html"), { ci: [], e2eAndroid: false, e2eIos: false })
})

test("a device workflow change runs that workflow and the E2E helper tests that read it", () => {
  assert.deepEqual(started(".github/workflows/e2e-android.yml"), { ci: ["typescript"], e2eAndroid: true, e2eIos: false })
  assert.deepEqual(started(".github/workflows/e2e-ios.yml"), { ci: ["typescript"], e2eAndroid: false, e2eIos: true })
})

test("a shared SDK test fixture runs every job whose tests read it", () => {
  // Replayed by the Android and iOS agents' unit tests (rust-macos runs the iOS ones).
  assert.deepEqual(started("packages/tapsmith/src/__tests__/fixtures/label-conformance.json").ci, [
    "android",
    "rust",
    "rust-macos",
    "typescript",
    "ui-web",
  ])
  // include_str! in packages/tapsmith-core/src/ios/device.rs.
  assert.ok(started("packages/tapsmith/src/__tests__/fixtures/devicectl-list-devices-xcode27.json").ci.includes("rust"))
})
