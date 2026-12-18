// `urx self-test` through the built CLI, the addon and the production Rust
// transport, against a controlled local peer that stores each accepted write
// and notifies it as a unit does (K30, F22-T-A): the Console Lock guard before
// the first read, the capture, the silence writes first and their write back
// last, each side-effect round trip before the other test writes, every
// written value written back in K36 order, the reads after each write's own
// notification, the verdicts, the exclusions and the settings the unit
// drives, a value its write cannot give back written back as stored, a name
// held as a preset left unwritten, the second write back of what the final
// read finds changed, the first Ctrl+C writing everything back, the stops
// with their restore lines, the dry run and the command file. Needs
// `pnpm build` and `pnpm build:native`.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FX_RETURN_RULES, INSERT_FX_PARAMETER_RULES, INSERT_FX_RULES, KNOB_RULES, settingDefinitions, type FxParameterRule, type Model, type SettingId } from "@urx/device-control/catalog";
import { deviceDriven, targetsOf } from "@urx/device-control/operations";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXCLUDED_SETTINGS, SIDE_EFFECT_PARAMETERS, SIDE_EFFECT_SETTINGS, SILENCE_SETTINGS } from "../src/self-test-classes.js";
import { startPeer, type Peer, type PeerUnit } from "./device-center-peer.js";
import { fullUnit, keyOf, keysOf, otherRaw, undecodable } from "./self-test-fixture.js";

const dist = new URL("../dist/", import.meta.url);

let peer: Peer | undefined;
let folder: string | undefined;
afterEach(async () => {
  await peer?.close();
  peer = undefined;
  if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
});

function interrupts() {
  const handlers = new Set<(count: number) => void>();
  let count = 0;
  return {
    value: { subscribe: (handler: (count: number) => void) => (handlers.add(handler), () => handlers.delete(handler)) },
    send: () => {
      count += 1;
      for (const handler of [...handlers]) handler(count);
    },
  };
}

/** How long one test may take: a run over every setting of a unit takes about a second here, and several on a loaded machine. */
const FULL_RUN_MS = 30_000;

/** The settle timing the tests run with: the peer notifies at once, so only a write it never notifies waits for the deadline. */
const TIMING = { deadlineMs: 400, windowMs: 5 };

async function urx(args: string[], listPort: number, options: { readonly interrupts?: ReturnType<typeof interrupts>; readonly timing?: typeof TIMING } = {}) {
  const { main } = (await import(new URL("main.js", dist).href)) as typeof import("../src/main.js");
  const { BUILD_INFO } = (await import(new URL("build-info.js", dist).href)) as typeof import("../src/build-info.js");
  const chunks = { stdout: [] as string[], stderr: [] as string[] };
  const stream = (name: "stdout" | "stderr") => ({ write: (chunk: string, done: (error?: Error | null) => void) => (chunks[name].push(chunk), done(null), true) });
  const exit = await main(args, {
    stdout: stream("stdout"),
    stderr: stream("stderr"),
    build: BUILD_INFO,
    runtime: { version: process.versions.node, platform: process.platform, arch: process.arch },
    device: { interrupts: options.interrupts?.value ?? { subscribe: () => () => {} }, now: () => performance.now(), listPort, selfTestTiming: options.timing ?? TIMING },
  });
  return { exit, stdout: chunks.stdout.join(""), stderr: chunks.stderr.join("") };
}

