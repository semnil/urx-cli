// `urx settings apply <file>` through the built CLI, the addon and the
// production Rust transport, against a controlled local peer whose state is
// the file's (K30): the file read and checked before any device is involved
// (F18-F-A, F18-L-A), the plan for the connected model (F18-M-A, K36), the
// Console Lock guard and the sample-rate check before the first write (L3,
// L5, F20-L-A), the writes in order with their outcomes and the omissions
// (O11, F18-R-A), a dry run (O13), the exit codes (E1), the result in
// bounded writes (F18-Z-A), and a command file's apply line (F18-U-B, T2).
// Needs `pnpm build` and `pnpm build:native`.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { INSERT_FX_PARAMETER_RULES, parseUrxf, type Model } from "@urx/device-control/catalog";
import { planCurrent } from "@urx/device-control/operations";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPeer, type Peer, type PeerUnit } from "./device-center-peer.js";
import { chunkBytes, currentOf, deviceValuesOf, fileBytes, settingsFile } from "./urxf-fixture.js";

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

/** Writes `bytes` to a file of its own under the test's folder and returns its path. */
function file(bytes: Uint8Array | string, name = `settings-${Math.random().toString(36).slice(2)}.urxf`): string {
  folder ??= mkdtempSync(join(tmpdir(), "urx-apply-"));
  const path = join(folder, name);
  writeFileSync(path, bytes);
  return path;
}

async function urx(args: string[], listPort: number, options: { readonly interrupts?: ReturnType<typeof interrupts> } = {}) {
  const { main } = (await import(new URL("main.js", dist).href)) as typeof import("../src/main.js");
  const { BUILD_INFO } = (await import(new URL("build-info.js", dist).href)) as typeof import("../src/build-info.js");
  const chunks = { stdout: [] as string[], stderr: [] as string[] };
  const stream = (name: "stdout" | "stderr") => ({ write: (chunk: string, done: (error?: Error | null) => void) => (chunks[name].push(chunk), done(null), true) });
  const exit = await main(args, {
    stdout: stream("stdout"),
    stderr: stream("stderr"),
    build: BUILD_INFO,
    runtime: { version: process.versions.node, platform: process.platform, arch: process.arch },
    device: { interrupts: options.interrupts?.value ?? { subscribe: () => () => {} }, now: () => performance.now(), listPort },
  });
  return { exit, stdout: chunks.stdout.join(""), stderr: chunks.stderr.join(""), writes: chunks.stdout };
}

const CONNECT = ["list get /vddp_srv/devices", "<id-a> get /vd/synchronize", "<id-a> get /vd/synchronize", "<id-a> get /vd/device"];
const LOCK = "/vd/parameters/895:0:0";
const RATE = "/vd/parameters/766:0:0";
/** No firmware is validated yet (D15): every connection warns once. */
const FIRMWARE = "urx: Firmware compatibility has not been verified.\n";
const records = (text: string) => text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, any>);
const writesOf = (requests: readonly string[]) => requests.filter((request) => request.endsWith("?operation=value"));

/** A unit of `model` whose state is the file's, with the Console Lock off. */
async function unit(model: Model, values: Record<string, number | string>, settings: Partial<PeerUnit> = {}) {
  peer = await startPeer([{ id: "<id-a>", model, firmware: "1.5.0.1", ...settings, parameters: { ...values, "895:0:0": 0, ...settings.parameters } }]);
  return peer;
}

