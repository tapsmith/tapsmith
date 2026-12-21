import { defineConfig } from 'vite'
import prefresh from '@prefresh/vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { resolve } from 'node:path'

export default defineConfig({
  plugins: [prefresh(), viteSingleFile()],
  // Vite 8 transforms with Oxc, not esbuild: the automatic runtime from
  // preact/jsx-runtime, matching tsconfig.apps.json.
  oxc: {
    jsx: { runtime: 'automatic', importSource: 'preact' },
  },
  root: resolve(import.meta.dirname, 'src/ui-mode'),
  server: {
    port: 5174,
    strictPort: true,
    cors: true,
    // The UI-mode dev shell (served by the tapsmith CLI on a different port via
    // --ui-dev-url) embeds this dev server's modules cross-origin. Without an
    // explicit origin, Vite emits root-relative asset URLs (e.g. /@fs/.../mark.png)
    // that the browser resolves against the CLI's origin → 404. Pinning the origin
    // makes Vite emit absolute URLs so imported assets load from this dev server.
    origin: 'http://localhost:5174',
  },
  build: {
    outDir: resolve(import.meta.dirname, 'dist/ui-mode'),
    emptyOutDir: false,
    // Inline assets (e.g. the brand logo PNGs) as base64 so the output stays a single HTML file.
    // 10MB is far above our brand assets while guarding against accidentally inlining huge files.
    assetsInlineLimit: 10_000_000,
    rolldownOptions: {
      input: resolve(import.meta.dirname, 'src/ui-mode/index.html'),
    },
  },
})
