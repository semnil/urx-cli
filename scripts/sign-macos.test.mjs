import { appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { manifestOf } from "./build-bundle.mjs";
import { distributionNames, installerTreeProblems } from "./build-macos-distribution.mjs";
import { installerRecord } from "./build-macos-installer.mjs";
import { recordedProblems, RELEASE_FILES, releaseRecord, sha256, writeReleaseFiles } from "./release-build.mjs";
import {
  distributionRelease,
  recoveryTree,
  isMachO,
  machOFiles,
  notarizationProblems,
  notaryCredentials,
  runtimeProblems,
  runTool,
  signatureOf,
  signatureProblems,
  signer,
  signImage,
  signInstaller,
  signRelease,
} from "./sign-macos.mjs";

const made = [];
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});
const scratch = () => {
  const path = mkdtempSync(join(tmpdir(), "urx-sign-test-"));
  made.push(path);
  return path;
};
const write = (root, path, contents) => {
  const at = join(root, ...path.split("/"));
  mkdirSync(join(at, ".."), { recursive: true });
  writeFileSync(at, contents);
};

const IDENTITY = "Developer ID Application: Example Developer (ABCDE12345)";
const NODE_IDENTITY = "Developer ID Application: Node.js Foundation (HX7739G8FX)";
const OTHER_IDENTITY = "Developer ID Application: Someone Else (ZZZZZ99999)";
/** The certificate of `identity` as the fake codesign writes it out. */
const certificate = (identity) => `certificate of ${identity}`;
// The SHA-1 fingerprints of those certificates, the form in which `security find-identity` lists an identity
// and codesign takes one, worked out once rather than by the code under test.
const IDENTITY_HASH = "5491CA8B54C22A3DA35CF48C9FD14B4480BDE060";
const OTHER_HASH = "7C13368679634275C34D25A88DF46CB9D91A127A";
const INPUTS = JSON.parse(readFileSync(new URL("../build-inputs.json", import.meta.url), "utf8"));
const COMMIT = "a".repeat(40);
/** What the bundle has to be of: the commit, and the Node archive build-inputs.json records with its signer. */
const EXPECTED = { inputs: INPUTS, commit: COMMIT };
/** Modes are a property of macOS (and other POSIX) trees only. */
const posix = process.platform !== "win32";

// What codesign prints for a program signed with a Developer ID identity, the hardened runtime and a timestamp.
const DEVELOPER_ID_DISPLAY = `Executable=/tmp/real
Identifier=com.semnil.urx-cli.test
Format=Mach-O thin (arm64)
CodeDirectory v=20500 size=259 flags=0x10000(runtime) hashes=2+2 location=embedded
Signature size=8980
Authority=${IDENTITY}
Authority=Developer ID Certification Authority
Authority=Apple Root CA
Timestamp=Nov 29, 2026 at 13:35:23
Info.plist=not bound
TeamIdentifier=ABCDE12345
Runtime Version=27.2.0
Sealed Resources=none
Internal requirements count=1 size=184
`;
// And for one signed ad hoc with the hardened runtime.
const ADHOC_DISPLAY = `Executable=/tmp/adhoc
Identifier=com.semnil.urx-cli.test
Format=Mach-O thin (arm64)
CodeDirectory v=20500 size=248 flags=0x10002(adhoc,runtime) hashes=2+2 location=embedded
Signature=adhoc
Info.plist=not bound
TeamIdentifier=not set
Sealed Resources=none
Internal requirements count=0 size=12
`;

