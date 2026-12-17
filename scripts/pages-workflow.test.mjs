// The workflow that publishes the command reference: what starts it, what its
// jobs hold, the dispatch a release makes, and the command its site step runs
// with a release tag and without one.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

const workflow = load(readFileSync(new URL("../.github/workflows/pages.yml", import.meta.url), "utf8"));
const { release, build, deploy } = workflow.jobs;

it("runs when a person publishes a release and on a dispatch, and on nothing else", () => {
  expect(workflow.on).toEqual({ release: { types: ["published"] }, workflow_dispatch: { inputs: { tag: { description: expect.any(String), type: "string" } } } });
});

it("deploys from a dispatch alone, which a release makes without being cancelled by it", () => {
  expect(release.if).toBe("github.event_name == 'release'");
  expect(build.if).toBe("github.event_name == 'workflow_dispatch'");
  expect(workflow.concurrency.group).toContain("github.event_name");
});

it("gives the right to publish to the job that runs no repository code", () => {
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(release.permissions).toEqual({ actions: "write" });
  expect(release.steps.map(({ uses }) => uses)).toEqual([undefined]);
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
  for (const job of [release, build, deploy]) {
    expect(job["timeout-minutes"]).toBeTypeOf("number");
    for (const { uses } of job.steps) if (uses !== undefined) expect(uses).toMatch(/@[0-9a-f]{40}$/);
  }
  for (const step of build.steps.filter(({ uses, run }) => uses !== undefined || run.startsWith("pnpm install"))) expect(step["timeout-minutes"]).toBeTypeOf("number");
});

// As in the other workflow tests, a missing local bash may skip the shell cases; on CI it must run them.
const missingLocally = !process.env.CI && spawnSync("bash", ["--version"]).status !== 0;

describe.skipIf(missingLocally)("a step's command", () => {
  /** The arguments a step gives `program`. */
  const given = (program, step, env) => {
    const proc = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", `${program}() { printf '%s\\n' "$@"; }\n${step.run}`], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    if (proc.error) throw proc.error;
    expect(proc.stderr).toBe("");
    return proc.stdout.trimEnd().split("\n");
  };

  it("starts this workflow on main with the published release's tag", () => {
    const [step] = release.steps;
    expect(step.env.TAG).toBe("${{ github.event.release.tag_name }}");
    expect(given("gh", step, { TAG: "v1.2.3", GITHUB_REPOSITORY: "owner/name" })).toEqual(["workflow", "run", "pages.yml", "--repo", "owner/name", "--ref", "main", "--raw-field", "tag=v1.2.3"]);
  });

  it("builds the pages of the tag a dispatch gives, or without one of the run's own commit", () => {
    expect(build.steps[0].with.ref).toBe("${{ inputs.tag && format('refs/tags/{0}', inputs.tag) || github.sha }}");
    const step = build.steps.find(({ id }) => id === "site");
    expect(step.env).toEqual({ TAG: "${{ inputs.tag }}" });
    expect(given("node", step, { TAG: "v1.2.3" })).toEqual(["scripts/build-site.mjs", "--release", "v1.2.3"]);
    expect(given("node", step, { TAG: "" })).toEqual(["scripts/build-site.mjs"]);
  });
});
