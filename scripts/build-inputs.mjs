// Checks that build-inputs.json is well formed, that the Inno Setup installer
// it records is the one that release publishes, and that the files repeating
// its values for other tools (.node-version, package.json,
// rust-toolchain.toml) agree with it. Reads only; a mismatch prints every
// problem and exits 1.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The distribution targets (K16): one Node archive each, named as nodejs.org names it. */
export const TARGETS = Object.freeze({ "darwin-arm64": "tar.gz", "win-x64": "zip" });

const HEX = (length) => new RegExp(`^[0-9a-f]{${length}}$`);
const SEMVER = /^\d+\.\d+\.\d+$/;
/** A Developer ID Application identity as codesign names it: the holder, then the team identifier. */
const DEVELOPER_ID = /^Developer ID Application: .+ \([0-9A-Z]{10}\)$/;

/**
 * Returns the problems found, an empty array when the inputs agree.
 * @param {{ manifest: any, nodeVersionFile: string, packageJson: any, rustToolchainFile: string }} files
 */
export function checkBuildInputs({ manifest, nodeVersionFile, packageJson, rustToolchainFile }) {
  const problems = [];
  const node = manifest?.node;
  const pnpm = manifest?.pnpm;
  const rust = manifest?.rust;
  const inno = manifest?.innoSetup;
  if (!SEMVER.test(node?.version ?? "")) problems.push("node.version is not an exact x.y.z version");
  if (!SEMVER.test(pnpm?.version ?? "")) problems.push("pnpm.version is not an exact x.y.z version");
  if (!SEMVER.test(rust?.channel ?? "")) problems.push("rust.channel is not an exact x.y.z version");
  if (!SEMVER.test(inno?.version ?? "")) problems.push("innoSetup.version is not an exact x.y.z version");
  if (!HEX(128).test(pnpm?.sha512 ?? "")) problems.push("pnpm.sha512 is not 128 lowercase hex digits");
  if (!HEX(64).test(inno?.sha256 ?? "")) problems.push("innoSetup.sha256 is not 64 lowercase hex digits");
  if (problems.length > 0) return problems;

  // The x64 installer of that Inno Setup release, as its project publishes it.
  const installer = innoSetupInstaller(inno.version);
  if (inno.installer !== installer) problems.push(`innoSetup.installer is not ${installer}`);
  const url = innoSetupUrl(inno.version);
  if (inno.url !== url) problems.push(`innoSetup.url is not ${url}`);

  const { version } = node;
  if (node.checksums !== `https://nodejs.org/dist/v${version}/SHASUMS256.txt`) {
    problems.push(`node.checksums is not the SHASUMS256.txt of v${version}`);
  }
  const archives = node.archives ?? {};
  const names = Object.keys(archives).sort();
  const expected = Object.keys(TARGETS).sort();
  if (names.join() !== expected.join()) {
    problems.push(`node.archives lists ${names.join(", ") || "nothing"}, not ${expected.join(", ")}`);
  }
  for (const [target, extension] of Object.entries(TARGETS)) {
    const archive = archives[target];
    if (archive === undefined) continue;
    if (archive.file !== `node-v${version}-${target}.${extension}`) {
      problems.push(`node.archives.${target}.file is not node-v${version}-${target}.${extension}`);
    }
    if (!HEX(64).test(archive.sha256 ?? "")) {
      problems.push(`node.archives.${target}.sha256 is not 64 lowercase hex digits`);
    }
    // Only the macOS node binary carries a Developer ID signature, which notarization requires.
    if (target === "darwin-arm64" ? !DEVELOPER_ID.test(archive.signer ?? "") : archive.signer !== undefined) {
      problems.push(`node.archives.${target}.signer ${target === "darwin-arm64" ? "is not a Developer ID Application identity" : "is recorded for an archive whose binary is not signed with a Developer ID"}`);
    }
  }

  // A checkout with CRLF line endings (Git for Windows' default) ends the line with \r\n.
  if (nodeVersionFile.replace(/\r\n$/, "\n") !== `${version}\n`) {
    problems.push(`.node-version is not "${version}" on one line`);
  }
  const engine = packageJson?.engines?.node;
  const major = version.split(".")[0];
  if (engine !== `>=${version} <${Number(major) + 1}`) {
    problems.push(`package.json engines.node is not ">=${version} <${Number(major) + 1}"`);
  }
  if (packageJson?.packageManager !== `pnpm@${pnpm.version}+sha512.${pnpm.sha512}`) {
    problems.push("package.json packageManager is not the pnpm version and sha512 in build-inputs.json");
  }
  if (toolchainChannel(rustToolchainFile) !== rust.channel) {
    problems.push(`rust-toolchain.toml channel is not "${rust.channel}"`);
  }
  return problems;
}

/** The file name of the x64 installer of Inno Setup `version`. */
export function innoSetupInstaller(version) {
  return `innosetup-${version}-x64.exe`;
}

/** Where the Inno Setup project publishes the x64 installer of `version`. */
export function innoSetupUrl(version) {
  return `https://github.com/jrsoftware/issrc/releases/download/is-${version.replaceAll(".", "_")}/${innoSetupInstaller(version)}`;
}

/** The `channel` of rust-toolchain.toml's [toolchain] table, or null. */
export function toolchainChannel(text) {
  let inToolchain = false;
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inToolchain = trimmed === "[toolchain]";
      continue;
    }
    const match = inToolchain ? /^channel\s*=\s*"([^"]*)"$/.exec(trimmed) : null;
    if (match) return match[1];
  }
  return null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = new URL("../", import.meta.url);
  const read = (path) => readFileSync(new URL(path, root), "utf8");
  const problems = checkBuildInputs({
    manifest: JSON.parse(read("build-inputs.json")),
    nodeVersionFile: read(".node-version"),
    packageJson: JSON.parse(read("package.json")),
    rustToolchainFile: read("rust-toolchain.toml"),
  });
  for (const problem of problems) console.error(`build-inputs: ${problem}`);
  process.exitCode = problems.length > 0 ? 1 : 0;
}