describe("signatures as codesign shows them", () => {
  it("are read field by field", () => {
    expect(signatureOf(DEVELOPER_ID_DISPLAY)).toEqual({
      identifier: "com.semnil.urx-cli.test",
      adhoc: false,
      runtime: true,
      authorities: [IDENTITY, "Developer ID Certification Authority", "Apple Root CA"],
      timestamped: true,
      team: "ABCDE12345",
    });
    expect(signatureOf(ADHOC_DISPLAY)).toEqual({ identifier: "com.semnil.urx-cli.test", adhoc: true, runtime: true, authorities: [], timestamped: false, team: "not set" });
    expect(signatureOf(DEVELOPER_ID_DISPLAY.replace("flags=0x10000(runtime)", "flags=0x0(none)")).runtime).toBe(false);
    expect(signatureOf(DEVELOPER_ID_DISPLAY.replace(/\n/g, "\r\n")).timestamped).toBe(true);
  });

  it("are this release's when they are the identity's, with the identifier, the hardened runtime and a timestamp", () => {
    const expected = { identity: IDENTITY, identifier: "com.semnil.urx-cli.test" };
    const developerId = { ...signatureOf(DEVELOPER_ID_DISPLAY), leafHash: IDENTITY_HASH };
    expect(signatureProblems(developerId, expected)).toEqual([]);
    expect(signatureProblems(developerId, { ...expected, identity: OTHER_IDENTITY })).toEqual([`it is signed by ${IDENTITY} (certificate ${IDENTITY_HASH}), not ${OTHER_IDENTITY}`]);
    expect(signatureProblems(developerId, { ...expected, identifier: "com.semnil.urx-cli.urx" })).toEqual(["it is signed as com.semnil.urx-cli.test, not com.semnil.urx-cli.urx"]);
    expect(signatureProblems({ ...developerId, runtime: false }, expected)).toEqual(["it is not signed with the hardened runtime"]);
    // The disk image is not code, and has no hardened runtime.
    expect(signatureProblems({ ...developerId, runtime: false }, { ...expected, runtime: false })).toEqual([]);
    expect(signatureProblems({ ...developerId, timestamped: false }, expected)).toEqual(["its signature has no secure timestamp"]);
    expect(signatureProblems({ ...developerId, authorities: ["Apple Development: Example Developer (ABCDE12345)", "Apple Worldwide Developer Relations Certification Authority", "Apple Root CA"] }, expected)).toEqual([
      "it is not signed with a Developer ID Application identity",
      "its signature does not chain to Apple's Developer ID authority",
    ]);
    const adhoc = signatureOf(ADHOC_DISPLAY);
    expect(signatureProblems(adhoc, { ...expected, identity: "-" })).toEqual([]);
    expect(signatureProblems(adhoc, expected)).toEqual([
      "it is not signed with a Developer ID Application identity",
      "its signature does not chain to Apple's Developer ID authority",
      "its signature has no secure timestamp",
    ]);
    expect(signatureProblems(developerId, { ...expected, identity: "-" })).toEqual(["it does not have the ad-hoc signature it was given"]);
  });

  it("are the identity's, given by its certificate's hash, when the signature's certificate has that hash", () => {
    const expected = { identity: IDENTITY_HASH, identifier: "com.semnil.urx-cli.test" };
    const developerId = { ...signatureOf(DEVELOPER_ID_DISPLAY), leafHash: IDENTITY_HASH };
    expect(signatureProblems(developerId, expected)).toEqual([]);
    expect(signatureProblems(developerId, { ...expected, identity: IDENTITY_HASH.toLowerCase() })).toEqual([]);
    const other = { ...signatureOf(DEVELOPER_ID_DISPLAY.replace(IDENTITY, OTHER_IDENTITY)), leafHash: OTHER_HASH };
    expect(signatureProblems(other, expected)).toEqual([`it is signed by ${OTHER_IDENTITY} (certificate ${OTHER_HASH}), not ${IDENTITY_HASH}`]);
    expect(signatureProblems({ ...developerId, leafHash: undefined }, expected)).toEqual([`it is signed by ${IDENTITY}, not ${IDENTITY_HASH}`]);
  });

  it("of Node are its archive's: by the signer build-inputs.json records, with the hardened runtime and a timestamp", () => {
    const node = signatureOf(DEVELOPER_ID_DISPLAY.replace(IDENTITY, NODE_IDENTITY));
    expect(INPUTS.node.archives["darwin-arm64"].signer).toBe(NODE_IDENTITY);
    expect(runtimeProblems(node, NODE_IDENTITY)).toEqual([]);
    expect(runtimeProblems({ ...node, runtime: false }, NODE_IDENTITY)).toEqual(["it is not signed with the hardened runtime"]);
    expect(runtimeProblems(signatureOf(DEVELOPER_ID_DISPLAY), NODE_IDENTITY)).toEqual([`it is signed by ${IDENTITY}, not ${NODE_IDENTITY}`]);
    expect(runtimeProblems(signatureOf(ADHOC_DISPLAY), NODE_IDENTITY)).toContain("it is not signed with a Developer ID Application identity");
  });
});

describe("Mach-O files", () => {
  it("are told by their first four bytes, in either byte order, thin or universal", () => {
    const root = scratch();
    for (const [name, head] of [
      ["thin64", [0xcf, 0xfa, 0xed, 0xfe]],
      ["thin32", [0xce, 0xfa, 0xed, 0xfe]],
      ["big64", [0xfe, 0xed, 0xfa, 0xcf]],
      ["universal", [0xca, 0xfe, 0xba, 0xbe]],
      ["text", [0x23, 0x21, 0x2f, 0x62]],
      ["short", [0xcf, 0xfa]],
    ]) {
      write(root, `dir/${name}`, Buffer.from([...head, 0, 0, 0, 0]).subarray(0, name === "short" ? 2 : 8));
    }
    expect(isMachO(join(root, "dir", "thin64"))).toBe(true);
    expect(isMachO(join(root, "dir", "text"))).toBe(false);
    expect(machOFiles(root)).toEqual(["dir/big64", "dir/thin32", "dir/thin64", "dir/universal"]);
  });
});

describe("the tools the signing steps run", () => {
  it("are the signing tools alone", () => {
    for (const command of ["cargo", "pnpm", "node", "sh", "git"]) expect(() => runTool(command, ["--version"])).toThrow(`the signing steps do not run ${command}`);
  });
});

/** A Mach-O file's first bytes. */
const MACH_O = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
const MARK = "\n#signature ";

