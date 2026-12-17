// The workflow that publishes the command reference: what starts it, what its
// jobs hold, and the command its site step runs on a tag and on a branch.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

const workflow = load(readFileSync(new URL("../.github/workflows/pages.yml", import.meta.url), "utf8"));
const { build, deploy } = workflow.jobs;

it("runs when a person publishes a release and on a dispatch, and on nothing else", () => {
  expect(workflow.on).toEqual({ release: { types: ["published"] }, workflow_dispatch: null });
});

it("gives the right to publish to the job that runs no repository code", () => {
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(build.permissions).toBeUndefined();
  expect(deploy.permissions).toEqual({ pages: "write", "id-token": "write" });
  expect(deploy.needs).toBe("build");
  expect(deploy.environment.name).toBe("github-pages");
  expect(deploy.steps.map(({ uses }) => uses?.split("@")[0])).toEqual(["actions/deploy-pages"]);
});

it("publishes what the site build writes, after building the command it describes", () => {
  const commands = build.steps.map(({ run, uses }) => run ?? uses.split("@")[0]);
  expect(commands.slice(-3)).toEqual(["pnpm build", expect.stringContaining("node scripts/build-site.mjs"), "actions/upload-pages-artifact"]);
  expect(build.steps.at(-1).with).toEqual({ path: "dist-site" });
});

it("pins every action to a commit, and limits the time of each job and each step that fetches", () => {
  for (const job of [build, deploy]) {
    expect(job["timeout-minutes"]).toBeTypeOf("number");
    for (const { uses } of job.steps) if (uses !== undefined) expect(uses).toMatch(/@[0-9a-f]{40}$/);
  }
  for (const step of build.steps.filter(({ uses, run }) => uses !== undefined || run.startsWith("pnpm install"))) expect(step["timeout-minutes"]).toBeTypeOf("number");
});

// As in the other workflow tests, a missing local bash may skip the shell cases; on CI it must run them.
const missingLocally = !process.env.CI && spawnSync("bash", ["--version"]).status !== 0;

describe.skipIf(missingLocally)("the site step", () => {
  const step = build.steps.find(({ id }) => id === "site");
  const given = (tag) => {
    const proc = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", `node() { printf '%s\\n' "$@"; }\n${step.run}`], {
      env: { ...process.env, TAG: tag },
      encoding: "utf8",
    });
    if (proc.error) throw proc.error;
    expect(proc.stderr).toBe("");
    return proc.stdout.trimEnd().split("\n");
  };

  it("names the release on a tag, and none on a branch", () => {
    expect(step.env).toEqual({ TAG: "${{ github.ref_type == 'tag' && github.ref_name || '' }}" });
    expect(given("v1.2.3")).toEqual(["scripts/build-site.mjs", "--release", "v1.2.3"]);
    expect(given("")).toEqual(["scripts/build-site.mjs"]);
  });
});
