// One record for each branch in coverage/lcov.info, the report ci.yml uploads
// to Codecov. `pnpm test:coverage` measures src/ two ways: the unit tests
// under src/ run the TypeScript sources, and the integration tests under test/
// run dist/, whose coverage is mapped back to src/ through tsc's source maps.
// A branch measured both ways comes out of the mapping as two records, as the
// two ways rarely agree on where the branch ends (the mapped one often ends at
// an unknown column), and the report then counts it twice: a branch both arms
// of which one way ran stays partial when the other way never reached it.
// This joins the records of one file that are the same branch, the same kind
// at the same start with every arm at the same start, adding their counts, and
// rewrites the lcov report's branch lines and branch totals from them. Two
// branches that start together but whose arms do not (`(a ?? b) ?? c`) stay
// apart, as do records whose start the mapping moved.
//
// Usage: node scripts/coverage-branches.mjs <coverage dir>
//   reads <coverage dir>/coverage-final.json (vitest's `json` reporter) and
//   rewrites <coverage dir>/lcov.info in place; prints the branch totals.

import { readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Where a branch or an arm starts, or "" for an arm with no place of its own (an `if` with no `else`). */
const startOf = (location) => (location?.start?.line === undefined ? "" : `${location.start.line}:${location.start.column}`);

/** The key two records of one branch share: its kind, its start and the start of every arm. */
const branchKey = (branch, armCount) =>
  [branch.type, startOf(branch.loc), armCount, ...branch.locations.map(startOf)].join("|");

/**
 * The branch records of one file, as istanbul's file coverage holds them
 * (`branchMap` and `b`), joined into one per branch: a map from every record's
 * id to the id kept for its branch, and the counts of each kept id.
 */
export function joinBranches(fileCoverage) {
  const keptBy = new Map();
  const keptOf = new Map();
  const counts = new Map();
  for (const [id, branch] of Object.entries(fileCoverage.branchMap)) {
    const arms = fileCoverage.b[id];
    const key = branchKey(branch, arms.length);
    const kept = keptBy.get(key);
    if (kept === undefined) {
      keptBy.set(key, id);
      keptOf.set(id, id);
      counts.set(id, [...arms]);
    } else {
      keptOf.set(id, kept);
      const sum = counts.get(kept);
      arms.forEach((count, arm) => (sum[arm] += count));
    }
  }
  return { keptOf, counts };
}

/**
 * `lcov` with each file's branch lines (BRDA) and branch totals (BRF, BRH)
 * written from its joined records, every other line as it was. A file the
 * coverage does not name is left as it is.
 */
export function rewriteLcov(lcov, coverage, root) {
  // lcov.info names a file relative to the root with the platform's separator; both sides are compared with `/`.
  const slashed = (path) => path.split(sep).join("/");
  const byPath = new Map(Object.values(coverage).map((file) => [slashed(relative(root, file.path)), file]));
  const out = [];
  let joined = null;
  let records = 0;
  let total = 0;
  let covered = 0;
  for (const line of lcov.split("\n")) {
    if (line.startsWith("SF:")) {
      const file = byPath.get(slashed(line.slice(3)));
      joined = file === undefined ? null : joinBranches(file);
      out.push(line);
      continue;
    }
    if (joined === null) {
      out.push(line);
      continue;
    }
    if (line.startsWith("BRDA:")) {
      const [lineNumber, id, arm] = line.slice(5).split(",");
      const kept = joined.keptOf.get(id);
      if (kept === undefined) throw new Error(`lcov.info names branch ${id}, which coverage-final.json does not hold`);
      if (kept !== id) {
        if (Number(arm) === 0) records += 1;
        continue;
      }
      const count = joined.counts.get(id)[Number(arm)];
      out.push(`BRDA:${lineNumber},${id},${arm},${count}`);
      total += 1;
      if (count > 0) covered += 1;
      continue;
    }
    if (line.startsWith("BRF:")) {
      out.push(`BRF:${[...joined.counts.values()].reduce((sum, arms) => sum + arms.length, 0)}`);
      continue;
    }
    if (line.startsWith("BRH:")) {
      out.push(`BRH:${[...joined.counts.values()].reduce((sum, arms) => sum + arms.filter((count) => count > 0).length, 0)}`);
      continue;
    }
    out.push(line);
  }
  return { lcov: out.join("\n"), joined: records, total, covered };
}

function main(argv) {
  if (argv.length !== 1 || argv[0] === "") {
    process.stderr.write("usage: node scripts/coverage-branches.mjs <coverage dir>\n");
    return 2;
  }
  const root = fileURLToPath(new URL("../", import.meta.url));
  const lcovPath = join(argv[0], "lcov.info");
  const coverage = JSON.parse(readFileSync(join(argv[0], "coverage-final.json"), "utf8"));
  const result = rewriteLcov(readFileSync(lcovPath, "utf8"), coverage, root);
  writeFileSync(lcovPath, result.lcov);
  const share = result.total === 0 ? 100 : (100 * result.covered) / result.total;
  process.stdout.write(
    `Branches in lcov.info: ${share.toFixed(2)}% ( ${result.covered}/${result.total} ), ${result.joined} records of a branch measured twice joined\n`,
  );
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
