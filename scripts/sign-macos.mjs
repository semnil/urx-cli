// Developer ID signing and notarization of the macOS release (K41, K20, K38).
// Each step signs in place what one build made, after checking that it is as
// that build recorded it, and records the signed files where the next build
// reads them, so the release manifest names the signed programs and
// `urx-install` is built for that manifest:
//
//   programs <dist-release>    signs the launcher `launcher/urx`, the addon
//                              `native/urx-native.node` and the removal tool
//                              `maintenance/urx-uninstall`, the only Mach-O
//                              files a macOS release output holds, and records
//                              them in its release-files.json
//   installer <dist-installer> checks that every program in the bundle is
//                              signed (ours with the identity, `runtime/node`
//                              with Node's own Developer ID signature), signs
//                              `urx-install` and records it in installer.json
//   image <dist-macos>         checks the programs on the disk image and that
//                              the recovery ZIP holds the image's removal tool,
//                              signs the image, and with a Developer ID
//                              identity notarizes it, requires the ticket to
//                              hold every program on it, staples the ticket and
//                              has Gatekeeper assess it
//
// Programs are signed with the hardened runtime and a secure timestamp, and
// each with an identifier of its own under com.semnil.urx-cli. Nothing is
// built here and nothing runs but codesign, xcrun, hdiutil, ditto and spctl,
// so the release workflow's signing jobs, which hold the signing material, run
// no build code. A step that stops after it has signed something leaves the
// output not as its record says, which the next build refuses: build it again.
//
// Environment:
//   URX_SIGNING_IDENTITY    the identity to sign with: a Developer ID
//                           Application identity, or `-` for an ad-hoc
//                           signature, which CI uses to run these steps and
//                           which is never notarized
//   URX_SIGNING_KEYCHAIN    the keychain that holds the identity (optional)
//   URX_NOTARY_PROFILE      a notarytool keychain profile, or
//   URX_NOTARY_APPLE_ID, URX_NOTARY_PASSWORD, URX_NOTARY_TEAM_ID
//                           the Apple ID, its app-specific password and the
//                           team that notarize the image (image step)
//
// Usage: node scripts/sign-macos.mjs programs|installer|image <folder>

import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleProblems } from "./build-bundle.mjs";
import { distributionNames, installerTreeProblems } from "./build-macos-distribution.mjs";
import { INSTALLER_RECORD, installerRecord } from "./build-macos-installer.mjs";
import { cleanUp, describeFiles, filesUnder, recordedProblems, RELEASE_FILES, releaseRecord, scratchFolder } from "./release-build.mjs";

/** The identifiers the programs are signed with are under this one, which the disk image is signed with. */
export const IDENTIFIER = "com.semnil.urx-cli";

/** The programs a macOS release output holds, each with the last part of its identifier. */
export const RELEASE_PROGRAMS = Object.freeze({ "launcher/urx": "urx", "native/urx-native.node": "urx-native", "maintenance/urx-uninstall": "urx-uninstall" });

/** The same programs in the bundle, each with the last part of its identifier. */
export const BUNDLE_PROGRAMS = Object.freeze({ "bin/urx": "urx", "native/urx-native.node": "urx-native", "maintenance/urx-uninstall": "urx-uninstall" });

/** The bundle's Node, signed by the Node.js project, not by this release. */
export const RUNTIME = "runtime/node";

/** The installer beside the bundle, and the last part of its identifier. */
export const INSTALLER = "urx-install";

/** The only commands the steps run. */
const COMMANDS = new Set(["codesign", "xcrun", "hdiutil", "ditto", "spctl"]);