const LOCK = "/vd/parameters/895:0:0";
const records = (text: string) => text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, any>);
const result = (text: string) => records(text).at(-1) as Record<string, any>;
/** The parameters written, in order, by `paramId:x:y`. */
const writesOf = (requests: readonly string[]) => requests.filter((request) => request.endsWith("?operation=value")).map((request) => (/parameters\/([0-9]+:[0-9]+:[0-9]+)/.exec(request) as RegExpExecArray)[1] as string);
const readsOf = (requests: readonly string[]) => requests.filter((request) => / get \/vd\/parameters\//.test(request)).map((request) => (/parameters\/([0-9]+:[0-9]+:[0-9]+)/.exec(request) as RegExpExecArray)[1] as string);

/** The keys the run's second write back (ST-31) wrote, in order: its last writes, the rewrite phase's count of them. */
function rewritten(record: Record<string, any>, writes: readonly { readonly key: string }[]): string[] {
  const count = (record.data.phases as { phase: string; writes: number }[]).find((phase) => phase.phase === "rewrite")?.writes ?? 0;
  return count === 0 ? [] : writes.slice(-count).map((write) => write.key);
}

interface ItemRecord {
  readonly setting: string;
  readonly target: Record<string, string | number>;
  readonly class: string;
  readonly captured: unknown;
  readonly planned: unknown;
  readonly test_read: unknown;
  readonly restore_read: unknown;
  readonly final_read: unknown;
  readonly rewrite_read: unknown;
  readonly stored: unknown;
  readonly verdict: string | null;
}
const itemsOf = (record: Record<string, any>) => record.data.items as ItemRecord[];
const itemOf = (record: Record<string, any>, setting: string, target: Record<string, string | number>) =>
  itemsOf(record).find((item) => item.setting === setting && JSON.stringify(item.target) === JSON.stringify(target));

/** Starts a peer of one unit of `model` that stores and notifies each accepted write, with the Console Lock off. */
async function unit(model: Model, parameters: Record<string, number | string>, settings: Partial<PeerUnit> = {}) {
  const writes: { key: string; value: number | string | undefined }[] = [];
  // The peer's own map of what the unit holds, live.
  let state: ReadonlyMap<string, number | string> = new Map();
  peer = await startPeer([
    {
      id: "<id-a>",
      model,
      firmware: "1.5.0.1",
      notifyWrites: true,
      defaultValue: 0,
      ...settings,
      parameters: { ...parameters, "895:0:0": 0, ...settings.parameters },
      onWrite: (key, value, parameters) => {
        writes.push({ key, value });
        state = parameters;
        settings.onWrite?.(key, value, parameters);
      },
    },
  ]);
  return { peer, writes, state: () => state };
}

/** Whether every value the unit holds is the one it held before the run; a routing source is written tagged, which a read takes untagged. */
function expectAsRead(state: ReadonlyMap<string, number | string>, values: Readonly<Record<string, number | string>>) {
  const untagged = (value: number | string) => (Number(value) >= 2 ** 31 && Number(value) < 2 ** 32 - 1 ? Number(value) - 2 ** 31 : Number(value));
  for (const [key, value] of state) expect(typeof value === "string" ? value : untagged(value), key).toBe(typeof value === "string" ? values[key] : Number(values[key] ?? 0));
}

/** Writes `lines` to a command file of the test's own and returns its path. */
function commandFile(lines: readonly string[]): string {
  folder ??= mkdtempSync(join(tmpdir(), "urx-self-test-"));
  const path = join(folder, `restore-${Math.random().toString(36).slice(2)}.urx`);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

describe("a self-test of every setting of the connected unit (F22-T-A)", { timeout: FULL_RUN_MS }, () => {
  for (const model of ["URX22", "URX44", "URX44V"] as const) {
    it(`round-trips every writable setting of the ${model}, floors levels first and writes them back last, and leaves the unit as it read it`, async () => {
      const values = fullUnit(model);
      const { peer, state } = await unit(model, values);
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.stderr).not.toContain("urx: error");
      const record = result(run.stdout);
      expect(record).toMatchObject({ type: "result", command: "self-test", error: null, data: { mode: "execute", refused: false, restored: true, restore_lines: [] } });
      expect(run.exit).toBe(0);
      const verdicts = new Set(itemsOf(record).map((item) => item.verdict));
      expect([...verdicts].sort()).toEqual(["excluded", "not_applicable", "round_tripped"]);
      // A knob assignment round-trips as its three strings, the one left unchanged sending no notification.
      expect(itemsOf(record).filter((item) => item.setting === "knob.assignment").map((item) => item.verdict)).toEqual(Array(16).fill("round_tripped"));
      expectAsRead(state(), values);
      // +48V, the oscillator, the clock and the power are never written; every read-only setting is listed excluded and not written.
      const writes = writesOf(peer.requests);
      // A source pair's halves are the read-only side settings' addresses (F07-R-B): written by the pair, not by those.
      const halves = keysOf(model, ["output.source", "bus.source", "recorder.source"]);
      const readOnly = Object.keys(settingDefinitions).filter((setting) => !settingDefinitions[setting as SettingId].writable);
      for (const key of [...keysOf(model, [...EXCLUDED_SETTINGS, ...readOnly])].filter((each) => !halves.has(each))) expect(writes, key).not.toContain(key);
      for (const item of itemsOf(record).filter((each) => EXCLUDED_SETTINGS.has(each.setting as SettingId))) expect(item).toMatchObject({ class: "excluded", verdict: "excluded" });
      // No oscillator setting is written, by the catalog's own list.
      const oscillator = Object.keys(settingDefinitions).filter((setting) => setting.startsWith("oscillator."));
      expect(oscillator.length).toBeGreaterThan(1);
      for (const key of keysOf(model, oscillator)) expect(writes, key).not.toContain(key);
      for (const item of itemsOf(record).filter((each) => each.setting.startsWith("oscillator."))) expect(item.verdict).toBe("excluded");
      // The guard's registration and fresh lock read come before the first setting read.
      const parameterRequests = peer.requests.filter((request) => request.includes("/vd/parameters/"));
      expect(parameterRequests.slice(0, 2)).toEqual([`<id-a> post ${LOCK}?operation=regist`, `<id-a> get ${LOCK}`]);
      // Silence writes first, their write backs last; each side-effect item written and written back before any plain test write.
      const silence = keysOf(model, SILENCE_SETTINGS);
      const sideEffects = keysOf(model, SIDE_EFFECT_SETTINGS);
      const silenced = writes.findIndex((key) => !silence.has(key));
      expect(silenced).toBeGreaterThan(0);
      expect(writes.slice(0, silenced).every((key) => silence.has(key))).toBe(true);
      expect(writes.slice(-silenced).every((key) => silence.has(key))).toBe(true);
      const firstPlain = writes.findIndex((key, index) => index >= silenced && !sideEffects.has(key) && !/^(135|57[0-9]|58[0-9]|67[0-9]|68[0-9]):/.test(key));
      const roundTrips = writes.slice(silenced, firstPlain);
      expect(roundTrips.length).toBeGreaterThan(0);
      for (let index = 0; index < roundTrips.length; index += 2) expect(roundTrips[index + 1], `round trip ${index / 2}`).toBe(roundTrips[index]);
      // One subscription of every written address, before the first write.
      const firstWrite = peer.requests.findIndex((request) => request.endsWith("?operation=value"));
      const registered = new Set(peer.requests.slice(0, firstWrite).filter((request) => request.endsWith("?operation=regist")).map((request) => (/parameters\/([^?]+)/.exec(request) as RegExpExecArray)[1]));
      for (const key of new Set(writes)) expect(registered.has(key), key).toBe(true);
      expect(record.data.subscribed_addresses).toBe(new Set(writes).size);
    });
  }

  it("prints a line per phase, the items that did not round-trip, and the counts", async () => {
    const { peer } = await unit("URX22", fullUnit("URX22"));
    const run = await urx(["self-test"], peer.listPort);
    expect(run.exit).toBe(0);
    const lines = run.stdout.split("\n");
    expect(lines[0]).toMatch(/^self-test: [0-9]+ items on the URX22$/);
    expect(lines[1]).toMatch(/^capture: [0-9]+ reads; [0-9]+ excluded, [0-9]+ not applicable, [0-9]+ unread$/);
    expect(lines.slice(3, 9).map((line) => line.split(":")[0])).toEqual(["silence", "side effects", "test", "restore", "unsilence", "verify"]);
    expect(run.stdout).toContain("input phantom (input 1): excluded");
    expect(run.stdout).not.toContain(": round_tripped");
    expect(lines.at(-2)).toMatch(/^self-test: .*[0-9]+ round_tripped.*; every written item was written back$/);
  });

  it("reads and plans every item in a dry run, and writes nothing", async () => {
    const { peer, writes } = await unit("URX22", fullUnit("URX22"));
    const run = await urx(["self-test", "--dry-run", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    expect(writes).toEqual([]);
    expect(writesOf(peer.requests)).toEqual([]);
    // No subscription beyond the guard's own.
    expect(peer.requests.filter((request) => request.endsWith("?operation=regist"))).toEqual([`<id-a> post ${LOCK}?operation=regist`]);
    const record = result(run.stdout);
    expect(record.data.mode).toBe("dry_run");
    const planned = itemsOf(record).filter((item) => item.planned !== null);
    expect(planned.length).toBeGreaterThan(0);
    expect(planned.every((item) => item.verdict === null)).toBe(true);
    const phases = Object.fromEntries((record.data.phases as { phase: string; writes: number }[]).map((phase) => [phase.phase, phase.writes]));
    expect(phases["test"]).toBeGreaterThan(0);
    expect(phases["restore"]).toBe(phases["test"] + phases["side_effects"] / 2);
    expect(record.data.subscribed_addresses).toBeGreaterThan(0);
    const human = await urx(["self-test", "--dry-run"], peer.listPort);
    expect(human.stdout).toContain("nothing is written (dry run)");
    expect(human.stdout).toMatch(/channel fader \(channel 1\): would write 0\.01 dB, read 0 dB/);
  });
});

describe("the verdicts of a self-test", { timeout: FULL_RUN_MS }, () => {
  it("reports a clamped write as a mismatch and an ignored one, which no notification follows, as unsettled; both are written back", async () => {
    const values = { ...fullUnit("URX22"), "140:0:0": 1, "139:0:0": 0 };
    // The switch ignores every write; the fader stores -5 dB for any write but 0 dB.
    const storeWrite = (path: string, value: number | string) => (path.endsWith("/140:0:0") ? null : path.endsWith("/139:0:0") && Number(value) !== 0 ? -500 : undefined);
    const { peer, state } = await unit("URX22", values, { storeWrite });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toBeNull();
    expect(itemOf(record, "channel.on", { channel: 1 })).toMatchObject({ verdict: "unsettled", test_read: true, restore_read: true });
    expect(itemOf(record, "channel.fader", { channel: 1 })).toMatchObject({ verdict: "mismatch", test_read: { value: -5, state: "finite", unit: "dB" } });
    expect(itemsOf(record).filter((item) => item.verdict === "mismatch" || item.verdict === "unsettled")).toHaveLength(2);
    expectAsRead(state(), values);
    expect(writesOf(peer.requests).filter((key) => key === "140:0:0" || key === "139:0:0")).toHaveLength(4);
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toContain("channel on (channel 1): unsettled, read on, wrote off, read back on, after the write back on");
  });

  it("reports a write the unit rejects, sends no write back for it, and exits 1", async () => {
    const { peer } = await unit("URX22", fullUnit("URX22"), { writeResponses: { "/vd/parameters/140:0:1": 404 } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.on", { channel: 2 })?.verdict).toBe("rejected");
    expect(itemOf(record, "channel.on", { channel: 1 })?.verdict).toBe("round_tripped");
    expect(writesOf(peer.requests).filter((key) => key === "140:0:1")).toEqual(["140:0:1"]);
  });

  it("reports a write whose notification never arrives as unsettled, read anyway after the deadline", async () => {
    const { peer } = await unit("URX22", fullUnit("URX22"), { unnotified: ["/vd/parameters/140:0:1"] });
    const started = performance.now();
    const run = await urx(["self-test", "--json"], peer.listPort, { timing: { deadlineMs: 150, windowMs: 5 } });
    // The test write's and the write back's reads each wait for the deadline.
    expect(performance.now() - started).toBeGreaterThanOrEqual(300);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.on", { channel: 2 })).toMatchObject({ verdict: "unsettled", test_read: true, restore_read: false });
    expect(itemsOf(record).filter((item) => item.verdict === "unsettled")).toHaveLength(1);
  });

  it("waits out a notification's deadline on a clock the system time does not move", async () => {
    const { peer } = await unit("URX22", fullUnit("URX22"), { unnotified: ["/vd/parameters/140:0:1"] });
    // The system time stands still, as when it is set back again and again; the wait still ends at its deadline.
    const stopped = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => stopped);
    let run: Awaited<ReturnType<typeof urx>> | null;
    try {
      const running = urx(["self-test", "--json"], peer.listPort, { timing: { deadlineMs: 150, windowMs: 5 } });
      run = await Promise.race([running, new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000))]);
    } finally {
      clock.mockRestore();
    }
    expect(run).not.toBeNull();
    const record = result((run as NonNullable<typeof run>).stdout);
    expect(itemOf(record, "channel.on", { channel: 2 })).toMatchObject({ verdict: "unsettled" });
  });

  it("writes a value read between its write's steps back as the unit stored it (ST-29)", async () => {
    // 0.01 dB: the input gain's write plans 0 dB for it.
    const gain = keyOf("URX22", "input.gain", { input: 1 }) as string;
    const values = { ...fullUnit("URX22"), [gain]: 1 };
    const { peer, state, writes } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(record.data).toMatchObject({ refused: false, restored: true, restore_lines: [], left_without_line: [] });
    expect(itemOf(record, "input.gain", { input: 1 })).toMatchObject({ verdict: "round_tripped", stored: [{ kind: "numeric", value: "1" }] });
    // Floored first, then written back last with the raw value read.
    expect(writes.filter((write) => write.key === gain).map((write) => String(write.value)).at(-1)).toBe("1");
    expectAsRead(state(), values);
  });

  it("reads every instance of a MIX 1/2 name and color, and writes one whose partner holds another value back as the unit stored it (ST-38)", async () => {
    // The partner of MIX 1's name and of MIX 2's color hold another value than their representative.
    const values: Record<string, number | string> = { ...fullUnit("URX22"), "584:0:1": "Partner", "586:0:3": 1 };
    const { peer, state, writes } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(run.exit).toBe(0);
    expect(record.data).toMatchObject({ refused: false, restored: true, restore_lines: [], left_without_line: [] });
    expect(itemOf(record, "bus.name", { bus: "mix-1" })).toMatchObject({ verdict: "round_tripped", stored: [{ kind: "text", value: values["584:0:0"] }, { kind: "text", value: "Partner" }] });
    expect(itemOf(record, "bus.color", { bus: "mix-2" })).toMatchObject({ verdict: "round_tripped", stored: [{ kind: "numeric", value: String(values["586:0:2"]) }, { kind: "numeric", value: "1" }] });
    // Where every instance holds the value read, the item is written back as any other.
    expect(itemOf(record, "bus.name", { bus: "mix-2" })).toMatchObject({ verdict: "round_tripped", stored: null });
    // Each instance is written its test value, then its own value back.
    expect(writes.filter((write) => write.key === "584:0:1").map((write) => String(write.value)).at(-1)).toBe("Partner");
    expect(writes.filter((write) => write.key === "586:0:3").map((write) => String(write.value)).at(-1)).toBe("1");
    expectAsRead(state(), values);
  });

  it("leaves a MIX 1/2 name unwritten where its partner alone holds a preset, and writes everything else back (ST-30, ST-38)", async () => {
    const values: Record<string, number | string> = { ...fullUnit("URX22"), "584:0:1": 3 };
    const { peer, state } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "bus.name", { bus: "mix-1" })).toMatchObject({ verdict: "unrestorable", stored: [{ kind: "text", value: values["584:0:0"] }, { kind: "numeric", value: "3" }] });
    expect(writesOf(peer.requests).filter((key) => key === "584:0:0" || key === "584:0:1")).toEqual([]);
    expect(itemOf(record, "bus.name", { bus: "mix-2" })?.verdict).toBe("round_tripped");
    expect(record.data).toMatchObject({ refused: false, restored: true, restore_lines: [], left_without_line: [] });
    expectAsRead(state(), values);
  });

  it("finds at the end a MIX 1/2 name with a preset at either instance that another write changed, and lists it with no line (ST-30, ST-38)", async () => {
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    // A preset at the representative or at the partner; the link's test write changes the other instance, with no notification.
    for (const [preset, changed] of [
      ["584:0:0", "584:0:1"],
      ["584:0:1", "584:0:0"],
    ] as const) {
      const values: Record<string, number | string> = { ...fullUnit("URX22"), [preset]: 3 };
      let linkWrites = 0;
      const made = await unit("URX22", values, {
        onWrite: (key, _value, parameters) => {
          if (key === link && ++linkWrites === 1) (parameters as Map<string, number | string>).set(changed, "Changed");
        },
      });
      const run = await urx(["self-test", "--json"], made.peer.listPort);
      const record = result(run.stdout);
      expect(writesOf(made.peer.requests).filter((key) => key === "584:0:0" || key === "584:0:1"), preset).toEqual([]);
      expect(itemOf(record, "bus.name", { bus: "mix-1" })?.verdict, preset).toBe("not_restored");
      expect(record.data.restored, preset).toBe(false);
      expect((record.data.restore_lines as string[]).filter((line) => line.startsWith("bus name set --bus=mix-1 ")), preset).toEqual([]);
      expect((record.data.left_without_line as { setting: string; target: unknown }[]).filter((each) => each.setting === "bus.name"), preset).toEqual([expect.objectContaining({ target: { bus: "mix-1" } })]);
      await made.peer.close();
    }
  });

  // The representative's read refused, or the partner's stored read, with a preset at the representative or text at both;
  // the link's test write changes the partner, or nothing does.
  it.each([
    ["the representative's read refused, text at both, nothing changed", "584:0:0", false, false],
    ["the representative's read refused, text at both, the partner changed", "584:0:0", false, true],
    ["the partner's stored read refused, a preset at the representative, nothing changed", "584:0:1", true, false],
    ["the partner's stored read refused, a preset at the representative, the partner changed", "584:0:1", true, true],
    ["the partner's stored read refused, text at both, nothing changed", "584:0:1", false, false],
    ["the partner's stored read refused, text at both, the partner changed", "584:0:1", false, true],
  ] as const)("never writes, and does not take as restored, a MIX 1/2 name not every instance of which was read at the start, %s (ST-38)", async (label, refused, preset, change) => {
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const values: Record<string, number | string> = { ...fullUnit("URX22"), ...(preset ? { "584:0:0": 3 } : {}) };
    let linkWrites = 0;
    const made = await unit("URX22", values, {
      readSequences: { [`/vd/parameters/${refused}`]: [{ code: 404 }, null] },
      onWrite: (key, _value, parameters) => {
        if (change && key === link && ++linkWrites === 1) (parameters as Map<string, number | string>).set("584:0:1", "Changed");
      },
    });
    const record = result((await urx(["self-test", "--json"], made.peer.listPort)).stdout);
    expect(record.error, label).toBeNull();
    expect(writesOf(made.peer.requests).filter((key) => key === "584:0:0" || key === "584:0:1"), label).toEqual([]);
    expect(record.data.restored, label).toBe(false);
    expect((record.data.restore_lines as string[]).filter((line) => line.startsWith("bus name set --bus=mix-1 ")), label).toEqual([]);
    expect((record.data.left_without_line as { setting: string; target: unknown }[]).filter((each) => each.setting === "bus.name"), label).toEqual([expect.objectContaining({ target: { bus: "mix-1" } })]);
    await made.peer.close();
  });

  it("reads every instance of a MIX 1/2 name and color after each write, so a partner storing another value is found (ST-38)", async () => {
    // The partner of MIX 1's color stores 5 for its test write; of MIX 2's, for its write back.
    for (const [key, write, verdict] of [
      ["586:0:1", 1, "mismatch"],
      ["586:0:3", 2, "restore_mismatch"],
    ] as const) {
      const values: Record<string, number | string> = fullUnit("URX22");
      let writes = 0;
      const made = await unit("URX22", values, { storeWrite: (path) => (path.endsWith(`/${key}`) && ++writes === write ? 5 : undefined) });
      const run = await urx(["self-test", "--json"], made.peer.listPort);
      const record = result(run.stdout);
      expect(itemOf(record, "bus.color", { bus: key === "586:0:1" ? "mix-1" : "mix-2" })?.verdict, key).toBe(verdict);
      // The second write back puts the partner back, and the end reads it so.
      expect(record.data, key).toMatchObject({ restored: true });
      expectAsRead(made.state(), values);
      await made.peer.close();
    }
  });

  it("floors only settings on a grid, at every target on every model", async () => {
    const { targetRuleOf } = await import("../src/values.js");
    for (const model of ["URX22", "URX44", "URX44V"] as const) {
      for (const setting of SILENCE_SETTINGS) {
        for (const target of targetsOf(settingDefinitions[setting].rule, model) as Record<string, string | number>[]) expect(targetRuleOf(setting, target)?.kind, `${model} ${setting} ${JSON.stringify(target)}`).toBe("grid");
      }
    }
  });

  it("tests an LCD selection that names no element, and writes it back as the unit stored it (ST-29)", async () => {
    // Raw 512 names no element (F13-L-B): the panel selection reads unmapped, which no command writes.
    const values = { ...fullUnit("URX22"), "762:0:0": 512 };
    const { peer, state } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(record.error).toBeNull();
    expect(record.data).toMatchObject({ refused: false, restored: true, restore_lines: [] });
    expect(itemOf(record, "panel.stereo-selection", {})).toMatchObject({ captured: "unmapped", verdict: "round_tripped", stored: [{ kind: "numeric", value: "512" }], restore_read: "unmapped", final_read: "unmapped" });
    expect(writesOf(peer.requests).filter((key) => key === "762:0:0")).toHaveLength(2);
    expectAsRead(state(), values);
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toMatch(/\ncheck: [0-9]+ items to write, 1 of them to write back as the unit stores them, 0 with side effects not to write, 0 not to write: names held as presets and source pairs their own write cannot give back\n/);
    const dry = await urx(["self-test", "--dry-run"], peer.listPort);
    expect(dry.exit).toBe(0);
    expect(dry.stdout).toContain("; nothing is written (dry run)");
    expect(dry.stdout).toMatch(/\ncheck: [0-9]+ items to write, 1 of them to write back as the unit stores them, /);
  });

  it("tests an LCD selection with the next element the model's selection names, wrapping from the last bus (F13-L-B)", async () => {
    // URX22: CH 1 is raw 0, CH 9/10 right raw 263, FX 1 raw 768 and MIX 2 raw 1282: a stereo side goes on to the first bus,
    // and the last bus wraps to the first mono channel.
    for (const [raw, captured, next] of [
      [263, "channel-9-right", 768],
      [1282, "mix-2", 0],
    ] as const) {
      const values = { ...fullUnit("URX22"), "762:0:0": raw };
      const { peer, state, writes } = await unit("URX22", values);
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit, captured).toBe(0);
      const record = result(run.stdout);
      expect(itemOf(record, "panel.stereo-selection", {}), captured).toMatchObject({ captured, verdict: "round_tripped", final_read: captured });
      expect(
        writes.filter((write) => write.key === "762:0:0").map((write) => Number(write.value)),
        captured,
      ).toEqual([next, raw]);
      expectAsRead(state(), values);
      await peer.close();
    }
  });

  it("writes a value back once more as the unit stored it, when its write back read as another value (ST-29, ST-31)", async () => {
    const values = { ...fullUnit("URX22"), "762:0:0": 512 };
    // The selection's write back as stored is taken as channel 3 right, not its test value; its second write back is taken.
    let writesOfIt = 0;
    const { peer, state, writes } = await unit("URX22", values, { storeWrite: (path) => (path.endsWith("/762:0:0") && ++writesOfIt === 2 ? 257 : undefined) });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(itemOf(record, "panel.stereo-selection", {})).toMatchObject({ verdict: "restore_mismatch", rewrite_read: "unmapped" });
    expect(rewritten(record, writes)).toEqual(["762:0:0"]);
    expect(String(writes.at(-1)?.value)).toBe("512");
    expect(record.data).toMatchObject({ restored: true, restore_lines: [], left_without_line: [] });
    expectAsRead(state(), values);
  });

  it("lists a value to write back as the unit stored it with no restore line, after a stop at once", async () => {
    const values = { ...fullUnit("URX22"), "762:0:0": 512 };
    // A Console Lock once the selection's test write is answered, at the run's next request, which it sends only after that
    // answer: its write back is not sent.
    let armed = false;
    const locking = {
      onWrite: (key: string) => {
        if (key === "762:0:0") armed = true;
      },
      holdIf: () => {
        if (armed) peer?.notify("<id-a>", LOCK, 1);
        armed = false;
        return false;
      },
    };
    const first = await unit("URX22", values, locking);
    const run = await urx(["self-test", "--json"], first.peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "panel.stereo-selection", {})?.verdict).toBe("not_restored");
    expect((record.data.restore_lines as string[]).some((line) => line.startsWith("panel stereo-selection set"))).toBe(false);
    expect(record.data.left_without_line).toEqual([{ setting: "panel.stereo-selection", target: {}, captured: "unmapped", stored: [{ kind: "numeric", value: "512" }] }]);
    // The same, from a unit as first read, in the human output.
    await first.peer.close();
    const again = await unit("URX22", values, locking);
    const human = await urx(["self-test"], again.peer.listPort);
    expect(human.stdout).toContain("self-test: these were not restored, or are not known to be, and no command writes back their value first read; each is shown as first read:\npanel stereo-selection: read unmapped\n");
  });

  it("takes a value its write cannot give back as unread where its read as stored fails, and writes no setting whose write changes others", async () => {
    // The selection reads unmapped, then the unit refuses its read as stored, and reads it again at the end.
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), "762:0:0": 512 }, { readSequences: { "/vd/parameters/762:0:0": [512, { code: 404 }, 512] } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(itemOf(record, "panel.stereo-selection", {})).toMatchObject({ verdict: "unread", stored: null });
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })?.verdict).toBe("unrestorable_effect");
    expect(writesOf(peer.requests)).not.toContain("762:0:0");
  });

  it("takes a notification of a value written back as stored after its final read, and writes it back once more", async () => {
    // After the selection's final read (its capture, its read as stored, its read after the side-effect round trips, its test
    // read, its read after its write back, its final read), the unit moves it to another value that names no element, and
    // notifies it.
    let reads = 0;
    const { peer, state, writes } = await unit("URX22", { ...fullUnit("URX22"), "762:0:0": 512 }, {
      onRead: (key, parameters) => {
        if (key !== "762:0:0" || ++reads !== 6) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set("762:0:0", 513);
          peer?.notify("<id-a>", "/vd/parameters/762:0:0", 513);
        });
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "panel.stereo-selection", {})).toMatchObject({ verdict: "round_tripped", final_read: "unmapped", rewrite_read: "unmapped" });
    expect(rewritten(record, writes)).toEqual(["762:0:0"]);
    expect(String(state().get("762:0:0"))).toBe("512");
  });

  it("takes a value as unread where its read as stored is not the value first read, and writes it not", async () => {
    const gain = keyOf("URX22", "input.gain", { input: 1 }) as string;
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    for (const [label, key, setting, target, sequence, exit] of [
      // 0.01 dB first, then 0.02 dB as stored: an input gain not read, so nothing is written.
      ["a gain that changed between its reads", gain, "input.gain", { input: 1 }, [1, 2], 1],
      // A name longer than a write takes, a preset as stored, then the name again.
      ["a long name read as a preset when stored", name, "channel.name", { channel: 1 }, ["a name longer than eight", 3, "a name longer than eight"], 0],
    ] as const) {
      const { peer } = await unit("URX22", { ...fullUnit("URX22"), [key]: sequence[0] }, { readSequences: { [`/vd/parameters/${key}`]: sequence } });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit, label).toBe(exit);
      const record = result(run.stdout);
      expect(itemOf(record, setting, target), label).toMatchObject({ verdict: "unread", stored: null });
      expect(writesOf(peer.requests), label).not.toContain(key);
      await peer.close();
    }
  });

  it("writes nothing back, and lists with no line, a value its own write cannot give back whose stored values are not known", async () => {
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    // A name longer than a write takes, then a preset as stored and at every read after it.
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [name]: "a name longer than eight" }, { readSequences: { [`/vd/parameters/${name}`]: ["a name longer than eight", 3] } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(record.error).toBeNull();
    expect(itemOf(record, "channel.name", { channel: 1 })).toMatchObject({ verdict: "not_restored", stored: null });
    expect((record.data.restore_lines as string[]).some((line) => line.startsWith("channel name set"))).toBe(false);
    expect(record.data.left_without_line).toEqual([{ setting: "channel.name", target: { channel: 1 }, captured: { value: "a name longer than eight", name_kind: "text", preset_index: null }, stored: null }]);
    expect(writesOf(peer.requests)).not.toContain(name);
  });

  it("writes a knob assignment the command does not list back as the unit stored it (ST-29)", async () => {
    const [named, first, second] = KNOB_RULES["knob.assignment"].components.map((component) => `${component.paramId}:0:0`) as [string, string, string];
    const values = { ...fullUnit("URX22"), [named]: "No Assign", [first]: "Screen", [second]: "" };
    const { peer, state } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    const target = (targetsOf(settingDefinitions["knob.assignment"].rule, "URX22") as Record<string, string | number>[])[0] as Record<string, string | number>;
    expect(itemOf(record, "knob.assignment", target)).toMatchObject({
      verdict: "round_tripped",
      stored: [
        { kind: "text", value: "No Assign" },
        { kind: "text", value: "Screen" },
        { kind: "text", value: "" },
      ],
    });
    expectAsRead(state(), values);
  });

  it("leaves a name held as a preset unwritten, and writes everything else, side-effect settings included (ST-30)", async () => {
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [name]: 3 });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.name", { channel: 1 })).toMatchObject({ verdict: "unrestorable", planned: null, stored: null });
    expect(writesOf(peer.requests)).not.toContain(name);
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })?.verdict).toBe("round_tripped");
    expect(record.data).toMatchObject({ refused: false, restored: true });
  });

  it("finds at the end a name held as a preset that another write changed, and lists it with no line (ST-30)", async () => {
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    // The link's test write turns the preset name to another preset, with no notification.
    let linkWrites = 0;
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [name]: 3 }, {
      onWrite: (key, _value, parameters) => {
        if (key === link && ++linkWrites === 1) (parameters as Map<string, number | string>).set(name, 4);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.name", { channel: 1 })?.verdict).toBe("not_restored");
    expect(record.data.restored).toBe(false);
    expect((record.data.restore_lines as string[]).some((line) => line.startsWith("channel name set"))).toBe(false);
    expect((record.data.left_without_line as { setting: string }[]).map((item) => item.setting)).toEqual(["channel.name"]);
    expect(writesOf(peer.requests)).not.toContain(name);
  });

  it("leaves a source pair its own write cannot give back unwritten, split or not taken at its destination, and writes everything else (ST-39)", async () => {
    // MAIN's sides split, STEREO's left lane on both; STREAMING at none, which no write to it takes.
    const main = [keyOf("URX44V", "output.source", { output: "main", side: "left" }), keyOf("URX44V", "output.source", { output: "main", side: "right" })] as string[];
    const stream = [keyOf("URX44V", "bus.source", { bus: "stream", side: "left" }), keyOf("URX44V", "bus.source", { bus: "stream", side: "right" })] as string[];
    const values = { ...fullUnit("URX44V"), [main[0] as string]: 256, [main[1] as string]: 256, [stream[0] as string]: 4294967295, [stream[1] as string]: 4294967295 };
    const { peer, state } = await unit("URX44V", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "output.source-pair", { output: "main" })).toMatchObject({ verdict: "unrestorable", captured: "split" });
    expect(itemOf(record, "bus.source-pair", { bus: "stream" })).toMatchObject({ verdict: "unrestorable", captured: "none" });
    for (const key of [...main, ...stream]) expect(writesOf(peer.requests), key).not.toContain(key);
    // Both are read again at the end as their two sides; every other pair is tested.
    expect(itemOf(record, "output.source-pair", { output: "line" })?.verdict).toBe("round_tripped");
    expect(itemOf(record, "bus.source-pair", { bus: "monitor-1" })?.verdict).toBe("round_tripped");
    expect(record.data).toMatchObject({ refused: false, restored: true, restore_lines: [] });
    expectAsRead(state(), values);
    // A change of a side another write makes is found at the end, and the pair is listed with no line.
    const link = keyOf("URX44V", "channel.stereo-link", { channel: 1 }) as string;
    let linkWrites = 0;
    const changed = await unit("URX44V", values, {
      onWrite: (key, _value, parameters) => {
        if (key === link && ++linkWrites === 1) (parameters as Map<string, number | string>).set(main[1] as string, 257);
      },
    });
    const after = result((await urx(["self-test", "--json"], changed.peer.listPort)).stdout);
    expect(itemOf(after, "output.source-pair", { output: "main" })?.verdict).toBe("not_restored");
    expect(after.data.restored).toBe(false);
    expect((after.data.restore_lines as string[]).some((line) => line.startsWith("output source set --output=main "))).toBe(false);
    expect((after.data.left_without_line as { setting: string; target: object }[]).map((item) => `${item.setting} ${JSON.stringify(item.target)}`)).toEqual(['output.source-pair {"output":"main"}']);
    for (const key of main) expect(writesOf(changed.peer.requests), key).not.toContain(key);
  });

  it("compares a source pair it never writes by both sides read once at the start, and never confirms one not read at the start or the end (ST-39)", async () => {
    const main = [keyOf("URX44V", "output.source", { output: "main", side: "left" }), keyOf("URX44V", "output.source", { output: "main", side: "right" })] as [string, string];
    const link = keyOf("URX44V", "channel.stereo-link", { channel: 1 }) as string;
    // MAIN's sides at STEREO's left lane: split, as with MIX 1's left lane on the right.
    const values = { ...fullUnit("URX44V"), [main[0]]: 256, [main[1]]: 256 };
    const listed = (record: Record<string, any>) => (record.data.left_without_line as { setting: string; target: object }[]).map((item) => `${item.setting} ${JSON.stringify(item.target)}`);
    for (const [label, settings, verdict] of [
      // Another write moves the right side from one split to another: the pair still reads split, its sides do not match.
      [
        "changed",
        { onWrite: (key: string, _value: unknown, parameters: ReadonlyMap<string, number | string>) => void (key === link && (parameters as Map<string, number | string>).set(main[1], 288)) },
        "not_restored",
      ],
      // The unit refuses the right side's read at the start: what the pair held is not known.
      ["refused", { readSequences: { [`/vd/parameters/${main[1]}`]: [{ code: 400 }, null] } }, "unconfirmed"],
      // The right side holds a value no source lane decodes: the pair's reply is outside its range.
      ["undecodable", { readSequences: { [`/vd/parameters/${main[1]}`]: [12345, null] } }, "unconfirmed"],
    ] as const) {
      const { peer } = await unit("URX44V", values, settings as Partial<PeerUnit>);
      const record = result((await urx(["self-test", "--json"], peer.listPort)).stdout);
      expect(itemOf(record, "output.source-pair", { output: "main" })?.verdict, label).toBe(verdict);
      expect(record.data.restored, label).toBe(false);
      expect((record.data.restore_lines as string[]).some((line) => line.startsWith("output source set --output=main ")), label).toBe(false);
      expect(listed(record), label).toContain('output.source-pair {"output":"main"}');
      for (const key of main) expect(writesOf(peer.requests), `${label} ${key}`).not.toContain(key);
      // Both sides are read once at the start, and once at the end where the run got there.
      expect(readsOf(peer.requests).filter((key) => key === main[1]), label).toHaveLength(2);
      await peer.close();
    }
    // A run that stops before its final read leaves the pair not known, listed with no line.
    let locked = false;
    const stopped = await unit("URX44V", values, {
      onWrite: (key) => {
        if (key !== link || locked) return;
        locked = true;
        setTimeout(() => stopped.peer.notify("<id-a>", LOCK, 1), 0);
      },
    });
    const record = result((await urx(["self-test", "--json"], stopped.peer.listPort)).stdout);
    expect(locked).toBe(true);
    expect(record.data.restored).toBe(false);
    expect(listed(record)).toContain('output.source-pair {"output":"main"}');
    expect(readsOf(stopped.peer.requests).filter((key) => key === main[1])).toHaveLength(1);
  });

  it("keeps a name held as a preset that a read at the end found changed listed, though a second write back made that read stale (ST-30, ST-31)", async () => {
    const name = keyOf("URX44V", "channel.name", { channel: 1 }) as string;
    const pan = keyOf("URX44V", "channel.pan", { channel: 1 }) as string;
    for (const changed of [true, false]) {
      const values = { ...fullUnit("URX44V"), [name]: 3, [pan]: 10 };
      // The pan's test write turns the name to another preset (or not); its write back stores 5, so it is written back once
      // more, and the unit locks before the reads after that.
      let panWrites = 0;
      const box: { peer?: Peer } = {};
      const made = await unit("URX44V", values, {
        storeWrite: (path) => (path.endsWith(`/${pan}`) && ++panWrites === 2 ? 5 : undefined),
        onWrite: (key, _value, parameters) => {
          if (key !== pan) return;
          if (panWrites === 1 && changed) (parameters as Map<string, number | string>).set(name, 4);
          if (panWrites === 3) queueMicrotask(() => box.peer?.notify("<id-a>", LOCK, 1));
        },
      });
      box.peer = made.peer;
      const record = result((await urx(["self-test", "--json"], made.peer.listPort)).stdout);
      expect(panWrites, String(changed)).toBe(3);
      const listed = (record.data.left_without_line as { setting: string }[]).map((item) => item.setting);
      expect(listed.includes("channel.name"), String(changed)).toBe(changed);
      expect((record.data.restore_lines as string[]).some((line) => line.startsWith("channel name set")), String(changed)).toBe(false);
      for (const key of [name]) expect(writesOf(made.peer.requests), key).not.toContain(key);
      await made.peer.close();
    }
  });

  it("takes no read at the end from before a second write back as a source pair's, which a stop then leaves not known (ST-31, ST-39)", async () => {
    const main = [keyOf("URX44V", "output.source", { output: "main", side: "left" }), keyOf("URX44V", "output.source", { output: "main", side: "right" })] as [string, string];
    const pan = keyOf("URX44V", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX44V"), [main[0]]: 256, [main[1]]: 256, [pan]: 10 };
    // The pan's write back stores 5, so it is written back once more; that write moves MAIN's right side to another split,
    // and the unit locks before the reads after it.
    let panWrites = 0;
    const box: { peer?: Peer } = {};
    const made = await unit("URX44V", values, {
      storeWrite: (path) => (path.endsWith(`/${pan}`) && ++panWrites === 2 ? 5 : undefined),
      onWrite: (key, _value, parameters) => {
        if (key !== pan || panWrites !== 3) return;
        (parameters as Map<string, number | string>).set(main[1], 288);
        queueMicrotask(() => box.peer?.notify("<id-a>", LOCK, 1));
      },
    });
    box.peer = made.peer;
    const record = result((await urx(["self-test", "--json"], made.peer.listPort)).stdout);
    expect(panWrites).toBe(3);
    expect(record.data.restored).toBe(false);
    // Read at the end once, before the second write back, and not since.
    expect(readsOf(made.peer.requests).filter((key) => key === main[1])).toHaveLength(2);
    expect((record.data.left_without_line as { setting: string; target: object }[]).map((item) => `${item.setting} ${JSON.stringify(item.target)}`)).toContain('output.source-pair {"output":"main"}');
    expect((record.data.restore_lines as string[]).some((line) => line.startsWith("output source set --output=main "))).toBe(false);
  });

  it("waits for a source pair write's notification of the side it changes only (ST-11, F07-R-B)", async () => {
    // MAIN at channel 2 on both sides: its test value, the mono pair 1-2, changes the left side only.
    const main = [keyOf("URX44V", "output.source", { output: "main", side: "left" }), keyOf("URX44V", "output.source", { output: "main", side: "right" })] as [string, string];
    const values = { ...fullUnit("URX44V"), [main[0]]: 1, [main[1]]: 1 };
    const { peer, state, writes } = await unit("URX44V", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "output.source-pair", { output: "main" })).toMatchObject({ verdict: "round_tripped", captured: "channel-2", planned: "channel-1-2" });
    expect(writes.filter((write) => main.includes(write.key)).map((write) => write.key)).toEqual([...main, ...main]);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("tests a recorder source only while the recorder is stopped", async () => {
    const source = keysOf("URX44V", ["recorder.source"]);
    const state = [...keysOf("URX44V", ["recorder.state"])][0] as string;
    expect(source.size).toBeGreaterThan(0);
    const recording = await unit("URX44V", { ...fullUnit("URX44V"), [state]: 3 });
    const run = await urx(["self-test", "--json"], recording.peer.listPort);
    expect(run.exit).toBe(0);
    const pairs = itemsOf(result(run.stdout)).filter((item) => item.setting === "recorder.source-pair");
    expect(pairs).toHaveLength(8);
    expect(pairs.every((item) => item.verdict === "not_applicable")).toBe(true);
    expect(readsOf(recording.peer.requests)).toContain(state);
    expect(writesOf(recording.peer.requests).filter((key) => source.has(key))).toEqual([]);
    await recording.peer.close();
    const stopped = await unit("URX44V", { ...fullUnit("URX44V"), [state]: 0 });
    const tested = await urx(["self-test", "--json"], stopped.peer.listPort);
    expect(tested.exit).toBe(0);
    expect(new Set(writesOf(stopped.peer.requests).filter((key) => source.has(key)))).toEqual(source);
  });

  it("does not write a setting the unit drives by what another setting reads, as a settings file's application does not", async () => {
    const values = fullUnit("URX22");
    const on = (setting: string, target: object) => (values[keyOf("URX22", setting, target) as string] = 1);
    // Channel 1: the COMP and PEQ 1-knobs On. Channel 2: Auto Makeup On. FX 1: Mono Delay with Sync On.
    on("channel.comp.one-knob.on", { channel: 1 });
    on("channel.eq.one-knob.on", { channel: 1 });
    on("channel.comp.auto-makeup", { channel: 2 });
    const fx: FxParameterRule = FX_RETURN_RULES["bus.fx.parameter"];
    const delay = fx.effects["mono-delay"];
    values[keyOf("URX22", "bus.fx.type", { bus: "fx-1" }) as string] = Number(delay?.selector["fx-1"]);
    values[`${fx.buses["fx-1"]?.array}:0:${delay?.parameters["sync"]?.slot}`] = 1;
    // A Delay Time of 0.1 ms (raw 1): raw 0 is below its range.
    values[`${fx.buses["fx-1"]?.array}:0:${delay?.parameters["delay-time"]?.slot}`] = 1;
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    // Every driven item read is not applicable, and none is written; a value 0 does not decode to is unread.
    const writes = writesOf(peer.requests);
    const driven = [
      ...["channel.comp.threshold", "channel.comp.ratio", "channel.comp.gain", "channel.comp.knee", "channel.comp.attack", "channel.comp.release"].map((setting) => [setting, { channel: 1 }] as const),
      ...["low", "low-mid", "high-mid", "high"].map((band) => ["channel.eq.band.gain", { channel: 1, band }] as const),
      ["channel.comp.gain", { channel: 2 }] as const,
    ];
    for (const [setting, target] of driven) {
      expect(["not_applicable", "unread"], `${setting} ${JSON.stringify(target)}`).toContain(itemOf(record, setting, target)?.verdict);
      expect(writes).not.toContain(keyOf("URX22", setting, target));
    }
    expect(itemOf(record, "channel.comp.threshold", { channel: 1 })?.verdict).toBe("not_applicable");
    expect(itemOf(record, "channel.eq.band.gain", { channel: 1, band: "low" })?.verdict).toBe("not_applicable");
    expect(itemOf(record, "channel.comp.gain", { channel: 2 })?.verdict).toBe("not_applicable");
    expect(itemOf(record, "bus.fx.parameter", { bus: "fx-1", effect: "mono-delay", parameter: "delay-time" })?.verdict).toBe("not_applicable");
    // The same settings where nothing drives them are written.
    expect(itemOf(record, "channel.comp.threshold", { channel: 2 })?.verdict).toBe("round_tripped");
    expect(writes).toContain(keyOf("URX22", "channel.comp.threshold", { channel: 2 }));
  });

  it("writes a write back read as another value back once more, alone, and reports it as restore_mismatch (ST-31)", async () => {
    const values = fullUnit("URX22");
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    // The pan takes its test write; its write back stores 5; its second write back is taken.
    let panWrites = 0;
    const storeWrite = (path: string) => (path.endsWith(`/${pan}`) && ++panWrites === 2 ? 5 : undefined);
    const { peer, state, writes } = await unit("URX22", values, { storeWrite });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toBeNull();
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    // Its final read follows its second write back: every item is read once more after the second write backs.
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "restore_mismatch", restore_read: { value: 5 }, rewrite_read: { value: 10 }, final_read: { value: 10 } });
    expect(rewritten(record, writes)).toEqual([pan]);
    expectAsRead(state(), values);
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toContain("\nrewrite: 0 writes, 0 reads\n");
  });

  it("finds, reading everything once more, an item a second write back changed without a notification, and lists it", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    // The link's write back stores On; its second write back is taken, and centres the pan with no notification.
    let linkWrites = 0;
    const { peer, writes } = await unit("URX22", values, {
      storeWrite: (path) => (path.endsWith(`/${link}`) && ++linkWrites === 3 ? 1 : undefined),
      onWrite: (key, _value, parameters) => {
        if (key === link && linkWrites === 4) (parameters as Map<string, number | string>).set(pan, 0);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(rewritten(record, writes)).toEqual([link]);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "not_restored", final_read: { value: 0 } });
    expect(record.data).toMatchObject({ restored: false, restore_lines: ["channel pan set --channel=1 --value=10"] });
  });

  it("takes an item whose read at the end the unit refuses as not known, writes it back once more, and lists it", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    for (const [label, model, key, setting, target, value, from, line, again] of [
      // Its capture, read after the side-effect round trips, test read and read after its write back, then every read refused:
      // at the end, after its second write back, and after that.
      ["a pan", "URX22", pan, "channel.pan", { channel: 1 }, 10, 4, "channel pan set --channel=1 --value=10", 1],
      // A name held as a preset, never written: its capture, then its read at the end refused.
      ["a name held as a preset", "URX22", name, "channel.name", { channel: 1 }, 3, 1, null, 0],
      // A selection written back as stored: its capture, its read as stored, its read after the side-effect round trips, its
      // test read and its read after its write back.
      ["a value written back as stored", "URX22", "762:0:0", "panel.stereo-selection", {}, 512, 5, null, 1],
    ] as const) {
      const sequence = [...Array.from({ length: from }, () => null), { code: 404 }];
      const { peer } = await unit(model, { ...fullUnit(model), [key]: value }, { readSequences: { [`/vd/parameters/${key}`]: sequence } });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit, label).toBe(6);
      const record = result(run.stdout);
      expect(itemOf(record, setting, target), label).toMatchObject({ verdict: "unconfirmed", final_read: null });
      expect(record.data.restored, label).toBe(false);
      const listed = (record.data.left_without_line as { setting: string }[]).map((item) => item.setting);
      if (line === null) expect(listed, label).toEqual([setting]);
      else expect([record.data.restore_lines, listed], label).toEqual([[line], []]);
      expect((record.data.phases as { phase: string; writes: number }[]).find((phase) => phase.phase === "rewrite")?.writes, label).toBe(again);
      await peer.close();
    }
    // The human output says the item was not read at the end.
    const sequence = [null, null, null, null, { code: 404 }];
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [pan]: 10 }, { readSequences: { [`/vd/parameters/${pan}`]: sequence } });
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toMatch(/\nchannel pan \(channel 1\): unconfirmed, read [^\n]*, not read at the end\n/);
  });

  it("takes an item whose read at the end the unit refuses as unconfirmed, though its first write back read as another value", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    for (const [label, key, setting, target, value, stored, reads] of [
      // Its capture, read after the side-effect round trips, test read, read after its write back (5), read at the end (5), and
      // read after its second write back (10), then refused; or refused from its read after its second write back on.
      ["a pan read back after its second write back", pan, "channel.pan", { channel: 1 }, 10, 5, 6],
      ["a pan refused after its second write back", pan, "channel.pan", { channel: 1 }, 10, 5, 5],
      // A selection written back as stored, its first write back stored as raw 257 (a stereo channel's right side): its
      // capture, its read as stored and its read after the side-effect round trips come first.
      ["a value written back as stored", "762:0:0", "panel.stereo-selection", {}, 512, 257, 7],
    ] as const) {
      // Its first write back stores another value; its second is taken as written.
      let writes = 0;
      const { peer } = await unit("URX22", { ...fullUnit("URX22"), [key]: value }, {
        storeWrite: (path) => (path.endsWith(`/${key}`) && ++writes === 2 ? stored : undefined),
        readSequences: { [`/vd/parameters/${key}`]: [...Array.from({ length: reads }, () => null), { code: 404 }] },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit, label).toBe(6);
      const record = result(run.stdout);
      const item = itemOf(record, setting, target);
      expect(item, label).toMatchObject({ verdict: "unconfirmed", final_read: null });
      // The first write back's other value stays in its read after it.
      expect(JSON.stringify(item?.restore_read), label).not.toBe(JSON.stringify(item?.captured));
      expect((record.data.counts as Record<string, number>).unconfirmed, label).toBe(1);
      expect(record.data.restored, label).toBe(false);
      await peer.close();
    }
  });

  it("takes an item whose read at the end the unit refuses as not known, even where the unit notified its value first read after that", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    // Its capture, read after the side-effect round trips, test read and read after its write back; its read at the end
    // refused, as the unit notifies its value first read.
    let reads = 0;
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [pan]: 10 }, {
      readSequences: { [`/vd/parameters/${pan}`]: [null, null, null, null, { code: 404 }] },
      onRead: (key) => {
        if (key === pan && ++reads === 5) queueMicrotask(() => peer?.notify("<id-a>", `/vd/parameters/${pan}`, 10));
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "unconfirmed", final_read: null });
    expect(record.data).toMatchObject({ restored: false, restore_lines: ["channel pan set --channel=1 --value=10"] });
  });

  it("takes a notification during the prerequisite read of a second write back as not standing for a read the unit refuses", async () => {
    // The REV-X Hall Reverb Time of FX 1: its writes not notified, its reads after its test read refused, and its second
    // write back stored as another value. Its value first read is notified while the effect selection read before that
    // second write back is held, the first pass finding which read that is.
    const time = "681:0:7";
    const type = keyOf("URX22", "bus.fx.type", { bus: "fx-1" }) as string;
    const values = fullUnit("URX22");
    const captured = values[time] as number;
    const scenario = async (holdAt: number) => {
      let typeReads = 0;
      let timeWrites = 0;
      let before = -1;
      const { peer, state } = await unit("URX22", values, {
        unnotified: [`/vd/parameters/${time}`],
        readSequences: { [`/vd/parameters/${time}`]: [null, null, null, { code: 404 }] },
        storeWrite: (path) => (path.endsWith(`/${time}`) && ++timeWrites === 3 ? captured + 1 : undefined),
        onWrite: (key) => {
          if (key === time && timeWrites === 3) before = typeReads;
        },
        holdIf: (method, key) => {
          if (method !== "get" || key !== type || ++typeReads !== holdAt) return false;
          setTimeout(() => {
            peer?.notify("<id-a>", `/vd/parameters/${time}`, captured);
            setTimeout(() => peer?.answerHeld(), 100);
          }, 0);
          return true;
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      const held = state().get(time);
      await peer.close();
      return { before, timeWrites, held, run };
    };
    const first = await scenario(-1);
    expect(first.timeWrites).toBe(3);
    const second = await scenario(first.before);
    expect([second.before, second.timeWrites, second.held]).toEqual([first.before, 3, captured + 1]);
    expect(second.run.exit).toBe(6);
    const record = result(second.run.stdout);
    expect(itemOf(record, "bus.fx.parameter", { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" })?.verdict).toBe("unconfirmed");
    expect(record.data).toMatchObject({ restored: false, restore_lines: ["bus fx parameter set --bus=fx-1 --effect=rev-x-hall --parameter=reverb-time --value=0.103"] });
  }, 60_000);

  it("reports a run that stops before it reads every item back at the end as not restored, in the result and the human output", async () => {
    // The link's second write back centres the pan with no notification and the unit locks: no item is read after it.
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const scenario = async (args: string[]) => {
      const values = fullUnit("URX22");
      values[pan] = 10;
      let linkWrites = 0;
      // The lock comes at the run's next request after that write back, which it sends only once it has its answer.
      let armed = false;
      const { peer } = await unit("URX22", values, {
        storeWrite: (path) => (path.endsWith(`/${link}`) && ++linkWrites === 3 ? 1 : undefined),
        onWrite: (key, _value, parameters) => {
          if (key !== link || linkWrites !== 4) return;
          (parameters as Map<string, number | string>).set(pan, 0);
          armed = true;
        },
        holdIf: () => {
          if (armed) peer?.notify("<id-a>", LOCK, 1);
          armed = false;
          return false;
        },
      });
      const run = await urx(args, peer.listPort);
      await peer.close();
      return run;
    };
    const run = await scenario(["self-test", "--json"]);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(record.data).toMatchObject({ restored: false });
    const human = await scenario(["self-test"]);
    expect(human.stdout).toMatch(/; it stopped before it read every item back at the end; the run stopped\n$/);
    // The unit locks while the pan is read at the end, before the second write backs: the items after it are not read.
    let reads = 0;
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [pan]: 10 }, {
      holdIf: (method, key) => {
        if (method !== "get" || key !== pan || ++reads !== 5) return false;
        setTimeout(() => {
          peer?.notify("<id-a>", LOCK, 1);
          setTimeout(() => peer?.answerHeld(), 100);
        }, 0);
        return true;
      },
    });
    const locked = await urx(["self-test", "--json"], peer.listPort);
    expect(reads).toBe(5);
    expect(locked.exit).toBe(1);
    expect(result(locked.stdout).data).toMatchObject({ restored: false, restore_lines: [] });
  });

  it("stops at a Console Lock while the levels are written back, with nothing more written", async () => {
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    const posts = new Map<string, number>();
    let held = "";
    const { peer } = await unit("URX22", fullUnit("URX22"), {
      // The first level's write back (its second write) is held; the unit locks meanwhile.
      holdIf: (method, key) => {
        if (method !== "post" || !silence.has(key)) return false;
        posts.set(key, (posts.get(key) ?? 0) + 1);
        if (held !== "" || posts.get(key) !== 2) return false;
        held = key;
        setTimeout(() => {
          peer?.notify("<id-a>", LOCK, 1);
          setTimeout(() => peer?.answerHeld(), 100);
        }, 0);
        return true;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(held).not.toBe("");
    // Writes were accepted before the lock stopped the run: a partial success (E1).
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(record.error?.code).toBe("precondition_failed");
    expect(record.data).toMatchObject({ restored: false });
    // No other level was written back after the held one.
    expect([...posts.entries()].filter(([key, count]) => key !== held && count > 1)).toEqual([]);
  });

  it("takes an item a second write back changed without a notification as not known where its read after that is refused", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    // As above, the link's second write back centres the pan with no notification; the pan's read after it is refused.
    let linkWrites = 0;
    const { peer } = await unit("URX22", values, {
      storeWrite: (path) => (path.endsWith(`/${link}`) && ++linkWrites === 3 ? 1 : undefined),
      onWrite: (key, _value, parameters) => {
        if (key === link && linkWrites === 4) (parameters as Map<string, number | string>).set(pan, 0);
      },
      readSequences: { [`/vd/parameters/${pan}`]: [null, null, null, null, null, { code: 404 }] },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "unconfirmed", final_read: null });
    expect(record.data).toMatchObject({ restored: false, restore_lines: ["channel pan set --channel=1 --value=10"] });
  });

  it("lists the restore line of a write back read as another value twice, and exits 6", async () => {
    const values = fullUnit("URX22");
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    // The pan's write back and its second write back store 5; a later write is taken.
    let panWrites = 0;
    const storeWrite = (path: string) => (path.endsWith(`/${pan}`) && [2, 3].includes(++panWrites) ? 5 : undefined);
    const { peer, state } = await unit("URX22", values, { storeWrite });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(record.data).toMatchObject({ restored: false, restore_lines: ["channel pan set --channel=1 --value=10"] });
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "restore_mismatch", rewrite_read: { value: 5 } });
    expect(itemsOf(record).filter((item) => item.verdict === "restore_mismatch" || item.verdict === "not_restored")).toHaveLength(1);
    const replay = await urx(["run", commandFile(record.data.restore_lines as string[])], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
    // The same, from a unit as first read, in the human output.
    await peer.close();
    panWrites = 0;
    const again = await unit("URX22", values, { storeWrite });
    const human = await urx(["self-test"], again.peer.listPort);
    expect(human.stdout).toMatch(/\nchannel pan \(channel 1\): restore_mismatch, read [^,]+, wrote [^,]+, read back [^,]+, after the write back [^,]+, at the end [^,]+, after writing it back again [^,\n]+\n/);
  });

  it("refuses a run whose output level, bus master or input gain cannot be read, before any write", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": undecodable("URX22", "output.level", { output: "phones-1" }) };
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(record.data).toMatchObject({ refused: true, restored: true, restore_lines: [] });
    expect(itemOf(record, "output.level", { output: "phones-1" })?.verdict).toBe("unread");
    expect(writesOf(peer.requests)).toEqual([]);
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toContain("\ncheck: an output level, a bus master or an input gain could not be read; nothing was written\n");
  });

  it("writes the levels back and nothing else when one does not read back at its lowest value", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    // The phones level keeps 5 whatever is written.
    const { peer, state } = await unit("URX22", values, { storeWrite: (path) => (path.endsWith("/725:0:0") ? 50 : undefined) });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    // The levels are written back and read back, but the run stops with no read of every item at the end: not reported restored.
    expect(record.data).toMatchObject({ refused: false, restored: false, restore_lines: [] });
    // No notification follows a write the unit does not take, so the mismatch reads as unsettled (ST-10).
    expect(itemOf(record, "output.level", { output: "phones-1" })).toMatchObject({ verdict: "unsettled", test_read: { value: 5, state: "finite" } });
    // Each level written to its lowest value and back, and no other setting written.
    const writes = writesOf(peer.requests);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((key) => silence.has(key))).toBe(true);
    for (const key of new Set(writes)) expect(writes.filter((each) => each === key), key).toHaveLength(2);
    expectAsRead(state(), values);
  });

  it("writes the levels back and nothing else when one is notified above its lowest value after its read", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    // The phones level's read after its floor write is answered at its lowest value; the unit then raises it to 3 and notifies it.
    let levelReads = 0;
    const { peer } = await unit("URX22", values, {
      onRead: (key, parameters) => {
        if (key !== "725:0:0" || ++levelReads !== 2) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set("725:0:0", 30);
          peer?.notify("<id-a>", "/vd/parameters/725:0:0", 30);
        });
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(levelReads).toBeGreaterThanOrEqual(2);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    const writes = writesOf(peer.requests);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((key) => silence.has(key))).toBe(true);
  });

  for (const [label, model, read, count] of [
    ["a control's read before the Threshold's test write", "URX22", "comp-one-knob", 4],
    ["the recorder state's read before a source's test write", "URX44V", "recorder", 2],
  ] as const) {
    it(`sends no write once a floored level is notified above its lowest value during ${label}`, async () => {
      const values = { ...fullUnit(model), "725:0:0": 50 };
      const key = read === "recorder" ? ([...keysOf(model, ["recorder.state"])][0] as string) : (keyOf(model, "channel.comp.one-knob.on", { channel: 1 }) as string);
      // That read is held while the unit raises the phones level to 3 and notifies it, and answered once the notification is in.
      let reads = 0;
      let before = -1;
      const { peer, writes } = await unit(model, values, {
        holdIf: (method, at) => {
          if (method !== "get" || at !== key || ++reads !== count) return false;
          before = writes.length;
          setTimeout(() => {
            peer?.notify("<id-a>", "/vd/parameters/725:0:0", 30);
            setTimeout(() => peer?.answerHeld(), 100);
          }, 0);
          return true;
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      const record = result(run.stdout);
      expect(before, label).toBeGreaterThan(0);
      expect(record.error, label).toMatchObject({ code: "precondition_failed" });
      expect(writes.slice(before).map((write) => write.key), label).toEqual([]);
      expect(run.exit, label).toBe(6);
      expect((record.data.restore_lines as string[]).length, label).toBeGreaterThan(0);
    });
  }

  it("writes no setting whose write changes others when any setting could not be read", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [pan]: undecodable("URX22", "channel.pan", { channel: 1 }) };
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("unread");
    const sideEffects = itemsOf(record).filter((item) => item.class === "side_effect");
    expect(sideEffects.some((item) => item.verdict === "unrestorable_effect")).toBe(true);
    expect(sideEffects.every((item) => ["unrestorable_effect", "not_applicable", "excluded"].includes(item.verdict as string))).toBe(true);
    const writes = writesOf(peer.requests);
    for (const key of keysOf("URX22", SIDE_EFFECT_SETTINGS)) expect(writes, key).not.toContain(key);
    // The other settings are still tested.
    expect(itemOf(record, "channel.pan", { channel: 2 })?.verdict).toBe("round_tripped");
  });

  it("reads the recorder state before each recorder source pair write, writes none once it is not stopped, and lists the written one's restore line", async () => {
    // A pair's two tracks are written as one operation, the state read before it (F07-R-B, ST-3).
    const source = keysOf("URX44V", ["recorder.source"]);
    const recorder = [...keysOf("URX44V", ["recorder.state"])][0] as string;
    const values = { ...fullUnit("URX44V"), [recorder]: 0 };
    let started = false;
    const { peer, writes } = await unit("URX44V", values, {
      // Recording starts at the first recorder source pair's test write, with no notification.
      onWrite: (key, _value, parameters) => {
        if (started || !source.has(key)) return;
        started = true;
        (parameters as Map<string, number | string>).set(recorder, 3);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    // The first pair is written once, both its tracks, and never written back; no other is written.
    const written = writes.filter((write) => source.has(write.key)).map((write) => write.key);
    expect(written).toEqual(["736:0:0", "736:0:1"]);
    const items = itemsOf(record).filter((item) => item.setting === "recorder.source-pair");
    expect(items.filter((item) => item.verdict === "not_restored")).toHaveLength(1);
    expect(items.filter((item) => item.verdict !== "not_restored").every((item) => item.verdict === "not_applicable")).toBe(true);
    expect((record.data.restore_lines as string[]).filter((line) => line.startsWith("recorder source set "))).toHaveLength(1);
    // The capture's read, the one before the first source's test write, and the one before the second's, which reads it recording.
    expect(readsOf(peer.requests).filter((key) => key === recorder)).toHaveLength(3);
  });
});

describe("side-effect items (ST-2)", { timeout: FULL_RUN_MS }, () => {
  it("round-trips a side-effect item on its own, and the final write back restores what it changed natively", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    const { peer, state, writes } = await unit("URX22", values, { writeEffects: { [`/vd/parameters/${link}`]: { [pan]: 0 } } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    // The link's own two writes follow each other, before the pan's test write.
    const keys = writes.map((write) => write.key);
    const linkWrites = keys.flatMap((key, index) => (key === link ? [index] : []));
    expect(linkWrites.length).toBe(3);
    expect(linkWrites[1]).toBe((linkWrites[0] as number) + 1);
    expect(keys.indexOf(pan)).toBeGreaterThan(linkWrites[1] as number);
    expect(String(state().get(pan))).toBe("10");
    expect(String(state().get(link))).toBe("0");
  });

  it("reads each item to test again after the side-effect round trips, which can change one with no notification (ST-35)", async () => {
    const values = fullUnit("URX22");
    // STEREO's EQ type round trip turns its EQ on, with no notification, as the unit was measured to do.
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const on = keyOf("URX22", "bus.eq.on", { bus: "stereo" }) as string;
    values[on] = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => {
        if (key === type) (parameters as Map<string, number | string>).set(on, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { timing: { deadlineMs: 300, windowMs: 5 } });
    const record = result(run.stdout);
    // Read On after the round trips, already its test value: its test write is the Off first read, which it changes, then
    // its write back writes Off again.
    expect(itemOf(record, "bus.eq.on", { bus: "stereo" })).toMatchObject({ verdict: "round_tripped", planned: false, test_read: false, restore_read: false });
    expect(writes.filter((write) => write.key === on).map((write) => Number(write.value))).toEqual([0, 0]);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expect(run.exit).toBe(0);
    expectAsRead(state(), values);
    await peer.close();
    // Its read after the round trips refused: unread, not tested, and not known since, so written back with the others.
    const refused = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => {
        if (key === type) (parameters as Map<string, number | string>).set(on, 1);
      },
      readSequences: { [`/vd/parameters/${on}`]: [null, { code: 404 }, null] },
    });
    const again = result((await urx(["self-test", "--json"], refused.peer.listPort, { timing: { deadlineMs: 300, windowMs: 5 } })).stdout);
    expect(itemOf(again, "bus.eq.on", { bus: "stereo" })).toMatchObject({ verdict: "unread", test_read: null, restore_read: false, final_read: false, rewrite_read: null });
    expect(refused.writes.filter((write) => write.key === on).map((write) => Number(write.value))).toEqual([0]);
    expect(again.data).toMatchObject({ restored: true, restore_lines: [] });
  });

  it("round-trips each CUE flag and the CUE Mode on their own, as a CUE turned on clears others (ST-34)", async () => {
    const values = fullUnit("URX22");
    // The unit's CUE rules, with no notification of a cleared flag: a CUE turned on clears the other group's cues, under
    // Last CUE also the others of its own group, and a CUE Mode change clears every cue.
    const input = [...keysOf("URX22", ["channel.cue"]), keyOf("URX22", "bus.cue", { bus: "fx-1" }) as string, keyOf("URX22", "bus.cue", { bus: "fx-2" }) as string];
    const output = ["stereo", "mix-1", "mix-2", "stream"].map((bus) => keyOf("URX22", "bus.cue", { bus }) as string);
    const mode = keyOf("URX22", "cue.mode", {}) as string;
    const { peer, state } = await unit("URX22", values, {
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        if (key === mode) for (const each of [...input, ...output]) held.set(each, 0);
        const group = input.includes(key) ? input : output.includes(key) ? output : undefined;
        if (group === undefined || Number(value) !== 1) return;
        const last = Number(held.get(mode) ?? 0) === 1;
        for (const each of [...(group === input ? output : input), ...(last ? group.filter((other) => other !== key) : [])]) held.set(each, 0);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    const cues = itemsOf(record).filter((item) => ["channel.cue", "bus.cue", "cue.mode"].includes(item.setting));
    expect(cues.length).toBe(input.length + output.length + 1);
    for (const item of cues) expect(item, `${item.setting} ${JSON.stringify(item.target)}`).toMatchObject({ class: "side_effect", verdict: "round_tripped" });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expect(run.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("lists an item whose read after the side-effect round trips was refused when a stop comes then, and tests none at its test value (ST-35)", async () => {
    const values = fullUnit("URX22");
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const on = keyOf("URX22", "bus.eq.on", { bus: "stereo" }) as string;
    values[on] = 0;
    const turningOn = { onWrite: (key: string, _value: unknown, parameters: ReadonlyMap<string, number | string>) => key === type && (parameters as Map<string, number | string>).set(on, 1) };
    // Its read after the round trips refused, and a Console Lock once that read is answered: it holds On, and a line puts Off back.
    let reads = 0;
    const refused = await unit("URX22", values, {
      ...turningOn,
      readSequences: { [`/vd/parameters/${on}`]: [null, { code: 404 }, null] },
      holdIf: (method, key) => {
        if (method === "get" && key === on && ++reads === 2) queueMicrotask(() => refused.peer.notify("<id-a>", LOCK, 1));
        return false;
      },
    });
    const stopped = result((await urx(["self-test", "--json"], refused.peer.listPort)).stdout);
    expect(reads).toBe(2);
    expect(Number(refused.state().get(on))).toBe(1);
    expect((stopped.data.restore_lines as string[]).filter((line) => line.startsWith("bus eq on set --bus=stereo "))).toEqual(["bus eq on set --bus=stereo --value=off"]);
    await refused.peer.close();
    // Read Off after the round trips, then notified On before its test write, which the unit ignores: its test write is the
    // Off first read, not an On that changes nothing.
    let after = 0;
    let onWrites = 0;
    const notified = await unit("URX22", values, {
      storeWrite: (path, value) => (path.endsWith(`/${on}`) && Number(value) === 1 && ++onWrites > 0 ? null : undefined),
      onRead: (key, parameters) => {
        if (key !== on || ++after !== 2) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set(on, 1);
          notified.peer.notify("<id-a>", `/vd/parameters/${on}`, 1);
        });
      },
    });
    const run = await urx(["self-test", "--json"], notified.peer.listPort);
    const record = result(run.stdout);
    expect(itemOf(record, "bus.eq.on", { bus: "stereo" })).toMatchObject({ verdict: "round_tripped", planned: false, test_read: false, restore_read: false });
    expect(notified.writes.filter((write) => write.key === on).map((write) => Number(write.value))).toEqual([0, 0]);
    expect(onWrites).toBe(0);
  });

  it("lists every item not read again yet when a stop comes during the reads after the side-effect round trips (ST-35)", async () => {
    const values = fullUnit("URX22");
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const on = keyOf("URX22", "bus.eq.on", { bus: "stereo" }) as string;
    values[on] = 0;
    // The STEREO EQ type's round trip turns its EQ on with no notification; at the read of the EQ On after the round trips,
    // the Console Lock is notified before that read is answered.
    let reads = 0;
    const box: { peer?: Peer } = {};
    const made = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => key === type && (parameters as Map<string, number | string>).set(on, 1),
      holdIf: (method, key) => {
        if (method !== "get" || key !== on || ++reads !== 2) return false;
        box.peer?.notify("<id-a>", LOCK, 1);
        setTimeout(() => box.peer?.answerHeld(), 150);
        return true;
      },
    });
    box.peer = made.peer;
    const record = result((await urx(["self-test", "--json"], made.peer.listPort)).stdout);
    expect(reads).toBe(2);
    expect(Number(made.state().get(on))).toBe(1);
    expect(record.data.restored).toBe(false);
    const lines = record.data.restore_lines as string[];
    // The item whose read was under way, and every item after it not read again, as first read: none was tested.
    expect(lines).toContain("bus eq on set --bus=stereo --value=off");
    expect(lines).toContain("bus peq band on set --bus=stereo --band=low --value=off");
    expect(writesOf(made.peer.requests).filter((key) => key === keyOf("URX22", "bus.peq.band.on", { bus: "stereo", band: "low" }))).toEqual([]);
  });

  it("lists every item to test when a stop comes during the side-effect round trips, after one wrote anything (ST-35)", async () => {
    const values = fullUnit("URX22");
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const on = keyOf("URX22", "bus.eq.on", { bus: "stereo" }) as string;
    values[on] = 0;
    // The STEREO EQ type's round trip turns its EQ on with no notification; the Console Lock is notified once it is written back.
    let typeWrites = 0;
    const box: { peer?: Peer } = {};
    const made = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => {
        if (key !== type) return;
        (parameters as Map<string, number | string>).set(on, 1);
        if (++typeWrites === 2) queueMicrotask(() => box.peer?.notify("<id-a>", LOCK, 1));
      },
    });
    box.peer = made.peer;
    const record = result((await urx(["self-test", "--json"], made.peer.listPort)).stdout);
    expect(typeWrites).toBe(2);
    expect(Number(made.state().get(on))).toBe(1);
    expect(record.data.restored).toBe(false);
    const lines = record.data.restore_lines as string[];
    expect(lines).toContain("bus eq on set --bus=stereo --value=off");
    expect(lines).toContain("bus peq band on set --bus=stereo --band=low --value=off");
  });

  it("lists an item not read again after a Ctrl+C when a Console Lock stops the write backs, and none when they finish (ST-32, ST-35)", async () => {
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const band = keyOf("URX22", "bus.peq.band.on", { bus: "stereo", band: "low" }) as string;
    const line = "bus peq band on set --bus=stereo --band=low --value=off";
    for (const lock of [true, false]) {
      const values = { ...fullUnit("URX22"), [band]: 0 };
      // The STEREO EQ type's round trip turns its low band on with no notification; Ctrl+C at its write back, and a Console
      // Lock at the next write.
      const signal = interrupts();
      let typeWrites = 0;
      let after = -1;
      const box: { peer?: Peer } = {};
      const made = await unit("URX22", values, {
        onWrite: (key, _value, parameters) => {
          if (after >= 0 && ++after === 2 && lock) queueMicrotask(() => box.peer?.notify("<id-a>", LOCK, 1));
          if (key !== type) return;
          (parameters as Map<string, number | string>).set(band, 1);
          if (++typeWrites === 2) {
            after = 0;
            signal.send();
          }
        },
      });
      box.peer = made.peer;
      const record = result((await urx(["self-test", "--json"], made.peer.listPort, { interrupts: signal })).stdout);
      const lines = record.data.restore_lines as string[];
      // A band neither tested nor changed is never written: the mark of a Ctrl+C asks for no write back.
      const high = keyOf("URX22", "bus.peq.band.on", { bus: "stereo", band: "high" }) as string;
      expect(made.writes.filter((write) => write.key === high), String(lock)).toEqual([]);
      if (lock) {
        expect(Number(made.state().get(band)), "lock").toBe(1);
        expect(lines, "lock").toContain(line);
      } else {
        expect(Number(made.state().get(band)), "no lock").toBe(0);
        expect(lines, "no lock").toEqual([]);
      }
      await made.peer.close();
    }
  });

  it("keeps what it knew of the items to test when the first side-effect write is refused whole and a stop comes then (ST-35)", async () => {
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const values = fullUnit("URX22");
    const box: { peer?: Peer } = {};
    const made = await unit("URX22", values, {
      writeResponses: { [`/vd/parameters/${link}`]: 400 },
      holdIf: (method, key) => {
        if (method === "post" && key === link) box.peer?.notify("<id-a>", LOCK, 1);
        return false;
      },
    });
    box.peer = made.peer;
    const record = result((await urx(["self-test", "--json"], made.peer.listPort)).stdout);
    const lines = record.data.restore_lines as string[];
    // Only the floored levels and gains: nothing the refused write could have changed.
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((each) => /^(output level|bus fader|input gain|source gain) set /.test(each))).toBe(true);
    await made.peer.close();
  });

  it("writes a level at its lowest value though notified there already, and writes it back last (ST-35)", async () => {
    // The phones level reads 5, then, once its notifications are registered, is set to 0 and notified, before the run's
    // silence write.
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    let held: Map<string, number | string> | undefined;
    const { peer, state, writes } = await unit("URX22", values, {
      onRead: (_key, parameters) => {
        held ??= parameters as Map<string, number | string>;
      },
      holdIf: (method, key) => {
        if (method === "regist" && key === "725:0:0") {
          setTimeout(() => {
            held?.set("725:0:0", 0);
            peer?.notify("<id-a>", "/vd/parameters/725:0:0", 0);
          }, 0);
        }
        return false;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    // Its silence write is its lowest value, which it holds, and only its write back is the 5 first read.
    expect(writes.filter((write) => write.key === "725:0:0").map((write) => Number(write.value))).toEqual([0, 50]);
    expect(itemOf(result(run.stdout), "output.level", { output: "phones-1" })).toMatchObject({ verdict: "round_tripped", test_read: { value: 0 } });
    expectAsRead(state(), values);
  });

  it("keeps an item whose reread was refused not known through a write back the unit takes but does not apply", async () => {
    const values = fullUnit("URX22");
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const on = keyOf("URX22", "bus.eq.on", { bus: "stereo" }) as string;
    values[on] = 0;
    // Its type's round trip turns it On, its reread is refused, its write back of Off is accepted and ignored, and a
    // Console Lock comes at the run's next request.
    let armed = false;
    const { peer, state } = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => {
        if (key === type) (parameters as Map<string, number | string>).set(on, 1);
        if (key === on) armed = true;
      },
      storeWrite: (path) => (path.endsWith(`/${on}`) ? null : undefined),
      readSequences: { [`/vd/parameters/${on}`]: [null, { code: 404 }, null] },
      holdIf: () => {
        if (armed) peer?.notify("<id-a>", LOCK, 1);
        armed = false;
        return false;
      },
    });
    const record = result((await urx(["self-test", "--json"], peer.listPort)).stdout);
    expect(Number(state().get(on))).toBe(1);
    expect(itemOf(record, "bus.eq.on", { bus: "stereo" })?.verdict).toBe("unconfirmed");
    expect((record.data.restore_lines as string[]).filter((line) => line.startsWith("bus eq on set --bus=stereo "))).toEqual(["bus eq on set --bus=stereo --value=off"]);
  });

  it.each([
    ["channel 2 cued, Mix CUE", "channel.cue", { channel: 2 }, 0],
    ["channel 2 cued, Last CUE", "channel.cue", { channel: 2 }, 1],
    ["MIX 1 cued, Mix CUE", "bus.cue", { bus: "mix-1" }, 0],
  ] as const)("reads a CUE setting another CUE write may have cleared again first, and lists every CUE setting not known after a stop, %s (ST-36)", async (label, setting, target, cueMode) => {
    const input = [...keysOf("URX22", ["channel.cue"]), keyOf("URX22", "bus.cue", { bus: "fx-1" }) as string, keyOf("URX22", "bus.cue", { bus: "fx-2" }) as string];
    const output = ["stereo", "mix-1", "mix-2", "stream"].map((bus) => keyOf("URX22", "bus.cue", { bus }) as string);
    const mode = keyOf("URX22", "cue.mode", {}) as string;
    const cued = [keyOf("URX22", setting, target) as string];
    // The unit's CUE rules, with no notification of a cleared flag, as in the test above; a Console Lock at the run's next
    // request once the write `lockAfter` names is answered.
    const scenario = async (cued: readonly string[], cueMode: number, lockAfter?: (key: string, value: number) => boolean) => {
      const values = fullUnit("URX22");
      for (const key of cued) values[key] = 1;
      values[mode] = cueMode;
      let armed = false;
      let locked = false;
      const { peer, state } = await unit("URX22", values, {
        onWrite: (key, value, parameters) => {
          const held = parameters as Map<string, number | string>;
          if (key === mode) for (const each of [...input, ...output]) held.set(each, 0);
          const group = input.includes(key) ? input : output.includes(key) ? output : undefined;
          if (group !== undefined && Number(value) === 1) {
            const last = Number(held.get(mode) ?? 0) === 1;
            for (const each of [...(group === input ? output : input), ...(last ? group.filter((other) => other !== key) : [])]) held.set(each, 0);
          }
          // Once: the restore lines run later are not stopped.
          if (!locked && lockAfter?.(key, Number(value)) === true) armed = locked = true;
        },
        holdIf: () => {
          if (armed) peer?.notify("<id-a>", LOCK, 1);
          armed = false;
          return false;
        },
      });
      return { values, peer, state };
    };
    // Run through: no finding, and the cues as first read.
    const through = await scenario(cued, cueMode);
    const run = await urx(["self-test", "--json"], through.peer.listPort);
    const record = result(run.stdout);
    const cues = itemsOf(record).filter((item) => ["channel.cue", "bus.cue", "cue.mode"].includes(item.setting));
    expect(cues.filter((item) => item.verdict !== "round_tripped").map((item) => `${item.setting} ${JSON.stringify(item.target)} ${item.verdict}`), label).toEqual([]);
    expect(run.exit, label).toBe(0);
    expectAsRead(through.state(), through.values);
    await through.peer.close();
    // Stopped once the CUE Mode's test write is answered, which clears every cue: its lines, run in order once unlocked,
    // put the mode and the cues back.
    const stopped = await scenario(cued, cueMode, (key) => key === mode);
    const locked = result((await urx(["self-test", "--json"], stopped.peer.listPort)).stdout);
    const lines = (locked.data.restore_lines as string[]).filter((line) => line.startsWith("channel cue ") || line.startsWith("bus cue ") || line.startsWith("cue mode "));
    expect(lines[0], label).toMatch(/^cue mode set /);
    expect(lines.length, label).toBe(input.length + output.length + 1);
    (stopped.peer as Peer).notify("<id-a>", LOCK, 0);
    expect((await urx(["run", commandFile(lines)], stopped.peer.listPort)).exit, label).toBe(0);
    for (const key of [...input, ...output, mode]) expect(Number(stopped.state().get(key)), `${label} ${key}`).toBe(Number(stopped.values[key] ?? 0));
    await stopped.peer.close();
    // Stopped once the CUE Mode's write back is answered, before the first switch's read: the mode, read after its write
    // back, gets no line, and every switch, cleared by it, gets one that puts it back.
    const early = await scenario(cued, cueMode, (key, value) => key === mode && value === cueMode);
    const earlyLines = ((result((await urx(["self-test", "--json"], early.peer.listPort)).stdout).data.restore_lines as string[]).filter((line) => line.startsWith("channel cue ") || line.startsWith("bus cue ") || line.startsWith("cue mode ")));
    expect(earlyLines.length, label).toBe(input.length + output.length);
    (early.peer as Peer).notify("<id-a>", LOCK, 0);
    expect((await urx(["run", commandFile(earlyLines)], early.peer.listPort)).exit, label).toBe(0);
    for (const key of [...input, ...output, mode]) expect(Number(early.state().get(key)), `${label} early ${key}`).toBe(Number(early.values[key] ?? 0));
    await early.peer.close();
    // Stopped once a cued switch is written On again: the CUE Mode, written back already, gets no line, and the lines keep
    // that switch On.
    const back = await scenario(cued, cueMode, (key, value) => cued.includes(key) && value === 1);
    const backLines = ((result((await urx(["self-test", "--json"], back.peer.listPort)).stdout).data.restore_lines as string[]).filter((line) => line.startsWith("channel cue ") || line.startsWith("bus cue ") || line.startsWith("cue mode ")));
    expect(backLines.some((line) => line.startsWith("cue mode ")), label).toBe(false);
    (back.peer as Peer).notify("<id-a>", LOCK, 0);
    expect((await urx(["run", commandFile(backLines)], back.peer.listPort)).exit, label).toBe(0);
    for (const key of [...input, ...output, mode]) expect(Number(back.state().get(key)), `${label} back ${key}`).toBe(Number(back.values[key] ?? 0));
    await back.peer.close();
  });

  it("counts in a dry run the reads made before the test writes and before each CUE round trip but the first", async () => {
    const { peer } = await unit("URX22", fullUnit("URX22"));
    const dry = result((await urx(["self-test", "--dry-run", "--json"], peer.listPort)).stdout);
    const wet = result((await urx(["self-test", "--json"], peer.listPort)).stdout);
    const reads = (record: ReturnType<typeof result>, phase: string) => (record.data.phases as { phase: string; reads: number }[]).find((each) => each.phase === phase)?.reads;
    for (const phase of ["side_effects", "test"]) expect(reads(dry, phase), phase).toBe(reads(wet, phase));
  });

  it("round-trips an input's HI-Z and Clip Safe on their own, as each can change the input's gain (ST-37)", async () => {
    const values = fullUnit("URX44V");
    const { peer, state, writes } = await unit("URX44V", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    for (const [setting, target] of [
      ["input.hi-z", { input: 3 }],
      ["input.clip-safe", { input: 1 }],
    ] as const) {
      expect(itemOf(record, setting, target), setting).toMatchObject({ class: "side_effect", verdict: "round_tripped" });
      const key = keyOf("URX44V", setting, target) as string;
      const at = writes.flatMap((write, index) => (write.key === key ? [index] : []));
      // Its test write and its write back follow each other, with no other write between them; the restore writes it
      // back once more, as every written item, before the input gains are written back from their lowest value.
      expect(at, setting).toHaveLength(3);
      expect(at[1], setting).toBe((at[0] as number) + 1);
      const gain = keyOf("URX44V", "input.gain", { input: 1 }) as string;
      expect(at[2], setting).toBeLessThan(writes.map((write) => write.key).lastIndexOf(gain));
    }
    expectAsRead(state(), values);
  });

  it("round-trips SSMCS Morphing and a REV-X Room Size on their own, before the settings they change are tested (ST-28)", async () => {
    const values = fullUnit("URX22");
    const morphing = keyOf("URX22", "channel.ssmcs.morphing", { channel: 1 }) as string;
    const q = keyOf("URX22", "channel.ssmcs.sidechain.q", { channel: 1 }) as string;
    const moved = otherRaw("URX22", "channel.ssmcs.sidechain.q", { channel: 1 }, values[q] as number) as number;
    const fx: FxParameterRule = FX_RETURN_RULES["bus.fx.parameter"];
    const rev = fx.effects["rev-x-hall"];
    const room = `${fx.buses["fx-1"]?.array}:0:${rev?.parameters["room-size"]?.slot}`;
    const time = `${fx.buses["fx-1"]?.array}:0:${rev?.parameters["reverb-time"]?.slot}`;
    // Every Morphing write moves the sidechain Q, as the unit rewrites what Morphing drives.
    const { peer, state, writes } = await unit("URX22", values, { writeEffects: { [`/vd/parameters/${morphing}`]: { [q]: moved } } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(itemsOf(record).filter((item) => !["round_tripped", "excluded", "not_applicable", null].includes(item.verdict)).map((item) => `${item.setting} ${JSON.stringify(item.target)} ${item.verdict}`)).toEqual([]);
    expect(run.exit).toBe(0);
    for (const [key, setting, target] of [
      [morphing, "channel.ssmcs.morphing", { channel: 1 }],
      [room, "bus.fx.parameter", { bus: "fx-1", effect: "rev-x-hall", parameter: "room-size" }],
    ] as const) {
      expect(itemOf(record, setting, target)?.class, setting).toBe("side_effect");
      const at = writes.flatMap((write, index) => (write.key === key ? [index] : []));
      // Its test write and its write back follow each other.
      expect(at[1], setting).toBe((at[0] as number) + 1);
    }
    const keys = writes.map((write) => write.key);
    expect(keys.indexOf(q)).toBeGreaterThan(keys.indexOf(morphing) + 1);
    expect(keys.indexOf(time)).toBeGreaterThan(keys.indexOf(room) + 1);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
    expect(SIDE_EFFECT_SETTINGS.has("channel.ssmcs.morphing")).toBe(true);
    expect(SIDE_EFFECT_PARAMETERS.has("room-size")).toBe(true);
  });

  it("writes back a setting a side-effect write changed natively, when Ctrl+C comes before its test write (ST-32)", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    const signal = interrupts();
    let linkWrites = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      writeEffects: { [`/vd/parameters/${link}`]: { [pan]: 0 } },
      // Ctrl+C once the link has been written and written back, before the pan's own test write.
      onWrite: (key) => {
        if (key === link && ++linkWrites === 2) signal.send();
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect(run.exit).toBe(130);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "interrupted" });
    // No test write after the Ctrl+C; the pan's only write is its write back.
    expect(writes.filter((write) => write.key === pan).map((write) => String(write.value))).toEqual(["10"]);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: null, restore_read: { value: 10 } });
    expectAsRead(state(), values);
  });

  it("writes back once more a setting a later write back changed natively, after the run wrote everything back (ST-31)", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), "725:0:0": 50, [pan]: 10 };
    // Every write of the phones level centres channel 1's pan: its last one comes after the pan's write back.
    const { peer, state, writes } = await unit("URX22", values, { writeEffects: { "/vd/parameters/725:0:0": { [pan]: 0 } } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "round_tripped", rewrite_read: { value: 10 }, final_read: { value: 10 } });
    expect(rewritten(record, writes)).toEqual([pan]);
    expect((record.data.phases as { phase: string; reads: number; writes: number }[]).find((phase) => phase.phase === "rewrite")).toMatchObject({ writes: 1, reads: 1 });
    // Every item is read once more after the second write back, as after the first.
    const verify = (record.data.phases as { phase: string; reads: number }[]).find((phase) => phase.phase === "verify");
    expect(verify?.reads).toBe(2 * itemsOf(record).filter((item) => item.final_read !== null).length);
    expectAsRead(state(), values);
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toContain("\nrewrite: 1 writes, 1 reads\n");
  });

  it("takes a setting notified after its write back but read at the end as it was read as written back", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), "725:0:0": 50, [pan]: 10 };
    let levelWrites = 0;
    const { peer, state } = await unit("URX22", values, {
      // At the phones level's write back, after the pan's: the pan is notified at 0 and then at 10 again.
      onWrite: (key, _value, parameters) => {
        if (key !== "725:0:0" || ++levelWrites !== 2) return;
        const held = parameters as Map<string, number | string>;
        held.set(pan, 0);
        peer?.notify("<id-a>", `/vd/parameters/${pan}`, 0);
        held.set(pan, 10);
        peer?.notify("<id-a>", `/vd/parameters/${pan}`, 10);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(levelWrites).toBe(2);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "round_tripped", final_read: { value: 10, state: "finite" } });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    // One read of every item it can write back, after the last write back.
    const verify = (record.data.phases as { phase: string; reads: number; writes: number }[]).find((phase) => phase.phase === "verify");
    expect(verify).toMatchObject({ writes: 0 });
    expect(verify?.reads).toBe(itemsOf(record).filter((item) => item.final_read !== null).length);
    expectAsRead(state(), values);
  });

  it("takes a notification after an item's final read over that read, and writes the item back once more", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [pan]: 10 };
    // The pan's reads: the capture, after the side-effect round trips, after its test write, after its write back, then its
    // final read; once that read is answered, the unit centres the pan and notifies it.
    let panReads = 0;
    const { peer } = await unit("URX22", values, {
      onRead: (key, parameters) => {
        if (key !== pan || ++panReads !== 5) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set(pan, 0);
          peer?.notify("<id-a>", `/vd/parameters/${pan}`, 0);
        });
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    // The sixth read follows its second write back, and the seventh is the read of every item after it.
    expect(panReads).toBe(7);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "round_tripped", final_read: { value: 10, state: "finite" }, rewrite_read: { value: 10 } });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
  });

  it("stops between two second write backs at a Console Lock, and reports the run not restored", async () => {
    const first = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const second = keyOf("URX22", "channel.pan", { channel: 2 }) as string;
    const values = { ...fullUnit("URX22"), [first]: 10, [second]: 10 };
    // After each pan's final read, the unit centres it and notifies it; a Console Lock once the first pan's second write
    // back is answered, at the run's next request.
    const reads = new Map<string, number>();
    let armed = false;
    let writesBack = 0;
    const { peer } = await unit("URX22", values, {
      onRead: (key, parameters) => {
        if (key !== first && key !== second) return;
        reads.set(key, (reads.get(key) ?? 0) + 1);
        if (reads.get(key) !== 5) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set(key, 0);
          peer?.notify("<id-a>", `/vd/parameters/${key}`, 0);
        });
      },
      onWrite: (key, value) => {
        if ((key === first || key === second) && Number(value) === 10 && ++writesBack === 3) armed = true;
      },
      holdIf: () => {
        if (armed) peer?.notify("<id-a>", LOCK, 1);
        armed = false;
        return false;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(record.data.restored).toBe(false);
    // The first pan is written back once more; the second is not, and keeps its line.
    expect(itemOf(record, "channel.pan", { channel: 1 })?.rewrite_read).toEqual({ value: 10, state: "finite", unit: null });
    expect(record.data.restore_lines).toContain("channel pan set --channel=2 --value=10");
  });

  it("takes a notification back to the value first read after an item's final read as written back", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), "725:0:0": 50, [pan]: 10 };
    // The phones level's write back centres the pan without a notification; after the pan's final read, the unit puts
    // it back to 10 and notifies it.
    let levelWrites = 0;
    let panReads = 0;
    const { peer, state } = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => {
        if (key === "725:0:0" && ++levelWrites === 2) (parameters as Map<string, number | string>).set(pan, 0);
      },
      onRead: (key, parameters) => {
        if (key !== pan || ++panReads !== 5) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set(pan, 10);
          peer?.notify("<id-a>", `/vd/parameters/${pan}`, 10);
        });
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "round_tripped", final_read: { value: 0, state: "finite" } });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("decides an item after a stop by the latest notification of it", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), "725:0:0": 50, [pan]: 10 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    const signal = interrupts();
    const counts = new Map<string, number>();
    let unsilenced = 0;
    const { peer } = await unit("URX22", values, {
      // At the first level's write back, after the pan's: the pan is notified at 0, then at 10; Ctrl+C at the second.
      onWrite: (key, _value, parameters) => {
        counts.set(key, (counts.get(key) ?? 0) + 1);
        if (!silence.has(key) || counts.get(key) !== 2) return;
        unsilenced += 1;
        if (unsilenced === 2) signal.send();
        if (unsilenced !== 1) return;
        const held = parameters as Map<string, number | string>;
        held.set(pan, 0);
        peer?.notify("<id-a>", `/vd/parameters/${pan}`, 0);
        held.set(pan, 10);
        peer?.notify("<id-a>", `/vd/parameters/${pan}`, 10);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect(run.exit).toBe(130);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("round_tripped");
    expect((record.data.restore_lines as string[]).some((line) => line.startsWith("channel pan set "))).toBe(false);
  });

  for (const [label, key, setting, target] of [
    ["an FX-return REV-X time, decoded by its Room Size", "681:0:7", "bus.fx.parameter", { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" }],
    ["an Insert-FX parameter", "697:0:9", "channel.insert-fx.parameter", { channel: 1, effect: "clean", parameter: "bass" }],
  ] as const) {
    it(`decodes a notification of ${label} after its final read`, async () => {
      const values = fullUnit("URX22");
      const captured = values[key] as number;
      expect(captured).toBeDefined();
      for (const back of [true, false]) {
        // After the item's final read, the unit moves it one step and notifies it, then, or not, moves it back and notifies that.
        let reads = 0;
        const { peer } = await unit("URX22", values, {
          onRead: (read, parameters) => {
            if (read !== key || ++reads !== 5) return;
            queueMicrotask(() => {
              const held = parameters as Map<string, number | string>;
              held.set(key, captured + 1);
              peer?.notify("<id-a>", `/vd/parameters/${key}`, captured + 1);
              if (!back) return;
              held.set(key, captured);
              peer?.notify("<id-a>", `/vd/parameters/${key}`, captured);
            });
          },
        });
        const run = await urx(["self-test", "--json"], peer.listPort);
        const record = result(run.stdout);
        // Decoded as changed, the item is written back once more, read a sixth time, and a seventh with every item after it.
        expect(reads, `${label} ${back}`).toBe(back ? 5 : 7);
        expect(itemOf(record, setting, target)?.verdict, `${label} ${back}`).toBe("round_tripped");
        expect(itemOf(record, setting, target)?.rewrite_read === null, `${label} ${back}`).toBe(back);
        expect(run.exit, `${label} ${back}`).toBe(0);
        await peer.close();
      }
    });
  }

  it("tells a name's text from a preset index of the same digits in a notification after its final read", async () => {
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    for (const [notified, again] of [
      ["3", false],
      [3, true],
    ] as const) {
      // The name reads the text "3"; after its final read, the unit notifies the text "3", or the preset index 3.
      let reads = 0;
      const { peer } = await unit("URX22", { ...fullUnit("URX22"), [name]: "3" }, {
        onRead: (read) => {
          if (read !== name || ++reads !== 5) return;
          queueMicrotask(() => peer?.notify("<id-a>", `/vd/parameters/${name}`, notified));
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(reads).toBe(again ? 7 : 5);
      expect(itemOf(result(run.stdout), "channel.name", { channel: 1 })?.rewrite_read === null, `${typeof notified}`).toBe(!again);
      await peer.close();
    }
  });

  it("finds at the end a setting the unit changed without a notification, and writes it back once more", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), "725:0:0": 50, [pan]: 10 };
    let levelWrites = 0;
    const { peer, state } = await unit("URX22", values, {
      // Each run's write back of the phones level centres the pan, with no notification.
      onWrite: (key, _value, parameters) => {
        if (key === "725:0:0" && ++levelWrites % 2 === 0) (parameters as Map<string, number | string>).set(pan, 0);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "round_tripped", rewrite_read: { value: 10 }, final_read: { value: 10, state: "finite" } });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expect(String(state().get(pan))).toBe("10");
  });

  it("follows a restore line of a side-effect setting with the lines of what its round trip was seen to change", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    // Every link write centres the pan; the link's last write back stores On.
    let linkWrites = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      writeEffects: { [`/vd/parameters/${link}`]: { [pan]: 0 } },
      // Its second write back stores On too; a later write is taken.
      storeWrite: (path) => (path.endsWith(`/${link}`) && [3, 4].includes(++linkWrites) ? 1 : undefined),
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })?.verdict).toBe("restore_mismatch");
    // The pan was written back after the link and reads as it was read; its line follows the link's, as its second write back did.
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("round_tripped");
    expect(record.data.restore_lines).toEqual(["channel stereo-link set --channel=1 --value=off", "channel pan set --channel=1 --value=10"]);
    expect(rewritten(record, writes)).toEqual([link, pan]);
    const replay = await urx(["run", commandFile(record.data.restore_lines as string[])], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("puts the line of a setting a side-effect line changes after that line, whatever their K36 order", async () => {
    const values = fullUnit("URX22");
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const threshold = keyOf("URX22", "channel.comp.threshold", { channel: 1 }) as string;
    const moved = otherRaw("URX22", "channel.comp.threshold", { channel: 1 }, values[threshold] as number) as number;
    // Every preset write moves the Threshold; the preset's last write back stores another preset.
    let presetWrites = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      writeEffects: { [`/vd/parameters/${preset}`]: { [threshold]: moved } },
      // Its second write back stores another preset too; a later write is taken.
      storeWrite: (path, value) => (path.endsWith(`/${preset}`) && [3, 4].includes(++presetWrites) ? otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, value) : undefined),
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    const lines = record.data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel ssmcs preset set --channel=1 ")).toBeGreaterThanOrEqual(0);
    expect(at("channel comp threshold set --channel=1 ")).toBeGreaterThan(at("channel ssmcs preset set --channel=1 "));
    expect(lines.filter((line) => line.startsWith("channel comp threshold set --channel=1 "))).toHaveLength(1);
    const again = rewritten(record, writes);
    expect(again.indexOf(threshold)).toBeGreaterThan(again.indexOf(preset));
    expect(again.filter((key) => key === threshold)).toHaveLength(1);
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("follows the line of a setting a side-effect line changes with the lines of what that setting's own round trip changed", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const oneKnob = keyOf("URX22", "channel.comp.one-knob.on", { channel: 1 }) as string;
    const threshold = keyOf("URX22", "channel.comp.threshold", { channel: 1 }) as string;
    const moved = otherRaw("URX22", "channel.comp.threshold", { channel: 1 }, values[threshold] as number) as number;
    // Every link write turns the 1-knob On, and every 1-knob write moves the Threshold; the link's last write back stores On.
    let linkWrites = 0;
    const { peer, state } = await unit("URX22", values, {
      writeEffects: { [`/vd/parameters/${link}`]: { [oneKnob]: 1 }, [`/vd/parameters/${oneKnob}`]: { [threshold]: moved } },
      // Its second write back stores On too; a later write is taken.
      storeWrite: (path) => (path.endsWith(`/${link}`) && [3, 4].includes(++linkWrites) ? 1 : undefined),
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })?.verdict).toBe("restore_mismatch");
    const lines = record.data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel stereo-link set --channel=1 ")).toBe(0);
    expect(at("channel comp one-knob on set --channel=1 ")).toBeGreaterThan(0);
    expect(at("channel comp threshold set --channel=1 ")).toBeGreaterThan(at("channel comp one-knob on set --channel=1 "));
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("keeps the line of a setting the unit drives when the lines are made, once the lines before it make it manual", async () => {
    const values = fullUnit("URX22");
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    const moved = otherRaw("URX22", "channel.comp.gain", { channel: 1 }, values[gain] as number) as number;
    // Turning Auto Makeup Off moves the Gain; Auto Makeup's last write back stores On, leaving the Gain as it was read.
    let makeupWrites = 0;
    const { peer, state } = await unit("URX22", values, {
      // Its second write back stores On too; a later write is taken.
      storeWrite: (path) => (path.endsWith(`/${makeup}`) && [3, 4].includes(++makeupWrites) ? 1 : undefined),
      onWrite: (key, value, parameters) => {
        if (key !== makeup || Number(value) !== 0) return;
        (parameters as Map<string, number | string>).set(gain, moved);
        peer?.notify("<id-a>", `/vd/parameters/${gain}`, moved);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.comp.auto-makeup", { channel: 1 })?.verdict).toBe("restore_mismatch");
    const lines = record.data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel comp auto-makeup set --channel=1 ")).toBe(0);
    expect(at("channel comp gain set --channel=1 ")).toBeGreaterThan(0);
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("orders a chain of side-effect lines so each runs before every line of what it changes, as the second write back runs", async () => {
    const values = fullUnit("URX22");
    const at = (setting: string) => keyOf("URX22", setting, { channel: 1 }) as string;
    const [mode, oneKnob, makeup, level, pan] = ["channel.processing-mode", "channel.comp.one-knob.on", "channel.comp.auto-makeup", "channel.comp.one-knob.level", "channel.pan"].map(at) as string[];
    const other = (setting: string, key: string) => otherRaw("URX22", setting, { channel: 1 }, values[key] as number | string);
    // The 1-knob level's writes change Auto Makeup, Auto Makeup's the 1-knob, the 1-knob's the processing mode, and the
    // mode's the pan: each final write back changes the one written back before it.
    const { peer, state, writes } = await unit("URX22", values, {
      writeEffects: {
        [`/vd/parameters/${level}`]: { [makeup]: other("channel.comp.auto-makeup", makeup) },
        [`/vd/parameters/${makeup}`]: { [oneKnob]: other("channel.comp.one-knob.on", oneKnob) },
        [`/vd/parameters/${oneKnob}`]: { [mode]: other("channel.processing-mode", mode) },
        [`/vd/parameters/${mode}`]: { [pan]: other("channel.pan", pan) },
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    // The second write back runs in the order the lines would, each before what it changes, and puts everything back.
    const again = rewritten(record, writes);
    const order = [makeup, oneKnob, mode, pan].map((key) => again.indexOf(key));
    expect(order.every((position) => position >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("orders two side-effect lines that change each other by which one last changed the other", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    // Writing another processing mode moves the preset; writing the mode read moves nothing; every preset write moves the mode.
    const { peer, state, writes } = await unit("URX22", values, {
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        if (key === mode && String(value) !== String(values[mode])) {
          held.set(preset, otherPreset);
          peer?.notify("<id-a>", `/vd/parameters/${preset}`, otherPreset);
        }
        if (key === preset) {
          held.set(mode, otherMode);
          peer?.notify("<id-a>", `/vd/parameters/${mode}`, otherMode);
        }
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    // The second write back writes the preset before the mode it moves, and puts both back.
    const again = rewritten(record, writes);
    expect(again.indexOf(preset)).toBeGreaterThanOrEqual(0);
    expect(again.indexOf(mode)).toBeGreaterThan(again.indexOf(preset));
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("lists two side-effect settings each of whose writes changes the other, though no line of them runs first without changing the other", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    // Every write of either, its write back of the value read included, moves the other: the two cannot both be put back.
    const { peer, writes } = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => {
        const held = parameters as Map<string, number | string>;
        if (key === mode) {
          held.set(preset, otherPreset);
          peer?.notify("<id-a>", `/vd/parameters/${preset}`, otherPreset);
        }
        if (key === preset) {
          held.set(mode, otherMode);
          peer?.notify("<id-a>", `/vd/parameters/${mode}`, otherMode);
        }
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    // The second write back writes the preset, then the mode, which moves the preset again.
    expect(rewritten(record, writes)).toEqual([preset, mode]);
    expect(record.data.restored).toBe(false);
    // The mode, which no other write changed last, comes first; its line moves the preset, whose line follows.
    expect((record.data.restore_lines as string[]).filter((line) => /^channel (processing-mode|ssmcs preset) /.test(line))).toEqual([
      expect.stringMatching(/^channel processing-mode set --channel=1 /),
      expect.stringMatching(/^channel ssmcs preset set --channel=1 /),
    ]);
  });

  it("puts the line of a setting a group of side-effect settings changes after the whole group", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    // Input 1's Clip Safe comes before the group in K36 order.
    const threshold = keyOf("URX22", "input.clip-safe", { input: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    const moved = otherRaw("URX22", "input.clip-safe", { input: 1 }, values[threshold] as number) as number;
    // Another mode moves the preset; every preset write moves the mode and Clip Safe, each notified where it changes.
    const { peer, state, writes } = await unit("URX22", values, {
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        const move = (at: string, to: number | string) => {
          if (String(held.get(at)) === String(to)) return;
          held.set(at, to);
          peer?.notify("<id-a>", `/vd/parameters/${at}`, to);
        };
        if (key === mode && String(value) !== String(values[mode])) move(preset, otherPreset);
        if (key === preset) {
          move(mode, otherMode);
          move(threshold, moved);
        }
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    // The second write back writes the group before Clip Safe, which it changes, and puts all three back.
    const again = rewritten(record, writes);
    const group = [again.indexOf(mode), again.indexOf(preset)];
    expect(group.every((index) => index >= 0)).toBe(true);
    expect(again.indexOf(threshold)).toBeGreaterThan(Math.max(...group));
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("takes no cause from a notification older than the item's own write back and its read", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    const signal = interrupts();
    let presetWrites = 0;
    let modeWrites = 0;
    // Another mode moves the preset and every preset write moves the mode, each notified where it changes; the preset's
    // own writes are not notified, its write back keeps the preset the mode gave it, and its final write back, the write
    // after the mode's, is held while Ctrl+C comes.
    let presetPosts = 0;
    const { peer, state } = await unit("URX22", values, {
      unnotified: [`/vd/parameters/${preset}`],
      storeWrite: (path) => (path.endsWith(`/${preset}`) && ++presetWrites === 2 ? otherPreset : undefined),
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        const move = (at: string, to: number | string) => {
          if (String(held.get(at)) === String(to)) return;
          held.set(at, to);
          peer?.notify("<id-a>", `/vd/parameters/${at}`, to);
        };
        if (key === mode) {
          modeWrites += 1;
          if (String(value) !== String(values[mode])) move(preset, otherPreset);
        }
        if (key === preset) move(mode, otherMode);
      },
      holdIf: (method, key) => {
        if (method !== "post" || key !== preset || presetPosts++ !== 2) return false;
        queueMicrotask(() => signal.send());
        return true;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal, timing: { deadlineMs: 50, windowMs: 5 } });
    expect([130, 5]).toContain(run.exit);
    expect(modeWrites).toBe(3);
    const lines = result(run.stdout).data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel ssmcs preset set --channel=1 ")).toBeGreaterThanOrEqual(0);
    expect(at("channel processing-mode set --channel=1 ")).toBeGreaterThan(at("channel ssmcs preset set --channel=1 "));
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("puts a group's item after the member whose write made its last change, before what was left changed", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    const signal = interrupts();
    let modePosts = 0;
    // Another mode moves the preset and every preset write moves the mode, each notified where it changes; the mode's
    // final write back is held and Ctrl+C follows, so the mode is left unconfirmed and the preset back at the value read.
    const { peer, state } = await unit("URX22", values, {
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        const move = (at: string, to: number | string) => {
          if (String(held.get(at)) === String(to)) return;
          held.set(at, to);
          peer?.notify("<id-a>", `/vd/parameters/${at}`, to);
        };
        if (key === mode && String(value) !== String(values[mode])) move(preset, otherPreset);
        if (key === preset) move(mode, otherMode);
      },
      holdIf: (method, key) => {
        if (method !== "post" || key !== mode || ++modePosts !== 3) return false;
        queueMicrotask(() => signal.send());
        return true;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect([130, 5]).toContain(run.exit);
    expect(modePosts).toBe(3);
    const record = result(run.stdout);
    // A write in flight at Ctrl+C: whether the unit took it is not known.
    expect(["unconfirmed", "uncertain"]).toContain(itemOf(record, "channel.processing-mode", { channel: 1 })?.verdict);
    const lines = record.data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel ssmcs preset set --channel=1 ")).toBeGreaterThanOrEqual(0);
    expect(at("channel processing-mode set --channel=1 ")).toBeGreaterThan(at("channel ssmcs preset set --channel=1 "));
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("puts a group's item left changed before one back at the value read where nothing tells which changes the other", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    const signal = interrupts();
    let presetWrites = 0;
    let presetPosts = 0;
    let modeWrites = 0;
    // Another mode moves the preset and every preset write moves the mode, each notified where it changes; the preset's
    // write back stores another preset, and its final write back, the write after the mode's, is held while Ctrl+C comes.
    const { peer, state } = await unit("URX22", values, {
      storeWrite: (path) => (path.endsWith(`/${preset}`) && ++presetWrites === 2 ? otherPreset : undefined),
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        const move = (at: string, to: number | string) => {
          if (String(held.get(at)) === String(to)) return;
          held.set(at, to);
          peer?.notify("<id-a>", `/vd/parameters/${at}`, to);
        };
        if (key === mode) {
          modeWrites += 1;
          if (String(value) !== String(values[mode])) move(preset, otherPreset);
        }
        if (key === preset) move(mode, otherMode);
      },
      holdIf: (method, key) => {
        if (method !== "post" || key !== preset || presetPosts++ !== 2) return false;
        queueMicrotask(() => signal.send());
        return true;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect([130, 5]).toContain(run.exit);
    expect(modeWrites).toBe(3);
    const lines = result(run.stdout).data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel processing-mode set --channel=1 ")).toBeGreaterThan(at("channel ssmcs preset set --channel=1 "));
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("does not test a setting a side-effect write left the unit driving, and writes the controller back", async () => {
    const values = fullUnit("URX22");
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 2 }) as string;
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 2 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 2 }) as string;
    let applied = false;
    const { peer, writes, state } = await unit("URX22", values, {
      // The SSMCS preset's test write turns Auto Makeup On, after Auto Makeup's own round trip.
      onWrite: (key, _value, parameters) => {
        if (applied || key !== preset) return;
        applied = true;
        (parameters as Map<string, number | string>).set(makeup, 1);
        peer?.notify("<id-a>", `/vd/parameters/${makeup}`, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    const keys = writes.map((write) => write.key);
    // Auto Makeup is round-tripped on its own before the preset, and written back once more at the end.
    expect(keys.filter((key) => key === makeup)).toHaveLength(3);
    expect(keys.indexOf(makeup)).toBeLessThan(keys.indexOf(preset));
    expect(itemOf(record, "channel.comp.gain", { channel: 2 })?.verdict).toBe("not_applicable");
    expect(keys).not.toContain(gain);
    expect(itemOf(record, "channel.comp.gain", { channel: 1 })?.verdict).toBe("round_tripped");
    expect(record.data.restore_lines).toEqual([]);
    expectAsRead(state(), values);
  });

  it("does not test the manual compressor values while a 1-knob the unit refused to write back is On", async () => {
    const values = fullUnit("URX22");
    const oneKnob = keyOf("URX22", "channel.comp.one-knob.on", { channel: 1 }) as string;
    const manual = ["channel.comp.threshold", "channel.comp.ratio", "channel.comp.gain", "channel.comp.knee", "channel.comp.attack", "channel.comp.release"];
    // The 1-knob takes its test write (On) and refuses every write after it.
    const writeResponses: Record<string, number> = {};
    const { peer, writes } = await unit("URX22", values, {
      writeResponses,
      onWrite: (key) => {
        if (key === oneKnob) writeResponses[`/vd/parameters/${oneKnob}`] = 404;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    const keys = writes.map((write) => write.key);
    for (const setting of manual) {
      expect(itemOf(record, setting, { channel: 1 })?.verdict, setting).toBe("not_applicable");
      expect(keys, setting).not.toContain(keyOf("URX22", setting, { channel: 1 }));
      expect(itemOf(record, setting, { channel: 2 })?.verdict, setting).toBe("round_tripped");
    }
    expect(itemOf(record, "channel.comp.one-knob.on", { channel: 1 })?.verdict).toBe("not_restored");
    expect(record.data.restore_lines).toEqual(["channel comp one-knob on set --channel=1 --value=off"]);
  });

  it("classes every control of a setting the unit drives as a side-effect item, written and read before what it drives", () => {
    // Every value read as false, so each rule reads every control it has.
    const controls = new Set<string>();
    const drives = deviceDriven((setting, target) => {
      const parameter = (target as { parameter?: string }).parameter;
      controls.add(parameter === undefined ? setting : `${setting} ${parameter}`);
      return false;
    });
    for (const setting of ["channel.comp.threshold", "channel.comp.gain", "channel.eq.band.gain"] as const) drives(setting, { channel: 1, band: "low" });
    drives("bus.peq.band.gain", { bus: "stereo", band: "low" });
    drives("bus.fx.parameter", { bus: "fx-1", effect: "mono-delay", parameter: "delay-time" });
    drives("channel.insert-fx.parameter", { channel: 1, effect: "multi-band-comp", parameter: "threshold-low" });
    drives("channel.insert-fx.parameter", { channel: 1, effect: "pitch-fix", parameter: "note-c" });
    expect([...controls].sort()).toEqual([
      "bus.fx.parameter sync",
      "bus.peq.one-knob.on",
      "channel.comp.auto-makeup",
      "channel.comp.one-knob.on",
      "channel.eq.one-knob.on",
      "channel.insert-fx.parameter midi-enable",
      "channel.insert-fx.parameter one-knob-on",
      "channel.insert-fx.parameter scale",
    ]);
    for (const control of controls) {
      const [setting, parameter] = control.split(" ");
      expect(parameter === undefined ? SIDE_EFFECT_SETTINGS.has(setting as SettingId) : SIDE_EFFECT_PARAMETERS.has(parameter), control).toBe(true);
    }
  });

  it("does not write a setting a plain test write left the unit driving", async () => {
    const values = fullUnit("URX22");
    const threshold = keyOf("URX22", "channel.comp.threshold", { channel: 1 }) as string;
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    let applied = false;
    const { peer, writes, state } = await unit("URX22", values, {
      // The Threshold's test write turns Auto Makeup On, before the Gain's test write.
      onWrite: (key, _value, parameters) => {
        if (applied || key !== threshold) return;
        applied = true;
        (parameters as Map<string, number | string>).set(makeup, 1);
        peer?.notify("<id-a>", `/vd/parameters/${makeup}`, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(writes.map((write) => write.key)).not.toContain(gain);
    expect(itemOf(record, "channel.comp.gain", { channel: 1 })?.verdict).toBe("not_applicable");
    expect(record.data.restore_lines).toEqual([]);
    expectAsRead(state(), values);
  });

  it("does not write back a setting a write back left the unit driving, until its control is written back again", async () => {
    const values = fullUnit("URX22");
    const threshold = keyOf("URX22", "channel.comp.threshold", { channel: 1 }) as string;
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    let thresholdWrites = 0;
    const { peer, writes } = await unit("URX22", values, {
      // The Threshold's write back turns Auto Makeup On, before the Gain's write back.
      onWrite: (key, _value, parameters) => {
        if (key !== threshold || ++thresholdWrites !== 2) return;
        (parameters as Map<string, number | string>).set(makeup, 1);
        peer?.notify("<id-a>", `/vd/parameters/${makeup}`, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    // Before the second write back, the Gain's test write only; Auto Makeup written back Off, the Gain is written back after it.
    const again = rewritten(record, writes);
    expect(writes.slice(0, writes.length - again.length).filter((write) => write.key === gain)).toHaveLength(1);
    expect(again.indexOf(gain)).toBeGreaterThan(again.indexOf(makeup));
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
  });

  it("does not write back a setting whose control's write back read as another value", async () => {
    const values = fullUnit("URX22");
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    // Auto Makeup's last write back stores On: its round trip's two writes, then the final write back.
    let makeupWrites = 0;
    // Its second write back stores On too.
    const { peer, writes } = await unit("URX22", values, { storeWrite: (path) => (path.endsWith(`/${makeup}`) && [3, 4].includes(++makeupWrites) ? 1 : undefined) });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(makeupWrites).toBe(4);
    expect(writes.filter((write) => write.key === gain)).toHaveLength(1);
    expect(itemOf(record, "channel.comp.auto-makeup", { channel: 1 })?.verdict).toBe("restore_mismatch");
    expect(itemOf(record, "channel.comp.gain", { channel: 1 })?.verdict).toBe("not_restored");
  });

  it("does not write a setting whose control changed and could not be read again", async () => {
    const values = fullUnit("URX22");
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 2 }) as string;
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 2 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 2 }) as string;
    const readResponses: Record<string, number> = {};
    let applied = false;
    const { peer, writes } = await unit("URX22", values, {
      readResponses,
      // The SSMCS preset's test write turns Auto Makeup On; no read of Auto Makeup answers after it.
      onWrite: (key, _value, parameters) => {
        if (applied || key !== preset) return;
        applied = true;
        (parameters as Map<string, number | string>).set(makeup, 1);
        readResponses[`/vd/parameters/${makeup}`] = 404;
        peer?.notify("<id-a>", `/vd/parameters/${makeup}`, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(applied).toBe(true);
    expect(writes.map((write) => write.key)).not.toContain(gain);
    expect(itemOf(record, "channel.comp.gain", { channel: 2 })?.verdict).toBe("not_applicable");
  });

  it("reads a control again when its change is notified while its read is answered, and does not write what it drives", async () => {
    const values = fullUnit("URX22");
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    // Auto Makeup's reads: the capture, its round trip's two, then the one before the Gain's test write. That read is
    // answered Off after a notification that it turned On, which the unit then holds.
    let makeupReads = 0;
    const { peer, writes } = await unit("URX22", values, {
      onRead: (key, parameters) => {
        if (key !== makeup || ++makeupReads !== 4) return;
        peer?.notify("<id-a>", `/vd/parameters/${makeup}`, 1);
        queueMicrotask(() => (parameters as Map<string, number | string>).set(makeup, 1));
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(makeupReads).toBeGreaterThan(4);
    expect(writes.map((write) => write.key)).not.toContain(gain);
    expect(itemOf(record, "channel.comp.gain", { channel: 1 })?.verdict).toBe("not_applicable");
  });

  it("does not write a setting whose control could not be read at capture", async () => {
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [makeup]: undecodable("URX22", "channel.comp.auto-makeup", { channel: 1 }) };
    const { peer, writes } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.comp.auto-makeup", { channel: 1 })?.verdict).toBe("unread");
    expect(itemOf(record, "channel.comp.gain", { channel: 1 })?.verdict).toBe("not_applicable");
    expect(writes.map((write) => write.key)).not.toContain(gain);
    // A setting the unread control does not drive is still tested.
    expect(itemOf(record, "channel.comp.threshold", { channel: 1 })?.verdict).toBe("round_tripped");
    // Decided before any write: a dry run plans no write of the Gain.
    const dry = result((await urx(["self-test", "--dry-run", "--json"], peer.listPort)).stdout);
    expect(itemOf(dry, "channel.comp.gain", { channel: 1 })).toMatchObject({ verdict: "not_applicable", planned: null });
  });

  it("decides Pitch Fix's notes by MIDI Enable and the Scale as the unit holds them at each write", async () => {
    const rule = INSERT_FX_PARAMETER_RULES["channel.insert-fx.parameter"].effects["pitch-fix"] as unknown as { engine: number; parameters: Record<string, { slot: number }> };
    const at = (parameter: string) => `${rule.engine}:0:${rule.parameters[parameter]?.slot}`;
    // MIDI Enable Off and the Scale Custom: the notes are the user's.
    const values = fullUnit("URX44", { inserts: [{ setting: "channel.insert-fx.parameter", holder: { channel: 1 }, effect: "pitch-fix" }] });
    expect(values[at("midi-enable")]).toBe(0);
    expect(values[at("scale")]).toBe(0);
    let applied = false;
    const { peer, writes } = await unit("URX44", values, {
      // The Key's test write sets the Scale to Single, before the notes' test writes.
      onWrite: (key, _value, parameters) => {
        if (applied || key !== at("key")) return;
        applied = true;
        (parameters as Map<string, number | string>).set(at("scale"), 1);
        peer?.notify("<id-a>", `/vd/parameters/${at("scale")}`, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(applied).toBe(true);
    expect(writes.map((write) => write.key)).not.toContain(at("note-c"));
    expect(itemOf(record, "channel.insert-fx.parameter", { channel: 1, effect: "pitch-fix", parameter: "note-c" })?.verdict).toBe("not_applicable");
    // The Key itself, which nothing drives, round-trips.
    expect(itemOf(record, "channel.insert-fx.parameter", { channel: 1, effect: "pitch-fix", parameter: "key" })?.verdict).toBe("round_tripped");
  });

  it("takes a write its prerequisite refuses as not applicable, and writes back what changed it", async () => {
    const values = fullUnit("URX22");
    const type = keyOf("URX22", "channel.insert-fx.type", { channel: 1 }) as string;
    const bass = keyOf("URX22", "channel.insert-fx.parameter", { channel: 1, effect: "clean", parameter: "bass" }) ?? "697:0:9";
    const none = (INSERT_FX_RULES["channel.insert-fx.type"].value as unknown as { none: { raw: string } }).none.raw;
    expect(String(values[type])).not.toBe(none);
    let changed = false;
    const { peer, writes, state } = await unit("URX22", values, {
      // The Bass's test write turns channel 1's Insert-FX to none: the next Clean parameter's write is refused by its prerequisite.
      onWrite: (key, _value, parameters) => {
        if (changed || key !== bass) return;
        changed = true;
        (parameters as Map<string, number | string>).set(type, Number(none));
        peer?.notify("<id-a>", `/vd/parameters/${type}`, Number(none));
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    // The parameters written before it cannot be read back either: unread, a finding.
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(changed).toBe(true);
    expect(itemOf(record, "channel.insert-fx.parameter", { channel: 1, effect: "clean", parameter: "middle" })?.verdict).toBe("not_applicable");
    expect(itemOf(record, "channel.insert-fx.parameter", { channel: 1, effect: "clean", parameter: "bass" })?.verdict).toBe("unread");
    expect(record.data.restore_lines).toEqual([]);
    expect(writes.filter((write) => write.key === type).length).toBeGreaterThanOrEqual(3);
    expectAsRead(state(), values);
  });

  it("writes an Insert-FX selector holding an effect to none, and one holding none to another holder's effect", async () => {
    const rule = INSERT_FX_RULES["channel.insert-fx.type"].value as unknown as { none: { raw: string }; choices: { token: string; raw: string; models?: string[] }[] };
    const effect = rule.choices.find((choice) => choice.models === undefined || choice.models.includes("URX44")) as { token: string; raw: string };
    // Channel 1 holds the effect, with its engine's parameters at their lowest values; channels 2 to 4 hold none.
    const values = fullUnit("URX44", { inserts: [{ setting: "channel.insert-fx.parameter", holder: { channel: 1 }, effect: effect.token }] });
    const first = keyOf("URX44", "channel.insert-fx.type", { channel: 1 }) as string;
    const second = keyOf("URX44", "channel.insert-fx.type", { channel: 2 }) as string;
    const { peer, writes, state } = await unit("URX44", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const at = (key: string) => writes.filter((write) => write.key === key).map((write) => String(write.value));
    expect(at(first).slice(0, 2)).toEqual([rule.none.raw, effect.raw]);
    expect(at(second).slice(0, 2)).toEqual([effect.raw, rule.none.raw]);
    expect(String(state().get(first))).toBe(effect.raw);
    expect(String(state().get(second))).toBe(rule.none.raw);
    // The engine's parameters are items once, at the first holder holding it.
    const parameters = itemsOf(result(run.stdout)).filter((item) => item.setting === "channel.insert-fx.parameter");
    expect(parameters.length).toBeGreaterThan(0);
    expect(parameters.every((item) => item.target.channel === 1 && item.target.effect === effect.token)).toBe(true);
  });
});

describe("a stopped self-test (ST-5, ST-6, ST-32)", { timeout: FULL_RUN_MS }, () => {
  it("stops at a Console Lock, writes nothing more, nothing back, and its restore lines put the unit back", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50, "725:0:1": 30 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    let writes = 0;
    let locked = false;
    const { peer, state } = await unit("URX22", values, {
      onWrite: () => {
        writes += 1;
      },
      // The lock is set while the silence writes' reads run, before any other test write.
      onRead: () => {
        if (locked || writes === 0) return;
        locked = true;
        peer?.notify("<id-a>", LOCK, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(record.data.restored).toBe(false);
    // Every silence write was accepted before the lock; nothing was written after them.
    expect(new Set(writesOf(peer.requests))).toEqual(silence);
    expect(writesOf(peer.requests)).toHaveLength(silence.size);
    const left = itemsOf(record).filter((item) => item.verdict === "not_restored");
    expect(left.length).toBe(silence.size);
    expect(left.every((item) => SILENCE_SETTINGS.has(item.setting as SettingId))).toBe(true);
    expect(record.data.restore_lines).toHaveLength(silence.size);
    expect(record.data.restore_lines).toContain("output level set --output=phones-1 --value=5");
    // The lines run as a command file once the unit is unlocked write back what was read.
    await peer.close();
    const unlocked = await unit("URX22", Object.fromEntries(state()));
    const replay = await urx(["run", commandFile(record.data.restore_lines as string[]), "--json"], unlocked.peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(unlocked.state(), values);
  });

  it("writes everything back at the first Ctrl+C after a test write, and ends as interrupted (ST-32)", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    let signal = interrupts();
    let count = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      // At the first side-effect test write, after every silence write.
      onWrite: () => {
        count += 1;
        if (count === silence.size + 1) signal.send();
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect(run.exit).toBe(130);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "interrupted" });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    // The side-effect item's round trip finished with its write back; no other test write followed.
    const link = writes[silence.size]?.key as string;
    expect(writes.filter((write) => write.key === link).length).toBeGreaterThanOrEqual(2);
    expect(itemsOf(record).filter((item) => item.class === "plain" && item.test_read !== null)).toEqual([]);
    expectAsRead(state(), values);
    // The same in the human output: it says the run was interrupted after writing everything back.
    count = 0;
    signal = interrupts();
    const human = await urx(["self-test"], peer.listPort, { interrupts: signal });
    expect(human.exit).toBe(130);
    expect(human.stdout).toMatch(/; every written item was written back; the run was interrupted after writing everything back\n$/);
  });

  it("sends no test write, nor a component of one, after the first Ctrl+C, and writes back what was sent (ST-32)", async () => {
    const values = fullUnit("URX22");
    const [named, first, second] = KNOB_RULES["knob.assignment"].components.map((component) => `${component.paramId}:0:0`) as [string, string, string];
    const signal = interrupts();
    let knobWrites = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      // Ctrl+C once the knob's test write has sent its first component.
      onWrite: (key) => {
        if (key === named && ++knobWrites === 1) signal.send();
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect(run.exit).toBe(130);
    const record = result(run.stdout);
    // Its other components took only the values read, from its write back.
    for (const key of [first, second]) expect(writes.filter((write) => write.key === key).map((write) => String(write.value)), key).toEqual([String(values[key] ?? "")]);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  for (const [label, model, read, count] of [
    ["a control's read before the Threshold's test write", "URX22", "comp-one-knob", 4],
    ["the recorder state's read before a source's test write", "URX44V", "recorder", 2],
  ] as const) {
    it(`sends no test write after the first Ctrl+C during ${label}, and writes back what was sent (ST-32)`, async () => {
      const values = fullUnit(model);
      const key = read === "recorder" ? ([...keysOf(model, ["recorder.state"])][0] as string) : (keyOf(model, "channel.comp.one-knob.on", { channel: 1 }) as string);
      // The setting whose test write that read comes before: a recorder source, or the Threshold of channel 1.
      const next = read === "recorder" ? keysOf(model, ["recorder.source"]) : new Set([keyOf(model, "channel.comp.threshold", { channel: 1 }) as string]);
      const signal = interrupts();
      // That read is held while Ctrl+C comes, and answered once it has.
      let reads = 0;
      let before = -1;
      const { peer, state, writes } = await unit(model, values, {
        holdIf: (method, at) => {
          if (method !== "get" || at !== key || ++reads !== count) return false;
          before = writes.length;
          setTimeout(() => {
            signal.send();
            setTimeout(() => peer?.answerHeld(), 100);
          }, 0);
          return true;
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
      expect(run.exit, label).toBe(130);
      const record = result(run.stdout);
      expect(before, label).toBeGreaterThan(0);
      expect(writes.map((write) => write.key).filter((each) => next.has(each)), label).toEqual([]);
      expect(record.data, label).toMatchObject({ restored: true, restore_lines: [] });
      expectAsRead(state(), values);
    });
  }

  it("stops at once at a second Ctrl+C while the run writes everything back, writing nothing more and no result", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    const signal = interrupts();
    let count = 0;
    let after = -1;
    const { peer, writes } = await unit("URX22", values, {
      // The first Ctrl+C at the first side-effect test write, the second at the next write after it.
      onWrite: () => {
        count += 1;
        if (count === silence.size + 1) signal.send();
        else if (count === silence.size + 2) {
          signal.send();
          after = writes.length;
        }
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect(run.exit).toBe(130);
    expect(run.stdout).toBe("");
    expect(after).toBeGreaterThan(0);
    expect(writes.length).toBe(after);
  });

  it("stops at a Console Lock after a test write, writes nothing back, and lists the restore lines in K36 order with the silence items last", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    let count = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      // At the first side-effect test write, after every silence write.
      onWrite: () => {
        count += 1;
        if (count === silence.size + 1) peer?.notify("<id-a>", LOCK, 1);
      },
    });
    const run = await urx(["self-test"], peer.listPort);
    // A level already at its lowest value reads back as it was read, and needs no line.
    const floored = writes.filter((write) => silence.has(write.key) && String(write.value) !== String((values as Record<string, number | string>)[write.key] ?? 0)).length;
    expect(floored).toBeGreaterThan(0);
    expect(run.exit).toBe(6);
    expect(writesOf(peer.requests)).toHaveLength(silence.size + 1);
    const lines = run.stdout.split("\n");
    const at = lines.indexOf("self-test: these lines write back what was not restored, and after a setting whose write changes others what its writes were seen to change; save them to a file and run it with `urx run <file>` once the unit is unlocked or connected again:");
    expect(at).toBeGreaterThan(0);
    const restore = lines.slice(at + 1).filter((line) => line !== "" && !line.startsWith("self-test:"));
    // The side-effect write leaves every item to test not known (ST-35), so each has its line as first read; the silence
    // items come last.
    expect(restore[0]).toBe("channel stereo-link set --channel=1 --value=off");
    expect(restore.length).toBeGreaterThan(floored + 1);
    const level = /^(output level|bus fader|input gain|source gain) set /;
    expect(restore.slice(-floored).every((line) => level.test(line))).toBe(true);
    expect(restore.slice(0, -floored).some((line) => level.test(line))).toBe(false);
    // The restore lines run as a command file put the unit back.
    const replay = await urx(["run", commandFile(restore)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("lists no restore line for a side-effect item written back and unchanged since, when a stop comes later", async () => {
    const threshold = keyOf("URX22", "channel.comp.threshold", { channel: 1 }) as string;
    const { peer } = await unit("URX22", fullUnit("URX22"), {
      // A Console Lock at the Threshold's test write, after every side-effect round trip.
      onWrite: (key) => {
        if (key === threshold) peer?.notify("<id-a>", LOCK, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    const lines = record.data.restore_lines as string[];
    expect(lines.some((line) => line.startsWith("channel comp threshold set --channel=1 "))).toBe(true);
    expect(lines.some((line) => line.startsWith("channel stereo-link set "))).toBe(false);
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })?.verdict).toBe("round_tripped");
  });

  it("reports a write back the unit accepted but a stop came before confirming as unconfirmed, and lists it", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [pan]: 10 };
    let panWrites = 0;
    let stopAt = false;
    const { peer, state } = await unit("URX22", values, {
      // The pan's write back is accepted and ignored, with no notification; a Console Lock at the next write.
      storeWrite: (path) => (path.endsWith(`/${pan}`) && ++panWrites === 2 ? null : undefined),
      onWrite: (key) => {
        if (stopAt) peer?.notify("<id-a>", LOCK, 1);
        stopAt = key === pan && panWrites === 2;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(String(state().get(pan))).not.toBe("10");
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("unconfirmed");
    expect(record.data.restore_lines).toContain("channel pan set --channel=1 --value=10");
  });

  it("reports a test write the unit accepted but a stop came before confirming as unconfirmed, and lists it", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [pan]: 10 };
    let stopAt = false;
    const { peer } = await unit("URX22", values, {
      // The pan's test write is accepted and ignored, with no notification; a Console Lock at the next write.
      storeWrite: (path) => (path.endsWith(`/${pan}`) ? null : undefined),
      onWrite: (key) => {
        if (stopAt) peer?.notify("<id-a>", LOCK, 1);
        stopAt = key === pan;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("unconfirmed");
    expect(record.data.restore_lines).toContain("channel pan set --channel=1 --value=10");
  });

  it("keeps an accepted test write unconfirmed behind a write back of the value read, and lists the item", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [pan]: 10 };
    let panWrites = 0;
    let stopAt = false;
    const { peer, state } = await unit("URX22", values, {
      // The pan's test read is a value no read decodes, neither write is notified, and the write back is ignored.
      readSequences: { [`/vd/parameters/${pan}`]: [10, null, undecodable("URX22", "channel.pan", { channel: 1 }), 11] },
      unnotified: [`/vd/parameters/${pan}`],
      storeWrite: (path) => (path.endsWith(`/${pan}`) && ++panWrites === 2 ? null : undefined),
      onWrite: (key) => {
        if (stopAt) peer?.notify("<id-a>", LOCK, 1);
        stopAt = key === pan && panWrites === 2;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { timing: { deadlineMs: 50, windowMs: 5 } });
    expect(run.exit).toBe(6);
    expect(String(state().get(pan))).not.toBe("10");
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("unconfirmed");
    expect(record.data.restore_lines).toContain("channel pan set --channel=1 --value=10");
  });

  it("lists a knob assignment the floor guard stopped after the unit took its first component", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const components = KNOB_RULES["knob.assignment"].components.map((component) => `${component.paramId}:0:0`);
    let held = false;
    const { peer, writes } = await unit("URX22", values, {
      unnotified: components.map((component) => `/vd/parameters/${component}`),
      // The knob's first component's write is held while the phones level is notified above its lowest value, then taken.
      holdIf: (method, key) => {
        if (held || method !== "post" || key !== components[0]) return false;
        held = true;
        setTimeout(() => {
          peer?.notify("<id-a>", "/vd/parameters/725:0:0", 30);
          setTimeout(() => peer?.answerHeld(), 100);
        }, 0);
        return true;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(held).toBe(true);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(writes.map((write) => write.key).filter((key) => components.includes(key))).toEqual([components[0]]);
    const item = itemsOf(record).find((each) => each.setting === "knob.assignment" && JSON.stringify(each.target) === JSON.stringify((targetsOf(settingDefinitions["knob.assignment"].rule, "URX22") as object[])[0]));
    expect(item?.verdict).toBe("unconfirmed");
    expect((record.data.restore_lines as string[]).some((each) => each.startsWith("knob assignment set --bank=1 --knob=a "))).toBe(true);
  });

  for (const [refused, line] of [
    [1, false],
    [2, true],
    [3, true],
  ] as const) {
    it(`lists a knob assignment whose write the unit refused at component ${refused}${line ? " after taking the ones before it" : ", taking none"}${line ? "" : ", with no line"}`, async () => {
      const values = fullUnit("URX22");
      const knob = KNOB_RULES["knob.assignment"];
      const components = knob.components.map((component) => `${component.paramId}:0:0`);
      const writeResponses: Record<string, number> = { [`/vd/parameters/${components[refused - 1]}`]: 404 };
      let taken = false;
      let stopAt = false;
      const { peer } = await unit("URX22", values, {
        writeResponses,
        // No component's write is notified, so only the run's own account of what the unit took tells the knob changed.
        unnotified: components.map((component) => `/vd/parameters/${component}`),
        // A Console Lock at the write after the knob's test write.
        onWrite: (key) => {
          if (stopAt && !components.includes(key)) peer?.notify("<id-a>", LOCK, 1);
          if (components.includes(key)) taken = true;
          stopAt ||= components.includes(key);
        },
        holdIf: (method, key) => {
          // A refusal of the first component takes nothing: stop at the next write all the same.
          if (method === "post" && key === components[0] && refused === 1) stopAt = true;
          return false;
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit).toBe(6);
      const record = result(run.stdout);
      const item = itemsOf(record).find((each) => each.setting === "knob.assignment" && JSON.stringify(each.target) === JSON.stringify((targetsOf(settingDefinitions["knob.assignment"].rule, "URX22") as object[])[0]));
      expect(taken).toBe(refused > 1);
      expect(item?.verdict).toBe(line ? "unconfirmed" : "rejected");
      expect((record.data.restore_lines as string[]).some((each) => each.startsWith("knob assignment set --bank=1 --knob=a "))).toBe(line);
    });
  }

  it("stops at a write whose acceptance is unknown, keeps its uncertain verdict, exits 5 and lists the item among the restore lines", async () => {
    // The unit takes the write to channel 2's switch and never answers it: the transport's response deadline passes.
    const { peer } = await unit("URX22", fullUnit("URX22"), { holdWrites: ["/vd/parameters/140:0:1"] });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(5);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "response_timeout" });
    expect(itemOf(record, "channel.on", { channel: 1 })?.verdict).toBe("not_restored");
    expect(itemOf(record, "channel.on", { channel: 2 })?.verdict).toBe("uncertain");
    expect(record.data.restore_lines).toContain("channel on set --channel=1 --value=off");
    expect(record.data.restore_lines).toContain("channel on set --channel=2 --value=off");
  });
});

describe("a self-test stopped at any point (ST-5, ST-6)", { timeout: 120_000 }, () => {
  const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
  const oneKnob = keyOf("URX22", "channel.comp.one-knob.on", { channel: 1 }) as string;
  for (const [label, model, at, count] of [
    ["the guard's registration", "URX22", "regist 895:0:0", 1],
    ["a capture read", "URX22", "get 139:0:0", 1],
    ["an effect parameter's capture read", "URX22", "get 681:0:7", 1],
    ["a subscription's registration", "URX22", "regist 140:0:0", 1],
    ["a level's floor write", "URX22", "post 725:0:0", 1],
    ["a control's read before a setting it may drive", "URX22", `get ${oneKnob}`, 4],
    ["the recorder state's read before a source write", "URX44V", "get 836:0:0", 2],
    ["a write back", "URX22", `post ${pan}`, 2],
    ["a final read", "URX22", `get ${pan}`, 4],
  ] as const satisfies readonly (readonly [string, Model, string, number])[]) {
    it(`exits 130 at Ctrl+C while ${label} is unanswered, and its restore lines put the unit back`, async () => {
      const values = { ...fullUnit(model), "725:0:0": 50 };
      const signal = interrupts();
      const counts = new Map<string, number>();
      let held = false;
      const { peer: stopped, state } = await unit(model, values, {
        holdIf: (method, key) => {
          const request = `${method} ${key}`;
          counts.set(request, (counts.get(request) ?? 0) + 1);
          if (held || request !== at || counts.get(request) !== count) return false;
          held = true;
          queueMicrotask(() => signal.send());
          return true;
        },
      });
      const run = await urx(["self-test", "--json"], stopped.listPort, { interrupts: signal });
      expect(held, label).toBe(true);
      expect(run.exit, label).toBe(130);
      const lines = result(run.stdout).data.restore_lines as string[];
      if (lines.length > 0) expect((await urx(["run", commandFile(lines)], stopped.listPort)).exit, label).toBe(0);
      expectAsRead(state(), values);
    });
  }

  it("exits 130 at Ctrl+C while the run waits for a write's notification, after writing everything back", async () => {
    const values = { ...fullUnit("URX22"), [pan]: 10 };
    const signal = interrupts();
    let sent = false;
    const { peer: stopped, state } = await unit("URX22", values, {
      unnotified: [`/vd/parameters/${pan}`],
      onWrite: (key) => {
        if (key !== pan || sent) return;
        sent = true;
        signal.send();
      },
    });
    const run = await urx(["self-test", "--json"], stopped.listPort, { interrupts: signal, timing: { deadlineMs: 300, windowMs: 5 } });
    expect(run.exit).toBe(130);
    const record = result(run.stdout);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("exits 130 at Ctrl+C at a read or a write anywhere in the run, and its restore lines put the unit back", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    // The reads and writes of a whole run, to stop at points spread over it, the last read among them.
    let events = 0;
    const whole = await unit("URX22", values, { onRead: () => void (events += 1), onWrite: () => void (events += 1) });
    expect((await urx(["self-test", "--json"], whole.peer.listPort)).exit).toBe(0);
    await whole.peer.close();
    expect(events).toBeGreaterThan(1000);
    const points = Array.from({ length: 16 }, (_, index) => 1 + Math.floor((index * (events - 1)) / 15));
    for (const point of points) {
      const signal = interrupts();
      let seen = 0;
      const at = () => {
        seen += 1;
        if (seen === point) signal.send();
      };
      const { peer: stopped, state } = await unit("URX22", values, { onRead: at, onWrite: at });
      const run = await urx(["self-test", "--json"], stopped.listPort, { interrupts: signal });
      expect(run.exit, `stopped at ${point} of ${events}`).toBe(130);
      const record = result(run.stdout);
      const lines = record.data.restore_lines as string[];
      if (lines.length > 0) expect((await urx(["run", commandFile(lines)], stopped.listPort)).exit, `replay after ${point}`).toBe(0);
      expectAsRead(state(), values);
      await stopped.close();
    }
  });
});

describe("where self-test runs (ST-7)", { timeout: FULL_RUN_MS }, () => {
  it("is refused on a command-file line before any device is involved", async () => {
    const { peer } = await unit("URX22", {});
    const run = await urx(["run", commandFile(["self-test"]), "--json"], peer.listPort);
    expect(run.exit).toBe(2);
    expect(writesOf(peer.requests)).toEqual([]);
  });

  it("is listed in help with its arguments, none of which narrows its items", async () => {
    const { peer } = await unit("URX22", {});
    const root = await urx(["--help"], peer.listPort);
    expect(root.stdout).toMatch(/\n {2}self-test +Write each setting of the connected device to another value and back/);
    const own = await urx(["self-test", "--help"], peer.listPort);
    expect(own.stdout).toContain("Usage: urx self-test [--device <device-id>] [--json] [--verbose] [--dry-run]");
    expect(own.stdout).toContain("No oscillator setting, +48V, the sample rate, Follow USB or Auto Power OFF is ever written");
    const narrowed = await urx(["self-test", "--setting", "channel.fader", "--json"], peer.listPort);
    expect(narrowed.exit).toBe(2);
    expect(peer.requests).toEqual([]);
  });
});

describe("a self-test without a device it can run on (D13, ST-7)", { timeout: FULL_RUN_MS }, () => {
  it("reports no device when none is online, with no item and no human-readable result", async () => {
    peer = await startPeer([]);
    const json = await urx(["self-test", "--json"], peer.listPort);
    expect(json.exit).toBe(3);
    const record = result(json.stdout);
    expect(record.error).toMatchObject({ code: "device_not_found" });
    expect(record.data).toMatchObject({ mode: "execute", device: null, items: [], restored: true, restore_lines: [] });
    const human = await urx(["self-test"], peer.listPort);
    expect(human.exit).toBe(3);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("urx: device_not_found:");
  });

  it("reads nothing on the device --device names when this CLI does not support its model, and closes the connection", async () => {
    peer = await startPeer([
      { id: "<id-a>", model: "URX22", firmware: "1.5.0.1", parameters: fullUnit("URX22") },
      { id: "<id-b>", model: "URX99", firmware: "1.5.0.1", defaultValue: 0 },
    ]);
    const run = await urx(["self-test", "--device", "<id-b>", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toEqual({ code: "unsupported_operation", message: "This CLI does not support the device's model." });
    expect(record.data).toMatchObject({ device: { id: "<id-b>", model: "URX99" }, items: [] });
    // No Console Lock guard, no read and no write: the connection is only opened and closed.
    expect(peer.requests.filter((request) => request.includes("/vd/parameters/"))).toEqual([]);
    await expect.poll(() => peer?.openSockets()).toBe(0);
  });

  it("says in a dry run that nothing would be written when an output level, a bus master or an input gain cannot be read", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": undecodable("URX22", "output.level", { output: "phones-1" }) };
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--dry-run"], peer.listPort);
    expect(run.exit).toBe(1);
    expect(run.stdout).toContain("\ncheck: an output level, a bus master or an input gain could not be read; nothing would be written\n");
    expect(run.stdout).toMatch(/^self-test: [0-9]+ items on the URX22; nothing is written \(dry run\)\n/);
    expect(writesOf(peer.requests)).toEqual([]);
  });
});

describe("the effect parameters a self-test reads (F18-X-A)", { timeout: FULL_RUN_MS }, () => {
  it("reads no parameter of an FX bus or an Insert-FX holder whose effect could not be read, and writes no side-effect setting then (ST-2)", async () => {
    const fxType = keyOf("URX22", "bus.fx.type", { bus: "fx-1" }) as string;
    const insertType = keyOf("URX22", "channel.insert-fx.type", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [fxType]: undecodable("URX22", "bus.fx.type", { bus: "fx-1" }), [insertType]: undecodable("URX22", "channel.insert-fx.type", { channel: 1 }) };
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(itemOf(record, "bus.fx.type", { bus: "fx-1" })?.verdict).toBe("unread");
    expect(itemOf(record, "channel.insert-fx.type", { channel: 1 })?.verdict).toBe("unread");
    const parameters = itemsOf(record).filter((item) => item.setting === "bus.fx.parameter" || item.setting === "channel.insert-fx.parameter");
    // FX 2's effect was read: its parameters are items; FX 1's and channel 1's are not, nor any other channel's, which holds none.
    expect(parameters.length).toBeGreaterThan(0);
    expect(parameters.every((item) => item.setting === "bus.fx.parameter" && item.target.bus === "fx-2")).toBe(true);
    // A setting could not be read, so no side-effect setting is written.
    expect(itemsOf(record).filter((item) => item.class === "side_effect").every((item) => ["unrestorable_effect", "unread", "excluded", "not_applicable"].includes(item.verdict as string))).toBe(true);
    expect(itemsOf(record).filter((item) => item.class === "side_effect" && item.verdict === "unrestorable_effect").length).toBeGreaterThan(0);
    // Nothing read from the effects' parameter arrays of FX 1 or channel 1's engine.
    const fx1 = (FX_RETURN_RULES["bus.fx.parameter"] as FxParameterRule).buses["fx-1"]?.array;
    expect(fx1).toBeDefined();
    expect(readsOf(peer.requests).some((key) => key.startsWith(`${fx1}:`))).toBe(false);
  });

  it("reads a multiband Insert-FX effect's parameters band by band, at the holder holding it", async () => {
    const values = fullUnit("URX22", { inserts: [{ setting: "bus.insert-fx.parameter", holder: { bus: "stereo" }, effect: "multi-band-comp" }] });
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    const banded = itemsOf(record).filter((item) => item.setting === "bus.insert-fx.parameter" && item.target.band !== undefined);
    expect(banded.length).toBeGreaterThan(0);
    expect(new Set(banded.map((item) => item.target.band))).toEqual(new Set(["low", "mid", "high"]));
    expect(banded.every((item) => item.target.bus === "stereo" && item.target.effect === "multi-band-comp")).toBe(true);
    expect(banded.every((item) => item.verdict === "round_tripped")).toBe(true);
    expect(run.exit).toBe(0);
  });
});

describe("the test values a self-test picks (ST-8)", { timeout: FULL_RUN_MS }, () => {
  it("tests a fader at -inf at its lowest finite value, and writes -inf back", async () => {
    const fader = keyOf("URX22", "channel.fader", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [fader]: -32768 };
    const { peer, state, writes } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    expect(itemOf(result(run.stdout), "channel.fader", { channel: 1 })).toMatchObject({ verdict: "round_tripped", planned: { value: -96, state: "finite" } });
    expect(writes.filter((write) => write.key === fader).map((write) => String(write.value))).toEqual(["-9600", "-32768"]);
    expectAsRead(state(), values);
  });

  it("plans a REV-X Reverb Time among the stops of every Room Size when the run could not read its Room Size (F06-F)", async () => {
    const roomSize = { bus: "fx-1", effect: "rev-x-hall", parameter: "room-size" };
    const reverbTime = { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" };
    // FX 1's REV-X Room Size slot: its own capture read is refused; the reads after it, the Reverb Time's among them, are answered.
    const { peer } = await unit("URX22", fullUnit("URX22"), { readSequences: { "/vd/parameters/681:0:12": [{ code: 404 }, null] } });
    const dry = await urx(["self-test", "--dry-run", "--json"], peer.listPort);
    const record = result(dry.stdout);
    expect(itemOf(record, "bus.fx.parameter", roomSize)?.verdict).toBe("unread");
    // The time itself read; its candidates, the nearest stops of any Room Size around it, each plan back to the value read
    // at the Room Size the unit holds, so it is not tested.
    expect(itemOf(record, "bus.fx.parameter", reverbTime)).toMatchObject({ captured: { value: 0.103, state: "finite", unit: "s" }, planned: null, verdict: "excluded" });
    // The Room Size was read again for each plan of the time.
    expect(peer.requests.filter((request) => request === "<id-a> get /vd/parameters/681:0:12").length).toBeGreaterThan(2);
    expect(writesOf(peer.requests)).toEqual([]);
  });
});

describe("items a self-test cannot test (ST-2, F22-T-A)", { timeout: FULL_RUN_MS }, () => {
  it("does not write a channel's Insert-FX selector holding none when no other channel holds an effect to take", async () => {
    // A holder no URX22 has is named, so every channel holds none.
    const values = fullUnit("URX22", { inserts: [{ setting: "channel.insert-fx.parameter", holder: { channel: 99 }, effect: "clean" }] });
    const { peer, state } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    const selectors = itemsOf(record).filter((item) => item.setting === "channel.insert-fx.type");
    expect(selectors.map((item) => [item.captured, item.planned, item.verdict])).toEqual([
      ["none", null, "unrestorable_effect"],
      ["none", null, "unrestorable_effect"],
    ]);
    const keys = new Set([1, 2].map((channel) => keyOf("URX22", "channel.insert-fx.type", { channel }) as string));
    expect(writesOf(peer.requests).filter((key) => keys.has(key))).toEqual([]);
    // The bus selector, whose holders hold an effect, is still round-tripped.
    expect(itemsOf(record).filter((item) => item.setting === "bus.insert-fx.type").some((item) => item.verdict === "round_tripped")).toBe(true);
    expectAsRead(state(), values);
  });

  it("takes a setting the model writes nothing to at its target as unread where its read fails, and writes no side-effect setting then", async () => {
    // A URX22 sends channel 1 to FX 1 at no tap it can write.
    const target = { source: "channel-1", destination: "fx-1" };
    const tap = keyOf("URX22", "send.tap", target) as string;
    const values = { ...fullUnit("URX22"), [tap]: undecodable("URX22", "send.tap", target) };
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--dry-run", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(itemOf(record, "send.tap", target)).toMatchObject({ captured: null, planned: null, verdict: "unread" });
    // One write of one address: it is confirmed at the end like any other, not left unconfirmable (ST-38).
    expect((record.data.left_without_line as { setting: string }[]).map((item) => item.setting)).not.toContain("send.tap");
    expect(itemsOf(record).filter((item) => item.class === "side_effect" && item.verdict === "unrestorable_effect").length).toBeGreaterThan(0);
    expect(writesOf(peer.requests)).toEqual([]);
  });
});

describe("a self-test stopped while a request is unanswered (ST-5, I3)", { timeout: 120_000 }, () => {
  const mainLeft = keyOf("URX44V", "output.source", { output: "main", side: "left" }) as string;
  const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
  const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
  interface Stop {
    readonly label: string;
    readonly model: Model;
    /** The request held, `<method> <paramId:x:y>`, and which of its sends. */
    readonly at: string;
    readonly count: number;
    readonly presses: 1 | 2;
    readonly values?: Readonly<Record<string, number | string>>;
    readonly settings?: Partial<PeerUnit>;
    /** An item the stop leaves with this verdict. */
    readonly item?: { readonly setting: string; readonly target: Record<string, string | number>; readonly verdict: string | null };
  }
  const stops: readonly Stop[] = [
    { label: "the recorder state's read before the capture", model: "URX44V", at: "get 836:0:0", count: 1, presses: 1 },
    { label: "the recorder state's read before the capture", model: "URX44V", at: "get 836:0:0", count: 1, presses: 2 },
    { label: "a source pair's capture read as stored", model: "URX44V", at: `get ${mainLeft}`, count: 1, presses: 1 },
    { label: "a source pair's capture read as stored", model: "URX44V", at: `get ${mainLeft}`, count: 1, presses: 2 },
    // An LCD selection that names no element is read again as the unit stores it, before any write (ST-29).
    { label: "the read as stored of a value its write cannot give back", model: "URX22", at: "get 762:0:0", count: 2, presses: 1, values: { "762:0:0": 512 } },
    // FX 1's REV-X Room Size, read a third time by the Reverb Time's plan, which reads it of the unit.
    // The Reverb Time is left untested: its plan was stopped, not refused.
    {
      label: "a read a test write's plan makes",
      model: "URX22",
      at: "get 681:0:12",
      count: 3,
      presses: 1,
      item: { setting: "bus.fx.parameter", target: { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" }, verdict: null },
    },
    { label: "the guard's registration", model: "URX22", at: "regist 895:0:0", count: 1, presses: 2 },
    { label: "the guard's lock read", model: "URX22", at: "get 895:0:0", count: 1, presses: 1 },
    { label: "a test write", model: "URX22", at: `post ${pan}`, count: 1, presses: 2 },
    // The phones level keeps 5 whatever is written, so the levels are written back and nothing else.
    { label: "a level's write back after the levels did not floor", model: "URX22", at: "post 725:0:0", count: 2, presses: 2, values: { "725:0:0": 50 }, settings: { storeWrite: (path) => (path.endsWith("/725:0:0") ? 50 : undefined) } },
    // A name held as a preset is never written, and read once more at the end (ST-30).
    { label: "the final read of a name held as a preset", model: "URX22", at: `get ${name}`, count: 2, presses: 2, values: { [name]: 3 } },
  ];
  for (const { label, model, at, count, presses, values: extra, settings, item } of stops) {
    it(`exits 130 at ${presses === 1 ? "Ctrl+C" : "a second Ctrl+C"} while ${label} is unanswered, ${presses === 1 ? "writing nothing" : "with no result and nothing more sent"}`, async () => {
      const values = { ...fullUnit(model), ...extra };
      const signal = interrupts();
      const counts = new Map<string, number>();
      let held = -1;
      const { peer: stopped, state } = await unit(model, values, {
        ...settings,
        holdIf: (method, key) => {
          const request = `${method} ${key}`;
          counts.set(request, (counts.get(request) ?? 0) + 1);
          if (held >= 0 || request !== at || counts.get(request) !== count) return false;
          held = stopped.requests.length;
          queueMicrotask(() => {
            for (let press = 0; press < presses; press += 1) signal.send();
          });
          return true;
        },
      });
      const run = await urx(["self-test", "--json"], stopped.listPort, { interrupts: signal });
      expect(held, label).toBeGreaterThan(0);
      expect(run.exit, label).toBe(130);
      if (presses === 2) {
        // A second Ctrl+C stops every wait: no result, and no request after the one held, though what was written stays so.
        expect(run.stdout, label).toBe("");
        expect(stopped.requests.slice(held).filter((request) => !request.includes("operation=unregist")), label).toEqual([]);
      } else {
        const record = result(run.stdout);
        expect(record.error, label).toMatchObject({ code: "interrupted" });
        expect(record.data.restore_lines, label).toEqual([]);
        // Stopped before the first write: nothing was written, and nothing after the held read was read.
        expect(writesOf(stopped.requests), label).toEqual([]);
        expect(readsOf(stopped.requests.slice(held)), label).toEqual([]);
        if (item !== undefined) expect(itemOf(record, item.setting, item.target)?.verdict, label).toBe(item.verdict);
        expectAsRead(state(), values);
      }
    });
  }
});

describe("what a self-test knows of an item after its writes (ST-19, ST-22)", { timeout: FULL_RUN_MS }, () => {
  for (const [label, key, notified, setting, target] of [
    ["a pan notified with a value its read does not decode", keyOf("URX22", "channel.pan", { channel: 1 }) as string, 99999, "channel.pan", { channel: 1 }],
    ["a knob assignment's component notified as a number, which no component is", "771:0:0", 5, "knob.assignment", { bank: 1, knob: "a" }],
  ] as const) {
    it(`takes ${label} after its final read as not known, and writes it back once more`, async () => {
      // The item's fifth read is its final read; the unit then notifies the value.
      let reads = 0;
      const { peer } = await unit("URX22", fullUnit("URX22"), {
        onRead: (read) => {
          if (read !== key || ++reads !== 5) return;
          queueMicrotask(() => peer?.notify("<id-a>", `/vd/parameters/${key}`, notified));
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit, label).toBe(0);
      const record = result(run.stdout);
      // Written back once more, read a sixth time, and a seventh with every item after it.
      expect(reads, label).toBe(7);
      expect(itemOf(record, setting, target)?.verdict, label).toBe("round_tripped");
      expect(itemOf(record, setting, target)?.rewrite_read, label).toEqual(itemOf(record, setting, target)?.captured);
      expect((record.data.phases as { phase: string; writes: number }[]).find((phase) => phase.phase === "rewrite")?.writes, label).toBeGreaterThan(0);
      expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    });
  }

  it("takes a MIX 2 name whose partner's read after its write back is refused as unread, and still reads it at the end (ST-38)", async () => {
    // The partner instance's fourth read, the one after the write back, is refused.
    const { peer, state } = await unit("URX22", fullUnit("URX22"), { readSequences: { "/vd/parameters/584:0:3": [null, null, null, { code: 404 }, null] } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(itemOf(record, "bus.name", { bus: "mix-2" })).toMatchObject({ verdict: "unread", test_read: { value: "urx-test" }, restore_read: null, final_read: { value: "Name" } });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [], left_without_line: [] });
    expectAsRead(state(), fullUnit("URX22"));
  });

  it("lists a value written back as the unit stored it whose write back a stop left unconfirmed, and not one its notification confirmed (ST-29)", async () => {
    for (const ignored of [true, false]) {
      // Raw 512 names no element, written back as stored. That write back is ignored, with no notification, or
      // taken and notified; a Console Lock comes at the next write, before the write back is read.
      const values = { ...fullUnit("URX22"), "762:0:0": 512 };
      let selectionWrites = 0;
      let stopAt = false;
      const { peer } = await unit("URX22", values, {
        storeWrite: (path) => (ignored && path.endsWith("/762:0:0") && ++selectionWrites === 2 ? null : undefined),
        onWrite: (key) => {
          if (!ignored && key === "762:0:0") selectionWrites += 1;
          if (stopAt) peer?.notify("<id-a>", LOCK, 1);
          stopAt = key === "762:0:0" && selectionWrites === 2;
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      const record = result(run.stdout);
      expect(record.error, `ignored: ${ignored}`).toMatchObject({ code: "precondition_failed" });
      const item = itemOf(record, "panel.stereo-selection", {});
      const listed = (record.data.left_without_line as { setting: string }[]).map((each) => each.setting);
      // No command writes a value as stored: an item left not known is listed with no line.
      expect((record.data.restore_lines as string[]).some((line) => line.startsWith("panel stereo-selection")), `ignored: ${ignored}`).toBe(false);
      if (ignored) {
        expect(item).toMatchObject({ verdict: "unconfirmed", stored: [{ kind: "numeric", value: "512" }] });
        expect(listed).toContain("panel.stereo-selection");
      } else {
        expect(item?.verdict).not.toBe("unconfirmed");
        expect(listed).not.toContain("panel.stereo-selection");
      }
      await peer.close();
    }
  });

  it("writes nothing back for a side-effect setting whose test write the unit rejects, and tests the rest", async () => {
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const { peer } = await unit("URX22", fullUnit("URX22"), { writeResponses: { [`/vd/parameters/${link}`]: 404 } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })).toMatchObject({ class: "side_effect", verdict: "rejected" });
    expect(writesOf(peer.requests).filter((key) => key === link)).toEqual([link]);
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("round_tripped");
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
  });

  it("counts in a dry run the recorder state read before each recorder source pair write", async () => {
    const { peer } = await unit("URX44V", fullUnit("URX44V"));
    const run = await urx(["self-test", "--dry-run", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    const pairs = itemsOf(record).filter((item) => item.setting === "recorder.source-pair" && item.planned !== null);
    expect(pairs.length).toBeGreaterThan(0);
    const phases = Object.fromEntries((record.data.phases as { phase: string; writes: number; reads: number }[]).map((phase) => [phase.phase, phase]));
    // Each test write is read back, and the test phase reads more: the recorder state before each recorder source pair
    // write, and the controls before each write of a setting they may drive.
    expect(phases["test"]?.reads).toBeGreaterThanOrEqual((phases["test"]?.writes ?? 0) + pairs.length);
    expect(phases["restore"]?.reads).toBeGreaterThanOrEqual((phases["restore"]?.writes ?? 0) + pairs.length);
    expect(writesOf(peer.requests)).toEqual([]);
  });
});