/** A Mach-O file holding `text`, signed as `signature` describes when one is given. */
const program = (text, signature) => Buffer.concat([MACH_O, Buffer.from(text), signature === undefined ? Buffer.alloc(0) : Buffer.from(`${MARK}${JSON.stringify(signature)}`)]);
const NODE_SIGNATURE = { identity: NODE_IDENTITY, identifier: "node", runtime: true, timestamp: true };

/** What codesign would show for the signature `signature` recorded in a file. */
function display(signature) {
  const adhoc = signature.identity === "-";
  const flags = [adhoc && "adhoc", signature.runtime && "runtime"].filter(Boolean);
  return [
    `Identifier=${signature.identifier}`,
    `CodeDirectory v=20500 size=259 flags=0x10000(${flags.join(",") || "none"}) hashes=2+2 location=embedded`,
    adhoc ? "Signature=adhoc" : "Signature size=8980",
    ...(adhoc ? [] : [`Authority=${signature.identity}`, "Authority=Developer ID Certification Authority", "Authority=Apple Root CA"]),
    ...(signature.timestamp ? ["Timestamp=Nov 29, 2026 at 13:35:23"] : []),
    "",
  ].join("\n");
}

/**
 * Stands in for codesign, hdiutil, ditto, xcrun and spctl: a signature is
 * appended to the file it signs, so it travels with copies, under the name of
 * the identity it was asked for by name or by its certificate's hash, and its
 * certificate is written out when asked for; the disk image is a folder
 * copied to the mount point, and the ZIP a folder copied out. Every call is
 * recorded.
 */
function fakeTools({ image, recovery, submission = { id: "f00d", status: "Accepted" }, log, assessment = "accepted\nsource=Notarized Developer ID\n", hook = () => {} } = {}) {
  const calls = [];
  const ok = (stdout = "", stderr = "") => ({ status: 0, stdout, stderr });
  const signatureIn = (path) => {
    const text = readFileSync(path).toString("latin1");
    const at = text.lastIndexOf(MARK);
    return at < 0 ? undefined : JSON.parse(text.slice(at + MARK.length));
  };
  const named = (identity) => (identity === IDENTITY_HASH ? IDENTITY : identity);
  const run = (command, args) => {
    calls.push([command, ...args]);
    hook(command, args);
    const path = args.at(-1);
    if (command === "codesign" && args[0] === "--force") {
      const option = (name) => args[args.indexOf(name) + 1];
      appendFileSync(path, `${MARK}${JSON.stringify({ identity: named(option("--sign")), identifier: option("--identifier"), runtime: args.includes("runtime"), timestamp: args.includes("--timestamp") })}`);
      return ok();
    }
    if (command === "codesign" && args[0] === "--verify") return signatureIn(path) === undefined ? { status: 1, stdout: "", stderr: `${path}: code object is not signed at all` } : ok();
    if (command === "codesign" && args[0] === "--display") {
      const signature = signatureIn(path);
      const extract = args.find((arg) => arg.startsWith("--extract-certificates="));
      if (extract !== undefined && signature.identity !== "-") writeFileSync(`${extract.slice("--extract-certificates=".length)}0`, certificate(signature.identity));
      return ok("", display(signature));
    }
    if (command === "hdiutil" && args[0] === "attach") {
      cpSync(image, args[args.indexOf("-mountpoint") + 1], { recursive: true });
      return ok();
    }
    if (command === "hdiutil" && args[0] === "detach") return ok();
    if (command === "ditto") {
      cpSync(recovery, path, { recursive: true });
      return ok();
    }
    if (command === "xcrun" && args[1] === "submit") return ok(JSON.stringify(submission));
    if (command === "xcrun" && args[1] === "log") return ok(JSON.stringify(log));
    if (command === "xcrun" && args[0] === "stapler") return ok();
    if (command === "spctl") return ok("", assessment);
    throw new Error(`the fake tools do not run ${command} ${args.join(" ")}`);
  };
  return { run, calls };
}
const signs = (tools) => tools.calls.filter(([command, flag]) => command === "codesign" && flag === "--force");

/** A macOS release output with its record: the three programs, the CLI and a notice. */
function releaseOutput(extra = []) {
  const root = scratch();
  write(root, "launcher/urx", program("launcher"));
  write(root, "native/urx-native.node", program("addon"));
  write(root, "maintenance/urx-uninstall", program("removal"));
  write(root, "main.js", "export {};\n");
  write(root, "notices/rust-crates.txt", "notices\n");
  for (const [path, contents] of extra) write(root, path, contents);
  writeReleaseFiles(root);
  return root;
}

