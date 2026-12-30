// Checks the license texts this repository records for crates whose packages
// hold none (RECORDED_TEXTS in scripts/rust-notices.mjs, K38) against the
// commit each crate was published from. For every package of the locked
// resolve, for the platform this runs on, that has a recorded text, it reads
// the commit from the package's `.cargo_vcs_info.json`, fetches the
// recorded license file of the recorded repository at that commit, and
// requires its Git blob to be the one the record names. A recorded crate
// the resolve does not hold, a package not from crates.io, a package with
// no recorded commit or published from a commit with changes, a repository
// not on GitHub, a failed fetch and another blob each stop it. The release
// build takes a recorded text for any version of the crate; CI runs this
// check, which needs the network, beside it. An update of such a crate whose
// license file is unchanged passes with no change here. One whose license
// file changed stops until the crate's license is checked and its text is
// recorded again: the file in notices/ and its blob in RECORDED_TEXTS.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gitBlob, hostTriple, metadataArguments, RECORDED_TEXTS } from "./rust-notices.mjs";

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

/**
 * The packages of `cargo metadata` that have a text in `recorded`, each
 * with its record, in the order of the metadata. A recorded crate that no
 * package is, or a recorded package not from crates.io, stops it.
 */
export function recordedPackages(metadata, recorded = RECORDED_TEXTS) {
  const found = metadata.packages.filter((item) => Object.hasOwn(recorded, item.name));
  const missing = Object.keys(recorded).filter((name) => !found.some((item) => item.name === name));
  if (missing.length > 0) throw new Error(`a license text is recorded for ${missing.join(", ")}, which the locked resolve does not hold`);
  for (const item of found) {
    if (item.source !== CRATES_IO) throw new Error(`the Rust crate ${item.name} ${item.version} has a recorded license text but is taken from ${item.source ?? "a path"}, not crates.io`);
  }
  return found.map((item) => ({ item, text: recorded[item.name] }));
}

/**
 * The commit the package `item` was published from, as its
 * `.cargo_vcs_info.json` names it. A package without one, without a full
 * commit ID in it, or published with changes to its checkout stops it.
 */
export function publishedCommit(item) {
  const path = join(dirname(item.manifest_path), ".cargo_vcs_info.json");
  const fail = (what) => new Error(`the Rust crate ${item.name} ${item.version} ${what}, so its recorded license text cannot be checked`);
  if (!existsSync(path)) throw fail("names no commit it was published from");
  const info = JSON.parse(readFileSync(path, "utf8"));
  const commit = info?.git?.sha1;
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) throw fail("names no full commit ID it was published from");
  if (info.git.dirty === true) throw fail(`was published from ${commit} with changes`);
  return commit;
}

/** The URL of the file `file` of the GitHub repository `repository` at `commit`. Another host stops it. */
export function fileUrl(repository, commit, file) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(repository ?? "");
  if (match === null) throw new Error(`the repository ${repository} is not one on GitHub, whose files this check fetches`);
  return `https://raw.githubusercontent.com/${match[1]}/${match[2]}/${commit}/${file.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * Checks each of `packages` (`recordedPackages`): the recorded file of the
 * recorded repository at the commit the package was published from
 * (`commitOf`, `publishedCommit`), fetched with `fetchBytes`, must be the
 * recorded blob. The lines it checked, one for each package.
 */
export async function checkRecorded(packages, { commitOf = publishedCommit, fetchBytes }) {
  const lines = [];
  for (const { item, text } of packages) {
    const commit = commitOf(item);
    const url = fileUrl(text.repository, commit, text.file);
    const blob = gitBlob(await fetchBytes(url));
    if (blob !== text.blob) {
      throw new Error(
        `the ${text.file} of ${text.repository} at ${commit}, which ${item.name} ${item.version} was published from, is blob ${blob}, not the recorded ${text.blob}; check the crate's license and record its text again`,
      );
    }
    lines.push(`${item.name} ${item.version}: the ${text.file} of ${text.repository} at ${commit} is the recorded blob ${text.blob}`);
  }
  return lines;
}

/** The bytes at `url`; a response other than 200, or none within a minute, stops it. */
export async function fetchBytes(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (response.status !== 200) throw new Error(`${url} answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const metadata = JSON.parse(
    execFileSync("cargo", metadataArguments(hostTriple(root, process.env)), { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] }),
  );
  for (const line of await checkRecorded(recordedPackages(metadata), { fetchBytes })) process.stdout.write(`${line}\n`);
}
