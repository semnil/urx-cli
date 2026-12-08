// Checks the Windows installer in dist-installer/ on a disposable Windows
// machine (K29): it installs into, and removes from, the current user's fixed
// installation (%LOCALAPPDATA%\Programs\urx-cli) and PATH, so it refuses to
// run unless URX_DISPOSABLE_MACHINE=1 says the machine is a throwaway one, and
// unless no urx-cli is installed there yet.
//
// The user's PATH is given a form before each installation, first a plain
// string ending with a separator, then an expandable string starting with one
// and not ending with one, then no value at all, and the value found at the
// start is put back at the end.
//
// 1. A silent installation completes: the state record says `complete`,
//    names the installed release manifest and says that setup added the PATH
//    entry and did not create the value, the gate is an empty file, the
//    bin folder is on the user's PATH after its last entry and before the
//    separator the value ends with, the value still a plain string, and the
//    installed `urx --version` runs.
// 2. While something holds the gate, as a running urx does, a second
//    installation stops before changing anything.
// 3. An installation told to go elsewhere (/DIR) stops before changing
//    anything and writes nothing there.
// 4. Running the same installer again completes again and leaves the PATH as
//    it is.
// 5. A removal without the state record changes nothing.
// 6. A removal while an installed file, an installed folder or the
//    uninstaller's folder is held open without delete sharing stops before
//    changing anything, and names it.
// 7. After a removal that stopped part-way (the state record `removing`, the
//    uninstaller, its data, their folder and its Apps & features entry gone,
//    a file and the bundle's folders left, as Inno Setup leaves them), setup
//    installs again and its removal leaves no folder of the installation and
//    the user's PATH as it was before the installation, so setup installs
//    anew.
// 8. A silent removal leaves the gate and its folder, removes the state
//    record, every installed file, a read-only one included, every installed
//    folder and the PATH entry with one separator, every other character of
//    the PATH kept and its type, and keeps a file the user put in the
//    installation folder.
// 9. With no PATH value, setup creates one holding the bin folder and the
//    state record says so, and the removal deletes that value.
//
// Usage: URX_DISPOSABLE_MACHINE=1 node scripts/check-windows-installer.mjs

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "./release-build.mjs";

const fail = (message) => {
  throw new Error(`installer check: ${message}`);
};
if (process.platform !== "win32") fail("this check runs on Windows");
if (process.env.URX_DISPOSABLE_MACHINE !== "1") fail("set URX_DISPOSABLE_MACHINE=1 only on a throwaway machine: this check installs and removes urx-cli");

const root = fileURLToPath(new URL("../", import.meta.url));
const local = process.env.LOCALAPPDATA;
if (!local) fail("LOCALAPPDATA is not set");
const app = join(local, "Programs", "urx-cli");
const maintenance = join(local, "urx-cli-maintenance");
const statePath = join(maintenance, "state.json");
const gatePath = join(maintenance, "gate.lock");
const bin = join(app, "bin");
/** Whether nothing is at `path`: only "no such file" says so; any other error is not an answer and stops the check. */
const absent = (path) => {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw new Error(`installer check: whether ${path} is there could not be told`, { cause: error });
  }
};
if (!absent(app) || !absent(statePath)) fail(`urx-cli is already installed here (${app}); this check needs a machine without it`);

