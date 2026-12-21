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
  // Font packages read by file path: @fontsource/inter by require.resolve for the benchmarks
  // preview image, the @fontsource-variable ones by the `fonts` setting in astro.config.mjs.
  ignoreDependencies: [
    'tailwindcss',
    '@fontsource/inter',
    '@fontsource-variable/inter',
    '@fontsource-variable/jetbrains-mono',
  ],
}
