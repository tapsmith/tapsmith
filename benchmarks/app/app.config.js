// app.json holds the app's config. BENCH_DETOX=1 adds Detox's native test hooks, for the one
// tool that needs an instrumented build (build.sh builds both variants).
module.exports = ({ config }) => {
  if (process.env.BENCH_DETOX !== "1") return config
  return {
    ...config,
    plugins: [...(config.plugins ?? []), ["@config-plugins/detox", { subdomains: ["10.0.2.2", "localhost"] }]],
  }
}
