export default {
  entry: ['src/pages/**/*.astro', 'scripts/*.mjs', 'functions/**/*.ts', 'analytics/*.test.mjs'],
  project: [
    'src/**/*.{astro,ts,mjs}',
    'scripts/**/*.mjs',
    'functions/**/*.ts',
    'analytics/**/*.{ts,mjs}',
  ],
  ignoreDependencies: ['tailwindcss'],
}