const [setupName, ...others] = readdirSync(join(root, "dist-installer"));
if (setupName === undefined || others.length > 0 || !setupName.endsWith("-setup.exe")) fail("dist-installer holds no single setup program");
const setup = join(root, "dist-installer", setupName);
const logs = mkdtempSync(join(tmpdir(), "urx-installer-check-"));
let runs = 0;
const runSetup = (...extra) => {
  const log = join(logs, `setup-${++runs}.log`);
  const result = spawnSync(setup, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", `/LOG=${log}`, ...extra], { encoding: "utf8" });
  return { status: result.status, log: existsSync(log) ? readFileSync(log, "utf8") : "" };
};
const state = () => JSON.parse(readFileSync(statePath, "utf8"));
const ENVIRONMENT = "HKCU\\Environment";
/** The current user's PATH value as the registry holds it, unexpanded, with its type; nothing when there is no such value. */
const userPathValue = () => {
  const result = spawnSync("reg", ["query", ENVIRONMENT, "/v", "Path"], { encoding: "utf8" });
  if (result.status !== 0) return undefined;
  const match = /^ {4}Path {4}(REG_(?:EXPAND_)?SZ) {4}(.*)$/m.exec(result.stdout.replaceAll("\r", ""));
  if (match === null) fail(`the user's PATH is not a string value\n${result.stdout}`);
  return { type: match[1], value: match[2] };
};
/** The current user's PATH as the registry holds it, unexpanded. */
const userPath = () => userPathValue()?.value ?? "";
const setUserPath = (type, value) => execFileSync("reg", ["add", ENVIRONMENT, "/v", "Path", "/t", type, "/d", value, "/f"], { stdio: "ignore" });
const onPath = () => userPath().split(";").some((entry) => entry.trim().toLowerCase() === bin.toLowerCase());
const requirePath = (type, value, when) => {
  const actual = userPathValue();
  if (actual?.type !== type || actual.value !== value) fail(`${when}, the user's PATH is ${JSON.stringify(actual)}, not ${JSON.stringify({ type, value })}`);
};
/** Gives the user's PATH the type and the form an installation is to meet. */
const givePath = (type, value) => {
  setUserPath(type, value);
  requirePath(type, value, "after this check set it");
};

try {
  // The forms of the PATH under test: the entries found, or this check's own folder when there are
  // none, as a plain string ending with a separator and then as an expandable string starting
  // with one.
  const foundPath = userPathValue();
  if (/[^\x20-\x7e]/.test(foundPath?.value ?? "")) fail("the user's PATH holds characters this check cannot carry through reg.exe");
  const entries = (foundPath?.value ?? "").replace(/;+$/, "") || logs;
  const endedPath = `${entries};`;
  const ledPath = `;${entries}`;
  givePath("REG_SZ", endedPath);

  // 1. A silent installation completes.
  const first = runSetup();
  if (first.status !== 0) fail(`the installation exited ${first.status}\n${first.log}`);
  const installed = state();
  const manifestDigest = sha256(readFileSync(join(app, "release-manifest.json")));
  if (installed.product !== "urx-cli" || installed.format !== 1 || installed.phase !== "complete" || installed.manifest !== manifestDigest || installed.pathAdded !== true || installed.pathCreated !== false) {
    fail(`the state record after installing is ${JSON.stringify(installed)}`);
  }
  if (statSync(gatePath).size !== 0) fail("the gate is not an empty file");
  requirePath("REG_SZ", `${endedPath}${bin};`, "after installing");
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const shown = spawnSync(join(bin, "urx.exe"), ["--version"], { encoding: "utf8" });
  if (shown.status !== 0 || !shown.stdout.includes(version)) fail(`the installed urx --version exited ${shown.status} with ${JSON.stringify(shown.stdout)} and ${JSON.stringify(shown.stderr)}`);

  // 2. A held gate stops the next installation before it changes anything.
  const held = openSync(gatePath, "r");
  let busy;
  try {
    busy = runSetup();
  } finally {
    closeSync(held);
  }
  if (busy.status === 0) fail("an installation went ahead while the gate was held");
  if (JSON.stringify(state()) !== JSON.stringify(installed)) fail(`a stopped installation changed the state record to ${JSON.stringify(state())}`);

  // 3. An installation told to go elsewhere stops and writes nothing there.
  const elsewhere = join(logs, "elsewhere");
  const moved = runSetup(`/DIR=${elsewhere}`);
  if (moved.status === 0) fail("an installation went ahead into a folder other than the fixed one");
  if (!absent(elsewhere) && readdirSync(elsewhere).length > 0) fail(`an installation told to go elsewhere wrote into ${elsewhere}`);
  if (JSON.stringify(state()) !== JSON.stringify(installed)) fail(`an installation told to go elsewhere changed the state record to ${JSON.stringify(state())}`);

  // 4. The same installer completes again.
  const again = runSetup();
  if (again.status !== 0 || state().phase !== "complete") fail(`running the installer again exited ${again.status}\n${again.log}`);
  requirePath("REG_SZ", `${endedPath}${bin};`, "after running the installer again");

  const owned = [...JSON.parse(readFileSync(join(app, "release-manifest.json"), "utf8")).files.map((file) => file.path), "release-manifest.json"];
  let removals = 0;
  const uninstall = () => {
    const log = join(logs, `uninstall-${++removals}.log`);
    const result = spawnSync(join(app, "maintenance", "unins000.exe"), ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", `/LOG=${log}`], { encoding: "utf8" });
    return { status: result.status, log: existsSync(log) ? readFileSync(log, "utf8") : "" };
  };
  const pause = new Int32Array(new SharedArrayBuffer(4));

  // 5. A removal without the state record changes nothing. When InitializeUninstall refuses, the
  // uninstaller's first part waits for its copy and exits 1; the log says why.
  const kept = readFileSync(statePath);
  rmSync(statePath);
  const refused = uninstall();
  if (refused.status !== 1 || !refused.log.includes("urx-cli: The installation state") || !refused.log.includes("is missing")) {
    fail(`the removal without a state record exited ${refused.status} without saying the record is missing\n${refused.log}`);
  }
  const touched = owned.filter((path) => absent(join(app, ...path.split("/"))));
  if (touched.length > 0) fail(`the removal without a state record removed ${touched.join(", ")}`);
  if (!onPath()) fail("the removal without a state record took the bin folder off the PATH");
  if (!absent(statePath)) fail("the removal without a state record wrote one");
  writeFileSync(statePath, kept);

  // The installed folders, the deepest first, and the uninstaller's own files and Apps & features entry.
  const ownedFolders = [...new Set(owned.flatMap((path) => path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"))))].sort(
    (a, b) => b.split("/").length - a.split("/").length,
  );
  const uninstaller = [join(app, "maintenance", "unins000.exe"), join(app, "maintenance", "unins000.dat")];
  const appId = /^AppId=\{(\{[0-9A-F-]+\})\r?$/m.exec(readFileSync(join(root, "installer", "windows", "urx-cli.iss"), "utf8"))?.[1];
  if (appId === undefined) fail("installer/windows/urx-cli.iss names no AppId");
  const entryKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${appId}_is1`;
  const hasEntry = () => spawnSync("reg", ["query", entryKey], { encoding: "utf8" }).status === 0;
  const untilRemoved = () => {
    // The uninstaller finishes in a copy of itself; wait for it to leave the state record.
    const until = Date.now() + 120_000;
    while (!absent(statePath) && Date.now() < until) Atomics.wait(pause, 0, 0, 500);
  };

  // 6. A held file or folder stops the removal before it changes anything. libuv's
  // UV_FS_O_EXLOCK (0x10000000, which node:fs does not name) opens with no sharing, as
  // a program running from a file or a command prompt in a folder holds it.
  const exclusive = constants.O_RDONLY | 0x10000000;
  const complete = readFileSync(statePath, "utf8");
  for (const [held, shown] of [
    [join(app, "app", "main.js"), "app\\main.js"],
    [join(app, "app"), "app\\"],
    [join(app, "maintenance"), "maintenance\\"],
  ]) {
    const handle = openSync(held, exclusive);
    let stopped;
    try {
      stopped = uninstall();
    } finally {
      closeSync(handle);
    }
    if (!stopped.log.includes(`urx-cli: These files and folders of urx-cli cannot be removed now: ${shown} (Windows error 32)`)) {
      fail(`the removal while ${shown} was held did not name it\n${stopped.log}`);
    }
    if (readFileSync(statePath, "utf8") !== complete) fail(`the removal while ${shown} was held changed the state record to ${readFileSync(statePath, "utf8")}`);
    const gone = [...owned, ...ownedFolders].filter((path) => absent(join(app, ...path.split("/"))));
    if (gone.length > 0) fail(`the removal while ${shown} was held removed ${gone.join(", ")}`);
    if (uninstaller.some(absent) || !hasEntry()) fail(`the removal while ${shown} was held removed the uninstaller or its Apps & features entry`);
    if (!onPath()) fail(`the removal while ${shown} was held took the bin folder off the PATH`);
  }

  // 7. A removal that stopped part-way, as Inno Setup leaves one: the record says removing, the
  // uninstaller, its data, their folder and its Apps & features entry are gone, one file and the
  // bundle's folders are left.
  writeFileSync(statePath, complete.replace('"phase":"complete"', '"phase":"removing"'));
  for (const path of uninstaller) rmSync(path);
  rmdirSync(join(app, "maintenance"));
  execFileSync("reg", ["delete", entryKey, "/f"], { stdio: "ignore" });
  for (const path of owned) if (path !== "app/main.js") rmSync(join(app, ...path.split("/")));
  const repaired = runSetup();
  if (repaired.status !== 0 || state().phase !== "complete" || state().pathAdded !== true || state().pathCreated !== false) {
    fail(`setup over a stopped removal exited ${repaired.status} with the state record ${readFileSync(statePath, "utf8")}\n${repaired.log}`);
  }
  if (uninstaller.some(absent) || !hasEntry()) fail("setup over a stopped removal did not put back the uninstaller and its Apps & features entry");
  const afterRepair = uninstall();
  if (afterRepair.status !== 0) fail(`the removal after setup's repair exited ${afterRepair.status}\n${afterRepair.log}`);
  untilRemoved();
  if (!absent(statePath)) fail(`the removal after setup's repair left the state record ${readFileSync(statePath, "utf8")}`);
  if (!absent(app)) fail(`the removal after setup's repair left ${app}: ${readdirSync(app, { recursive: true }).join(", ")}`);
  requirePath("REG_SZ", endedPath, "after the removal that followed setup's repair");
  givePath("REG_EXPAND_SZ", ledPath);
  const anew = runSetup();
  if (anew.status !== 0 || state().phase !== "complete") fail(`setup after the repaired removal exited ${anew.status}\n${anew.log}`);
  requirePath("REG_EXPAND_SZ", `${ledPath};${bin}`, "after installing anew");

  // 8. A silent removal removes every installed file and folder, a read-only file included, and
  // keeps the gate and the user's file.
  chmodSync(join(app, "release-manifest.json"), 0o444);
  writeFileSync(join(app, "notes.txt"), "the user's");
  const removed = uninstall();
  if (removed.status !== 0) fail(`the removal exited ${removed.status}\n${removed.log}`);
  untilRemoved();
  if (!absent(statePath)) fail(`the removal left the state record ${readFileSync(statePath, "utf8")}`);
  if (!existsSync(gatePath) || statSync(gatePath).size !== 0) fail("the removal did not keep the empty gate");
  const left = [...owned, ...ownedFolders].filter((path) => !absent(join(app, ...path.split("/"))));
  if (left.length > 0) fail(`the removal left installed files or folders: ${left.join(", ")}`);
  if (readFileSync(join(app, "notes.txt"), "utf8") !== "the user's") fail("the removal did not keep the user's file");
  requirePath("REG_EXPAND_SZ", ledPath, "after the removal");

  // 9. With no PATH value, setup creates one and its removal deletes it. The user's file goes
  // first: a folder at the installation root without a state record stops setup.
  rmSync(join(app, "notes.txt"));
  rmdirSync(app);
  execFileSync("reg", ["delete", ENVIRONMENT, "/v", "Path", "/f"], { stdio: "ignore" });
  if (userPathValue() !== undefined) fail("the user's PATH value could not be deleted");
  const created = runSetup();
  if (created.status !== 0 || state().phase !== "complete" || state().pathAdded !== true || state().pathCreated !== true) {
    fail(`setup with no PATH value exited ${created.status} with the state record ${existsSync(statePath) ? readFileSync(statePath, "utf8") : "missing"}\n${created.log}`);
  }
  requirePath("REG_EXPAND_SZ", bin, "after installing with no PATH value");
  const last = uninstall();
  if (last.status !== 0) fail(`the removal of the installation with no PATH value exited ${last.status}\n${last.log}`);
  untilRemoved();
  if (!absent(statePath)) fail(`the removal of the installation with no PATH value left the state record ${readFileSync(statePath, "utf8")}`);
  if (userPathValue() !== undefined) fail(`the removal left the PATH value setup created: ${JSON.stringify(userPathValue())}`);
  if (foundPath !== undefined) setUserPath(foundPath.type, foundPath.value);
  process.stdout.write("the installer installs, stops while urx runs, reinstalls and removes as designed\n");
} finally {
  rmSync(logs, { recursive: true, force: true });
}
