// Holds where release.yml lets the signing material and the token that can
// write go. The signing jobs hold the Developer ID certificate, its password
// and the notarization credentials; this file holds that no build code runs
// in them, so none of it can read the material or leave something behind for
// the step that holds it. Steps of one job share a workspace, an install and
// an environment; separate jobs start from separate runners and share only
// what is handed over as an artifact.
//
// The rules, each a property of the workflow:
//   - the workflow grants read alone, and only `release` grants a write
//     (contents: write), which runs no repository code and no build;
//   - only the signing jobs and `signing-material` name a secret, and none of
//     them in a job-level or workflow-level `env`; `signing-material` runs
//     its check alone, with no action;
//   - those jobs, and no other, name the `release` environment, on a tag only:
//     its deployment rule admits `v*` tags alone, so a job that named it on a
//     branch would not start;
//   - a signing job checks out without submodules and keeps no token in the
//     git configuration, restores no cache, uses no action but the checkout,
//     setup-node and the artifact actions, runs no build, test or install, runs
//     no node script but scripts/sign-macos.mjs and no bash script but
//     scripts/signing-keychain.sh and scripts/unpack-handoff.sh, and names a
//     secret only in the keychain and signing steps;
//   - a signing job signs with the identity the keychain step names, made
//     only when the signing material is set, and ad hoc only when it is not:
//     no step's env names the identity, whose secret may be unset;
//   - a signing job takes what it is handed outside the checkout: it downloads
//     into the runner's temporary folder, unpacks a tar file only with
//     scripts/unpack-handoff.sh, and signs there, so nothing a compile job
//     packed can replace the scripts it runs;
//   - the macOS jobs hand their outputs on in order, each job needing the one
//     before it and downloading the artifact it uploads, and `release`
//     downloads the signed files and the Windows setup;
//   - every job has a timeout, and every action is pinned to a commit.
//
// Every rule is also shown the arrangement it refuses, made by changing the
// real workflow: a rule that only ever sees good input can be one that never
// fires.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { runBlock } from "./workflow-block.test-util.mjs";

const TEXT = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const WORKFLOW = load(TEXT);

const SIGNING = ["macos-sign-programs", "macos-sign-installer", "macos-sign-image"];
/** The macOS jobs in the order they hand their outputs on, and the artifact each uploads. */
const CHAIN = [
  ["macos-compile", "macos-release"],
  ["macos-sign-programs", "macos-release-signed"],
  ["macos-package", "macos-installer"],
  ["macos-sign-installer", "macos-installer-signed"],
  ["macos-distribute", "macos-distribution"],
  ["macos-sign-image", "macos-distribution-signed"],
];
const ACTIONS = ["actions/checkout", "actions/setup-node", "actions/download-artifact", "actions/upload-artifact"];

/** The environment that keeps the signing material, named on a tag's run and on no other. */
const ENVIRONMENT = "${{ github.ref_type == 'tag' && 'release' || '' }}";

const namesSecret = (value) => /\bsecrets\./.test(JSON.stringify(value ?? null)) || value === "inherit";
const needsOf = (job) => [job.needs ?? []].flat();
const action = (step) => step.uses?.split("@")[0];
const downloads = (job) => (job.steps ?? []).filter((step) => action(step) === "actions/download-artifact").map((step) => step.with?.name);
const uploads = (job) => (job.steps ?? []).filter((step) => action(step) === "actions/upload-artifact").map((step) => step.with?.name);
/** Each command a `run` block starts, one per line or after `&&`, `;` or `|`. */
const commands = (run) =>
  (run ?? "")
    .split(/\n|&&|;|\|/)
    .map((part) => part.trim())
    .filter((part) => part !== "" && !part.startsWith("#"));

// A step that runs build code: a compile, a test run, a package script or an install.
const BUILDS = /\b(?:cargo|rustup|rustc|npx|pnpx)\b|\b(?:pnpm|npm|yarn)\s/;

