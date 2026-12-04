import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['src/__tests__/**/*.test.ts'],
    // The runner's tests drive fake devices through the real run path; keep
    // the shared telemetry client inert so no unit test ever touches the
    // network. telemetry.test.ts builds its own client with an explicit env.
    // CLAUDE_CONFIG_DIR: never read the developer's real Claude Code plugin
    // registry (agent-plugins.ts installedPluginAgents).
    env: { TAPSMITH_TELEMETRY: '0', CLAUDE_CONFIG_DIR: '/nonexistent/tapsmith-test-claude-config' },
    // A device-claims registry per worker (see the file).
    setupFiles: ['src/__tests__/setup-claims-dir.ts'],
  },
});
