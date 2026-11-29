import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// The script runs `security`, which changes the user's keychains, so a stub
// on PATH stands in for it here: it records each call and answers
// `list-keychains` and `find-identity` as a runner's keychains do.
const script = fileURLToPath(new URL("./signing-keychain.sh", import.meta.url));
const IDENTITY = "Developer ID Application: Example Developer (ABCDE12345)";
const HASH = "0123456789ABCDEF0123456789ABCDEF01234567";
const OTHER = "Developer ID Application: Someone Else (ZZZZZ99999)";
const OTHER_HASH = "89ABCDEF0123456789ABCDEF0123456789ABCDEF";
const made = [];
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

/**
 * Runs the script with `identity` as MACOS_SIGNING_IDENTITY (none when null
 * is given) against a keychain whose valid identities are `held`,
 * each a hash and a name.
 */
function run({ identity = IDENTITY, held = [[HASH, IDENTITY]], unset } = {}) {
  const root = mkdtempSync(join(tmpdir(), "urx-keychain-test-"));
  made.push(root);
  const calls = join(root, "calls");
  const stub = join(root, "security");
  writeFileSync(
    stub,
    [
      "#!/bin/bash",
      `printf '%s\\n' "$*" >> '${calls}'`,
      'if [[ "$1" == import ]]; then cp "$2" "$(dirname "$0")/imported"; fi',
      `if [[ "$1" == list-keychains && "$3" != -s ]]; then printf '    "%s"\\n' "/Users/runner/Library/Keychains/login.keychain-db" "/Library/Keychains/System.keychain"; fi`,
      `if [[ "$1" == find-identity ]]; then cat <<'LIST'\n${held.map(([hash, name], at) => `  ${at + 1}) ${hash} "${name}"`).join("\n")}\n     ${held.length} valid identities found\nLIST\nfi`,
      "",
    ].join("\n"),
  );
  chmodSync(stub, 0o755);
  const githubEnv = join(root, "github-env");
  writeFileSync(githubEnv, "");
  const env = {
    PATH: `${root}:${process.env.PATH}`,
    MACOS_SIGNING_CERT: Buffer.from("certificate bytes").toString("base64"),
    MACOS_SIGNING_CERT_PASSWORD: "certificate password",
    RUNNER_TEMP: root,
    GITHUB_ENV: githubEnv,
  };
  if (identity !== null) env.MACOS_SIGNING_IDENTITY = identity;
  if (unset !== undefined) delete env[unset];
  const result = spawnSync("bash", [script], { encoding: "utf8", env });
  const lines = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
  return { result, lines, root, githubEnv, keychain: join(root, "urx-signing.keychain-db") };
}

