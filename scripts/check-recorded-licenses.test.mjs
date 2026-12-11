import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkRecorded, fetchBytes, fileUrl, publishedCommit, recordedPackages } from "./check-recorded-licenses.mjs";
import { gitBlob } from "./rust-notices.mjs";

const made = [];
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";
const COMMIT = "3aec61ffbbb72d9da45dbd2a7b84dfb8aef3836b";
const LICENSE = "MIT License\n";
const record = { license: "MIT", repository: "https://github.com/napi-rs/napi-rs", file: "LICENSE", blob: gitBlob(LICENSE), path: "notices/napi-rs.txt" };
const pkg = (name, version, extra = {}) => ({ name, version, source: CRATES_IO, manifest_path: `/registry/${name}-${version}/Cargo.toml`, ...extra });

// A package folder holding `.cargo_vcs_info.json` with `info`, or none when `info` is undefined.
function packageWith(info) {
  const directory = mkdtempSync(join(tmpdir(), "urx-recorded-licenses-"));
  made.push(directory);
  writeFileSync(join(directory, "Cargo.toml"), "");
  if (info !== undefined) writeFileSync(join(directory, ".cargo_vcs_info.json"), JSON.stringify(info));
  return pkg("napi", "3.17.0", { manifest_path: join(directory, "Cargo.toml") });
}

describe("the check of the recorded license texts against the commits the crates were published from (K38)", () => {
  it("take every package of the resolve that has a recorded text, whatever its version", () => {
    const metadata = { packages: [pkg("alpha", "1.0.0"), pkg("napi", "3.16.3"), pkg("napi-sys", "3.4.1"), pkg("napi", "3.17.0")] };
    const recorded = { napi: record, "napi-sys": record };
    expect(recordedPackages(metadata, recorded)).toEqual([
      { item: metadata.packages[1], text: record },
      { item: metadata.packages[2], text: record },
      { item: metadata.packages[3], text: record },
    ]);
  });

  it("stop at a recorded crate the resolve does not hold, and at a recorded package not from crates.io", () => {
    expect(() => recordedPackages({ packages: [pkg("napi", "3.17.0")] }, { napi: record, "napi-sys": record })).toThrow(
      "a license text is recorded for napi-sys, which the locked resolve does not hold",
    );
    expect(() => recordedPackages({ packages: [pkg("napi", "3.17.0", { source: null })] }, { napi: record })).toThrow(
      "the Rust crate napi 3.17.0 has a recorded license text but is taken from a path, not crates.io",
    );
    expect(() => recordedPackages({ packages: [pkg("napi", "3.17.0", { source: "git+https://github.com/napi-rs/napi-rs#abc" })] }, { napi: record })).toThrow(
      "is taken from git+https://github.com/napi-rs/napi-rs#abc, not crates.io",
    );
  });

  it("read the commit a package was published from, and stop at none, a partial one or one with changes", () => {
    expect(publishedCommit(packageWith({ git: { sha1: COMMIT }, path_in_vcs: "crates/napi" }))).toBe(COMMIT);
    expect(publishedCommit(packageWith({ git: { sha1: COMMIT, dirty: false } }))).toBe(COMMIT);
    expect(() => publishedCommit(packageWith(undefined))).toThrow("the Rust crate napi 3.17.0 names no commit it was published from, so its recorded license text cannot be checked");
    expect(() => publishedCommit(packageWith({ path_in_vcs: "crates/napi" }))).toThrow("names no full commit ID it was published from");
    expect(() => publishedCommit(packageWith({ git: { sha1: "3aec61f" } }))).toThrow("names no full commit ID it was published from");
    expect(() => publishedCommit(packageWith({ git: { sha1: COMMIT, dirty: true } }))).toThrow(`was published from ${COMMIT} with changes`);
  });

  it("fetch a file of a GitHub repository at a commit, and stop at a repository elsewhere", () => {
    const at = `https://raw.githubusercontent.com/napi-rs/napi-rs/${COMMIT}/LICENSE`;
    for (const repository of ["https://github.com/napi-rs/napi-rs", "https://github.com/napi-rs/napi-rs.git", "https://github.com/napi-rs/napi-rs/"]) {
      expect(fileUrl(repository, COMMIT, "LICENSE"), repository).toBe(at);
    }
    for (const repository of ["https://gitlab.com/napi-rs/napi-rs", "http://github.com/napi-rs/napi-rs", "https://github.com/napi-rs", null]) {
      expect(() => fileUrl(repository, COMMIT, "LICENSE"), String(repository)).toThrow(`the repository ${repository} is not one on GitHub`);
    }
  });

  it("pass each package whose published commit holds the recorded blob, and stop at another blob", async () => {
    const packages = [
      { item: pkg("napi", "3.17.0"), text: record },
      { item: pkg("napi-sys", "3.4.1"), text: record },
    ];
    const fetched = [];
    const fetchBytes = async (url) => (fetched.push(url), new TextEncoder().encode(LICENSE));
    expect(await checkRecorded(packages, { commitOf: () => COMMIT, fetchBytes })).toEqual([
      `napi 3.17.0: the LICENSE of https://github.com/napi-rs/napi-rs at ${COMMIT} is the recorded blob ${record.blob}`,
      `napi-sys 3.4.1: the LICENSE of https://github.com/napi-rs/napi-rs at ${COMMIT} is the recorded blob ${record.blob}`,
    ]);
    expect(fetched).toEqual([`https://raw.githubusercontent.com/napi-rs/napi-rs/${COMMIT}/LICENSE`, `https://raw.githubusercontent.com/napi-rs/napi-rs/${COMMIT}/LICENSE`]);
    await expect(checkRecorded(packages, { commitOf: () => COMMIT, fetchBytes: async () => new TextEncoder().encode("Apache License\n") })).rejects.toThrow(
      `the LICENSE of https://github.com/napi-rs/napi-rs at ${COMMIT}, which napi 3.17.0 was published from, is blob ${gitBlob("Apache License\n")}, not the recorded ${record.blob}`,
    );
    await expect(checkRecorded(packages, { commitOf: () => COMMIT, fetchBytes: async (url) => Promise.reject(new Error(`${url} answered 404`)) })).rejects.toThrow("answered 404");
  });

  it("take the bytes of a 200 answer only", async () => {
    vi.stubGlobal("fetch", async () => new Response(LICENSE, { status: 200 }));
    expect(new TextDecoder().decode(await fetchBytes("https://example.com/LICENSE"))).toBe(LICENSE);
    vi.stubGlobal("fetch", async () => new Response("Not Found", { status: 404 }));
    await expect(fetchBytes("https://example.com/LICENSE")).rejects.toThrow("https://example.com/LICENSE answered 404");
  });
});
