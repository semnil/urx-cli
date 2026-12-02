import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts", "scripts/**/*.test.mjs"],
    // `pnpm test:coverage` (CI, macOS) writes coverage/lcov.info, which ci.yml uploads to Codecov.
    // The integration tests under test/ run the built dist/, in process and in child processes,
    // so the script builds dist/ with source maps first: dist/**/*.js is collected, remapped to
    // src/, and the exclusions apply after the remap, so the report names src/ files only.
    // A branch run both by the unit tests under src/ and through dist/ comes out as two records:
    // scripts/coverage-branches.mjs then rewrites lcov.info from coverage-final.json (the `json`
    // reporter) with one record a branch.
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov", "json"],
      include: ["src/**/*.ts", "dist/**/*.js"],
      // dist/build-info.js is written by scripts/build-info.mjs, not compiled from src/.
      exclude: ["src/**/*.test.ts", "src/**/*.d.ts", "dist/build-info.js"],
      excludeAfterRemap: true,
      autoAttachSubprocess: true,
    },
  },
});