describe("the programs step (K41, K38)", () => {
  it("signs the three programs of a release output and records the signed files", () => {
    const output = releaseOutput();
    const before = releaseRecord(output);
    const tools = fakeTools();
    signRelease(output, signer({ identity: IDENTITY, keychain: "/tmp/signing.keychain-db", run: tools.run }));
    expect(signs(tools).map((call) => [call[call.indexOf("--identifier") + 1], call.at(-1)])).toEqual([
      ["com.semnil.urx-cli.urx", join(output, "launcher", "urx")],
      ["com.semnil.urx-cli.urx-native", join(output, "native", "urx-native.node")],
      ["com.semnil.urx-cli.urx-uninstall", join(output, "maintenance", "urx-uninstall")],
    ]);
    for (const call of signs(tools)) {
      expect(call).toEqual(expect.arrayContaining(["--timestamp", "--options", "runtime", "--keychain", "/tmp/signing.keychain-db"]));
      expect(call).not.toContain("--timestamp=none");
    }
    const after = releaseRecord(output);
    expect(recordedProblems(output, after)).toEqual([]);
    const changed = after.filter((file) => before.find((old) => old.path === file.path).sha256 !== file.sha256).map((file) => file.path);
    expect(changed).toEqual(["launcher/urx", "maintenance/urx-uninstall", "native/urx-native.node"]);
    expect(readdirSync(output).sort()).toEqual(["launcher", "main.js", "maintenance", "native", "notices", RELEASE_FILES].sort());
  });

  it("signs with an identity given by its certificate's hash as with one given by name", () => {
    const output = releaseOutput();
    const tools = fakeTools();
    signRelease(output, signer({ identity: IDENTITY_HASH, run: tools.run }));
    expect(signs(tools)).toHaveLength(3);
    for (const call of signs(tools)) expect(call).toEqual(expect.arrayContaining(["--sign", IDENTITY_HASH]));
  });

  it("signs ad hoc with `-`, with no timestamp", () => {
    const output = releaseOutput();
    const tools = fakeTools();
    signRelease(output, signer({ identity: "-", run: tools.run }));
    expect(signs(tools)).toHaveLength(3);
    for (const call of signs(tools)) expect(call).toEqual(expect.arrayContaining(["--sign", "-", "--timestamp=none", "--options", "runtime"]));
    for (const call of signs(tools)) expect(call).not.toContain("--keychain");
    expect(recordedProblems(output, releaseRecord(output))).toEqual([]);
  });

  it("signs nothing in an output that is not as its record says", () => {
    const output = releaseOutput();
    writeFileSync(join(output, "main.js"), "changed\n");
    const tools = fakeTools();
    expect(() => signRelease(output, signer({ identity: IDENTITY, run: tools.run }))).toThrow("main.js is not as it was built");
    expect(tools.calls).toEqual([]);
    const unrecorded = releaseOutput();
    write(unrecorded, "extra.txt", "extra\n");
    expect(() => signRelease(unrecorded, signer({ identity: IDENTITY, run: tools.run }))).toThrow("holds files its record does not name");
    const noRecord = releaseOutput();
    rmSync(join(noRecord, RELEASE_FILES));
    expect(() => signRelease(noRecord, signer({ identity: IDENTITY, run: tools.run }))).toThrow("has no well-formed record");
    expect(tools.calls).toEqual([]);
  });

  it("signs nothing in an output holding a Mach-O file that is not one of its programs, or missing one", () => {
    const tools = fakeTools();
    const extra = releaseOutput([["node_modules/x/x.node", program("other addon")]]);
    expect(() => signRelease(extra, signer({ identity: IDENTITY, run: tools.run }))).toThrow('the Mach-O files ["launcher/urx","maintenance/urx-uninstall","native/urx-native.node","node_modules/x/x.node"]');
    const missing = releaseOutput();
    writeFileSync(join(missing, "maintenance", "urx-uninstall"), "#!/bin/sh\n");
    writeReleaseFiles(missing);
    expect(() => signRelease(missing, signer({ identity: IDENTITY, run: tools.run }))).toThrow("not the programs");
    expect(tools.calls).toEqual([]);
  });

  it("keeps the record it found when signing changes anything else, or a signature is not the one asked for", () => {
    const output = releaseOutput();
    const record = readFileSync(join(output, RELEASE_FILES));
    const meddling = fakeTools({
      hook: (command, args) => {
        if (command === "codesign" && args[0] === "--force") writeFileSync(join(output, "main.js"), "meddled\n");
      },
    });
    expect(() => signRelease(output, signer({ identity: IDENTITY, run: meddling.run }))).toThrow("signing changed more of");
    expect(readFileSync(join(output, RELEASE_FILES)).equals(record)).toBe(true);
    // A signature without the hardened runtime is not the one asked for.
    const other = releaseOutput();
    const otherRecord = readFileSync(join(other, RELEASE_FILES));
    const plain = fakeTools();
    const run = (command, args) => plain.run(command, command === "codesign" && args[0] === "--force" ? args.filter((arg) => arg !== "--options" && arg !== "runtime") : args);
    expect(() => signRelease(other, signer({ identity: IDENTITY, run }))).toThrow("it is not signed with the hardened runtime");
    expect(readFileSync(join(other, RELEASE_FILES)).equals(otherRecord)).toBe(true);
    expect(recordedProblems(other, releaseRecord(other))).toEqual(["launcher/urx is not as it was built"]);
  });

  it("names no identity to sign with unless one is given", () => {
    expect(() => signer({ identity: undefined })).toThrow("URX_SIGNING_IDENTITY names no identity");
    expect(() => signer({ identity: "" })).toThrow("URX_SIGNING_IDENTITY names no identity");
  });
});