describe("a settings file applied to the connected device (F18-M-A, K36, O11)", () => {
  it("send every planned write in order under the Console Lock guard, after the rate check, and list the omissions", async () => {
    const params = currentOf("URX44");
    const bytes = fileBytes(chunkBytes("CURRENT", params));
    const plan = planCurrent(parseUrxf(bytes), "URX44");
    const at = await unit("URX44", deviceValuesOf(params));
    const run = await urx(["settings", "apply", file(bytes), "--json"], at.listPort);
    expect(run.stderr).toBe(FIRMWARE);
    expect(run.exit).toBe(0);
    const [result] = records(run.stdout);
    expect(result?.type).toBe("result");
    expect(result?.command).toBe("settings apply");
    expect(result?.error).toBeNull();
    expect(result?.data.mode).toBe("execute");
    expect(result?.data.device).toEqual({ id: "<id-a>", model: "URX44" });
    const steps = result?.data.steps as Record<string, any>[];
    expect(steps.map((step) => [step.setting, step.target, step.component])).toEqual(plan.steps.map((step) => [step.setting, step.target, step.component]));
    expect(steps.every((step) => step.outcome === "accepted" && step.error === null)).toBe(true);
    expect(result?.data.omissions).toEqual(plan.omissions.map(({ setting, target, component, reason }) => ({ setting, target, component, reason })));
    expect(result?.data).not.toHaveProperty("unverified");
    // Each 1-knob base gain is written once, after its 1-knob type and before its level (F04-E-B, F07-P-B).
    const keys = steps.map((step) => `${step.setting} ${JSON.stringify(step.target)}`);
    const stepAt = (setting: string, target: Record<string, unknown>) => keys.indexOf(`${setting} ${JSON.stringify(target)}`);
    for (const [prefix, holder] of [["channel.eq", { channel: 1 }], ["channel.eq", { channel: 5 }], ["bus.peq", { bus: "stereo" }], ["bus.peq", { bus: "mix-2" }]] as const) {
      const [type, level] = [stepAt(`${prefix}.one-knob.type`, holder), stepAt(`${prefix}.one-knob.level`, holder)];
      const bases = ["low", "low-mid", "high-mid", "high"].map((band) => stepAt(`${prefix}.one-knob.base-gain`, { ...holder, band }));
      expect(bases.every((index) => index > type && index < level), `${prefix} ${JSON.stringify(holder)}`).toBe(true);
    }
    // The guard's registration and lock read, the rate's registration and read, then the first write.
    const first = at.requests.findIndex((request) => request.endsWith("?operation=value"));
    expect(at.requests.slice(0, first)).toEqual(
      expect.arrayContaining([...CONNECT, `<id-a> post ${LOCK}?operation=regist`, `<id-a> get ${LOCK}`, `<id-a> post ${RATE}?operation=regist`, `<id-a> get ${RATE}`]),
    );
    expect(at.requests.indexOf(`<id-a> get ${LOCK}`)).toBeLessThan(at.requests.indexOf(`<id-a> get ${RATE}`));
    // No clock write (L3), and one write a step.
    expect(writesOf(at.requests).filter((request) => request.includes("/766:"))).toEqual([]);
    // The rate, and each address whose announcement a later step waits for (K36-9), are watched in one subscription,
    // released after the last write, before the guard.
    const watched = at.requests.filter((request) => request.endsWith("?operation=regist")).slice(1);
    expect(watched[0]).toBe(`<id-a> post ${RATE}?operation=regist`);
    expect(watched.length).toBeGreaterThan(1);
    const released = [...watched.map((request) => request.replace("?operation=regist", "?operation=unregist")), `<id-a> post ${LOCK}?operation=unregist`];
    expect(at.requests.slice(-released.length)).toEqual(released);
  }, 60_000);

  it("refuse a file whose sample rate is not the device's before any write (L3)", async () => {
    const params = currentOf("URX44");
    const at = await unit("URX44", { ...deviceValuesOf(params), "766:0:0": 96000 });
    const run = await urx(["settings", "apply", file(fileBytes(chunkBytes("CURRENT", params))), "--json"], at.listPort);
    expect(run.exit).toBe(1);
    const [result] = records(run.stdout);
    expect(result?.error?.code).toBe("precondition_failed");
    expect((result?.data.steps as { outcome: string }[]).every((step) => step.outcome === "not_sent")).toBe(true);
    expect(result?.data.omissions).not.toBeNull();
    expect(writesOf(at.requests)).toEqual([]);
  }, 30_000);

  it("refuse a file that does not fit the connected model before any request of the application (F18-M-A)", async () => {
    // A URX22 file plans on URX22 alone, not on URX44.
    const params = currentOf("URX22");
    const at = await unit("URX44", deviceValuesOf(currentOf("URX44")));
    const run = await urx(["settings", "apply", file(fileBytes(chunkBytes("CURRENT", params))), "--json"], at.listPort);
    expect(run.exit).toBe(2);
    const [result] = records(run.stdout);
    expect(result?.data.device).toEqual({ id: "<id-a>", model: "URX44" });
    expect(result?.error).toEqual({ code: "invalid_input", message: expect.stringMatching(/^The settings file's CURRENT chunk lacks a value the URX44 needs, /) });
    expect(result?.data.steps).toEqual([]);
    expect(result?.data.omissions).toBeNull();
    expect(at.requests).toEqual(CONNECT);
  }, 30_000);

  it("refuse a file no model plans before any device is looked for (C12)", async () => {
    // A rate no model takes leaves every model's plan unbuilt.
    const params = currentOf("URX44", { "766:0": 12345 });
    const at = await unit("URX44", deviceValuesOf(params));
    const run = await urx(["settings", "apply", file(fileBytes(chunkBytes("CURRENT", params))), "--json"], at.listPort);
    expect(run.exit).toBe(2);
    const [result] = records(run.stdout);
    expect(result?.data.device).toBeNull();
    expect(result?.error).toEqual({ code: "invalid_input", message: expect.stringMatching(/^The settings file's CURRENT chunk fits no model: /) });
    expect(result?.data.steps).toEqual([]);
    expect(result?.data.omissions).toBeNull();
    expect(at.requests).toEqual([]);
  }, 30_000);
});

describe("the file read once and checked before any device is involved (F18-F-A, F18-L-A)", () => {
  it("refuse a missing file, a malformed one and one over 8 MiB without discovery", async () => {
    const at = await unit("URX44", {});
    const scene = chunkBytes("SCENE", new Map([[1, [1]]]));
    // A SCENE chunk whose declared length runs past the file: the whole file is refused, not only the scene.
    const broken = fileBytes(chunkBytes("CURRENT", currentOf("URX44")), scene.slice(0, scene.length - 8));
    const cases: [string, string, number][] = [
      [join(tmpdir(), "urx-apply-missing", "none.urxf"), "file_error", 2],
      [file(broken), "invalid_input", 2],
      [file(new Uint8Array(8 * 1024 * 1024 + 1)), "invalid_input", 2],
      [file("not a settings file"), "invalid_input", 2],
    ];
    for (const [path, code, exit] of cases) {
      const run = await urx(["settings", "apply", path, "--json"], at.listPort);
      expect(run.exit, path).toBe(exit);
      const [result] = records(run.stdout);
      expect(result?.error?.code, path).toBe(code);
      expect(result?.data, path).toMatchObject({ device: null, steps: [], omissions: null });
    }
    expect(at.requests).toEqual([]);
  }, 30_000);

  it("take a file of exactly 8 MiB, its padding counted (F18-L-A)", async () => {
    const params = currentOf("URX22");
    const current = chunkBytes("CURRENT", params);
    const base = fileBytes(current, chunkBytes("SCENE", new Map([[1, [1]]]))).length;
    const remainder = new Uint8Array(8 * 1024 * 1024 - base);
    const bytes = fileBytes(current, chunkBytes("SCENE", new Map([[1, [1]]]), remainder));
    expect(bytes.length).toBe(8 * 1024 * 1024);
    const at = await unit("URX22", deviceValuesOf(params));
    const run = await urx(["settings", "apply", file(bytes), "--json", "--dry-run"], at.listPort);
    // System 1.5.0.1 is validated on URX22 (D15): nothing on stderr.
    expect(run.stderr).toBe("");
    expect(run.exit).toBe(0);
  }, 60_000);
});

describe("a dry run (O13, W3)", () => {
  it("make the guard's and the rate's reads, send no write, and show every planned write not sent", async () => {
    const params = currentOf("URX22");
    const bytes = fileBytes(chunkBytes("CURRENT", params));
    const plan = planCurrent(parseUrxf(bytes), "URX22");
    const at = await unit("URX22", deviceValuesOf(params));
    const run = await urx(["settings", "apply", file(bytes), "--json", "--dry-run"], at.listPort);
    expect(run.exit).toBe(0);
    const [result] = records(run.stdout);
    expect(result?.data.mode).toBe("dry_run");
    const steps = result?.data.steps as Record<string, any>[];
    expect(steps).toHaveLength(plan.steps.length);
    expect(steps.every((step) => step.outcome === "not_sent" && step.error === null)).toBe(true);
    expect(Array.isArray(result?.data.unverified)).toBe(true);
    expect(writesOf(at.requests)).toEqual([]);
    expect(at.requests).toContain(`<id-a> get ${RATE}`);
  }, 60_000);

  it("say for a person what would be sent and that the file does not record its model", async () => {
    const params = currentOf("URX22");
    const at = await unit("URX22", deviceValuesOf(params));
    const run = await urx(["settings", "apply", file(fileBytes(chunkBytes("CURRENT", params))), "--dry-run"], at.listPort);
    expect(run.exit).toBe(0);
    const lines = run.stdout.split("\n");
    expect(lines[0]).toMatch(/^settings apply: \d+ writes planned from the file's CURRENT values, read for the connected URX22; the file does not record which model saved it$/);
    expect(lines.some((line) => /^channel fader \(channel 1\): would send (-?[0-9.]+|-inf) dB$/.test(line))).toBe(true);
    // A value whose conversion waits on the FX bus's unsent type write (O13).
    expect(lines.some((line) => /^bus fx parameter \(bus fx-1 rev-x-hall reverb-time\): would send .+; the value to send depends on a write not sent$/.test(line))).toBe(true);
    expect(lines.some((line) => /^bus fx parameter \(bus fx-1 rev-x-hall reverb-time\): unverified \(revx_room_size, step \d+\): /.test(line))).toBe(true);
    expect(lines.some((line) => /: not applied \((excluded_by_scope|not_writable|inactive_bank|device_controlled)\)$/.test(line))).toBe(true);
    expect(lines.at(-2)).toMatch(/^settings apply: (\d+) writes, \1 checked, \d+ not applied; nothing was sent \(dry run\)$/);
  }, 60_000);

  it("write each source pair a file holds as one source, both sides, and omit one whose sides form none (F07-R-B)", async () => {
    // MAIN's two sides at STEREO's left lane: no source in order.
    const params = currentOf("URX44", { "730:0:0": 256, "730:0:1": 256, "731:0:0": 256, "731:0:1": 257 });
    const bytes = fileBytes(chunkBytes("CURRENT", params));
    const at = await unit("URX44", deviceValuesOf(params));
    const [result] = records((await urx(["settings", "apply", file(bytes), "--json", "--dry-run"], at.listPort)).stdout);
    const omissions = result?.data.omissions as { setting: string; target: Record<string, string>; reason: string }[];
    expect(omissions.filter((each) => each.setting === "output.source-pair" && each.target.output === "main")).toEqual([{ setting: "output.source-pair", target: { output: "main" }, component: null, reason: "outside_write_range" }]);
    // One step a pair, its two halves each with its outcome (O11).
    const steps = (result?.data.steps as { setting: string; target: Record<string, string>; component: string | null; planned: string; steps?: { component: string; planned: string; outcome: string }[] }[]).filter(
      (step) => step.setting === "output.source-pair",
    );
    expect(steps.filter((step) => step.target.output === "main")).toEqual([]);
    expect(steps.filter((step) => step.target.output === "line").map((step) => [step.component, step.planned, step.steps?.map((half) => `${half.component} ${half.planned} ${half.outcome}`)])).toEqual([
      [null, "stereo", ["left stereo-left not_sent", "right stereo-right not_sent"]],
    ]);
    // No side or track is written on its own.
    expect((result?.data.steps as { setting: string }[]).some((step) => ["output.source", "bus.source", "recorder.source"].includes(step.setting))).toBe(false);
    const lines = (await urx(["settings", "apply", file(bytes), "--dry-run"], at.listPort)).stdout.split("\n");
    expect(lines).toContain("output source (output main): not applied (outside_write_range)");
    expect(lines.some((line) => line.startsWith("output source (output line) left: would send stereo-left"))).toBe(true);
  }, 60_000);

  it("name each omitted Recall Safe column by its row and item, one line each", async () => {
    const params = currentOf("URX44");
    const bytes = fileBytes(chunkBytes("CURRENT", params));
    const at = await unit("URX44", deviceValuesOf(params));
    const [result] = records((await urx(["settings", "apply", file(bytes), "--json", "--dry-run"], at.listPort)).stdout);
    const omitted = (result?.data.omissions as { setting: string; target: Record<string, string | number>; reason: string }[]).filter((each) => each.setting === "recall-safe.item");
    // Every column of a channel's row and of a bus's row.
    expect(omitted.some((each) => each.target.channel !== undefined)).toBe(true);
    expect(omitted.some((each) => each.target.bus !== undefined)).toBe(true);
    const labelOf = (each: (typeof omitted)[number]) => `recall-safe.item (${each.target.bus === undefined ? `channel ${each.target.channel}` : `bus ${each.target.bus}`} item ${each.target.item})`;
    const lines = (await urx(["settings", "apply", file(bytes), "--dry-run"], at.listPort)).stdout.split("\n");
    for (const each of omitted) expect(lines, labelOf(each)).toContain(`${labelOf(each)}: not applied (${each.reason})`);
    expect(new Set(omitted.map(labelOf)).size).toBe(omitted.length);
  }, 60_000);

  it("say for a person which writes a stopped preview checked, which one failed and which it did not reach (O13)", async () => {
    const params = currentOf("URX22");
    const human = async (values: Record<string, number | string>) => {
      const at = await unit("URX22", deviceValuesOf(params), { parameters: values });
      const run = await urx(["settings", "apply", file(fileBytes(chunkBytes("CURRENT", params))), "--dry-run"], at.listPort);
      await at.close();
      peer = undefined;
      return run.stdout.split("\n").filter((line) => line !== "");
    };
    const kinds = (lines: readonly string[]) => ({
      checked: lines.filter((line) => /: would send /.test(line)).length,
      failed: lines.filter((line) => /: the preview of .+ failed \(/.test(line)).length,
      unreached: lines.filter((line) => /: .+ not checked; the preview stopped before it$/.test(line)).length,
    });
    // The Console Lock on: the preview stops before its first write.
    const locked = await human({ "895:0:0": 1 });
    expect(kinds(locked)).toMatchObject({ checked: 0, failed: 0 });
    expect(kinds(locked).unreached).toBeGreaterThan(0);
    expect(locked.at(-1)).toMatch(/^settings apply: (\d+) writes, 0 checked, \d+ not applied; nothing was sent \(dry run\); the preview stopped$/);
    // FX 1's type selector holds a raw no FX type has: the first step that reads it fails, and the rest are not reached.
    const stopped = await human({ "679:0:0": 3 });
    const counts = kinds(stopped);
    expect(counts.checked).toBeGreaterThan(0);
    expect(counts.failed).toBe(1);
    expect(counts.unreached).toBeGreaterThan(0);
    const failedAt = stopped.findIndex((line) => / failed \(invalid_response\)$/.test(line));
    expect(stopped.slice(1, failedAt).every((line) => / would send |: unverified \(/.test(line))).toBe(true);
  }, 60_000);
});

describe("the Insert-FX parameters an import applies (F18-X-A, F18-N-A)", () => {
  type Step = { setting: string; target: Record<string, string | number>; requested: unknown; planned: unknown };
  const PARAMETER = new Set(["channel.insert-fx.parameter", "bus.insert-fx.parameter"]);
  // How a result names a step: its bound command, then its holder, effect and parameter, and its band where it names one.
  const labelOf = (step: { setting: string; target: Record<string, string | number> }) => {
    const { channel, bus, effect, parameter, band } = step.target;
    const holder = channel === undefined ? `bus ${bus}` : `channel ${channel}`;
    return `${step.setting.replaceAll(".", " ")} (${holder} ${effect} ${parameter}${band === undefined ? "" : ` band ${band}`})`;
  };
  const ruleOf = (step: Step) => {
    const effects = INSERT_FX_PARAMETER_RULES[step.setting as keyof typeof INSERT_FX_PARAMETER_RULES].effects as Record<string, { parameters: Record<string, { value: { kind: string; unit?: string | null } }> }>;
    return effects[step.target.effect as string]?.parameters[step.target.parameter as string]?.value;
  };
  // Clean on channel 1, Pitch Fix on channel 2 and the Multi-band compressor on STEREO.
  const SELECTED = { "135:0:0": 256, "135:0:1": 512, "578:0:0": 1792 };

  it("name each step's holder, effect, parameter and band, and show its value with the parameter's rule", async () => {
    const params = currentOf("URX44", SELECTED);
    const bytes = fileBytes(chunkBytes("CURRENT", params));
    const at = await unit("URX44", deviceValuesOf(params));
    const [result] = records((await urx(["settings", "apply", file(bytes), "--json", "--dry-run"], at.listPort)).stdout);
    const steps = (result?.data.steps as Step[]).filter((step) => PARAMETER.has(step.setting));
    expect(new Set(steps.map((step) => `${step.target.channel ?? step.target.bus} ${step.target.effect}`))).toEqual(new Set(["1 clean", "2 pitch-fix", "stereo multi-band-comp"]));
    const lines = (await urx(["settings", "apply", file(bytes), "--dry-run"], at.listPort)).stdout.split("\n");
    // Every step a line of its own: no two targets share a name.
    expect(new Set(steps.map(labelOf)).size).toBe(steps.length);
    for (const step of steps) {
      const rule = ruleOf(step);
      const line = lines.find((each) => each.startsWith(`${labelOf(step)}: would send `));
      expect(line, labelOf(step)).toBeDefined();
      const sent = (line as string).slice(`${labelOf(step)}: would send `.length).split(";")[0] as string;
      // A switch as on/off, a choice as its token, and a number with its unit (O6).
      if (rule?.kind === "switch") {
        expect(typeof step.requested, labelOf(step)).toBe("boolean");
        expect(sent, labelOf(step)).toBe(step.requested === true ? "on" : "off");
      } else if (rule?.kind === "choice" || rule?.kind === "selector") {
        expect(typeof step.requested, labelOf(step)).toBe("string");
        expect(sent, labelOf(step)).toBe(step.requested);
      } else {
        expect(step.requested, labelOf(step)).toMatchObject({ unit: rule?.unit ?? null });
        const unitText = rule?.unit === "ratio" ? ":1" : rule?.unit === undefined || rule.unit === null ? "" : ` ${rule.unit}`;
        expect(sent.endsWith(unitText) || (rule?.unit === "ratio" && sent === "inf"), `${labelOf(step)}: ${sent}`).toBe(true);
      }
    }
  }, 60_000);

  it("name the instance of each step of a MIX 1/2 name and color, written at both instances (O11)", async () => {
    const params = currentOf("URX44", SELECTED);
    const bytes = fileBytes(chunkBytes("CURRENT", params));
    const at = await unit("URX44", deviceValuesOf(params));
    const [result] = records((await urx(["settings", "apply", file(bytes), "--json", "--dry-run"], at.listPort)).stdout);
    const steps = (result?.data.steps as { setting: string; target: { bus?: string }; component: string | null }[]).filter((step) => step.component?.startsWith("instance-") === true);
    expect(steps.map((step) => `${step.setting} ${step.target.bus} ${step.component}`).sort()).toEqual(
      ["bus.name", "bus.color"].flatMap((setting) => ["mix-1", "mix-2"].flatMap((bus) => ["instance-1", "instance-2"].map((component) => `${setting} ${bus} ${component}`))).sort(),
    );
    const lines = (await urx(["settings", "apply", file(bytes), "--dry-run"], at.listPort)).stdout.split("\n");
    for (const component of ["instance-1", "instance-2"]) expect(lines.filter((line) => line.includes(` ${component}: would send `))).toHaveLength(4);
  }, 60_000);

  it("name each omitted parameter's band, with the Multi-band compressor's 1-knob on", async () => {
    // Slot 6 of the output dynamics engine is the Multi-band compressor's 1-knob On.
    const params = currentOf("URX44", { ...SELECTED, "693:0:6": 1 });
    const at = await unit("URX44", deviceValuesOf(params));
    const bytes = fileBytes(chunkBytes("CURRENT", params));
    const [result] = records((await urx(["settings", "apply", file(bytes), "--json", "--dry-run"], at.listPort)).stdout);
    const omitted = (result?.data.omissions as { setting: string; target: Record<string, string | number>; reason: string }[]).filter((each) => each.setting === "bus.insert-fx.parameter");
    expect(omitted.filter((each) => each.target.parameter === "attack").map((each) => each.target.band)).toEqual(["low", "mid", "high"]);
    const lines = (await urx(["settings", "apply", file(bytes), "--dry-run"], at.listPort)).stdout.split("\n");
    for (const each of omitted) expect(lines, labelOf(each)).toContain(`${labelOf(each)}: not applied (${each.reason})`);
    expect(new Set(omitted.map(labelOf)).size).toBe(omitted.length);
  }, 60_000);
});

describe("a failure partway (O11, E1)", () => {
  it("keep the accepted writes, stop at the rejected one and exit 6; a first write rejected exits 4", async () => {
    const params = currentOf("URX44");
    const bytes = fileBytes(chunkBytes("CURRENT", params));
    const plan = planCurrent(parseUrxf(bytes), "URX44");
    const probe = await unit("URX44", deviceValuesOf(params));
    await urx(["settings", "apply", file(bytes), "--json"], probe.listPort);
    const sent = writesOf(probe.requests).map((request) => request.slice("<id-a> post ".length).split("?")[0] as string);
    await probe.close();
    peer = undefined;
    for (const [index, exit] of [
      [0, 4],
      [3, 6],
    ] as const) {
      const at = await unit("URX44", deviceValuesOf(params), { writeResponses: { [sent[index] as string]: 400 } });
      const run = await urx(["settings", "apply", file(bytes), "--json"], at.listPort);
      expect(run.exit, `${index}`).toBe(exit);
      const [result] = records(run.stdout);
      expect(result?.error?.code).toBe("device_rejected");
      const outcomes = (result?.data.steps as { outcome: string }[]).map((step) => step.outcome);
      expect(outcomes.slice(0, index + 1)).toEqual([...Array(index).fill("accepted"), "rejected"]);
      expect(outcomes.slice(index + 1).every((outcome) => outcome === "not_sent")).toBe(true);
      expect(outcomes).toHaveLength(plan.steps.length);
      expect(writesOf(at.requests)).toHaveLength(index + 1);
      await at.close();
      peer = undefined;
    }
  }, 120_000);

  it("keep a source pair's left half accepted when its right half is refused, and stop there (F07-R-B, O11)", async () => {
    const params = currentOf("URX44", { "730:0:0": 256, "730:0:1": 257 });
    const bytes = fileBytes(chunkBytes("CURRENT", params));
    const at = await unit("URX44", deviceValuesOf(params), { writeResponses: { "/vd/parameters/730:0:1": 400 } });
    const run = await urx(["settings", "apply", file(bytes), "--json"], at.listPort);
    expect(run.exit).toBe(6);
    const [result] = records(run.stdout);
    expect(result?.error?.code).toBe("device_rejected");
    const steps = result?.data.steps as { setting: string; target: Record<string, string>; outcome: string; steps?: { component: string; outcome: string }[] }[];
    const main = steps.findIndex((step) => step.setting === "output.source-pair" && step.target.output === "main");
    expect(steps[main]).toMatchObject({ outcome: "rejected", steps: [{ component: "left", outcome: "accepted" }, { component: "right", outcome: "rejected" }] });
    expect(steps.slice(main + 1).every((step) => step.outcome === "not_sent")).toBe(true);
    await at.close();
    peer = undefined;
    const human = await unit("URX44", deviceValuesOf(params), { writeResponses: { "/vd/parameters/730:0:1": 400 } });
    const lines = (await urx(["settings", "apply", file(bytes)], human.listPort)).stdout.split("\n");
    expect(lines).toContain("output source (output main) left: stereo-left accepted");
    expect(lines).toContain("output source (output main) right: stereo-right rejected by the device");
    await human.close();
    peer = undefined;
    // A refused left half sends no right half.
    const left = await unit("URX44", deviceValuesOf(params), { writeResponses: { "/vd/parameters/730:0:0": 400 } });
    const refused = (await urx(["settings", "apply", file(bytes)], left.listPort)).stdout.split("\n");
    expect(refused).toContain("output source (output main) left: stereo-left rejected by the device");
    expect(refused).toContain("output source (output main) right: stereo-right not sent");
    expect(writesOf(left.requests).some((request) => request.includes("730:0:1"))).toBe(false);
  }, 60_000);

  it("stop the writes not yet sent at a rate notification other than the file's, and keep the accepted ones (L5)", async () => {
    const params = currentOf("URX44");
    const bytes = fileBytes(chunkBytes("CURRENT", params));
    const probe = await unit("URX44", deviceValuesOf(params));
    await urx(["settings", "apply", file(bytes), "--json"], probe.listPort);
    const sent = writesOf(probe.requests).map((request) => request.slice("<id-a> post ".length).split("?")[0] as string);
    await probe.close();
    peer = undefined;
    const at = await unit("URX44", deviceValuesOf(params), { holdWrites: [sent[2] as string] });
    const running = urx(["settings", "apply", file(bytes), "--json"], at.listPort);
    await expect.poll(() => writesOf(at.requests).length, { timeout: 10_000 }).toBe(3);
    at.notify("<id-a>", RATE, 96000);
    // A later return to the file's rate does not resume them.
    at.notify("<id-a>", RATE, 48000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    at.answerHeld();
    const run = await running;
    expect(run.exit).toBe(6);
    const [result] = records(run.stdout);
    expect(result?.error?.code).toBe("precondition_failed");
    const outcomes = (result?.data.steps as { outcome: string }[]).map((step) => step.outcome);
    expect(outcomes.slice(0, 2)).toEqual(["accepted", "accepted"]);
    expect(outcomes.slice(3).every((outcome) => outcome === "not_sent")).toBe(true);
    expect(writesOf(at.requests)).toHaveLength(3);
  }, 120_000);

  it("refuse every write while the Console Lock is on (F20-L-A)", async () => {
    const params = currentOf("URX44");
    const at = await unit("URX44", deviceValuesOf(params), { parameters: { "895:0:0": 1 } });
    const run = await urx(["settings", "apply", file(fileBytes(chunkBytes("CURRENT", params))), "--json"], at.listPort);
    expect(run.exit).toBe(1);
    const [result] = records(run.stdout);
    expect(result?.error?.code).toBe("precondition_failed");
    expect(writesOf(at.requests)).toEqual([]);
  }, 30_000);

  it("stop at a Ctrl+C, keep what was accepted and exit 130", async () => {
    const params = currentOf("URX44");
    const bytes = fileBytes(chunkBytes("CURRENT", params));
    const probe = await unit("URX44", deviceValuesOf(params));
    await urx(["settings", "apply", file(bytes), "--json"], probe.listPort);
    const sent = writesOf(probe.requests).map((request) => request.slice("<id-a> post ".length).split("?")[0] as string);
    await probe.close();
    peer = undefined;
    const at = await unit("URX44", deviceValuesOf(params), { holdWrites: [sent[2] as string] });
    const signals = interrupts();
    const running = urx(["settings", "apply", file(bytes), "--json"], at.listPort, { interrupts: signals });
    await expect.poll(() => writesOf(at.requests).length, { timeout: 10_000 }).toBe(3);
    signals.send();
    const run = await running;
    expect(run.exit).toBe(130);
    const [result] = records(run.stdout);
    expect(result?.error?.code).toBe("interrupted");
    const outcomes = (result?.data.steps as { outcome: string }[]).map((step) => step.outcome);
    expect(outcomes.slice(0, 2)).toEqual(["accepted", "accepted"]);
    expect(outcomes.slice(3).every((outcome) => outcome === "not_sent")).toBe(true);
  }, 120_000);
});

describe("failures beside the import's own (E3)", () => {
  it("report the rate observation's failed release beside the import's own stop, though both have one code", async () => {
    const params = currentOf("URX22");
    const at = await unit("URX22", deviceValuesOf(params), {
      readResponses: { "/vd/parameters/766:0:0": 404 },
      registrationResponses: { "/vd/parameters/766:0:0?operation=unregist": 404 },
    });
    const run = await urx(["settings", "apply", file(fileBytes(chunkBytes("CURRENT", params))), "--json"], at.listPort);
    const [result] = records(run.stdout);
    expect(result?.error?.code).toBe("device_rejected");
    // The release's own failure, once, beside the rate read's.
    expect(run.stderr.split("\n").filter((line) => line.startsWith("urx: also: device_rejected:"))).toHaveLength(1);
    expect(writesOf(at.requests)).toEqual([]);
  }, 30_000);
});

describe("each failure of an application once, the first stopping cause first (E3)", () => {
  /** The codes of the failures reported beside the result. */
  const also = (stderr: string) => stderr.split("\n").filter((line) => line.startsWith("urx: also: ")).map((line) => line.slice("urx: also: ".length).split(":")[0]);
  /** `settings apply` given alone, or as a command file's line. */
  const apply = (how: "alone" | "line", listPort: number, options: { readonly interrupts?: ReturnType<typeof interrupts> } = {}) => {
    const settings = file(fileBytes(chunkBytes("CURRENT", currentOf("URX22"))), "setup.urxf");
    const args = how === "alone" ? ["settings", "apply", settings, "--json"] : ["run", file("settings apply setup.urxf\n", "commands.urx"), "--json"];
    return urx(args, listPort, options);
  };

  it.each([
    ["alone", false],
    ["alone", true],
    ["line", false],
    ["line", true],
  ] as const)("report a Ctrl+C during the lock registration once, and its refused release beside it (D30) (%s, refused: %s)", async (how, refused) => {
    const params = currentOf("URX22");
    const at = await unit("URX22", deviceValuesOf(params), { holdRegistrations: true, ...(refused ? { registrationResponses: { [`${LOCK}?operation=unregist`]: 403 } } : {}) });
    const interrupt = interrupts();
    const pending = apply(how, at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain(`<id-a> post ${LOCK}?operation=regist`));
    interrupt.send();
    const timer = setInterval(() => at.answerHeld(), 10);
    const result = await pending;
    clearInterval(timer);
    expect(result.exit).toBe(130);
    expect(records(result.stdout)[0]?.error?.code).toBe("interrupted");
    // The refused release, then the guard's own release, which finds the connection the transport closed once it
    // could not release what it had registered, as a single write's guard reports them.
    expect(also(result.stderr)).toEqual(refused ? ["device_rejected", "not_connected"] : []);
    expect(writesOf(at.requests)).toEqual([]);
  }, 30_000);

  it.each(["alone", "line"] as const)("report a refused release of the lock once beside the lock's stop (%s)", async (how) => {
    const params = currentOf("URX22");
    const at = await unit("URX22", deviceValuesOf(params), { parameters: { "895:0:0": 1 }, registrationResponses: { [`${LOCK}?operation=unregist`]: 404 } });
    const result = await apply(how, at.listPort);
    expect(records(result.stdout)[0]?.error?.code).toBe("precondition_failed");
    expect(also(result.stderr)).toEqual(["device_rejected"]);
    expect(at.requests.filter((request) => request === `<id-a> post ${LOCK}?operation=unregist`)).toHaveLength(1);
    expect(writesOf(at.requests)).toEqual([]);
  }, 30_000);

  it.each(["alone", "line"] as const)("keep the rate read's refusal first though a Ctrl+C came while the rate observation was released (%s)", async (how) => {
    const params = currentOf("URX22");
    const at = await unit("URX22", deviceValuesOf(params), { holdRegistrations: true, holdReads: [RATE], readResponses: { [RATE]: 404 } });
    const interrupt = interrupts();
    const pending = apply(how, at.listPort, { interrupts: interrupt });
    // Held replies are answered until the rate read has come, which is answered alone: its refusal stops the import,
    // whose release of the rate observation then waits on its held reply. No request arrives while a check runs.
    const until = (request: string) =>
      vi.waitFor(
        () => {
          if (at.requests.includes(request)) return;
          at.answerHeld();
          throw new Error(`waiting for ${request}`);
        },
        { timeout: 10_000, interval: 10 },
      );
    await until(`<id-a> get ${RATE}`);
    at.answerHeld();
    await vi.waitFor(() => expect(at.requests).toContain(`<id-a> post ${RATE}?operation=unregist`), { timeout: 10_000, interval: 10 });
    interrupt.send();
    const answering = setInterval(() => at.answerHeld(), 10);
    const result = await pending;
    clearInterval(answering);
    expect(result.exit).toBe(130);
    expect(records(result.stdout)[0]?.error?.code).toBe("device_rejected");
    expect(also(result.stderr)).toEqual(["interrupted"]);
    expect(writesOf(at.requests)).toEqual([]);
  }, 30_000);

  it.each(["alone", "line"] as const)("keep a rate change and then the rate read's refusal before a Ctrl+C that came while the rate observation was released (%s)", async (how) => {
    const params = currentOf("URX22");
    const at = await unit("URX22", deviceValuesOf(params), { holdRegistrations: true, holdReads: [RATE], readResponses: { [RATE]: 404 } });
    const interrupt = interrupts();
    const pending = apply(how, at.listPort, { interrupts: interrupt });
    const until = (request: string) =>
      vi.waitFor(
        () => {
          if (at.requests.includes(request)) return;
          at.answerHeld();
          throw new Error(`waiting for ${request}`);
        },
        { timeout: 10_000, interval: 10 },
      );
    // The rate changes while its read waits, which stops the import; the read is then refused, and the rate's release
    // waits on its held reply.
    await until(`<id-a> get ${RATE}`);
    at.notify("<id-a>", RATE, 96000);
    at.answerHeld();
    await vi.waitFor(() => expect(at.requests).toContain(`<id-a> post ${RATE}?operation=unregist`), { timeout: 10_000, interval: 10 });
    interrupt.send();
    const answering = setInterval(() => at.answerHeld(), 10);
    const result = await pending;
    clearInterval(answering);
    expect(result.exit).toBe(130);
    expect(records(result.stdout)[0]?.error?.code).toBe("precondition_failed");
    expect(also(result.stderr)).toEqual(["device_rejected", "interrupted"]);
    expect(writesOf(at.requests)).toEqual([]);
  }, 30_000);
});

describe("the result in bounded writes (F18-Z-A)", () => {
  it("write a result larger than 64 KiB in writes of at most 64 KiB that join to one JSON line", async () => {
    const params = currentOf("URX44V");
    const at = await unit("URX44V", deviceValuesOf(params));
    const run = await urx(["settings", "apply", file(fileBytes(chunkBytes("CURRENT", params))), "--json", "--dry-run"], at.listPort);
    expect(run.exit).toBe(0);
    expect(Buffer.byteLength(run.stdout)).toBeGreaterThan(64 * 1024);
    expect(run.writes.length).toBeGreaterThan(1);
    expect(Math.max(...run.writes.map((chunk) => Buffer.byteLength(chunk)))).toBeLessThanOrEqual(64 * 1024);
    expect(run.stdout.endsWith("\n")).toBe(true);
    expect(records(run.stdout)).toHaveLength(1);
  }, 60_000);
});

describe("an apply line in a command file (F18-U-B, T2)", () => {
  it("read the file when its line runs, a relative path from the command file's folder", async () => {
    const params = currentOf("URX22");
    const at = await unit("URX22", { ...deviceValuesOf(params), "139:0:0": -600 });
    file(fileBytes(chunkBytes("CURRENT", params)), "setup.urxf");
    const commands = file("channel fader get --channel 1\nsettings apply setup.urxf\nchannel fader get --channel 1\n", "commands.urx");
    const run = await urx(["run", commands, "--json"], at.listPort);
    // System 1.5.0.1 is validated on URX22 (D15): nothing on stderr.
    expect(run.stderr).toBe("");
    expect(run.exit).toBe(0);
    const lines = records(run.stdout);
    expect(lines.map((line) => [line.type, line.command, line.data.line ?? null])).toEqual([
      ["result", "channel fader get", 1],
      ["result", "settings apply", 2],
      ["result", "channel fader get", 3],
      ["summary", "run", null],
    ]);
    expect((lines[1]?.data.steps as { outcome: string }[]).every((step) => step.outcome === "accepted")).toBe(true);
    // One guard for the run's writes.
    expect(at.requests.filter((request) => request === `<id-a> post ${LOCK}?operation=regist`)).toHaveLength(1);
  }, 60_000);

  it("in a dry run, leave a later line's condition the file's unsent writes can change unverified (O13, W4)", async () => {
    const params = currentOf("URX22");
    // The unit's FX 1 is the file's REV-X Hall, so the later line's live type check alone would pass.
    const at = await unit("URX22", deviceValuesOf(params));
    file(fileBytes(chunkBytes("CURRENT", params)), "setup.urxf");
    const commands = file("settings apply setup.urxf\nbus fx parameter set --bus fx-1 --effect rev-x-hall --parameter diffusion --value 5\n", "commands.urx");
    const run = await urx(["run", commands, "--json", "--dry-run"], at.listPort);
    expect(run.exit).toBe(0);
    const lines = records(run.stdout);
    expect(lines[1]?.command).toBe("bus fx parameter set");
    // The file's FX 1 type write, planned and not sent, can change the type the later write needs.
    expect((lines[1]?.data.unverified as { code: string }[]).map((entry) => entry.code)).toContain("fx_type_matches");
    expect(writesOf(at.requests)).toEqual([]);
  }, 60_000);

  it("in a dry run, leave the file's rate unverified on its first step after an earlier unsent write that can change the rate (O13, L3)", async () => {
    const params = currentOf("URX22");
    // The unit runs at 96 kHz, not the file's 48 kHz, with Follow USB off.
    const at = await unit("URX22", { ...deviceValuesOf(params), "766:0:0": 96000, "848:0:0": 0 });
    file(fileBytes(chunkBytes("CURRENT", params)), "setup.urxf");
    for (const [line, error] of [
      ["device sample-rate set --value 48000", null],
      ["device follow-usb set --value on", null],
      // Turning Follow USB off cannot change the rate: the rate read decides it.
      ["device follow-usb set --value off", "precondition_failed"],
    ] as const) {
      const commands = file(`${line}\nsettings apply setup.urxf\n`, `commands-${Math.random().toString(36).slice(2)}.urx`);
      const run = await urx(["run", commands, "--json", "--dry-run"], at.listPort);
      const apply = records(run.stdout)[1];
      expect(apply?.command, line).toBe("settings apply");
      expect(apply?.error?.code ?? null, line).toBe(error);
      if (error === null) {
        expect(run.exit, line).toBe(0);
        const rate = (apply?.data.unverified as { code: string; step: number }[]).filter((entry) => entry.code === "file_rate_matches");
        expect(rate.map((entry) => entry.step), line).toEqual([1]);
      }
    }
    expect(writesOf(at.requests)).toEqual([]);
  }, 60_000);

  it("cancel the connection's operations once at a Ctrl+C, however many apply lines ran before it (U5)", async () => {
    const params = currentOf("URX22");
    const at = await unit("URX22", { ...deviceValuesOf(params), "140:0:1": 1 }, { holdReads: ["/vd/parameters/140:0:1"] });
    file(fileBytes(chunkBytes("CURRENT", params)), "setup.urxf");
    const commands = file("settings apply setup.urxf\nsettings apply setup.urxf\nchannel on get --channel 2\n", "commands.urx");
    const { AddonTransport } = (await import(new URL("native/transport.js", dist).href)) as typeof import("../src/native/transport.js");
    const cancels = vi.spyOn(AddonTransport.prototype, "cancelAll");
    try {
      const interrupt = interrupts();
      const pending = urx(["run", commands, "--json"], at.listPort, { interrupts: interrupt });
      await vi.waitFor(() => expect(at.requests).toContain("<id-a> get /vd/parameters/140:0:1"), { timeout: 30_000 });
      interrupt.send();
      const timer = setInterval(() => at.answerHeld(), 10);
      const run = await pending;
      clearInterval(timer);
      expect(run.exit).toBe(130);
      expect(records(run.stdout).at(-1)).toMatchObject({ data: { failure_line: 3 }, error: { code: "interrupted" } });
      expect(cancels).toHaveBeenCalledTimes(1);
    } finally {
      cancels.mockRestore();
    }
  }, 60_000);

  it("open a line's settings file as the same path given alone opens it, its .. and links left to the system (T2)", async () => {
    const params = currentOf("URX22");
    const at = await unit("URX22", deviceValuesOf(params));
    // The folder's own setup.urxf is malformed; show/setup.urxf is a good file, `alias` links to show/live, and
    // `plain` is a file where a folder could be.
    const root = dirname(file("x", "setup.urxf"));
    mkdirSync(join(root, "show", "live"), { recursive: true });
    writeFileSync(join(root, "show", "setup.urxf"), fileBytes(chunkBytes("CURRENT", params)));
    symlinkSync(join(root, "show", "live"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(root, "plain"), "");
    const outcome = (record: Record<string, any> | undefined) => [record?.error?.code ?? null, (record?.data?.steps as unknown[] | undefined)?.length ?? 0];
    for (const relative of ["alias/../setup.urxf", "missing/../setup.urxf", "plain/../setup.urxf", "show/setup.urxf"]) {
      const alone = await urx(["settings", "apply", `${root}/${relative}`, "--json", "--dry-run"], at.listPort);
      const commands = file(`settings apply ${relative}\n`, `commands-${Math.random().toString(36).slice(2)}.urx`);
      const run = await urx(["run", commands, "--json", "--dry-run"], at.listPort);
      expect(outcome(records(run.stdout)[0]), relative).toEqual(outcome(records(alone.stdout)[0]));
    }
    expect(writesOf(at.requests)).toEqual([]);
  }, 60_000);

  it("fail the line of a missing file, keep the earlier result and leave the later lines unrun", async () => {
    const at = await unit("URX22", { "139:0:0": -600 });
    const commands = file("channel fader get --channel 1\nsettings apply missing.urxf\nchannel fader get --channel 1\n", "commands.urx");
    const run = await urx(["run", commands, "--json"], at.listPort);
    expect(run.exit).toBe(6);
    const lines = records(run.stdout);
    expect(lines.map((line) => [line.command, line.error?.code ?? null])).toEqual([
      ["channel fader get", null],
      ["settings apply", "file_error"],
      ["run", "file_error"],
    ]);
    expect(lines[1]?.data).toMatchObject({ steps: [], omissions: null, line: 2 });
    expect(lines[2]?.data.commands).toEqual([
      { line: 1, outcome: "succeeded" },
      { line: 2, outcome: "failed" },
      { line: 3, outcome: "not_run" },
    ]);
  }, 30_000);

  it("refuse --dry-run on the line itself: a command file's dry run is the whole file's", async () => {
    const at = await unit("URX22", {});
    const commands = file("settings apply setup.urxf --dry-run\n", "commands.urx");
    const run = await urx(["run", commands, "--json"], at.listPort);
    expect(run.exit).toBe(2);
    expect(at.requests).toEqual([]);
  }, 30_000);
});

describe("settings files across models (F18-M-A)", () => {
  it("plan each model's own file for that model", () => {
    for (const model of ["URX22", "URX44", "URX44V"] as const) {
      const plan = planCurrent(parseUrxf(settingsFile(model)), model);
      expect(plan.steps.length, model).toBeGreaterThan(0);
    }
  });
});

describe("an application at a Ctrl+C or a write left unanswered (I3, K34, E1)", () => {
  const params = currentOf("URX44");
  const bytes = fileBytes(chunkBytes("CURRENT", params));

  /** The parameter path the application's first write goes to, from a run that accepts every write. */
  async function firstWrite(): Promise<string> {
    const probe = await unit("URX44", deviceValuesOf(params));
    await urx(["settings", "apply", file(bytes), "--json"], probe.listPort);
    const [first] = writesOf(probe.requests);
    await probe.close();
    peer = undefined;
    return (first as string).slice("<id-a> post ".length).split("?")[0] as string;
  }

  it("end at a second Ctrl+C while the guard registers, or the first write awaits its answer, writing no result", async () => {
    const path = await firstWrite();
    for (const held of [{ holdRegistrations: true }, { holdWrites: [path] }]) {
      const at = await unit("URX44", deviceValuesOf(params), held);
      const signals = interrupts();
      const running = urx(["settings", "apply", file(bytes), "--json"], at.listPort, { interrupts: signals });
      const awaited = "holdWrites" in held ? `<id-a> post ${path}?operation=value` : `<id-a> post ${LOCK}?operation=regist`;
      await vi.waitFor(() => expect(at.requests).toContain(awaited));
      signals.send();
      signals.send();
      const run = await running;
      expect(run.exit, awaited).toBe(130);
      expect(run.stdout, awaited).toBe("");
      // No write after the one awaited.
      expect(writesOf(at.requests), awaited).toEqual("holdWrites" in held ? [awaited] : []);
      await at.close();
      peer = undefined;
    }
  }, 60_000);

  it("report a first write left unanswered as uncertain with exit 5, and tell a person its acceptance is unknown", async () => {
    const path = await firstWrite();
    // The write is sent and its answer never comes.
    const at = await unit("URX44", deviceValuesOf(params), { holdWrites: [path] });
    const run = await urx(["settings", "apply", file(bytes), "--json"], at.listPort);
    expect(run.exit).toBe(5);
    const [result] = records(run.stdout);
    expect(result?.error?.code).toBe("response_timeout");
    const outcomes = (result?.data.steps as { outcome: string }[]).map((step) => step.outcome);
    expect(outcomes[0]).toBe("uncertain");
    expect(outcomes.slice(1).every((outcome) => outcome === "not_sent")).toBe(true);
    const human = await urx(["settings", "apply", file(bytes)], at.listPort);
    expect(human.exit).toBe(5);
    const lines = human.stdout.split("\n");
    expect(lines[1]).toMatch(/^.+: whether the device received and accepted .+ is unknown$/);
    expect(lines.slice(2, outcomes.length + 1).every((line) => line.endsWith(" not sent"))).toBe(true);
    expect(lines.at(-2)).toMatch(new RegExp(`^settings apply: 0 accepted, 0 rejected, 1 uncertain, ${outcomes.length - 1} not sent, \\d+ not applied$`));
    expect(writesOf(at.requests)).toEqual([`<id-a> post ${path}?operation=value`, `<id-a> post ${path}?operation=value`]);
  }, 60_000);

  it("keep a Ctrl+C's exit 130 when the write it came during is left unanswered (E1)", async () => {
    const path = await firstWrite();
    const at = await unit("URX44", deviceValuesOf(params), { holdWrites: [path] });
    const signals = interrupts();
    const running = urx(["settings", "apply", file(bytes), "--json"], at.listPort, { interrupts: signals });
    await vi.waitFor(() => expect(writesOf(at.requests)).toHaveLength(1));
    signals.send();
    // The held write is never answered.
    const run = await running;
    expect(run.exit).toBe(130);
    const [result] = records(run.stdout);
    expect(result?.error?.code).toBe("interrupted");
    expect((result?.data.steps as { outcome: string }[])[0]?.outcome).toBe("uncertain");
  }, 60_000);

  it("end at a second Ctrl+C while a command file's guard registers for its apply line, writing nothing", async () => {
    const at = await unit("URX44", deviceValuesOf(params), { holdRegistrations: true });
    file(bytes, "setup.urxf");
    const signals = interrupts();
    const running = urx(["run", file("settings apply setup.urxf\nchannel fader get --channel 1\n", "commands.urx"), "--json"], at.listPort, { interrupts: signals });
    await vi.waitFor(() => expect(at.requests).toContain(`<id-a> post ${LOCK}?operation=regist`));
    signals.send();
    signals.send();
    const run = await running;
    expect(run.exit).toBe(130);
    expect(run.stdout).toBe("");
    expect(writesOf(at.requests)).toEqual([]);
    expect(at.requests).not.toContain("<id-a> get /vd/parameters/139:0:0");
  }, 30_000);
});
