import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";

const SRC = fileURLToPath(new URL("./src/", import.meta.url));
const DIST = fileURLToPath(new URL("./dist/", import.meta.url));

/**
 * Under coverage, a test that imports a module of src/ runs the one tsc built into dist/, as
 * the tests under test/ do: src/ is then measured one way, through dist/ and its source maps.
 * Measured both ways, as the TypeScript itself and through dist/, a branch comes out as two
 * records that rarely agree on where it and its arms end, and the counts vitest gives the
 * mapped one when both ways ran can be another range's, an arm never taken among them.
 * src/build-info.ts stays as it is: dist/build-info.js is written by scripts/build-info.mjs.
 */
const srcAsDist = (): Plugin => ({
  name: "urx-src-as-dist",
  enforce: "pre",
  async resolveId(source, importer, options) {
    const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
    const id = resolved?.id;
    if (id === undefined || !id.startsWith(SRC) || !id.endsWith(".ts") || id.endsWith(".test.ts") || id.endsWith(".d.ts")) return null;
    const module = id.slice(SRC.length, -".ts".length);
    return module === "build-info" ? null : `${DIST}${module}.js`;
  },
});

const coverage = process.argv.some((arg) => arg === "--coverage" || arg.startsWith("--coverage."));

export default defineConfig({
  plugins: coverage ? [srcAsDist()] : [],
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts", "scripts/**/*.test.mjs"],
    // `pnpm test:coverage` (CI, macOS) writes coverage/lcov.info, which ci.yml uploads to Codecov.
    // The integration tests under test/ run the built dist/, in process and in child processes,
    // so the script builds dist/ with source maps first: dist/**/*.js is collected, remapped to
    // src/, and the exclusions apply after the remap, so the report names src/ files only.
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov"],
      include: ["src/**/*.ts", "dist/**/*.js"],
      // dist/build-info.js is written by scripts/build-info.mjs, not compiled from src/.
      exclude: ["src/**/*.test.ts", "src/**/*.d.ts", "dist/build-info.js"],
      excludeAfterRemap: true,
      autoAttachSubprocess: true,
    },
  },
});
