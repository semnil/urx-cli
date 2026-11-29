import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./unpack-handoff.sh", import.meta.url));
const made = [];
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

/**
 * A folder holding dist-release/ with a file in it, laid out further by
 * `extra` (called with the folder), whose `members` are packed into a tar file
 * with the system's tar and its `options`.
 */
function archive(extra = () => {}, { options = [], members = ["dist-release"] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "urx-unpack-test-"));
  made.push(root);
  const source = join(root, "source");
  mkdirSync(join(source, "dist-release", "launcher"), { recursive: true });
  writeFileSync(join(source, "dist-release", "launcher", "urx"), "launcher");
  extra(source);
  const packed = join(root, "handoff.tar");
  const packing = spawnSync("/usr/bin/tar", ["-cf", packed, ...options, ...members], { cwd: source, encoding: "utf8" });
  if (packing.status !== 0) throw new Error(packing.stderr);
  return { root, packed, destination: join(root, "in") };
}
const unpack = (...args) => spawnSync("bash", [script, ...args], { encoding: "utf8" });

// The signing jobs run on macOS, whose bsdtar the script extracts with.
describe.skipIf(process.platform !== "darwin")("a handed-over tar file", () => {
  it("is unpacked into a new folder as its one top folder of regular files and folders", () => {
    const { packed, destination } = archive();
    const result = unpack(packed, "dist-release", destination);
    expect([result.status, result.stderr]).toEqual([0, ""]);
    expect(readFileSync(join(destination, "dist-release", "launcher", "urx"), "utf8")).toBe("launcher");
  });

  it("is refused, unpacked nowhere, when an entry is outside the top folder or has .. in its path", () => {
    const outside = archive((source) => writeFileSync(join(source, "sign-macos.mjs"), "replaced"), { members: ["dist-release", "sign-macos.mjs"] });
    const refused = unpack(outside.packed, "dist-release", outside.destination);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("holds an entry outside dist-release/: sign-macos.mjs");
    expect(existsSync(outside.destination)).toBe(false);
    const climbing = archive(() => {}, { options: ["-s", ",^dist-release/launcher/urx$,dist-release/../scripts/sign-macos.mjs,"] });
    const climbed = unpack(climbing.packed, "dist-release", climbing.destination);
    expect(climbed.status).toBe(1);
    expect(climbed.stderr).toContain("holds an entry with .. in its path: dist-release/../scripts/sign-macos.mjs");
    expect(existsSync(climbing.destination)).toBe(false);
  });

  it("is refused when it holds a link, a hard link or another top folder", () => {
    const linked = archive((source) => symlinkSync("/etc/hosts", join(source, "dist-release", "hosts")));
    const link = unpack(linked.packed, "dist-release", linked.destination);
    expect(link.status).toBe(1);
    expect(link.stderr).toContain("holds entries that are not a regular file or a folder");
    const hard = archive((source) => linkSync(join(source, "dist-release", "launcher", "urx"), join(source, "dist-release", "second")));
    const hardResult = unpack(hard.packed, "dist-release", hard.destination);
    expect(hardResult.status).toBe(1);
    expect(hardResult.stderr).toContain("holds entries that are not a regular file or a folder");
    const other = archive();
    const wrongTop = unpack(other.packed, "dist-installer", other.destination);
    expect(wrongTop.status).toBe(1);
    expect(wrongTop.stderr).toContain("holds an entry outside dist-installer/");
  });

  it("is unpacked only into a folder that is not there yet, and only with its three arguments", () => {
    const { packed, destination } = archive();
    mkdirSync(destination);
    expect(unpack(packed, "dist-release", destination).status).not.toBe(0);
    for (const args of [[], [packed, "dist-release"], [packed, "", destination], [packed, "dist-release", destination, "extra"]]) expect(unpack(...args).status).toBe(2);
    expect(unpack(packed, "../dist-release", join(destination, "x")).stderr).toContain("not a plain folder name");
  });
});
