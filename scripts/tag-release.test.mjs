// Runs tag-release.yml's tagging step the way GitHub does, in a clone of a
// scratch repository whose remote is a folder, with a stub `gh` that records
// what it is asked. What the step did is read from the remote's tags and from
// that record, not from what the step prints.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { load } from "js-yaml";
import { afterEach, describe, expect, it } from "vitest";
import { withoutGitLocation } from "./source-info.mjs";

const read = (name) => load(readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8"));
const WORKFLOW = read("tag-release.yml");
const JOB = WORKFLOW.jobs.tag;
const STEP = JOB.steps.at(-1);

describe("the tagging workflow", () => {
  it("runs once CI has passed on a push to main, and cancels no run", () => {
    expect(WORKFLOW.on).toEqual({ workflow_run: { workflows: [read("ci.yml").name], types: ["completed"], branches: ["main"] } });
    expect(JOB.if).toBe("github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push'");
    expect(WORKFLOW.concurrency).toEqual({ group: "tag-release-${{ github.event.workflow_run.head_sha }}", "cancel-in-progress": false });
  });

  it("reads the commit CI tested, with its first parent, and can write only the tag and the dispatch", () => {
    const checkout = JOB.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout.with).toEqual({ ref: "${{ github.event.workflow_run.head_sha }}", "fetch-depth": 2 });
    expect(WORKFLOW.permissions).toEqual({ contents: "read" });
    expect(Object.keys(WORKFLOW.jobs)).toEqual(["tag"]);
    expect(JOB.permissions).toEqual({ contents: "write", actions: "write" });
    expect(STEP.env).toEqual({ HEAD_SHA: "${{ github.event.workflow_run.head_sha }}", GH_TOKEN: "${{ github.token }}" });
    expect(JOB["timeout-minutes"]).toBeTypeOf("number");
    for (const step of JOB.steps) {
      expect(step["timeout-minutes"]).toBeTypeOf("number");
      if (step.uses !== undefined) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});

// As in the CI workflow's tests, a missing local tool may skip these; on CI the runner has to run them.
const has = (command) => spawnSync(command, ["--version"]).status === 0;
const missingLocally = !process.env.CI && (!has("bash") || !has("jq"));

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A clone with one commit per version, its remote, and the step run at the last commit. */
function repository(...versions) {
  const root = mkdtempSync(join(tmpdir(), "urx-tag-release-test-"));
  roots.push(root);
  const remote = join(root, "remote.git");
  const clone = join(root, "clone");
  const bin = join(root, "bin");
  const calls = join(root, "calls");
  const run = (...args) => {
    const result = spawnSync("git", args, { encoding: "utf8", env: withoutGitLocation(process.env) });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const settings = ["user.name=Test", "user.email=test@example.invalid", "commit.gpgsign=false", "tag.gpgsign=false"].flatMap((setting) => ["-c", setting]);
  const git = (...args) => run("-C", clone, ...settings, ...args);
  run("init", "--quiet", "--bare", remote);
  run("init", "--quiet", clone);
  git("remote", "add", "origin", remote);
  for (const name of ["release-tag.mjs", "version.mjs"]) {
    const copy = join(clone, "scripts", name);
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(new URL(`./${name}`, import.meta.url), copy);
  }
  for (const version of versions) {
    writeFileSync(join(clone, "package.json"), `${JSON.stringify({ name: "urx-cli", type: "module", version })}\n`);
    git("add", "--all");
    git("commit", "--quiet", "--allow-empty", "--message", `version ${version}`);
  }
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), '#!/bin/bash\nprintf \'%s\\n\' "$*" >> "$CALLS"\nif [[ "$1 $2" == "run list" ]]; then echo "$RUNS"; fi\nexit "$GH_STATUS"\n', { mode: 0o755 });
  const head = git("rev-parse", "HEAD");
  return {
    git,
    head,
    remote,
    /** The remote's tags as `git ls-remote` lists them, by name. */
    tags: () => Object.fromEntries(git("ls-remote", "--tags", "origin").split("\n").filter(Boolean).map((line) => line.split("\t").toReversed())),
    step(env = {}) {
      rmSync(calls, { force: true });
      const script = join(root, "step.sh");
      writeFileSync(script, STEP.run);
      const result = spawnSync("bash", ["-e", script], {
        cwd: clone,
        encoding: "utf8",
        env: { ...withoutGitLocation(process.env), PATH: `${bin}${delimiter}${process.env.PATH}`, HEAD_SHA: head, GH_TOKEN: "stub", CALLS: calls, RUNS: "0", GH_STATUS: "0", ...env },
      });
      if (result.error) throw result.error;
      return { status: result.status, stdout: result.stdout, calls: existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [] };
    },
  };
}

const LIST = "run list --workflow release.yml --branch v0.2.0 --json databaseId --jq length";
const DISPATCH = "workflow run release.yml --ref v0.2.0";

describe.skipIf(missingLocally)("the tagging step", { timeout: 30_000 }, () => {
  it("tags the commit whose version moved and starts its release", () => {
    const repo = repository("0.1.0", "0.2.0");
    expect(repo.step()).toMatchObject({ status: 0, calls: [DISPATCH] });
    expect(repo.tags()).toEqual({ "refs/tags/v0.2.0": repo.head });
  });

  it.each([
    ["the version did not move", ["0.1.0", "0.1.0"]],
    ["the commit has no parent", ["0.1.0"]],
  ])("does nothing when %s", (_case, versions) => {
    const repo = repository(...versions);
    expect(repo.step()).toMatchObject({ status: 0, calls: [] });
    expect(repo.tags()).toEqual({});
  });

  it.each([
    ["a version that is not MAJOR.MINOR.PATCH", ["0.1.0", "0.2.0-rc.1"]],
    ["a parent that names no version", [undefined, "0.2.0"]],
  ])("fails before any tag on %s", (_case, versions) => {
    const repo = repository(...versions);
    const result = repo.step();
    expect(result).toMatchObject({ status: 1, calls: [] });
    expect(result.stdout).toContain("::error::");
    expect(repo.tags()).toEqual({});
  });

  it("moves no tag that names another commit, and starts no release", () => {
    const repo = repository("0.1.0", "0.2.0");
    const parent = repo.git("rev-parse", "HEAD^");
    repo.git("push", "--quiet", "origin", `${parent}:refs/tags/v0.2.0`);
    const result = repo.step();
    expect(result).toMatchObject({ status: 1, calls: [] });
    expect(result.stdout).toContain(`::error::v0.2.0 already names ${parent}`);
    expect(repo.tags()).toEqual({ "refs/tags/v0.2.0": parent });
  });

  it.each(["lightweight", "annotated"])("starts the release of its own %s tag only while release.yml has not run on it", (kind) => {
    const repo = repository("0.1.0", "0.2.0");
    repo.git("tag", ...(kind === "annotated" ? ["--annotate", "--message", "v0.2.0"] : []), "v0.2.0");
    repo.git("push", "--quiet", "origin", "refs/tags/v0.2.0");
    const before = repo.tags();
    expect(repo.step()).toMatchObject({ status: 0, calls: [LIST, DISPATCH] });
    expect(repo.step({ RUNS: "1" })).toMatchObject({ status: 0, calls: [LIST] });
    expect(repo.tags()).toEqual(before);
  });

  it("fails without a tag when the remote cannot be read", () => {
    const repo = repository("0.1.0", "0.2.0");
    repo.git("remote", "set-url", "origin", `${repo.remote}-missing`);
    const result = repo.step();
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual([]);
    repo.git("remote", "set-url", "origin", repo.remote);
    expect(repo.tags()).toEqual({});
  });

  it("fails when the dispatch does, and a second attempt starts the release", () => {
    const repo = repository("0.1.0", "0.2.0");
    expect(repo.step({ GH_STATUS: "1" })).toMatchObject({ status: 1, calls: [DISPATCH] });
    expect(repo.tags()).toEqual({ "refs/tags/v0.2.0": repo.head });
    expect(repo.step()).toMatchObject({ status: 0, calls: [LIST, DISPATCH] });
  });
});
