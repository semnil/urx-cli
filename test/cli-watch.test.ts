// One-shot setting watches through the built CLI, the addon and the
// production Rust transport, against a controlled local peer (K30): the
// initial read and the changed values after it (M1, M4), the latest value
// kept and the omissions counted while output is slow (M3, O7, O15), and the
// ends of a watch: Ctrl+C, a failed read and a failed output. Needs
// `pnpm build` and `pnpm build:native`.

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPeer, type Peer, type PeerUnit } from "./device-center-peer.js";

const dist = new URL("../dist/", import.meta.url);

let peer: Peer | undefined;
afterEach(async () => {
  await peer?.close();
  peer = undefined;
});

/** Ctrl+C a test sends itself, counted like SIGINT. */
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

/** Standard output whose writes a test holds or fails by their index, from 0. */
function output() {
  const chunks: string[] = [];
  const held = new Map<number, () => void>();
  let writes = 0;
  const control = {
    chunks,
    hold: new Set<number>(),
    fail: new Set<number>(),
    /** The writes started so far. */
    writes: () => writes,
    release(index: number) {
      held.get(index)?.();
      held.delete(index);
    },
    stream: {
      write: (chunk: string, done: (error?: Error | null) => void) => {
        const index = writes;
        writes += 1;
        const finish = () => {
          if (control.fail.has(index)) {
            done(new Error("the reader went away"));
            return;
          }
          chunks.push(chunk);
          done(null);
        };
        if (control.hold.has(index)) held.set(index, finish);
        else finish();
        return true;
      },
    },
  };
  return control;
}

interface Options {
  readonly interrupts?: ReturnType<typeof interrupts>;
  readonly stdout?: ReturnType<typeof output>;
  /** The wait between reads; 5 ms unless a test measures the real one. */
  readonly intervalMs?: number | null;
}

/** Runs the built `main` with `args` against Device Center at `listPort`. */
async function urx(args: string[], listPort: number, options: Options = {}) {
  const { main } = (await import(new URL("main.js", dist).href)) as typeof import("../src/main.js");
  const { BUILD_INFO } = (await import(new URL("build-info.js", dist).href)) as typeof import("../src/build-info.js");
  const stdout = options.stdout ?? output();
  const stderr: string[] = [];
  const exit = await main(args, {
    stdout: stdout.stream,
    stderr: { write: (chunk: string, done: (error?: Error | null) => void) => (stderr.push(chunk), done(null), true) },
    build: BUILD_INFO,
    runtime: { version: process.versions.node, platform: process.platform, arch: process.arch },
    device: {
      interrupts: options.interrupts?.value ?? { subscribe: () => () => {} },
      now: () => performance.now(),
      listPort,
      ...(options.intervalMs === null ? {} : { watchIntervalMs: options.intervalMs ?? 5 }),
    },
  });
  return { exit, stdout: stdout.chunks.join(""), stderr: stderr.join("") };
}

const UNIT = { id: "<id-a>", model: "URX44", firmware: "1.5.0.1" };
const FADER = "/vd/parameters/139:0:0";
const records = (text: string) => text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, any>);

async function unit(settings: Partial<PeerUnit> = {}) {
  peer = await startPeer([{ ...UNIT, ...settings }]);
  return peer;
}

/** Waits for `check`, long enough for the first command of a run to load the CLI and the addon. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000 });

/**
 * Holds each connection's end notice back by `ms`, as the addon may hand it to JavaScript after a request the end
 * refused. The spy is removed by `restore`.
 */
function lateEndNotices(ms: number) {
  const addon = createRequire(import.meta.url)(fileURLToPath(new URL("native/urx-native.node", dist))) as {
    openConnection: (id: string, control: unknown, handlers: { readonly ended: (cause: unknown) => void }) => Promise<unknown>;
  };
  const { openConnection } = addon;
  const spy = vi.spyOn(addon, "openConnection").mockImplementation((id, control, handlers) =>
    openConnection.call(addon, id, control, { ...handlers, ended: (cause: unknown) => void setTimeout(() => handlers.ended(cause), ms) }),
  );
  return { restore: () => spy.mockRestore() };
}

