import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { manifestOf } from "./build-bundle.mjs";
import { distributionNames, installerTreeProblems } from "./build-macos-distribution.mjs";
import { installerRecord } from "./build-macos-installer.mjs";
import { recordedProblems, RELEASE_FILES, releaseRecord, sha256, writeReleaseFiles } from "./release-build.mjs";
import {
  distributionRelease,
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
    const developerId = signatureOf(DEVELOPER_ID_DISPLAY);
    expect(signatureProblems(developerId, expected)).toEqual([]);
    // An identity given by its hash is not compared by name.
    expect(signatureProblems(developerId, { ...expected, identity: "0123456789ABCDEF0123456789ABCDEF01234567" })).toEqual([]);
    expect(signatureProblems(developerId, { ...expected, identity: "Developer ID Application: Someone Else (ZZZZZ99999)" })).toEqual([`it is signed by ${IDENTITY}, not Developer ID Application: Someone Else (ZZZZZ99999)`]);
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

  it("of Node are ones notarization takes: Developer ID, the hardened runtime and a timestamp", () => {
    const node = signatureOf(DEVELOPER_ID_DISPLAY.replace(IDENTITY, NODE_IDENTITY));
    expect(runtimeProblems(node)).toEqual([]);
    expect(runtimeProblems({ ...node, runtime: false })).toEqual(["it is not signed with the hardened runtime"]);
    expect(runtimeProblems(signatureOf(ADHOC_DISPLAY))).toContain("it is not signed with a Developer ID Application identity");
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
 * appended to the file it signs, so it travels with copies, the disk image is
 * a folder copied to the mount point, and the ZIP a folder copied out. Every
 * call is recorded.
 */
function fakeTools({ image, recovery, submission = { id: "f00d", status: "Accepted" }, log, assessment = "accepted\nsource=Notarized Developer ID\n", hook = () => {} } = {}) {
  const calls = [];
  const ok = (stdout = "", stderr = "") => ({ status: 0, stdout, stderr });
  const signatureIn = (path) => {
    const text = readFileSync(path).toString("latin1");
    const at = text.lastIndexOf(MARK);
    return at < 0 ? undefined : JSON.parse(text.slice(at + MARK.length));
  };
  const run = (command, args) => {
    calls.push([command, ...args]);
    hook(command, args);
    const path = args.at(-1);
    if (command === "codesign" && args[0] === "--force") {
      const option = (name) => args[args.indexOf(name) + 1];
      appendFileSync(path, `${MARK}${JSON.stringify({ identity: option("--sign"), identifier: option("--identifier"), runtime: args.includes("runtime"), timestamp: args.includes("--timestamp") })}`);
      return ok();
    }
    if (command === "codesign" && args[0] === "--verify") return signatureIn(path) === undefined ? { status: 1, stdout: "", stderr: `${path}: code object is not signed at all` } : ok();
    if (command === "codesign" && args[0] === "--display") return ok("", display(signatureIn(path)));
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
    const signs = tools.calls.filter(([command, flag]) => command === "codesign" && flag === "--force");
    expect(signs.map((call) => [call[call.indexOf("--identifier") + 1], call.at(-1)])).toEqual([
      ["com.semnil.urx-cli.urx", join(output, "launcher", "urx")],
      ["com.semnil.urx-cli.urx-native", join(output, "native", "urx-native.node")],
      ["com.semnil.urx-cli.urx-uninstall", join(output, "maintenance", "urx-uninstall")],
    ]);
    for (const call of signs) {
      expect(call).toEqual(expect.arrayContaining(["--timestamp", "--options", "runtime", "--keychain", "/tmp/signing.keychain-db"]));
      expect(call).not.toContain("--timestamp=none");
    }
    const after = releaseRecord(output);
    expect(recordedProblems(output, after)).toEqual([]);
    const changed = after.filter((file) => before.find((old) => old.path === file.path).sha256 !== file.sha256).map((file) => file.path);
    expect(changed).toEqual(["launcher/urx", "maintenance/urx-uninstall", "native/urx-native.node"]);
    expect(readdirSync(output).sort()).toEqual(["launcher", "main.js", "maintenance", "native", "notices", RELEASE_FILES].sort());
  });

  it("signs ad hoc with `-`, with no timestamp", () => {
    const output = releaseOutput();
    const tools = fakeTools();
    signRelease(output, signer({ identity: "-", run: tools.run }));
    const signs = tools.calls.filter(([command, flag]) => command === "codesign" && flag === "--force");
    expect(signs).toHaveLength(3);
    for (const call of signs) expect(call).toEqual(expect.arrayContaining(["--sign", "-", "--timestamp=none", "--options", "runtime"]));
    for (const call of signs) expect(call).not.toContain("--keychain");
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
 * An installer tree whose bundle's programs are signed with `identity` and
 * Node with `node`, and whose urx-install is built for the bundle's manifest.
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
  for (const [path, contents] of extra) write(bundle, path, contents);
  const manifestBytes = Buffer.from(`${JSON.stringify(manifestOf(bundle, { release: "0.1.0" }), null, 2)}\n`);
  writeFileSync(join(bundle, "release-manifest.json"), manifestBytes);
  write(tree, "urx-install", program(`installer for ${sha256(manifestBytes)}`));
  writeFileSync(join(tree, "installer.json"), `${JSON.stringify(installerRecord(readFileSync(join(tree, "urx-install")), manifestBytes), null, 2)}\n`);
  return { tree, manifestBytes };
}

describe("the installer step (K41)", () => {
  it("signs urx-install beside a bundle whose programs are signed and records it", () => {
    const { tree, manifestBytes } = installerTree();
    const tools = fakeTools();
    signInstaller(tree, signer({ identity: IDENTITY, run: tools.run }));
    const signs = tools.calls.filter(([command, flag]) => command === "codesign" && flag === "--force");
    expect(signs.map((call) => [call[call.indexOf("--identifier") + 1], call.at(-1)])).toEqual([["com.semnil.urx-cli.urx-install", join(tree, "urx-install")]]);
    expect(installerTreeProblems(tree, manifestBytes)).toEqual([]);
    const record = JSON.parse(readFileSync(join(tree, "installer.json"), "utf8"));
    expect(record.installer.sha256).toBe(sha256(readFileSync(join(tree, "urx-install"))));
    // Each of the bundle's programs and Node was checked before urx-install was signed.
    const checked = tools.calls.filter(([command, flag]) => command === "codesign" && flag === "--display").map((call) => call.at(-1));
    expect(checked.slice(0, 4).sort()).toEqual(["bin/urx", "maintenance/urx-uninstall", "native/urx-native.node", "runtime/node"].map((path) => join(tree, "urx-cli", ...path.split("/"))).sort());
  });

  it("signs nothing beside a bundle whose programs are not signed with the identity", () => {
    const tools = fakeTools();
    const other = installerTree({ identity: "Developer ID Application: Someone Else (ZZZZZ99999)" });
    expect(() => signInstaller(other.tree, signer({ identity: IDENTITY, run: tools.run }))).toThrow(`not ${IDENTITY}`);
    const adhoc = installerTree({ identity: "-" });
    expect(() => signInstaller(adhoc.tree, signer({ identity: IDENTITY, run: tools.run }))).toThrow("it is not signed with a Developer ID Application identity");
    expect(tools.calls.filter(([command, flag]) => command === "codesign" && flag === "--force")).toEqual([]);
  });

  it("signs nothing beside a Node without a signature notarization takes", () => {
    const tools = fakeTools();
    const { tree } = installerTree({ node: { ...NODE_SIGNATURE, runtime: false } });
    expect(() => signInstaller(tree, signer({ identity: IDENTITY, run: tools.run }))).toThrow("runtime/node: it is not signed with the hardened runtime");
    const unsigned = installerTree({ node: null });
    writeFileSync(join(unsigned.tree, "urx-cli", "runtime", "node"), program("node"));
    expect(() => signInstaller(unsigned.tree, signer({ identity: IDENTITY, run: tools.run }))).toThrow("is not the installer tree");
    expect(tools.calls.filter(([command, flag]) => command === "codesign" && flag === "--force")).toEqual([]);
  });

  it("signs nothing in a tree that is not as the installer build recorded it", () => {
    const tools = fakeTools();
    const changed = installerTree();
    writeFileSync(join(changed.tree, "urx-cli", "app", "main.js"), "changed\n");
    expect(() => signInstaller(changed.tree, signer({ identity: IDENTITY, run: tools.run }))).toThrow("app/main.js is not as it was built");
    const extra = installerTree();
    write(extra.tree, "notes.txt", "notes\n");
    expect(() => signInstaller(extra.tree, signer({ identity: IDENTITY, run: tools.run }))).toThrow("not urx-install beside urx-cli with installer.json");
    const machO = installerTree({ extra: [["app/node_modules/x/x.node", program("addon")]] });
    expect(() => signInstaller(machO.tree, signer({ identity: IDENTITY, run: tools.run }))).toThrow("holds the Mach-O files");
    expect(tools.calls.filter(([command, flag]) => command === "codesign" && flag === "--force")).toEqual([]);
  });
});

/** A distribution folder of release 0.1.0 with its image (a folder the fake hdiutil copies) and recovery ZIP (a folder the fake ditto copies). */
function distribution({ identity = IDENTITY, recoveryTool } = {}) {
  const { tree } = installerTree({ identity });
  const tools = fakeTools();
  signInstaller(tree, signer({ identity, run: tools.run }));
  rmSync(join(tree, "installer.json"));
  const names = distributionNames("0.1.0");
  const folder = scratch();
  writeFileSync(join(folder, names.image), "disk image\n");
  writeFileSync(join(folder, names.recovery), "zip\n");
  const recovery = scratch();
  write(recovery, `${names.recoveryFolder}/urx-uninstall`, recoveryTool ?? readFileSync(join(tree, "urx-cli", "maintenance", "urx-uninstall")));
  return { folder, image: tree, recovery, names };
}

const PROGRAMS = ["urx-cli/bin/urx", "urx-cli/maintenance/urx-uninstall", "urx-cli/native/urx-native.node", "urx-cli/runtime/node", "urx-install"];
const ticket = (programs = PROGRAMS) => ({ status: "Accepted", issues: null, ticketContents: [{ path: "urx-cli-0.1.0-macos-arm64.dmg" }, ...programs.map((path) => ({ path: `urx-cli-0.1.0-macos-arm64.dmg/${path}`, cdhash: "00" }))] });
const CREDENTIALS = ["--keychain-profile", "urx-notary"];
const quiet = () => {};

describe("the image step (K41, K20)", () => {
  it("signs the disk image, notarizes it, requires every program in the ticket, staples it and has Gatekeeper assess it", () => {
    const { folder, image, recovery, names } = distribution();
    const tools = fakeTools({ image, recovery, log: ticket() });
    signImage(folder, signer({ identity: IDENTITY, run: tools.run }), { run: tools.run, credentials: CREDENTIALS, report: quiet });
    const dmg = join(folder, names.image);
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
    const { folder, image, recovery, names } = distribution({ identity: "-" });
    const tools = fakeTools({ image, recovery });
    signImage(folder, signer({ identity: "-", run: tools.run }), { run: tools.run, report: quiet });
    expect(tools.calls.filter(([command]) => command === "xcrun" || command === "spctl")).toEqual([]);
    expect(tools.calls.find(([command, flag]) => command === "codesign" && flag === "--force")).toEqual(["codesign", "--force", "--sign", "-", "--identifier", "com.semnil.urx-cli", "--timestamp=none", join(folder, names.image)]);
  });

  it("is not done until the ticket holds every program on the image and Gatekeeper accepts it as notarized", () => {
    const signWith = (options) => {
      const { folder, image, recovery } = distribution();
      const tools = fakeTools({ image, recovery, ...options });
      signImage(folder, signer({ identity: IDENTITY, run: tools.run }), { run: tools.run, credentials: CREDENTIALS, report: quiet });
      return tools;
    };
    expect(() => signWith({ log: ticket(PROGRAMS.filter((path) => path !== "urx-cli/runtime/node")) })).toThrow("the ticket holds no urx-cli/runtime/node");
    expect(() => signWith({ submission: { id: "f00d", status: "Invalid" }, log: { ...ticket(), status: "Invalid", issues: [{ severity: "error", path: "x", message: "The binary is not signed." }] } })).toThrow(
      'notarization says "Invalid", not Accepted; notarization reports error at x: The binary is not signed.',
    );
    expect(() => signWith({ log: ticket(), assessment: "rejected\nsource=Unnotarized Developer ID\n" })).toThrow("Gatekeeper does not accept");
    expect(() => signWith({ submission: { status: "Accepted" }, log: ticket() })).toThrow("notarytool named no submission");
  });

  it("signs nothing when the image's programs are not this release's, or the recovery ZIP holds another removal tool", () => {
    const other = distribution({ identity: "Developer ID Application: Someone Else (ZZZZZ99999)" });
    const otherTools = fakeTools({ image: other.image, recovery: other.recovery, log: ticket() });
    expect(() => signImage(other.folder, signer({ identity: IDENTITY, run: otherTools.run }), { run: otherTools.run, credentials: CREDENTIALS, report: quiet })).toThrow(`not ${IDENTITY}`);
    const recovery = distribution({ recoveryTool: program("another removal tool") });
    const recoveryTools = fakeTools({ image: recovery.image, recovery: recovery.recovery, log: ticket() });
    expect(() => signImage(recovery.folder, signer({ identity: IDENTITY, run: recoveryTools.run }), { run: recoveryTools.run, credentials: CREDENTIALS, report: quiet })).toThrow("does not hold the disk image's urx-uninstall");
    for (const tools of [otherTools, recoveryTools]) expect(tools.calls.filter(([command, flag]) => command === "codesign" && flag === "--force")).toEqual([]);
  });

  it("takes a folder holding exactly one release's image and recovery ZIP, and notarization credentials for a Developer ID identity", () => {
    expect(distributionRelease(["urx-cli-0.1.0-macos-arm64.dmg", "urx-cli-0.1.0-macos-arm64-recovery.zip"])).toBe("0.1.0");
    expect(distributionRelease(["urx-cli-0.1.0-macos-arm64.dmg", "urx-cli-0.2.0-macos-arm64-recovery.zip"])).toBeUndefined();
    expect(distributionRelease(["urx-cli-0.1.0-macos-arm64.dmg"])).toBeUndefined();
    expect(distributionRelease(["urx-cli-0.1.0-macos-arm64.dmg", "urx-cli-0.1.0-macos-arm64-recovery.zip", "notes.txt"])).toBeUndefined();
    const { folder, image, recovery } = distribution();
    const tools = fakeTools({ image, recovery });
    expect(() => signImage(folder, signer({ identity: IDENTITY, run: tools.run }), { run: tools.run })).toThrow("no notarization credentials were given");
    expect(tools.calls).toEqual([]);
  });

  // Windows makes a link only with a privilege the tests do not have.
  it.skipIf(process.platform === "win32")("takes the image and the ZIP only as regular files", () => {
    const { folder, names } = distribution();
    const linked = distribution();
    rmSync(join(linked.folder, names.recovery));
    symlinkSync(join(folder, names.recovery), join(linked.folder, names.recovery));
    const tools = fakeTools({ image: linked.image, recovery: linked.recovery });
    expect(() => signImage(linked.folder, signer({ identity: "-", run: tools.run }), { run: tools.run, report: quiet })).toThrow(`${join(linked.folder, names.recovery)} is not a regular file`);
    expect(tools.calls).toEqual([]);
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
