import codspeedPlugin from "@codspeed/vitest-plugin"
import { defineConfig } from "vitest/config"

// Benchmarks run the tsc output in dist/, the same JavaScript the action's
// image runs. Vite's module runner is off because it turns every import into
// a getter, and that overhead would dominate the cross-module calls in the
// hot loops.
export default defineConfig({
  plugins: [codspeedPlugin()],
  test: {
    environment: "node",
    experimental: { viteModuleRunner: false },
    benchmark: {
      include: ["dist/benchmarks/**/*.bench.js"],
    },
  },
})