/**
 * An installer tree of release 0.1.0 and the CLI commit COMMIT, with the Node
 * archive build-inputs.json records, whose bundle's programs are signed with
 * `identity` and Node as `node` describes, and whose urx-install is built for
 * the bundle's manifest. Its executables have mode 0755 where modes exist.
 */
function installerTree({ identity = IDENTITY, node = NODE_SIGNATURE, extra = [] } = {}) {
  const tree = scratch();
  const bundle = join(tree, "urx-cli");
  const ours = (identifier) => ({ identity, identifier: `com.semnil.urx-cli.${identifier}`, runtime: true, timestamp: identity !== "-" });
  write(bundle, "bin/urx", program("launcher", ours("urx")));
  write(bundle, "native/urx-native.node", program("addon", ours("urx-native")));
  write(bundle, "maintenance/urx-uninstall", program("removal", ours("urx-uninstall")));
  write(bundle, "runtime/node", program("node", node));
  write(bundle, "app/main.js", "export {};\n");
  write(bundle, "notices/rust-crates.txt", "crates\n");
  write(bundle, "notices/urx-cli.txt", "license\n");
  for (const [path, contents] of extra) write(bundle, path, contents);
  const archive = INPUTS.node.archives["darwin-arm64"];
  const manifest = manifestOf(bundle, {
    release: "0.1.0",
    app: { version: "0.1.0", commit: COMMIT },
    common: { version: "0.11.0", commit: "b".repeat(40) },
    runtime: { version: INPUTS.node.version, archive: archive.file, sha256: archive.sha256 },
  });
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(bundle, "release-manifest.json"), manifestBytes);
  write(tree, "urx-install", program(`installer for ${sha256(manifestBytes)}`));
  writeFileSync(join(tree, "installer.json"), `${JSON.stringify(installerRecord(readFileSync(join(tree, "urx-install")), manifestBytes), null, 2)}\n`);
  if (posix) for (const path of ["urx-install", "urx-cli/bin/urx", "urx-cli/runtime/node", "urx-cli/maintenance/urx-uninstall"]) chmodSync(join(tree, ...path.split("/")), 0o755);
  return { tree, manifestBytes };
}