/** Every way `workflow` (release.yml, parsed) lets build code reach the signing material or the token that can write. */
function exposures(workflow) {
  const found = [];
  const jobs = workflow.jobs ?? {};
  if (JSON.stringify(workflow.permissions) !== JSON.stringify({ contents: "read" })) found.push("the workflow grants more than contents: read");
  if (workflow.env !== undefined) found.push("the workflow has an env");

  for (const [name, job] of Object.entries(jobs)) {
    const permissions = job.permissions;
    const writes = permissions === "write-all" || (typeof permissions === "object" && permissions !== null && Object.values(permissions).includes("write"));
    if (name === "release") {
      if (JSON.stringify(permissions) !== JSON.stringify({ contents: "write" })) found.push("release grants more or less than contents: write");
    } else if (writes) {
      found.push(`job ${name} grants a write`);
    }
    if (namesSecret(job.env)) found.push(`job ${name}'s env names a secret`);
    const holds = SIGNING.includes(name) || name === "signing-material";
    if (!holds && namesSecret(job)) found.push(`job ${name} names a secret`);
    if (job.environment !== (holds ? ENVIRONMENT : undefined)) found.push(`job ${name} ${holds ? "does not name the release environment on a tag alone" : "names an environment"}`);
    if (job["timeout-minutes"] === undefined) found.push(`job ${name} has no timeout`);
    for (const step of job.steps ?? []) {
      if (step.uses !== undefined && !/@[0-9a-f]{40}$/.test(step.uses)) found.push(`job ${name} uses ${step.uses}, not pinned to a commit`);
    }
  }

  const material = jobs["signing-material"];
  if (material === undefined) found.push("no signing-material job");
  else if ((material.steps ?? []).some((step) => step.uses !== undefined) || (material.steps ?? []).length !== 1) found.push("signing-material runs more than its check");

  for (const name of SIGNING) {
    const job = jobs[name];
    if (job === undefined) {
      found.push(`no ${name} job`);
      continue;
    }
    for (const [index, step] of (job.steps ?? []).entries()) {
      const label = `${name} step ${index + 1} (${step.name ?? step.uses ?? commands(step.run)[0]})`;
      if (step.uses !== undefined && !ACTIONS.includes(action(step))) found.push(`${label} uses an action a signing job does not`);
      if (action(step) === "actions/checkout" && (step.with?.["persist-credentials"] !== false || step.with?.submodules !== undefined)) {
        found.push(`${label} checks out with submodules or keeps the token in the git configuration`);
      }
      if (action(step) === "actions/setup-node" && step.with?.cache !== undefined) found.push(`${label} restores a cache`);
      const run = commands(step.run);
      if (run.some((command) => BUILDS.test(command))) found.push(`${label} runs a build, a test or an install`);
      if (run.some((command) => /^node\b/.test(command) && !/^node scripts\/sign-macos\.mjs\s/.test(command))) found.push(`${label} runs a node script other than scripts/sign-macos.mjs`);
      if (run.some((command) => /^(?:bash|sh|zsh)\b/.test(command) && command !== "bash scripts/signing-keychain.sh" && !/^bash scripts\/unpack-handoff\.sh "\$RUNNER_TEMP\/[^"]+" [a-z-]+ "\$RUNNER_TEMP\/[^"]+"$/.test(command))) {
        found.push(`${label} runs a shell script other than scripts/signing-keychain.sh and scripts/unpack-handoff.sh into the temporary folder`);
      }
      if (run.some((command) => /^(?:\S*\/)?(?:bsd|gnu)?tar\b/.test(command) && /\s-[a-zA-Z]*x|\s--extract\b/.test(command))) found.push(`${label} unpacks a tar file itself`);
      if (run.some((command) => /^node scripts\/sign-macos\.mjs\s/.test(command) && !/^node scripts\/sign-macos\.mjs \w+(?: "\$RUNNER_TEMP\/[^"]+")+$/.test(command))) found.push(`${label} signs inside the checkout`);
      if (action(step) === "actions/download-artifact" && !String(step.with?.path ?? "").startsWith("${{ runner.temp }}/")) found.push(`${label} downloads into the checkout`);
      const signs = run.length === 1 && (run[0] === "bash scripts/signing-keychain.sh" || /^node scripts\/sign-macos\.mjs\s/.test(run[0]));
      if (namesSecret(step) && !signs) found.push(`${label} holds a secret`);
      if (step.env?.URX_SIGNING_IDENTITY !== undefined) found.push(`${label} names the signing identity in its env`);
      // A Developer ID signature takes a time stamp from Apple's server, outside GitHub (AGENTS.md, Repository checks).
      if (run.some((command) => /^node scripts\/sign-macos\.mjs\s/.test(command)) && step["timeout-minutes"] === undefined) found.push(`${label} signs with no timeout of its own`);
    }
    // The identity is the keychain step's, made only with the signing material, or `-`, named only without it, before any signing.
    const steps = job.steps ?? [];
    const keychainAt = steps.findIndex((step) => step.run === "bash scripts/signing-keychain.sh");
    const adhocAt = steps.findIndex((step) => /URX_SIGNING_IDENTITY=-/.test(step.run ?? ""));
    const signAt = steps.findIndex((step) => /^node scripts\/sign-macos\.mjs\s/.test(step.run ?? ""));
    if (keychainAt < 0 || steps[keychainAt].if !== "needs.signing-material.outputs.signed == 'true'") found.push(`${name} makes the signing keychain other than only with the signing material`);
    if (adhocAt < 0 || steps[adhocAt].if !== "needs.signing-material.outputs.signed != 'true'") found.push(`${name} signs ad hoc other than only without the signing material`);
    if (signAt < 0 || keychainAt > signAt || adhocAt > signAt) found.push(`${name} signs before its identity is named`);
  }

  for (const [index, [name, artifact]] of CHAIN.entries()) {
    const job = jobs[name];
    if (job === undefined) continue;
    if (!uploads(job).includes(artifact)) found.push(`${name} does not upload ${artifact}`);
    if (index === 0) continue;
    const [before, handed] = CHAIN[index - 1];
    if (!needsOf(job).includes(before)) found.push(`${name} does not need ${before}`);
    if (!downloads(job).includes(handed)) found.push(`${name} does not download ${handed}`);
  }

  // The image is checked against the installer tree the installer step signed, not against what the compile job made.
  const image = jobs["macos-sign-image"];
  if (image !== undefined && !(needsOf(image).includes("macos-sign-installer") && downloads(image).includes("macos-installer-signed"))) found.push("macos-sign-image does not take the installer tree macos-sign-installer signed");

  const release = jobs.release;
  if (release === undefined) return [...found, "no release job"];
  for (const needed of ["windows", "macos-sign-image"]) if (!needsOf(release).includes(needed)) found.push(`release does not need ${needed}`);
  for (const artifact of ["windows-setup", "macos-distribution-signed"]) if (!downloads(release).includes(artifact)) found.push(`release does not download ${artifact}`);
  for (const [index, step] of (release.steps ?? []).entries()) {
    const label = `release step ${index + 1}`;
    if (step.uses !== undefined && action(step) !== "actions/download-artifact") found.push(`${label} uses an action other than the artifact download`);
    if (commands(step.run).some((command) => BUILDS.test(command) || /^node\b/.test(command))) found.push(`${label} runs repository code or a build`);
  }
  return found;
}

/** A copy of the workflow with `change` applied. */
const mutated = (change) => {
  const copy = structuredClone(WORKFLOW);
  change(copy);
  return copy;
};
const stepOf = (workflow, job, find) => workflow.jobs[job].steps.find(find);

describe("the release workflow's signing material", () => {
  it("reaches no build code, and the token that can write reaches no repository code", () => {
    expect(exposures(WORKFLOW)).toEqual([]);
  });

  it("is refused at the workflow and in any job but the signing jobs", () => {
    expect(exposures(mutated((w) => (w.permissions = { contents: "write" })))).toContain("the workflow grants more than contents: read");
    expect(exposures(mutated((w) => (w.env = { CERT: "${{ secrets.MACOS_SIGNING_CERT }}" })))).toContain("the workflow has an env");
    expect(exposures(mutated((w) => (w.jobs["macos-compile"].permissions = { contents: "write" })))).toContain("job macos-compile grants a write");
    expect(exposures(mutated((w) => (w.jobs.release.permissions = "write-all")))).toContain("release grants more or less than contents: write");
    expect(exposures(mutated((w) => (stepOf(w, "macos-package", (step) => step.run?.includes("build-macos-installer")).env = { IDENTITY: "${{ secrets.MACOS_SIGNING_IDENTITY }}" })))).toContain(
      "job macos-package names a secret",
    );
    expect(exposures(mutated((w) => (w.jobs["macos-sign-image"].env = { URX_NOTARY_PASSWORD: "${{ secrets.MACOS_NOTARIZATION_PASSWORD }}" })))).toContain("job macos-sign-image's env names a secret");
    expect(exposures(mutated((w) => w.jobs["signing-material"].steps.unshift({ uses: WORKFLOW.jobs["macos-compile"].steps[0].uses })))).toContain("signing-material runs more than its check");
  });

  it("comes from the release environment, on a tag's run alone", () => {
    for (const job of [...SIGNING, "signing-material"]) {
      for (const environment of [undefined, "release", { name: "release" }]) {
        expect(exposures(mutated((w) => (w.jobs[job].environment = environment)))).toContain(`job ${job} does not name the release environment on a tag alone`);
      }
    }
    expect(exposures(mutated((w) => (w.jobs["macos-compile"].environment = ENVIRONMENT)))).toContain("job macos-compile names an environment");
  });

  it("is refused in a signing job that runs anything but the signing", () => {
    const job = "macos-sign-programs";
    const sign = (step) => step.run?.startsWith("node scripts/sign-macos.mjs");
    expect(exposures(mutated((w) => w.jobs[job].steps.splice(2, 0, { run: "pnpm install --frozen-lockfile" })))).toContain(`${job} step 3 (pnpm install --frozen-lockfile) runs a build, a test or an install`);
    expect(exposures(mutated((w) => w.jobs[job].steps.splice(2, 0, { run: "rustup toolchain install --no-self-update" })))).toContain(`${job} step 3 (rustup toolchain install --no-self-update) runs a build, a test or an install`);
    expect(exposures(mutated((w) => (stepOf(w, job, sign).run = "node scripts/build-macos-installer.mjs && node scripts/sign-macos.mjs programs dist-release")))).toContain(
      `${job} step 7 (Sign the programs) runs a node script other than scripts/sign-macos.mjs`,
    );
    expect(exposures(mutated((w) => w.jobs[job].steps.splice(2, 0, { run: "bash scripts/other.sh" })))).toContain(
      `${job} step 3 (bash scripts/other.sh) runs a shell script other than scripts/signing-keychain.sh and scripts/unpack-handoff.sh into the temporary folder`,
    );
    const unpackStep = (step) => step.run?.startsWith("bash scripts/unpack-handoff.sh");
    expect(exposures(mutated((w) => (stepOf(w, job, unpackStep).env = { CERT: "${{ secrets.MACOS_SIGNING_CERT }}" })))).toContain(
      `${job} step 4 (${WORKFLOW.jobs[job].steps[3].run.trim()}) holds a secret`,
    );
    expect(exposures(mutated((w) => (stepOf(w, job, (step) => action(step) === "actions/checkout").with = { submodules: true, "persist-credentials": false })))).toContain(
      `${job} step 1 (${WORKFLOW.jobs[job].steps[0].uses}) checks out with submodules or keeps the token in the git configuration`,
    );
    expect(exposures(mutated((w) => delete stepOf(w, job, (step) => action(step) === "actions/checkout").with["persist-credentials"]))).toContain(
      `${job} step 1 (${WORKFLOW.jobs[job].steps[0].uses}) checks out with submodules or keeps the token in the git configuration`,
    );
    expect(exposures(mutated((w) => (stepOf(w, job, (step) => action(step) === "actions/setup-node").with.cache = "pnpm")))).toContain(`${job} step 2 (${WORKFLOW.jobs[job].steps[1].uses}) restores a cache`);
    expect(exposures(mutated((w) => w.jobs[job].steps.splice(2, 0, { uses: "swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0" })))).toContain(
      `${job} step 3 (swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0) uses an action a signing job does not`,
    );
  });

  it("is refused in a signing job that takes what it is handed inside the checkout", () => {
    for (const job of SIGNING) {
      const download = (step) => action(step) === "actions/download-artifact";
      expect(exposures(mutated((w) => (stepOf(w, job, download).with.path = "dist-macos")))).toContain(
        `${job} step 3 (${WORKFLOW.jobs[job].steps[2].uses}) downloads into the checkout`,
      );
      const sign = (step) => step.run?.startsWith("node scripts/sign-macos.mjs");
      const signAt = WORKFLOW.jobs[job].steps.findIndex(sign);
      expect(exposures(mutated((w) => (stepOf(w, job, sign).run = stepOf(w, job, sign).run.replace(/"\$RUNNER_TEMP\/[^"]*"/, "dist-release"))))).toContain(
        `${job} step ${signAt + 1} (${WORKFLOW.jobs[job].steps[signAt].name}) signs inside the checkout`,
      );
    }
    const job = "macos-sign-programs";
    const unpackStep = (step) => step.run?.startsWith("bash scripts/unpack-handoff.sh");
    for (const unpacking of ['tar -xf "$RUNNER_TEMP/handoff/macos-release.tar"', '/usr/bin/tar -x -f "$RUNNER_TEMP/handoff/macos-release.tar"', 'tar --extract -f "$RUNNER_TEMP/handoff/macos-release.tar"']) {
      expect(exposures(mutated((w) => (stepOf(w, job, unpackStep).run = unpacking)))).toContain(`${job} step 4 (${unpacking}) unpacks a tar file itself`);
    }
    expect(exposures(mutated((w) => (stepOf(w, job, unpackStep).run = 'bash scripts/unpack-handoff.sh "$RUNNER_TEMP/handoff/macos-release.tar" dist-release .')))).toContain(
      `${job} step 4 (bash scripts/unpack-handoff.sh "$RUNNER_TEMP/handoff/macos-release.tar" dist-release .) runs a shell script other than scripts/signing-keychain.sh and scripts/unpack-handoff.sh into the temporary folder`,
    );
  });

  it("signs a run that has it with the keychain's identity, never ad hoc", () => {
    for (const job of SIGNING) {
      const keychain = (step) => step.run === "bash scripts/signing-keychain.sh";
      const adhoc = (step) => /URX_SIGNING_IDENTITY=-/.test(step.run ?? "");
      const sign = (step) => /^node scripts\/sign-macos\.mjs\s/.test(step.run ?? "");
      const signAt = WORKFLOW.jobs[job].steps.findIndex(sign);
      const signLabel = `${job} step ${signAt + 1} (${WORKFLOW.jobs[job].steps[signAt].name})`;
      expect(exposures(mutated((w) => (stepOf(w, job, sign).env = { ...stepOf(w, job, sign).env, URX_SIGNING_IDENTITY: "${{ needs.signing-material.outputs.signed == 'true' && secrets.MACOS_SIGNING_IDENTITY || '-' }}" })))).toContain(
        `${signLabel} names the signing identity in its env`,
      );
      expect(exposures(mutated((w) => delete stepOf(w, job, adhoc).if))).toContain(`${job} signs ad hoc other than only without the signing material`);
      expect(exposures(mutated((w) => (stepOf(w, job, keychain).if = "always()")))).toContain(`${job} makes the signing keychain other than only with the signing material`);
      expect(exposures(mutated((w) => w.jobs[job].steps.push(w.jobs[job].steps.splice(w.jobs[job].steps.findIndex(adhoc), 1)[0])))).toContain(`${job} signs before its identity is named`);
      expect(exposures(mutated((w) => delete stepOf(w, job, sign)["timeout-minutes"]))).toContain(`${signLabel} signs with no timeout of its own`);
    }
  });

  it("is reached by the signed files in order, each job downloading what the one before it uploads", () => {
    expect(exposures(mutated((w) => (w.jobs["macos-package"].needs = "macos-compile")))).toContain("macos-package does not need macos-sign-programs");
    expect(exposures(mutated((w) => (stepOf(w, "macos-package", (step) => action(step) === "actions/download-artifact").with.name = "macos-release")))).toContain("macos-package does not download macos-release-signed");
    expect(exposures(mutated((w) => (stepOf(w, "macos-sign-image", (step) => action(step) === "actions/upload-artifact").with.name = "other")))).toContain("macos-sign-image does not upload macos-distribution-signed");
    expect(exposures(mutated((w) => (stepOf(w, "release", (step) => step.with?.name === "macos-distribution-signed").with.name = "macos-distribution")))).toContain("release does not download macos-distribution-signed");
    expect(exposures(mutated((w) => (w.jobs.release.needs = ["check-tag", "windows", "macos-distribute"])))).toContain("release does not need macos-sign-image");
    expect(exposures(mutated((w) => (w.jobs["macos-sign-image"].needs = ["signing-material", "macos-distribute"])))).toContain("macos-sign-image does not take the installer tree macos-sign-installer signed");
    expect(exposures(mutated((w) => (stepOf(w, "macos-sign-image", (step) => step.with?.name === "macos-installer-signed").with.name = "macos-installer")))).toContain(
      "macos-sign-image does not take the installer tree macos-sign-installer signed",
    );
  });

  it("leaves the token that can write to a job that runs no repository code", () => {
    expect(exposures(mutated((w) => w.jobs.release.steps.unshift({ uses: WORKFLOW.jobs["macos-compile"].steps[0].uses })))).toContain("release step 1 uses an action other than the artifact download");
    expect(exposures(mutated((w) => w.jobs.release.steps.push({ run: "node scripts/release-tag.mjs v1.0.0" })))).toContain("release step 4 runs repository code or a build");
  });

  it("is in a workflow whose jobs time out and whose actions are pinned to a commit", () => {
    expect(exposures(mutated((w) => delete w.jobs.windows["timeout-minutes"]))).toContain("job windows has no timeout");
    expect(exposures(mutated((w) => (w.jobs.windows.steps[0].uses = "actions/checkout@v7")))).toContain("job windows uses actions/checkout@v7, not pinned to a commit");
  });
});

describe("the release workflow's triggers", () => {
  it("are a release tag's push and a dispatch, never a pull request", () => {
    expect(Object.keys(WORKFLOW.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(WORKFLOW.on.push).toEqual({ tags: ["v[0-9]+.[0-9]+.[0-9]+"] });
  });

  it("queue a second run on one ref behind the first, cancelling neither", () => {
    expect(WORKFLOW.concurrency).toEqual({ group: "release-${{ github.ref }}", "cancel-in-progress": false, queue: "max" });
  });
});

const hasBash = !spawnSync("bash", ["--version"], { encoding: "utf8" }).error;
const SECRETS = ["MACOS_SIGNING_CERT", "MACOS_SIGNING_CERT_PASSWORD", "MACOS_NOTARIZATION_USERNAME", "MACOS_NOTARIZATION_PASSWORD", "MACOS_NOTARIZATION_TEAM_ID"];

/** The signing-material step's block run with `bash -e`, as GitHub runs a `run:` block, given the secrets in `set` on a `refType` ref. */
function material(set, refType = "branch") {
  const root = mkdtempSync(join(tmpdir(), "urx-material-test-"));
  try {
    const script = join(root, "block.sh");
    const output = join(root, "output");
    writeFileSync(script, runBlock(TEXT, "  signing-material:"));
    writeFileSync(output, "");
    const env = { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_REF_TYPE: refType, GITHUB_REF_NAME: refType === "tag" ? "v0.1.0" : "main" };
    for (const name of [...SECRETS, "MACOS_SIGNING_IDENTITY"]) env[name] = set.includes(name) ? "value" : "";
    const result = spawnSync("bash", ["-e", script], { encoding: "utf8", env });
    return { status: result.status, output: readFileSync(output, "utf8"), stdout: result.stdout };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(!hasBash)("the signing material", () => {
  it("is the five secrets of the certificate and the notarization, with or without the identity's name", () => {
    expect(material(SECRETS)).toMatchObject({ status: 0, output: "signed=true\n" });
    expect(material([...SECRETS, "MACOS_SIGNING_IDENTITY"])).toMatchObject({ status: 0, output: "signed=true\n" });
    expect(material(SECRETS, "tag")).toMatchObject({ status: 0, output: "signed=true\n" });
  });

  it("is refused in part: some of the five, or the identity's name alone", () => {
    for (const set of [SECRETS.slice(1), ["MACOS_SIGNING_CERT"], ["MACOS_SIGNING_IDENTITY"], ["MACOS_SIGNING_IDENTITY", "MACOS_NOTARIZATION_TEAM_ID"]]) {
      const result = material(set);
      expect(result.status, set.join(" ")).toBe(1);
      expect(result.output, set.join(" ")).toBe("");
    }
  });

  it("is not needed on a branch, which signs ad hoc, and is on a tag", () => {
    expect(material([])).toMatchObject({ status: 0, output: "signed=false\n" });
    const tag = material([], "tag");
    expect(tag.status).toBe(1);
    expect(tag.stdout).toContain("set the five macOS signing and notarization secrets");
  });
});