/** Runs `command` with `args`; its status, standard output and standard error. Only the signing tools run. */
export function runTool(command, args) {
  if (!COMMANDS.has(command)) throw new Error(`the signing steps do not run ${command}`);
  const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  if (result.error !== undefined) throw new Error(`${command} could not be run: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The 32-bit values a Mach-O file, thin or universal, starts with, in either byte order. */
const MACH_O = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca]);

/** Whether the file at `path` is a Mach-O file, by its first four bytes. */
export function isMachO(path) {
  const descriptor = openSync(path, "r");
  try {
    const head = Buffer.alloc(4);
    return readSync(descriptor, head, 0, 4, 0) === 4 && MACH_O.has(head.readUInt32BE(0));
  } finally {
    closeSync(descriptor);
  }
}

/** The files under `root` (relative paths, sorted) that are Mach-O files. */
export function machOFiles(root) {
  return filesUnder(root)
    .filter((path) => isMachO(join(root, ...path.split("/"))))
    .sort();
}

/** What `codesign --display --verbose=2` says of a signature. */
export function signatureOf(text) {
  const lines = text.split(/\r?\n/);
  const field = (name) => lines.find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1);
  const flags = /\bflags=0x[0-9a-f]+\(([^)]*)\)/.exec(text);
  return {
    identifier: field("Identifier"),
    adhoc: field("Signature") === "adhoc",
    runtime: flags !== null && flags[1].split(",").includes("runtime"),
    authorities: lines.filter((line) => line.startsWith("Authority=")).map((line) => line.slice("Authority=".length)),
    timestamped: field("Timestamp") !== undefined,
    team: field("TeamIdentifier"),
  };
}

const DEVELOPER_ID = "Developer ID Application: ";
const isHash = (identity) => /^[0-9A-Fa-f]{40}$/.test(identity);

/**
 * What keeps `signature` (`signatureOf`) from being one this release signs
 * with `identity` and `identifier`: ad-hoc for `-`; otherwise the Developer ID
 * chain to Apple's root, led by the identity when it is given by name, with a
 * secure timestamp. Code (`runtime`) is signed with the hardened runtime.
 */
export function signatureProblems(signature, { identity, identifier, runtime = true }) {
  const problems = [];
  if (signature.identifier !== identifier) problems.push(`it is signed as ${signature.identifier}, not ${identifier}`);
  if (runtime && !signature.runtime) problems.push("it is not signed with the hardened runtime");
  if (identity === "-") {
    if (!signature.adhoc) problems.push("it does not have the ad-hoc signature it was given");
    return problems;
  }
  return [...problems, ...developerIdProblems(signature, isHash(identity) ? undefined : identity)];
}

/** What keeps `signature` from being a Developer ID signature notarization takes, led by `authority` when one is given. */
export function developerIdProblems(signature, authority) {
  const problems = [];
  const [leaf, ...chain] = signature.authorities;
  if (signature.adhoc || leaf === undefined || !leaf.startsWith(DEVELOPER_ID)) problems.push("it is not signed with a Developer ID Application identity");
  else if (authority !== undefined && leaf !== authority) problems.push(`it is signed by ${leaf}, not ${authority}`);
  if (JSON.stringify(chain) !== JSON.stringify(["Developer ID Certification Authority", "Apple Root CA"])) problems.push("its signature does not chain to Apple's Developer ID authority");
  if (!signature.timestamped) problems.push("its signature has no secure timestamp");
  return problems;
}

/** What keeps Node's own signature on `runtime/node` from being one notarization takes: Developer ID, hardened runtime, timestamp. */
export function runtimeProblems(signature) {
  const problems = developerIdProblems(signature);
  if (!signature.runtime) problems.push("it is not signed with the hardened runtime");
  return problems;
}

/**
 * Signs and checks signatures with `identity` (from `keychain` when one is
 * given), running the tools through `run`.
 */
export function signer({ identity, keychain, run = runTool }) {
  if (typeof identity !== "string" || identity === "") throw new Error("URX_SIGNING_IDENTITY names no identity to sign with; `-` signs ad hoc");
  const describe = (path) => {
    const verified = run("codesign", ["--verify", "--strict", "--verbose=2", path]);
    if (verified.status !== 0) throw new Error(`${path} has no valid signature: ${verified.stderr.trim()}`);
    const shown = run("codesign", ["--display", "--verbose=2", path]);
    if (shown.status !== 0) throw new Error(`the signature of ${path} could not be read: ${shown.stderr.trim()}`);
    return signatureOf(shown.stderr);
  };
  const check = (path, identifier, runtime = true) => {
    const problems = signatureProblems(describe(path), { identity, identifier, runtime });
    if (problems.length > 0) throw new Error(`${path}: ${problems.join("; ")}`);
  };
  return {
    identity,
    adhoc: identity === "-",
    /** Signs the file at `path` as `identifier`, code (`runtime`) with the hardened runtime, then checks the signature. */
    sign(path, identifier, runtime = true) {
      const args = ["--force", "--sign", identity, "--identifier", identifier, identity === "-" ? "--timestamp=none" : "--timestamp"];
      if (runtime) args.push("--options", "runtime");
      if (keychain !== undefined) args.push("--keychain", keychain);
      const signed = run("codesign", [...args, path]);
      if (signed.status !== 0) throw new Error(`${path} could not be signed: ${signed.stderr.trim()}`);
      check(path, identifier, runtime);
    },
    check,
    /** Checks that `runtime/node` keeps Node's own signature, one notarization takes. */
    checkRuntime(path) {
      const problems = runtimeProblems(describe(path));
      if (problems.length > 0) throw new Error(`${path}: ${problems.join("; ")}`);
    },
  };
}

/** Writes `text` to `path` under another name beside it, then renames it over `path`. */
function replaceFile(path, text) {
  const temporary = `${path}.signing`;
  writeFileSync(temporary, text, { flag: "wx" });
  renameSync(temporary, path);
}

const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const identifierOf = (name) => `${IDENTIFIER}.${name}`;

/**
 * Signs the programs of the macOS release output at `output` (`programs`)
 * and records the signed files in its release-files.json. The output must be
 * as its record says, hold no file its record does not name, and hold no
 * Mach-O file but the programs; signing changes nothing else in it.
 */
export function signRelease(output, sign) {
  const files = releaseRecord(output);
  if (files === null) throw new Error(`${output} has no well-formed record of the files a release build made`);
  const problems = recordedProblems(output, files);
  if (problems.length > 0) throw new Error(`${output} is not as the release build made it: ${problems.join("; ")}`);
  const recorded = files.map((file) => file.path);
  const present = () => filesUnder(output).filter((path) => path !== RELEASE_FILES);
  if (!same(present(), recorded)) throw new Error(`${output} holds files its record does not name`);
  const programs = Object.keys(RELEASE_PROGRAMS);
  const found = machOFiles(output);
  if (!same(found, programs)) throw new Error(`${output} holds the Mach-O files ${JSON.stringify(found)}, not the programs ${JSON.stringify(programs)}`);
  for (const path of programs) sign.sign(join(output, ...path.split("/")), identifierOf(RELEASE_PROGRAMS[path]));
  const changed = recordedProblems(output, files).filter((problem) => !programs.some((path) => problem === `${path} is not as it was built`));
  if (changed.length > 0 || !same(present(), recorded)) throw new Error(`signing changed more of ${output} than its programs: ${changed.join("; ")}`);
  replaceFile(join(output, RELEASE_FILES), `${JSON.stringify({ product: "urx-cli", output: "release", files: describeFiles(output, RELEASE_FILES) }, null, 2)}\n`);
}

/**
 * Checks the programs of the bundle at `bundle`: ours signed with the
 * signer's identity, Node's with its own Developer ID signature, and no other
 * Mach-O file in it.
 */
function checkBundlePrograms(bundle, sign) {
  const expected = [...Object.keys(BUNDLE_PROGRAMS), RUNTIME];
  const found = machOFiles(bundle);
  if (!same(found, expected)) throw new Error(`${bundle} holds the Mach-O files ${JSON.stringify(found)}, not ${JSON.stringify(expected.sort())}`);
  for (const [path, name] of Object.entries(BUNDLE_PROGRAMS)) sign.check(join(bundle, ...path.split("/")), identifierOf(name));
  sign.checkRuntime(join(bundle, ...RUNTIME.split("/")));
}

/**
 * Signs `urx-install` in the installer tree at `tree` (`installer`) and
 * records it in installer.json. The tree must be as the installer build
 * recorded it, its bundle as its manifest lists, with every program in the
 * bundle signed.
 */
export function signInstaller(tree, sign) {
  const names = readdirSync(tree).sort();
  if (!same(names, [INSTALLER_RECORD, "urx-cli", INSTALLER])) throw new Error(`${tree} holds ${JSON.stringify(names)}, not ${INSTALLER} beside urx-cli with ${INSTALLER_RECORD}`);
  const bundle = join(tree, "urx-cli");
  const manifestBytes = readFileSync(join(bundle, "release-manifest.json"));
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const problems = () => {
    const found = bundleProblems(bundle, manifest);
    return found.length > 0 ? found : installerTreeProblems(tree, manifestBytes);
  };
  const before = problems();
  if (before.length > 0) throw new Error(`${tree} is not the installer tree its record describes: ${before.join("; ")}`);
  checkBundlePrograms(bundle, sign);
  sign.sign(join(tree, INSTALLER), identifierOf(INSTALLER));
  if (bundleProblems(bundle, manifest).length > 0) throw new Error(`signing ${INSTALLER} changed the bundle beside it`);
  replaceFile(join(tree, INSTALLER_RECORD), `${JSON.stringify(installerRecord(readFileSync(join(tree, INSTALLER)), manifestBytes), null, 2)}\n`);
  const after = problems();
  if (after.length > 0) throw new Error(`${tree} is not the installer tree its record describes once signed: ${after.join("; ")}`);
}

/** The release the distribution files in `names` are of, when they are exactly one release's image and recovery ZIP. */
export function distributionRelease(names) {
  const image = names.find((name) => name.endsWith(".dmg"));
  const release = image === undefined ? undefined : /^urx-cli-(.+)-macos-arm64\.dmg$/.exec(image)?.[1];
  if (release === undefined) return undefined;
  const expected = distributionNames(release);
  return same(names, [expected.image, expected.recovery]) ? release : undefined;
}

/** The notarytool arguments that authenticate, from the environment. */
export function notaryCredentials(environment) {
  const profile = environment.URX_NOTARY_PROFILE;
  if (profile !== undefined && profile !== "") return ["--keychain-profile", profile];
  const { URX_NOTARY_APPLE_ID: appleId, URX_NOTARY_PASSWORD: password, URX_NOTARY_TEAM_ID: team } = environment;
  if ([appleId, password, team].every((value) => typeof value === "string" && value !== "")) return ["--apple-id", appleId, "--password", password, "--team-id", team];
  throw new Error("a Developer ID signature is notarized: set URX_NOTARY_PROFILE, or URX_NOTARY_APPLE_ID, URX_NOTARY_PASSWORD and URX_NOTARY_TEAM_ID");
}

/**
 * What keeps the notarization log `log` (notarytool's JSON) of the image
 * `image` from being an accepted one whose ticket holds every program on the
 * image, `programs` by their paths from its top.
 */
export function notarizationProblems(log, image, programs) {
  const problems = [];
  if (log?.status !== "Accepted") problems.push(`notarization says ${JSON.stringify(log?.status)}, not Accepted`);
  for (const issue of log?.issues ?? []) problems.push(`notarization reports ${issue.severity ?? "an issue"} at ${issue.path ?? "the image"}: ${issue.message ?? JSON.stringify(issue)}`);
  const ticketed = new Set((log?.ticketContents ?? []).map((entry) => entry.path));
  for (const path of programs) if (!ticketed.has(`${image}/${path}`)) problems.push(`the ticket holds no ${path}`);
  return problems;
}

/**
 * Mounts the disk image `image` read-only at a new folder under `scratch`,
 * runs `inspect` on the mounted folder, and detaches it.
 */
function withImage(image, scratch, run, inspect) {
  const mount = join(scratch, `mount-${readdirSync(scratch).length}`);
  mkdirSync(mount);
  const attached = run("hdiutil", ["attach", "-quiet", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, image]);
  if (attached.status !== 0) throw new Error(`${image} could not be mounted: ${attached.stderr.trim()}`);
  try {
    return inspect(mount);
  } finally {
    if (run("hdiutil", ["detach", "-quiet", mount]).status !== 0 && run("hdiutil", ["detach", "-quiet", "-force", mount]).status !== 0) {
      process.stderr.write(`sign-macos: the disk image mounted at ${mount} could not be detached\n`);
    }
  }
}

/** The Mach-O files on the disk image, by path from its top: urx-install and the bundle's programs. */
const IMAGE_PROGRAMS = [INSTALLER, ...Object.keys(BUNDLE_PROGRAMS).map((path) => `urx-cli/${path}`), `urx-cli/${RUNTIME}`].sort();

/**
 * Signs the disk image in `folder` (`image`) and, signed with a Developer ID
 * identity, notarizes it with `credentials`, requires the ticket to hold every
 * program on it, staples the ticket and has Gatekeeper assess the image. The
 * folder must hold exactly one release's image and recovery ZIP, the image
 * its programs signed, the ZIP the image's removal tool.
 */
export function signImage(folder, sign, { run = runTool, credentials, report = (text) => process.stderr.write(text) } = {}) {
  const release = distributionRelease(readdirSync(folder));
  if (release === undefined) throw new Error(`${folder} does not hold exactly one release's disk image and recovery ZIP`);
  const names = distributionNames(release);
  for (const name of [names.image, names.recovery]) if (!lstatSync(join(folder, name)).isFile()) throw new Error(`${join(folder, name)} is not a regular file`);
  const image = join(folder, names.image);
  if (!sign.adhoc && credentials === undefined) throw new Error("a Developer ID signature is notarized, and no notarization credentials were given");
  const scratch = scratchFolder("urx-sign-");
  try {
    const tool = withImage(image, scratch, run, (mount) => {
      const top = readdirSync(mount).sort();
      if (!same(top, ["urx-cli", INSTALLER])) throw new Error(`the disk image holds ${JSON.stringify(top)}`);
      const found = machOFiles(mount);
      if (!same(found, IMAGE_PROGRAMS)) throw new Error(`the disk image holds the Mach-O files ${JSON.stringify(found)}, not ${JSON.stringify(IMAGE_PROGRAMS)}`);
      sign.check(join(mount, INSTALLER), identifierOf(INSTALLER));
      checkBundlePrograms(join(mount, "urx-cli"), sign);
      return readFileSync(join(mount, "urx-cli", "maintenance", "urx-uninstall"));
    });
    const extracted = join(scratch, "recovery");
    const unzipped = run("ditto", ["-x", "-k", join(folder, names.recovery), extracted]);
    if (unzipped.status !== 0) throw new Error(`${names.recovery} could not be extracted: ${unzipped.stderr.trim()}`);
    if (!readFileSync(join(extracted, names.recoveryFolder, "urx-uninstall")).equals(tool)) throw new Error(`${names.recovery} does not hold the disk image's urx-uninstall`);

    sign.sign(image, IDENTIFIER, false);
    if (sign.adhoc) {
      report(`${names.image} is signed ad hoc and not notarized\n`);
      return;
    }
    const submitted = run("xcrun", ["notarytool", "submit", image, "--wait", "--timeout", "45m", "--output-format", "json", ...credentials]);
    let submission;
    try {
      submission = JSON.parse(submitted.stdout);
    } catch {
      throw new Error(`notarytool did not say how the submission of ${names.image} went: ${submitted.stderr.trim()}`);
    }
    if (typeof submission?.id !== "string") throw new Error(`notarytool named no submission for ${names.image}: ${submitted.stdout.trim()}`);
    const logged = run("xcrun", ["notarytool", "log", submission.id, ...credentials]);
    report(`notarization ${submission.id} of ${names.image}: ${submission.status}\n${logged.stdout}\n`);
    let log;
    try {
      log = JSON.parse(logged.stdout);
    } catch {
      throw new Error(`the notarization log of ${names.image} could not be read: ${logged.stderr.trim()}`);
    }
    const problems = notarizationProblems(log, names.image, IMAGE_PROGRAMS);
    if (problems.length > 0) throw new Error(`${names.image} is not notarized: ${problems.join("; ")}`);
    for (const args of [["stapler", "staple", image], ["stapler", "validate", image]]) {
      const stapled = run("xcrun", args);
      if (stapled.status !== 0) throw new Error(`stapler ${args[1]} failed on ${names.image}: ${stapled.stdout.trim()} ${stapled.stderr.trim()}`);
    }
    const assessed = run("spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", "--verbose=2", image]);
    if (assessed.status !== 0 || !assessed.stderr.includes("source=Notarized Developer ID")) throw new Error(`Gatekeeper does not accept ${names.image} as notarized: ${assessed.stderr.trim()}`);
    report(`${names.image} is signed, notarized and stapled\n`);
  } finally {
    cleanUp("sign-macos", scratch, () => rmSync(scratch, { recursive: true, force: true }));
  }
}

const USAGE = "usage: node scripts/sign-macos.mjs programs <dist-release> | installer <dist-installer> | image <dist-macos>";

function main(argv) {
  if (process.platform !== "darwin") throw new Error("the macOS release is signed on macOS");
  const [step, folder, ...rest] = argv;
  if (folder === undefined || rest.length > 0) throw new Error(USAGE);
  const keychain = process.env.URX_SIGNING_KEYCHAIN;
  const sign = signer({ identity: process.env.URX_SIGNING_IDENTITY, keychain: keychain === undefined || keychain === "" ? undefined : keychain });
  if (step === "programs") signRelease(folder, sign);
  else if (step === "installer") signInstaller(folder, sign);
  else if (step === "image") signImage(folder, sign, { credentials: sign.adhoc ? undefined : notaryCredentials(process.env) });
  else throw new Error(USAGE);
  process.stderr.write(`${step} in ${basename(folder)} signed ${sign.adhoc ? "ad hoc" : "with a Developer ID identity"}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