describe("the installer step (K41)", () => {
  it("signs urx-install beside a bundle whose programs are signed and records it", () => {
    const { tree, manifestBytes } = installerTree();
    const tools = fakeTools();
    signInstaller(tree, signer({ identity: IDENTITY, run: tools.run }), EXPECTED);
    expect(signs(tools).map((call) => [call[call.indexOf("--identifier") + 1], call.at(-1)])).toEqual([["com.semnil.urx-cli.urx-install", join(tree, "urx-install")]]);
    expect(installerTreeProblems(tree, manifestBytes)).toEqual([]);
    const record = JSON.parse(readFileSync(join(tree, "installer.json"), "utf8"));
    expect(record.installer.sha256).toBe(sha256(readFileSync(join(tree, "urx-install"))));
    // Each of the bundle's programs and Node was checked before urx-install was signed.
    const checked = tools.calls.filter(([command, flag]) => command === "codesign" && flag === "--display").map((call) => call.at(-1));
    expect(checked.slice(0, 4).sort()).toEqual(["bin/urx", "maintenance/urx-uninstall", "native/urx-native.node", "runtime/node"].map((path) => join(tree, "urx-cli", ...path.split("/"))).sort());
  });

  it("takes the identity by its certificate's hash, and refuses another developer's programs by it as by name", () => {
    const ours = installerTree();
    signInstaller(ours.tree, signer({ identity: IDENTITY_HASH, run: fakeTools().run }), EXPECTED);
    for (const identity of [IDENTITY, IDENTITY_HASH]) {
      const tools = fakeTools();
      const other = installerTree({ identity: OTHER_IDENTITY });
      expect(() => signInstaller(other.tree, signer({ identity, run: tools.run }), EXPECTED)).toThrow(`it is signed by ${OTHER_IDENTITY} (certificate ${OTHER_HASH}), not ${identity}`);
      expect(signs(tools)).toEqual([]);
    }
  });

  it("signs nothing beside a bundle whose programs are not signed with the identity", () => {
    const tools = fakeTools();
    const adhoc = installerTree({ identity: "-" });
    expect(() => signInstaller(adhoc.tree, signer({ identity: IDENTITY, run: tools.run }), EXPECTED)).toThrow("it is not signed with a Developer ID Application identity");
    expect(signs(tools)).toEqual([]);
  });

  it("signs nothing beside a Node not signed as its archive is", () => {
    const tools = fakeTools();
    const { tree } = installerTree({ node: { ...NODE_SIGNATURE, runtime: false } });
    expect(() => signInstaller(tree, signer({ identity: IDENTITY, run: tools.run }), EXPECTED)).toThrow(`${join(tree, "urx-cli", "runtime", "node")}: it is not signed with the hardened runtime`);
    const other = installerTree({ node: { ...NODE_SIGNATURE, identity: OTHER_IDENTITY } });
    expect(() => signInstaller(other.tree, signer({ identity: IDENTITY, run: tools.run }), EXPECTED)).toThrow(`it is signed by ${OTHER_IDENTITY} (certificate ${OTHER_HASH}), not ${NODE_IDENTITY}`);
    const unsigned = installerTree({ node: null });
    writeFileSync(join(unsigned.tree, "urx-cli", "runtime", "node"), program("node"));
    expect(() => signInstaller(unsigned.tree, signer({ identity: IDENTITY, run: tools.run }), EXPECTED)).toThrow("is not the installer tree");
    const noSigner = structuredClone(INPUTS);
    delete noSigner.node.archives["darwin-arm64"].signer;
    expect(() => signInstaller(installerTree().tree, signer({ identity: IDENTITY, run: tools.run }), { ...EXPECTED, inputs: noSigner })).toThrow("build-inputs.json records no Developer ID identity that signs the macOS node binary");
    expect(signs(tools)).toEqual([]);
  });

  it("signs nothing in a tree that is not as the installer build recorded it, or not of the commit", () => {
    const tools = fakeTools();
    const changed = installerTree();
    writeFileSync(join(changed.tree, "urx-cli", "app", "main.js"), "changed\n");
    expect(() => signInstaller(changed.tree, signer({ identity: IDENTITY, run: tools.run }), EXPECTED)).toThrow("app/main.js is not as it was built");
    const extra = installerTree();
    write(extra.tree, "notes.txt", "notes\n");
    expect(() => signInstaller(extra.tree, signer({ identity: IDENTITY, run: tools.run }), EXPECTED)).toThrow("not urx-install beside urx-cli with installer.json");
    const machO = installerTree({ extra: [["app/node_modules/x/x.node", program("addon")]] });
    expect(() => signInstaller(machO.tree, signer({ identity: IDENTITY, run: tools.run }), EXPECTED)).toThrow("holds the Mach-O files");
    const another = installerTree();
    expect(() => signInstaller(another.tree, signer({ identity: IDENTITY, run: tools.run }), { ...EXPECTED, commit: "c".repeat(40) })).toThrow(`the bundle is of urx-cli ${COMMIT}, not of HEAD ${"c".repeat(40)}`);
    expect(signs(tools)).toEqual([]);
  });
});

/**
 * The distribution folder of `release`, its image a folder the fake hdiutil
 * copies and its recovery ZIP a folder the fake ditto copies, made from an
 * installer tree of release 0.1.0 signed with `identity`, as the distribution
 * build makes them; `change` alters the image or the ZIP's folder first.
 */
function distribution({ identity = IDENTITY, release = "0.1.0", change = () => {} } = {}) {
  const { tree } = installerTree({ identity });
  signInstaller(tree, signer({ identity, run: fakeTools().run }), EXPECTED);
  const image = scratch();
  cpSync(tree, image, { recursive: true });
  rmSync(join(image, "installer.json"));
  const recovery = scratch();
  const inside = join(recovery, distributionNames("0.1.0").recoveryFolder);
  mkdirSync(inside);
  cpSync(join(tree, "urx-cli", "maintenance", "urx-uninstall"), join(inside, "urx-uninstall"));
  cpSync(join(tree, "urx-cli", "notices"), join(inside, "notices"), { recursive: true });
  change({ image, recovery: inside });
  const names = distributionNames(release);
  const folder = scratch();
  writeFileSync(join(folder, names.image), "disk image\n");
  writeFileSync(join(folder, names.recovery), "zip\n");
  return { folder, tree, image, recovery, names };
}

const PROGRAMS = ["urx-cli/bin/urx", "urx-cli/maintenance/urx-uninstall", "urx-cli/native/urx-native.node", "urx-cli/runtime/node", "urx-install"];
const ticket = (programs = PROGRAMS) => ({ status: "Accepted", issues: null, ticketContents: [{ path: "urx-cli-0.1.0-macos-arm64.dmg" }, ...programs.map((path) => ({ path: `urx-cli-0.1.0-macos-arm64.dmg/${path}`, cdhash: "00" }))] });
const CREDENTIALS = ["--keychain-profile", "urx-notary"];
const quiet = () => {};
/** Signs the distribution `made` (`distribution`) with `identity`, notarizing with the fake tools' `options`; the tools. */
const signMade = (made, { identity = IDENTITY, expected = EXPECTED, ...options } = {}) => {
  const tools = fakeTools({ image: made.image, recovery: made.recovery, log: ticket(), ...options });
  const credentials = identity === "-" ? undefined : CREDENTIALS;
  try {
    signImage(made.folder, made.tree, signer({ identity, run: tools.run }), { ...expected, run: tools.run, credentials, report: quiet });
  } finally {
    made.tools = tools;
  }
  return tools;
};