describe.skipIf(process.platform === "win32")("the signing keychain", () => {
  it("holds the certificate, unlocked for codesign, first in the search list, and is named to the steps after it", () => {
    const { result, lines, root, githubEnv, keychain } = run();
    expect([result.status, result.stderr]).toEqual([0, ""]);
    expect(readFileSync(join(root, "imported"), "utf8")).toBe("certificate bytes");
    expect(existsSync(join(root, "urx-signing.p12"))).toBe(false);
    const password = /^create-keychain -p (\S+) /.exec(lines[0])?.[1];
    expect(password).toMatch(/^[0-9A-F-]{36}$/i);
    expect(lines).toEqual([
      `create-keychain -p ${password} ${keychain}`,
      `set-keychain-settings -lut 21600 ${keychain}`,
      `unlock-keychain -p ${password} ${keychain}`,
      `import ${join(root, "urx-signing.p12")} -k ${keychain} -f pkcs12 -P certificate password -T /usr/bin/codesign`,
      `set-key-partition-list -S apple-tool:,apple:,codesign: -s -k ${password} ${keychain}`,
      "list-keychains -d user",
      `list-keychains -d user -s ${keychain} /Users/runner/Library/Keychains/login.keychain-db /Library/Keychains/System.keychain`,
      `find-identity -v -p codesigning ${keychain}`,
    ]);
    expect(readFileSync(githubEnv, "utf8")).toBe(`URX_SIGNING_KEYCHAIN=${keychain}\nURX_SIGNING_IDENTITY=${IDENTITY}\n`);
  });

  it("takes the identity by its name exactly, or by its certificate's hash in either case, as codesign does", () => {
    const mixed = `${HASH.slice(0, 20).toLowerCase()}${HASH.slice(20)}`;
    for (const [identity, status] of [
      [IDENTITY, 0],
      [HASH, 0],
      [HASH.toLowerCase(), 0],
      [mixed, 0],
      ["F".repeat(40), 1],
      [IDENTITY.toLowerCase(), 1],
      [HASH.slice(1), 1],
    ]) {
      const { result, githubEnv, keychain } = run({ identity });
      expect(result.status, identity).toBe(status);
      expect(readFileSync(githubEnv, "utf8"), identity).toBe(status === 0 ? `URX_SIGNING_KEYCHAIN=${keychain}\nURX_SIGNING_IDENTITY=${identity}\n` : "");
    }
  });

  it("stops, naming nothing to the steps after it, when the certificate holds another identity", () => {
    const { result, githubEnv, root } = run({ held: [[OTHER_HASH, OTHER]] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("holds no valid code-signing identity named by MACOS_SIGNING_IDENTITY");
    expect(readFileSync(githubEnv, "utf8")).toBe("");
    expect(existsSync(join(root, "urx-signing.p12"))).toBe(false);
  });

  it("without a name, takes the certificate's one Developer ID Application identity, by its hash", () => {
    for (const unnamed of [null, ""]) {
      const { result, githubEnv, keychain } = run({ identity: unnamed, held: [[HASH, IDENTITY], [OTHER_HASH, "Apple Development: Example Developer (ABCDE12345)"]] });
      expect([result.status, result.stderr]).toEqual([0, ""]);
      expect(readFileSync(githubEnv, "utf8")).toBe(`URX_SIGNING_KEYCHAIN=${keychain}\nURX_SIGNING_IDENTITY=${HASH}\n`);
    }
  });

  it("without a name, stops, naming nothing, when the certificate holds no Developer ID Application identity or more than one", () => {
    for (const held of [[], [[OTHER_HASH, "Apple Development: Example Developer (ABCDE12345)"]], [[HASH, IDENTITY], [OTHER_HASH, OTHER]]]) {
      const { result, githubEnv } = run({ identity: null, held });
      expect(result.status, JSON.stringify(held)).toBe(1);
      expect(result.stderr).toContain(`the certificate holds ${held.filter(([, name]) => name.startsWith("Developer ID Application: ")).length} valid Developer ID Application identities, not one; set MACOS_SIGNING_IDENTITY`);
      expect(readFileSync(githubEnv, "utf8")).toBe("");
    }
  });

  it("stops before touching a keychain, naming nothing, when the name holds a line break", () => {
    for (const identity of [`${IDENTITY}\n`, `${HASH}\n`, `${IDENTITY}\r\n`, `${IDENTITY}\r`, `${IDENTITY}\n${OTHER}`, `\n${IDENTITY}`]) {
      const { result, lines, githubEnv } = run({ identity, held: [[HASH, IDENTITY], [OTHER_HASH, OTHER]] });
      expect(result.status, JSON.stringify(identity)).toBe(1);
      expect(result.stderr).toContain("MACOS_SIGNING_IDENTITY holds a line break");
      expect(lines).toEqual([]);
      expect(readFileSync(githubEnv, "utf8")).toBe("");
    }
  });

  it("stops before touching a keychain when a secret is missing", () => {
    for (const name of ["MACOS_SIGNING_CERT", "MACOS_SIGNING_CERT_PASSWORD"]) {
      const { result, lines } = run({ unset: name });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${name} is not set`);
      expect(lines).toEqual([]);
    }
  });
});
