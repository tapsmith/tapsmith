export default {
  entry: [
    'src/pages/**/*.{astro,ts}',
    'scripts/*.mjs',
    'functions/**/*.ts',
    'analytics/*.test.mjs',
    // Named by `routeMiddleware` in astro.config.mjs
    'src/starlightRouteData.ts',
  ],
  project: [
    'src/**/*.{astro,ts,mjs,mdx}',
    'scripts/**/*.mjs',
    'functions/**/*.ts',
    'analytics/**/*.{ts,mjs}',
  ],
  // @fontsource/inter: read by file path (require.resolve) for the benchmarks preview image.
  ignoreDependencies: ['tailwindcss', '@fontsource/inter'],
}