describe("the image step (K41, K20)", () => {
  it("signs the disk image, notarizes it, requires every program in the ticket, staples it and has Gatekeeper assess it", () => {
    const made = distribution();
    const tools = signMade(made);
    const dmg = join(made.folder, made.names.image);
    const steps = tools.calls.filter(([command, flag]) => !(command === "codesign" && flag !== "--force") && command !== "hdiutil" && command !== "ditto");
    expect(steps).toEqual([
      ["codesign", "--force", "--sign", IDENTITY, "--identifier", "com.semnil.urx-cli", "--timestamp", dmg],
      ["xcrun", "notarytool", "submit", dmg, "--wait", "--timeout", "45m", "--output-format", "json", ...CREDENTIALS],
      ["xcrun", "notarytool", "log", "f00d", ...CREDENTIALS],
      ["xcrun", "stapler", "staple", dmg],
      ["xcrun", "stapler", "validate", dmg],
      ["spctl", "--assess", "--type", "open", "--context", "context:primary-signature", "--verbose=2", dmg],
    ]);
    // Every program on the image was checked before the image was signed.
    const signedAt = tools.calls.findIndex(([command, flag]) => command === "codesign" && flag === "--force");
    const checked = tools.calls.slice(0, signedAt).filter(([command, flag]) => command === "codesign" && flag === "--display");
    expect(checked).toHaveLength(5);
  });

  it("signs ad hoc with `-` and notarizes nothing", () => {
    const made = distribution({ identity: "-" });
    const tools = signMade(made, { identity: "-" });
    expect(tools.calls.filter(([command]) => command === "xcrun" || command === "spctl")).toEqual([]);
    expect(signs(tools)).toEqual([["codesign", "--force", "--sign", "-", "--identifier", "com.semnil.urx-cli", "--timestamp=none", join(made.folder, made.names.image)]]);
  });

  it("is not done until the ticket holds every program on the image and Gatekeeper accepts it as notarized", () => {
    expect(() => signMade(distribution(), { log: ticket(PROGRAMS.filter((path) => path !== "urx-cli/runtime/node")) })).toThrow("the ticket holds no urx-cli/runtime/node");
    expect(() =>
      signMade(distribution(), { submission: { id: "f00d", status: "Invalid" }, log: { ...ticket(), status: "Invalid", issues: [{ severity: "error", path: "x", message: "The binary is not signed." }] } }),
    ).toThrow('notarization says "Invalid", not Accepted; notarization reports error at x: The binary is not signed.');
    expect(() => signMade(distribution(), { assessment: "rejected\nsource=Unnotarized Developer ID\n" })).toThrow("Gatekeeper does not accept");
    expect(() => signMade(distribution(), { submission: { status: "Accepted" } })).toThrow("notarytool named no submission");
  });

  it("signs nothing when the image is not the installer tree the installer step signed", () => {
    const refused = (change, message) => {
      const made = distribution({ change });
      expect(() => signMade(made)).toThrow(message);
      expect(signs(made.tools)).toEqual([]);
    };
    const prefix = "the disk image does not hold the installer tree the installer step signed: ";
    refused(({ image }) => writeFileSync(join(image, "urx-cli", "app", "main.js"), "changed\n"), `${prefix}urx-cli/app/main.js does not hold what it should`);
    refused(({ image }) => rmSync(join(image, "urx-cli", "release-manifest.json")), `${prefix}urx-cli/release-manifest.json is missing`);
    refused(({ image }) => writeFileSync(join(image, "urx-cli", "extra.txt"), "extra\n"), `${prefix}urx-cli/extra.txt should not be there`);
    refused(({ image }) => writeFileSync(join(image, "urx-install"), program("another installer")), `${prefix}urx-install does not hold what it should`);
    if (posix) refused(({ image }) => chmodSync(join(image, "urx-cli", "bin", "urx"), 0o644), `${prefix}urx-cli/bin/urx has mode 644, not 755`);
  });

  it("signs nothing when the recovery ZIP is not the installer tree's removal tool and notices", () => {
    const refused = (change, message) => {
      const made = distribution({ change });
      expect(() => signMade(made)).toThrow(message);
      expect(signs(made.tools)).toEqual([]);
    };
    const prefix = "urx-cli-0.1.0-macos-arm64-recovery.zip does not hold the installer tree's removal tool and notices: urx-cli-0.1.0-recovery/";
    refused(({ recovery }) => writeFileSync(join(recovery, "urx-uninstall"), program("another removal tool")), `${prefix}urx-uninstall does not hold what it should`);
    refused(({ recovery }) => rmSync(join(recovery, "notices", "urx-cli.txt")), `${prefix}notices/urx-cli.txt is missing`);
    refused(({ recovery }) => writeFileSync(join(recovery, "notes.txt"), "notes\n"), `${prefix}notes.txt should not be there`);
    if (posix) refused(({ recovery }) => chmodSync(join(recovery, "urx-uninstall"), 0o644), `${prefix}urx-uninstall has mode 644, not 755`);
  });

  it("signs nothing for another release, or an installer tree of another commit or another developer", () => {
    const renamed = distribution({ release: "0.2.0" });
    expect(() => signMade(renamed)).toThrow("holds the files of release 0.2.0, and the installer tree is of release 0.1.0");
    const another = distribution();
    expect(() => signMade(another, { expected: { ...EXPECTED, commit: "c".repeat(40) } })).toThrow(`the bundle is of urx-cli ${COMMIT}, not of HEAD ${"c".repeat(40)}`);
    const other = distribution({ identity: OTHER_IDENTITY });
    expect(() => signMade(other)).toThrow(`it is signed by ${OTHER_IDENTITY} (certificate ${OTHER_HASH}), not ${IDENTITY}`);
    for (const made of [renamed, another, other]) expect(signs(made.tools)).toEqual([]);
  });

  it("holds in its recovery ZIP the installer tree's removal tool and notices, with their modes", () => {
    const { tree } = installerTree();
    const recovery = recoveryTree(tree, "urx-cli-0.1.0-recovery");
    expect(recovery.map((entry) => `${entry.kind} ${entry.path}`).sort()).toEqual([
      "directory urx-cli-0.1.0-recovery",
      "directory urx-cli-0.1.0-recovery/notices",
      "file urx-cli-0.1.0-recovery/notices/rust-crates.txt",
      "file urx-cli-0.1.0-recovery/notices/urx-cli.txt",
      "file urx-cli-0.1.0-recovery/urx-uninstall",
    ]);
    if (posix) expect(recovery.find((entry) => entry.path.endsWith("/urx-uninstall")).mode).toBe(0o755);
  });

  it("takes a folder holding exactly one release's image and recovery ZIP, and notarization credentials for a Developer ID identity", () => {
    expect(distributionRelease(["urx-cli-0.1.0-macos-arm64.dmg", "urx-cli-0.1.0-macos-arm64-recovery.zip"])).toBe("0.1.0");
    expect(distributionRelease(["urx-cli-0.1.0-macos-arm64.dmg", "urx-cli-0.2.0-macos-arm64-recovery.zip"])).toBeUndefined();
    expect(distributionRelease(["urx-cli-0.1.0-macos-arm64.dmg"])).toBeUndefined();
    expect(distributionRelease(["urx-cli-0.1.0-macos-arm64.dmg", "urx-cli-0.1.0-macos-arm64-recovery.zip", "notes.txt"])).toBeUndefined();
    const made = distribution();
    const tools = fakeTools({ image: made.image, recovery: made.recovery });
    expect(() => signImage(made.folder, made.tree, signer({ identity: IDENTITY, run: tools.run }), { ...EXPECTED, run: tools.run })).toThrow("no notarization credentials were given");
    expect(tools.calls).toEqual([]);
  });

  // Windows makes a link only with a privilege the tests do not have.
  it.skipIf(!posix)("takes the image and the ZIP only as regular files", () => {
    const made = distribution();
    const linked = distribution();
    rmSync(join(linked.folder, linked.names.recovery));
    symlinkSync(join(made.folder, made.names.recovery), join(linked.folder, linked.names.recovery));
    expect(() => signMade(linked, { identity: "-" })).toThrow(`${join(linked.folder, linked.names.recovery)} is not a regular file`);
    expect(linked.tools.calls).toEqual([]);
  });

  it("are a keychain profile, or an Apple ID with its password and team", () => {
    expect(notaryCredentials({ URX_NOTARY_PROFILE: "urx-notary" })).toEqual(["--keychain-profile", "urx-notary"]);
    expect(notaryCredentials({ URX_NOTARY_APPLE_ID: "a@example.com", URX_NOTARY_PASSWORD: "p", URX_NOTARY_TEAM_ID: "ABCDE12345" })).toEqual(["--apple-id", "a@example.com", "--password", "p", "--team-id", "ABCDE12345"]);
    expect(() => notaryCredentials({ URX_NOTARY_APPLE_ID: "a@example.com", URX_NOTARY_PASSWORD: "", URX_NOTARY_TEAM_ID: "ABCDE12345" })).toThrow("a Developer ID signature is notarized");
    expect(() => notaryCredentials({ URX_NOTARY_PROFILE: "" })).toThrow("a Developer ID signature is notarized");
  });

  it("reads the notarization log for its verdict, its issues and its ticket", () => {
    expect(notarizationProblems(ticket(), "urx-cli-0.1.0-macos-arm64.dmg", PROGRAMS)).toEqual([]);
    expect(notarizationProblems(undefined, "urx-cli-0.1.0-macos-arm64.dmg", ["urx-install"])).toEqual(['notarization says undefined, not Accepted', "the ticket holds no urx-install"]);
    // A ticket of another image's programs is not this image's.
    expect(notarizationProblems(ticket(), "urx-cli-0.2.0-macos-arm64.dmg", ["urx-install"])).toEqual(["the ticket holds no urx-install"]);
  });
});
