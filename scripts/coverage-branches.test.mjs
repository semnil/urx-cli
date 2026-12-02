import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { joinBranches, rewriteLcov } from "./coverage-branches.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = fileURLToPath(new URL("./coverage-branches.mjs", import.meta.url));

const at = (line, column, endColumn = null) => ({ start: { line, column }, end: { line, column: endColumn } });
const none = { start: {}, end: {} };
/** A branch record as vitest's json reporter writes it. */
const branch = (type, loc, locations) => ({ type, loc, locations, line: loc.start.line });

// src/x.ts, line 3: `a ? b : c` measured twice, the mapped record ending at an unknown column;
// line 5: `(a ?? b) ?? c`, two branches that start together; line 7: an `if` with no `else`.
const file = {
  path: join(root, "src/x.ts"),
  branchMap: {
    0: branch("cond-expr", at(3, 9, 20), [at(3, 13, 14), at(3, 17, 18)]),
    1: branch("binary-expr", at(5, 2, 20), [at(5, 3, 4), at(5, 18, 19)]),
    2: branch("binary-expr", at(5, 2, 20), [at(5, 3, 4), at(5, 8, 9)]),
    3: branch("if", at(7, 2, 30), [at(7, 2, 30), none]),
    4: branch("cond-expr", at(3, 9), [at(3, 13), at(3, 17)]),
    5: branch("if", at(7, 2), [at(7, 2), none]),
  },
  b: { 0: [5, 2], 1: [1, 0], 2: [0, 1], 3: [4, 0], 4: [0, 0], 5: [0, 3] },
};
const other = { path: join(root, "src/y.ts"), branchMap: { 0: branch("if", at(1, 0, 9), [at(1, 0, 9), none]) }, b: { 0: [1, 0] } };
const coverage = { [file.path]: file, [other.path]: other };

const lcov = [
  "TN:",
  "SF:src/x.ts",
  "FN:1,f",
  "DA:3,7",
  "DA:5,1",
  "DA:7,4",
  "LF:3",
  "LH:3",
  ...Object.entries(file.b).flatMap(([id, arms]) => arms.map((count, arm) => `BRDA:${file.branchMap[id].loc.start.line},${id},${arm},${count}`)),
  "BRF:12",
  "BRH:7",
  "end_of_record",
  "TN:",
  "SF:src/y.ts",
  "DA:1,1",
  "BRDA:1,0,0,1",
  "BRDA:1,0,1,0",
  "BRF:2",
  "BRH:1",
  "end_of_record",
  "",
].join("\n");

describe("the branches of the coverage report", () => {
  it("are one record a branch: the records of one kind at one start with every arm at one start are added together", () => {
    const { keptOf, counts } = joinBranches(file);
    expect(Object.fromEntries(keptOf)).toEqual({ 0: "0", 1: "1", 2: "2", 3: "3", 4: "0", 5: "3" });
    expect(Object.fromEntries(counts)).toEqual({ 0: [5, 2], 1: [1, 0], 2: [0, 1], 3: [4, 3] });
  });

  it("keep apart two branches that start together but whose arms do not, and records of a different arm count", () => {
    const uneven = { ...file, branchMap: { 0: file.branchMap[0], 1: branch("cond-expr", at(3, 9), [at(3, 13), at(3, 17), at(3, 19)]) }, b: { 0: [1, 1], 1: [0, 0, 0] } };
    expect(Object.fromEntries(joinBranches(uneven).keptOf)).toEqual({ 0: "0", 1: "1" });
    expect(Object.fromEntries(joinBranches(file).keptOf)).toMatchObject({ 1: "1", 2: "2" });
  });

  it("rewrite the branch lines and totals of lcov.info and leave every other line as it was", () => {
    const result = rewriteLcov(lcov, coverage, root);
    const lines = result.lcov.split("\n");
    expect(lines.filter((line) => line.startsWith("BRDA:")).slice(0, 8)).toEqual([
      "BRDA:3,0,0,5",
      "BRDA:3,0,1,2",
      "BRDA:5,1,0,1",
      "BRDA:5,1,1,0",
      "BRDA:5,2,0,0",
      "BRDA:5,2,1,1",
      "BRDA:7,3,0,4",
      "BRDA:7,3,1,3",
    ]);
    expect(lines.filter((line) => /^BR[FH]:/.test(line))).toEqual(["BRF:8", "BRH:6", "BRF:2", "BRH:1"]);
    const unchanged = (text) => text.split("\n").filter((line) => !line.startsWith("BR"));
    expect(unchanged(result.lcov)).toEqual(unchanged(lcov));
    expect([result.joined, result.total, result.covered]).toEqual([2, 10, 7]);
  });

  it("leave a file the coverage does not name as it is, and refuse a branch it does not hold", () => {
    const unnamed = lcov.replace("SF:src/y.ts", "SF:src/z.ts");
    expect(rewriteLcov(unnamed, coverage, root).lcov.split("\n").slice(-7)).toEqual(unnamed.split("\n").slice(-7));
    expect(() => rewriteLcov(lcov.replace("BRDA:1,0,0,1", "BRDA:1,9,0,1"), coverage, root)).toThrow("lcov.info names branch 9");
  });
});

describe("node scripts/coverage-branches.mjs", () => {
  let dir = null;
  afterEach(() => {
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it("rewrites lcov.info in the folder it is given and prints the branch totals", () => {
    dir = mkdtempSync(join(tmpdir(), "urx-coverage-branches-"));
    writeFileSync(join(dir, "lcov.info"), lcov);
    writeFileSync(join(dir, "coverage-final.json"), JSON.stringify(coverage));
    const run = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
    expect([run.status, run.stdout, run.stderr]).toEqual([0, "Branches in lcov.info: 70.00% ( 7/10 ), 2 records of a branch measured twice joined\n", ""]);
    expect(readFileSync(join(dir, "lcov.info"), "utf8")).toBe(rewriteLcov(lcov, coverage, root).lcov);
  });

  it("exits 2 without exactly one folder", () => {
    for (const args of [[], [""], ["a", "b"]]) {
      const run = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
      expect([run.status, run.stdout]).toEqual([2, ""]);
    }
  });
});
