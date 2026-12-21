# Releasing Tapsmith

**Cutting a release (automated).** Run the **Prepare release** workflow from the Actions tab (`.github/workflows/prepare-release.yml`) with a version input of `patch`, `minor`, `major`, or an explicit version like `0.4.0`. It runs `scripts/bump-version.sh` and opens a labelled `Release vX.Y.Z` PR (CI runs on it). Review and merge the PR — merging triggers:

1. **`tag-release.yml`** — reads the version that landed on `main`, tags that commit `vX.Y.Z`, and pushes the tag (over SSH so `release.yml` fires).
2. **`release.yml`** — the existing publish pipeline (triggered by the `v*` tag), which now ends with a **`github-release`** job that creates the GitHub Release with auto-generated notes and dispatches `deploy-website.yml`.
3. **`deploy-website.yml`** — rebuilds the docs site; `website/scripts/sync-releases.mjs` fetches the published releases into the **Changelog** page (in the docs sidebar).

Release notes are grouped by PR label per `.github/release.yml` (Features/Bug Fixes/Docs/Maintenance/Other) and published both on the repo's **Releases** page and the website **Changelog**. Label your PRs (`enhancement`, `bug`, `documentation`, …) to control grouping.

**One-time setup (already done):** a repo **deploy key with write access** whose private half is stored as the secret **`RELEASE_SSH_KEY`**. It's required because the default `GITHUB_TOKEN` cannot trigger further workflow runs — so the release branch (for CI on the PR) and the version tag (for `release.yml`) are pushed over SSH with this key instead. Both automation workflows fail with a clear message if the secret is unset. To rotate: `ssh-keygen -t ed25519 -f k -N ""`, `gh repo deploy-key add k.pub -w -t release-automation`, `gh secret set RELEASE_SSH_KEY < k`, then delete the old deploy key.

**Manual escape hatch:** pushing a `v*` tag by hand (`git tag v0.4.0 && git push --tags`) still triggers `release.yml` directly, which then creates the Release and redeploys the website.

The release workflow (`.github/workflows/release.yml`) builds and publishes:

- **`@tapsmith/core-{darwin,linux}-{arm64,x64}`**: Platform-specific packages containing only the prebuilt `tapsmith-core` binary. Listed as `optionalDependencies` so npm auto-installs only the matching platform.
- **`@tapsmith/agent-ios-simulator-{arm64,x64}`**: Prebuilt iOS simulator agents, one build per supported simulator SDK. Also `optionalDependencies`.
- **`@tapsmith/agent-android`**: Android agent APKs. Listed as an `optionalDependency` of the main package and auto-installed on any platform.
- **`@tapsmith/react-native`**: The in-app reset hooks, installed by users into their app.
- **`tapsmith`**: Main package. Bundles the TypeScript SDK, CLI, proto file (`dist/proto/`), and trace viewer/UI mode web apps.

## Trusted publishing

`release.yml` publishes with [npm trusted publishing](https://docs.npmjs.com/trusted-publishers): no npm token is stored anywhere. Each publish job has `id-token: write`, and `npm publish` swaps the job's GitHub OIDC token for a short-lived publish token, which only works for a package whose npm settings name this repository and `release.yml` as a trusted publisher. Packages published this way get a provenance attestation automatically.

**One-time setup (per package).** A maintainer with 2FA, logged in to npm (`npm login`, with an npm recent enough to have `npm trust`: `npm trust --help`), runs:

```bash
for pkg in @tapsmith/react-native @tapsmith/agent-android \
  @tapsmith/agent-ios-simulator-arm64 @tapsmith/agent-ios-simulator-x64 \
  @tapsmith/core-darwin-arm64 @tapsmith/core-darwin-x64 \
  @tapsmith/core-linux-arm64 @tapsmith/core-linux-x64 \
  "tapsmith"; do
  npm trust github "$pkg" --file release.yml --repository tapsmith/tapsmith --allow-publish
done
```

(or, per package on npmjs.com: **Settings → Trusted Publisher → GitHub Actions**, organization `tapsmith`, repository `tapsmith`, workflow `release.yml`, no environment). `npm trust list <pkg>` shows what is configured.

**Check it without releasing.** Run **Release** from the Actions tab (`gh workflow run release.yml`): a manual run only runs the **Check npm trusted publishing** job, which asks npm for a publish token for every package and lists any it refuses, with the command that fixes each. It builds and publishes nothing.

**On every release** that same check runs alongside the builds, and every publish job waits for it. npm itself does not report a failed token exchange: it falls back to a placeholder token and fails with a misleading `E404 Not Found - PUT`, after the packages before it have published. The check turns that into a failure before anything reaches npm.

**Adding a package.** A new package directory under `npm-packages/` is picked up by the check (`packages/tapsmith/scripts/npm-trust-check.mjs`) automatically, and fails it until the package is set up. npm cannot add a trusted publisher to a package that does not exist yet, so publish an empty placeholder version of it by hand first, from an empty directory (not the package's own: it has no binaries, which are release build artifacts):

```bash
cd "$(mktemp -d)"
npm init -y && npm pkg set name=@tapsmith/<new-package> version=0.0.0-placeholder
npm publish --access public --tag placeholder
```

then run `npm trust github` for it as above. Never hand-publish the release's own version: the publish job would skip it as already published, and the release would ship that empty package.

**Keep install and build steps out of jobs with `id-token: write`.** A dependency's install script running in such a job could request the OIDC token and publish our packages. That is why `tapsmith` and `@tapsmith/react-native` are built and packed in jobs with no id-token permission, and their publish jobs only publish the tarball.