/** The GETs of `path` the unit has received. */
const reads = (at: Peer, path: string) => at.requests.filter((line) => line === `<id-a> get ${path}`).length;

describe("a setting watch (M1, M3, M4, O15)", () => {
  it("show the first read, then only the reads whose value changed, and end on Ctrl+C with the counts", async () => {
    const at = await unit({ readSequences: { [FADER]: [-600, -600, -1000, -1000, -1200] } });
    const interrupt = interrupts();
    const pending = urx(["channel", "fader", "watch", "--channel", "1", "--json"], at.listPort, { interrupts: interrupt });
    // Two reads past the last change: the repeated value is no observation.
    await until(() => expect(reads(at, FADER)).toBeGreaterThanOrEqual(7));
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    const lines = records(result.stdout);
    expect(lines.map((line) => line.type)).toEqual(["observation", "observation", "observation", "result"]);
    expect(lines.slice(0, 3).map((line) => line.data.reading.value)).toEqual([-6, -10, -12]);
    expect(lines[0]).toEqual({
      type: "observation",
      command: "channel fader watch",
      data: {
        mode: "execute",
        device: { id: "<id-a>", model: "URX44" },
        target: { channel: 1 },
        reading: { value: -6, state: "finite", unit: "dB", observed_at: expect.any(String) },
        omitted_total: { value: 0 },
      },
      error: null,
    });
    expect(lines[3]).toEqual({
      type: "result",
      command: "channel fader watch",
      data: { mode: "execute", device: { id: "<id-a>", model: "URX44" }, target: { channel: 1 }, reading: null, omitted_total: { value: 0 } },
      error: { code: "interrupted", message: expect.any(String) },
    });
    // Reads only: no registration, lock read or write.
    expect(at.requests.filter((line) => line.includes("/vd/parameters/") && line !== `<id-a> get ${FADER}`)).toEqual([]);
  });

  it("watch the panel's selection from a channel to unmapped and to a bus, an unmapped value as one (F13-L-A, F13-L-B)", async () => {
    const PANEL = "/vd/parameters/762:0:0";
    // URX44: 258 is CH 7/8 left; 512 and 769 are both unmapped, one value to a watch; 1024 is STEREO.
    const at = await unit({ readSequences: { [PANEL]: [258, 512, 769, 1024] } });
    const interrupt = interrupts();
    const pending = urx(["panel", "stereo-selection", "watch", "--json"], at.listPort, { interrupts: interrupt });
    await until(() => expect(reads(at, PANEL)).toBeGreaterThanOrEqual(5));
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    const lines = records(result.stdout);
    expect(lines.map((line) => line.type)).toEqual(["observation", "observation", "observation", "result"]);
    expect(lines.slice(0, 3).map((line) => [line.data.target, line.data.reading.value])).toEqual([
      [{}, "channel-7-left"],
      [{}, "unmapped"],
      [{}, "stereo"],
    ]);
    expect(at.requests.filter((line) => line.includes("/vd/parameters/") && line !== `<id-a> get ${PANEL}`)).toEqual([]);
  });

  it("watch an Insert-FX parameter with the selector checks on every pass, and end when the channel's type changes (F06-P-A)", async () => {
    const SELECTOR = "/vd/parameters/135:0:0";
    const BASS = "/vd/parameters/697:0:9";
    // CH 1 selects Clean twice, then none; the other inputs select none.
    const none = { "135:0:1": 4294967295, "135:0:2": 4294967295, "135:0:3": 4294967295 };
    const at = await unit({ parameters: none, readSequences: { [SELECTOR]: [256, 256, 4294967295], [BASS]: [50, 60] } });
    const interrupt = interrupts();
    const result = await urx(["channel", "insert-fx", "parameter", "watch", "--channel", "1", "--effect", "clean", "--parameter", "bass", "--json"], at.listPort, { interrupts: interrupt });
    expect(result.exit).toBe(1);
    const lines = records(result.stdout);
    expect(lines.map((line) => line.type)).toEqual(["observation", "observation", "result"]);
    expect(lines.slice(0, 2).map((line) => [line.data.target, line.data.reading.value])).toEqual([
      [{ channel: 1, effect: "clean", parameter: "bass" }, 5],
      [{ channel: 1, effect: "clean", parameter: "bass" }, 6],
    ]);
    expect(lines[2]?.error?.code).toBe("precondition_failed");
    // Each pass reads the selectors again, and the last one stops at CH 1's.
    expect(reads(at, SELECTOR)).toBe(3);
    expect(reads(at, BASS)).toBe(2);
  });

  it("keep only the latest value while a row is being written, counting each one replaced, and freeze a row's count when its output starts", async () => {
    const at = await unit({ readSequences: { [FADER]: [-100, -200, -200, -300, -400, -500, -600, -700] }, holdReads: [FADER] });
    const interrupt = interrupts();
    const stdout = output();
    stdout.hold.add(0);
    stdout.hold.add(1);
    const pending = urx(["channel", "fader", "watch", "--channel", "1", "--json"], at.listPort, { interrupts: interrupt, stdout });
    // One read answered at a time: the next GET arrives only once the CLI has taken the previous reply.
    const answer = async (count: number) => {
      await until(() => expect(reads(at, FADER)).toBe(count));
      at.answerHeld();
    };
    await answer(1); // -100: the initial row, held in output
    await until(() => expect(stdout.writes()).toBe(1));
    await answer(2); // -200: held for output
    await answer(3); // -200 again: unchanged, no observation
    await answer(4); // -300 replaces -200: 1 omitted
    await answer(5); // -400 replaces -300: 2 omitted
    await until(() => expect(reads(at, FADER)).toBe(6));
    stdout.release(0); // -400's row starts, with 2
    await until(() => expect(stdout.writes()).toBe(2));
    at.answerHeld(); // -500: held for output
    await answer(7); // -600 replaces -500: 3 omitted
    await until(() => expect(reads(at, FADER)).toBe(8));
    interrupt.send();
    at.answerHeld(); // -700 arrives after the stop, and is not adopted
    // The terminal result waits for the row being written and the one held: nothing else is written,
    // and the connection stays open, meanwhile.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(stdout.writes()).toBe(2);
    expect(at.openSockets()).toBe(1);
    stdout.release(1);
    const result = await pending;
    expect(result.exit).toBe(130);
    const lines = records(result.stdout);
    expect(lines.map((line) => [line.type, line.data.reading?.value ?? null, line.data.omitted_total.value])).toEqual([
      ["observation", -1, 0],
      ["observation", -4, 2],
      ["observation", -6, 3],
      ["result", null, 3],
    ]);
  });

  it("end on a failed read with that error and no value, after the rows already out", async () => {
    const at = await unit({ readSequences: { [FADER]: [-600, { code: 404 }] } });
    const result = await urx(["channel", "fader", "watch", "--channel", "1", "--json"], at.listPort);
    const lines = records(result.stdout);
    expect(lines.map((line) => line.type)).toEqual(["observation", "result"]);
    expect(lines[1]).toMatchObject({ data: { reading: null, omitted_total: { value: 0 } }, error: { code: "device_rejected" } });
    expect(result.exit).toBe(4);
    // No retry: the watch ends at the failed read.
    expect(reads(at, FADER)).toBe(2);
  });

  it.each(["between reads", "while a read is unanswered"] as const)("end with the connection's loss as its cause when the connection is lost %s (E2, K37)", async (when) => {
    const at = await unit(when === "between reads" ? { parameters: { "139:0:0": -600 } } : { holdReads: [FADER] });
    const stdout = output();
    // Between reads the watch waits a minute for its next read: the loss ends that wait.
    const pending = urx(["channel", "fader", "watch", "--channel", "1", "--json"], at.listPort, { stdout, ...(when === "between reads" ? { intervalMs: 60_000 } : {}) });
    if (when === "between reads") await until(() => expect(stdout.chunks).toHaveLength(1));
    else await until(() => expect(reads(at, FADER)).toBe(1));
    await at.close();
    peer = undefined;
    const result = await pending;
    expect(result.exit).toBe(3);
    const lines = records(result.stdout);
    expect(lines.map((line) => line.type)).toEqual(when === "between reads" ? ["observation", "result"] : ["result"]);
    expect(lines.at(-1)?.error.code).toBe("connection_lost");
    expect(result.stderr).not.toContain("urx: also:");
  });

  it("end with the connection's loss as its cause when a read is refused for want of the connection before the loss's notice comes (E2, K37)", async () => {
    const at = await unit({ parameters: { "139:0:0": -600 } });
    const late = lateEndNotices(1000);
    const stdout = output();
    try {
      const pending = urx(["channel", "fader", "watch", "--channel", "1", "--json"], at.listPort, { stdout, intervalMs: 200 });
      await until(() => expect(stdout.chunks).toHaveLength(1));
      // The next read goes out within the interval, after the end and before its notice.
      await at.close();
      peer = undefined;
      const result = await pending;
      expect(result.exit).toBe(3);
      expect(records(result.stdout).at(-1)?.error.code).toBe("connection_lost");
      expect(result.stderr).not.toContain("urx: also:");
    } finally {
      late.restore();
    }
  });

  it.each(["before", "after"] as const)("end with the connection's loss as its cause when the connection ends as a read goes out, its notice coming %s the read's refusal (E2, K37)", async (notice) => {
    const at = await unit({ parameters: { "139:0:0": -600 } });
    const late = notice === "after" ? lateEndNotices(1000) : null;
    const { AddonTransport } = (await import(new URL("native/transport.js", dist).href)) as typeof import("../src/native/transport.js");
    const { getNumeric } = AddonTransport.prototype;
    let calls = 0;
    const spy = vi.spyOn(AddonTransport.prototype, "getNumeric").mockImplementation(async function (this: InstanceType<typeof AddonTransport>, ...args) {
      calls += 1;
      // The connection ends after the watch found it open and before its second read is asked for.
      if (calls === 2) {
        await at.close();
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return getNumeric.apply(this, args);
    });
    const stdout = output();
    let result: Awaited<ReturnType<typeof urx>>;
    try {
      result = await urx(["channel", "fader", "watch", "--channel", "1", "--json"], at.listPort, { stdout, intervalMs: 5 });
    } finally {
      spy.mockRestore();
      late?.restore();
      peer = undefined;
    }
    expect(calls).toBe(2);
    expect(result.exit).toBe(3);
    const lines = records(result.stdout);
    expect(lines.map((line) => line.type)).toEqual(["observation", "result"]);
    expect(lines.at(-1)?.error.code).toBe("connection_lost");
    expect(result.stderr).not.toContain("urx: also:");
  });

  it("end when a row cannot be written, cancelling the read in flight and writing nothing more (U5, O7)", async () => {
    const at = await unit({ readSequences: { [FADER]: [-100, -200, -300] }, holdReads: [FADER] });
    const stdout = output();
    stdout.fail.add(1);
    const pending = urx(["channel", "fader", "watch", "--channel", "1", "--json"], at.listPort, { stdout });
    await until(() => expect(reads(at, FADER)).toBe(1));
    at.answerHeld();
    await until(() => expect(reads(at, FADER)).toBe(2));
    stdout.hold.add(2);
    at.answerHeld(); // -200's row fails
    const result = await pending;
    expect(result.exit).toBe(1);
    expect(records(result.stdout).map((line) => line.data.reading.value)).toEqual([-1]);
    // The terminal result is not written to the output that failed; its failure is on standard error.
    expect(stdout.writes()).toBe(2);
    expect(result.stderr).toContain("urx: output_error: ");
    expect(reads(at, FADER)).toBeLessThanOrEqual(3);
  });

  it("show each observation and the end to a person, with the counts so far", async () => {
    const at = await unit({ readSequences: { [FADER]: [-600, -1000] } });
    const interrupt = interrupts();
    const pending = urx(["channel", "fader", "watch", "--channel", "1"], at.listPort, { interrupts: interrupt });
    await until(() => expect(reads(at, FADER)).toBeGreaterThanOrEqual(3));
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    expect(result.stdout).toMatch(
      /^channel 1: -6 dB \(observed [^;]+; omitted so far: 0\)\nchannel 1: -10 dB \(observed [^;]+; omitted so far: 0\)\nchannel 1: watch ended; omitted in total: 0\n$/,
    );
    expect(result.stderr).toContain("urx: interrupted: ");
  });

  it("watch a knob assignment as one pass of its three components, and end at the component a read failed at (O12)", async () => {
    const at = await unit({
      parameters: { "770:0:6": "Phones", "772:0:6": "Level" },
      readSequences: { "/vd/parameters/771:0:6": ["Phones 1", "Phones 1", "Phones 2", { code: 404 }] },
    });
    const result = await urx(["knob", "assignment", "watch", "--bank", "2", "--knob", "c", "--json"], at.listPort);
    const lines = records(result.stdout);
    expect(lines.map((line) => line.type)).toEqual(["observation", "observation", "result"]);
    expect(lines.slice(0, 2).map((line) => line.data.reading.components.parameter1.value)).toEqual(["Phones 1", "Phones 2"]);
    expect(Object.keys(lines[0]?.data.reading.components)).toEqual(["function", "parameter1", "parameter2"]);
    expect(lines[2]).toMatchObject({ data: { reading: null, failed_component: "parameter1", omitted_total: { value: 0 } }, error: { code: "device_rejected" } });
    // The failed pass reads no later component.
    expect(at.requests.filter((line) => line.includes("772:0:6"))).toHaveLength(3);
  });

  it("wait 1 second after each read completes before the next starts", async () => {
    const at = await unit({ readSequences: { [FADER]: [-600] } });
    const interrupt = interrupts();
    const pending = urx(["channel", "fader", "watch", "--channel", "1", "--json"], at.listPort, { interrupts: interrupt, intervalMs: null });
    await until(() => expect(reads(at, FADER)).toBe(1));
    const first = performance.now();
    await until(() => expect(reads(at, FADER)).toBe(2));
    // waitFor polls every 50 ms, so the first GET may have arrived up to that much earlier.
    expect(performance.now() - first).toBeGreaterThanOrEqual(950);
    interrupt.send();
    expect((await pending).exit).toBe(130);
  });

  it("stop at a second Ctrl+C while a row waits for output, writing nothing more (I3)", async () => {
    const at = await unit({ readSequences: { [FADER]: [-600] } });
    const interrupt = interrupts();
    const stdout = output();
    stdout.hold.add(0);
    const pending = urx(["channel", "fader", "watch", "--channel", "1", "--json"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(stdout.writes()).toBe(1));
    interrupt.send();
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    expect(stdout.writes()).toBe(1);
  });

  it("refuse a target before looking for a device, with the counts at zero", async () => {
    const at = await unit();
    const result = await urx(["channel", "fader", "watch", "--channel", "x", "--json"], at.listPort);
    expect(result.exit).toBe(2);
    expect(records(result.stdout)).toEqual([
      {
        type: "result",
        command: "channel fader watch",
        data: { mode: "execute", device: null, target: null, reading: null, omitted_total: { value: 0 } },
        error: { code: "invalid_input", message: expect.any(String) },
      },
    ]);
    expect(at.requests).toEqual([]);
  });
});
