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
  root: resolve(import.meta.dirname, 'src/trace-viewer'),
  build: {
    outDir: resolve(import.meta.dirname, 'dist/trace-viewer'),
    emptyOutDir: false,
    // Inline assets (e.g. the brand logo PNGs) as base64 so the output stays a single HTML file.
    // 10MB is far above our brand assets while guarding against accidentally inlining huge files.
    assetsInlineLimit: 10_000_000,
    rolldownOptions: {
      input: resolve(import.meta.dirname, 'src/trace-viewer/index.html'),
    },
  },
})
