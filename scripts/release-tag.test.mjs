import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { releaseTagProblem } from "./release-tag.mjs";
import { canonicalVersion } from "./version.mjs";

const script = fileURLToPath(new URL("./release-tag.mjs", import.meta.url));
const version = canonicalVersion(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

describe("a release tag", () => {
  it("is `v` followed by the version the root package.json names, and nothing else", () => {
    expect(releaseTagProblem("v0.1.0", "0.1.0")).toBeNull();
    for (const tag of ["0.1.0", "v0.1", "v0.1.0-rc1", "v0.1.0.1", "v0.2.0", "V0.1.0", "v00.1.0", " v0.1.0"]) {
      expect(releaseTagProblem(tag, "0.1.0")).toBe(`${tag} is not a release tag of this commit: its release tag is v0.1.0, from the root package.json`);
    }
  });

  it("is answered on standard output, declined on standard error, and a wrong call exits 2", () => {
    const accepted = run(`v${version}`);
    expect([accepted.status, accepted.stdout, accepted.stderr]).toEqual([0, `${version}\n`, ""]);
    const declined = run(`v${version}.0`);
    expect([declined.status, declined.stdout]).toEqual([1, ""]);
    expect(declined.stderr).toContain(`its release tag is v${version}`);
    for (const args of [[], [""], ["v1.0.0", "v1.0.0"]]) {
      const wrong = run(...args);
      expect([wrong.status, wrong.stdout]).toEqual([2, ""]);
    }
  });
});
