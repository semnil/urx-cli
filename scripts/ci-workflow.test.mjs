// Execute the required check's own shell step with the needs context a run
// hands it. Keep one job green when another has no runner.
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import config from "../vitest.config.ts";

const workflow = load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
const { jobs } = workflow;
const gate = jobs["ci-required"];
const typescript = ["typescript-macos", "typescript-windows"];
const packaging = ["package-macos", "package-windows"];
const platforms = [...typescript, ...packaging];
const passed = { result: "success", outputs: { ran: "true" } };
const green = { ...Object.fromEntries(platforms.map((id) => [id, passed])), coverage: { result: "success" } };

it("runs ci-required unconditionally with every platform job and coverage", () => {
  expect(gate.name ?? "ci-required").toBe("ci-required");
  expect(gate.needs.toSorted()).toEqual([...platforms, "coverage"].toSorted());
  expect(gate.if).toBe("always()");
  expect(gate["continue-on-error"]).toBeUndefined();
  expect(gate.steps).toHaveLength(1);
  const [step] = gate.steps;
  expect(step.if).toBeUndefined();
  expect(step["continue-on-error"]).toBeUndefined();
  expect(step.shell).toBe("bash");
  expect(step.env).toEqual({ NEEDS: "${{ toJSON(needs) }}", EVENT: "${{ github.event_name }}" });
});

it.each(platforms)("%s reports its own first step on a single runner, waiting for no other job", (id) => {
  const job = jobs[id];
  expect(job["runs-on"]).toBe(`${id.split("-").at(-1)}-latest`);
  expect(job.needs).toBeUndefined();
  expect(job.strategy?.matrix).toBeUndefined();
  expect(job["continue-on-error"]).toBeUndefined();
  expect(job.outputs.ran).toBe("${{ steps.ran.outputs.ran }}");
  const [first] = job.steps;
  expect(first.if).toBeUndefined();
  expect(first).toMatchObject({ id: "ran", shell: "bash", run: 'echo "ran=true" >> "$GITHUB_OUTPUT"' });
});

it("runs the same steps on both platforms, split between the typescript and the package job", () => {
  for (const [macos, windows] of [typescript, packaging]) expect(jobs[windows].steps).toEqual(jobs[macos].steps);
  const [tests, packages] = [jobs["typescript-macos"].steps, jobs["package-macos"].steps];
  const command = (step) => step.run ?? step.uses;
  // No step runs in both jobs but the setup they start with.
  const both = packages.filter((step) => tests.some((other) => command(other) === command(step)));
  expect(both).toEqual(tests.slice(0, both.length));
});

/** The commands of `steps` that run vitest. */
const testRuns = (steps) => steps.flatMap((step) => (/^pnpm test(:coverage)? /.test(step.run ?? "") ? [step.run] : []));

/** The files of `files` that vitest runs for `run`: those whose path holds one of its filters, less those it excludes. */
function selected(run, files) {
  const words = run.split(" ").slice(2);
  const excluded = words.filter((_, i) => words[i - 1] === "--exclude");
  const filters = words.filter((word, i) => word !== "--exclude" && words[i - 1] !== "--exclude");
  return files.filter((file) => filters.some((filter) => file.includes(filter)) && !excluded.includes(file));
}

it("runs every test file in one job of each platform, the site build's under coverage", () => {
  const files = globSync(config.test.include, { cwd: new URL("..", import.meta.url) }).map((file) => file.replaceAll("\\", "/"));
  const [measured, plain] = testRuns(jobs["typescript-macos"].steps);
  const [scripts] = testRuns(jobs["package-macos"].steps);
  expect(selected(measured, files)).toEqual(selected(plain, files));
  expect(selected(measured, files)).toContain("scripts/build-site.test.mjs");
  expect([...selected(measured, files), ...selected(scripts, files)].toSorted()).toEqual(files.toSorted());
});

it("hands the macOS report to coverage and requires both uploads only on pull requests", () => {
  expect(jobs.coverage.needs).toEqual(["typescript-macos"]);
  const steps = jobs["typescript-macos"].steps;
  expect(steps.find((step) => step.run?.startsWith("pnpm test:coverage ")).if).toBe("runner.os == 'macOS'");
  expect(steps.find((step) => step.run?.startsWith("pnpm test ")).if).toBe("runner.os != 'macOS'");
  const uploads = steps.filter((step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "coverage-macos");
  expect(uploads).toHaveLength(1);
  const [report] = uploads;
  expect(report.if).toBe("runner.os == 'macOS'");
  expect(report.with).toMatchObject({ path: "coverage/lcov.info", "if-no-files-found": "error" });
  const download = jobs.coverage.steps.find((step) => step.uses?.startsWith("actions/download-artifact@"));
  expect(download.with.name).toBe(report.with.name);
  const upload = jobs.coverage.steps.find((step) => step.uses?.startsWith("codecov/codecov-action@"));
  for (const item of [report, jobs.coverage, upload]) {
    expect(item["continue-on-error"]).toBe("${{ github.event_name != 'pull_request' }}");
  }
});

function verdict(event, needs) {
  const proc = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", gate.steps[0].run], {
    env: { ...process.env, EVENT: event, NEEDS: JSON.stringify(needs, null, 2) },
    encoding: "utf8",
  });
  if (proc.error) throw proc.error;
  expect(proc.stderr).toBe("");
  if (proc.status === 1) expect(proc.stdout).toContain("::error::CI did not pass");
  return proc.status;
}

// As in the Dependabot tests, a missing local tool may skip the shell
// cases. On CI the runner must be able to execute them.
const has = (command) => spawnSync(command, ["--version"]).status === 0;
const missingLocally = !process.env.CI && (!has("bash") || !has("jq"));

describe.skipIf(missingLocally).each(["pull_request", "push"])("ci-required on %s", (event) => {
  it("accepts every job successful with evidence of execution", () => {
    expect(verdict(event, green)).toBe(0);
  });

  describe.each(platforms)("%s", (id) => {
    it.each([
      ["abandoned before assignment", { result: "abandoned", outputs: {} }],
      ["abandoned with a stale marker", { ...passed, result: "abandoned" }],
      ["missing job", undefined],
      ["missing result", { outputs: passed.outputs }],
      ["missing outputs", { result: "success" }],
      ["success without ran", { result: "success", outputs: {} }],
      ["success with ran false", { result: "success", outputs: { ran: "false" } }],
      ["failure after starting", { ...passed, result: "failure" }],
      ["cancellation after starting", { ...passed, result: "cancelled" }],
      ["unexpected skip", { result: "skipped", outputs: {} }],
      ["unexpected skip with a marker", { ...passed, result: "skipped" }],
    ])("rejects %s even if every other job passed", (_, job) => {
      expect(verdict(event, { ...green, [id]: job })).toBe(1);
    });
  });

  it.each(["failure", "cancelled", "skipped", "abandoned", undefined])("coverage result %s blocks only a pull request", (result) => {
    expect(verdict(event, { ...green, coverage: { result } })).toBe(event === "pull_request" ? 1 : 0);
  });
});
