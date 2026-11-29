import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts", "scripts/**/*.test.mjs"],
    // `pnpm test:coverage` (CI, macOS) writes coverage/lcov.info, which ci.yml uploads to Codecov.
    // It counts what the tests run of src/ itself: the integration tests under test/ run the
    // built dist/, which is not counted here, even when dist/ is built with source maps.
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/*.d.ts"],
    },
  },
});
