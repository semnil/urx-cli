// Meter watches through the built CLI, the addon and the production Rust
// transport, against a controlled local peer (K30) that pushes meter readings:
// the selection checked before discovery, the point from urx-device's catalog,
// rows once every side has a new reading and no faster than the interval (M7),
// omissions per side (O15), the reception deadlines (M8) and the release of
// the subscription. Needs `pnpm build` and `pnpm build:native`.

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MeterClock } from "../src/meter.js";
import { startPeer, type Peer, type PeerUnit } from "./device-center-peer.js";

const dist = new URL("../dist/", import.meta.url);

let peer: Peer | undefined;
afterEach(async () => {
  await peer?.close();
  peer = undefined;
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

/** Standard output whose writes a test can hold by index, each with the time it started. */
function output() {
  const chunks: string[] = [];
  const started: number[] = [];
  const held = new Map<number, () => void>();
  const control = {
    chunks,
    started,
    hold: new Set<number>(),
    /** Writes, by index, that fail as a closed pipe's does. */
    fail: new Set<number>(),
    release(index: number) {
      held.get(index)?.();
      held.delete(index);
    },
    stream: {
      write: (chunk: string, done: (error?: Error | null) => void) => {
        const index = started.length;
        started.push(performance.now());
        if (control.fail.has(index)) {
          done(new Error("EPIPE"));
          return false;
        }
        const finish = () => {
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
  /** Called with each standard-error line before it is written; an error fails that write. */
  readonly stderr?: (chunk: string) => Error | null;
  /** The row interval and reception deadline; 5 ms and 300 ms unless a test measures the real ones. */
  readonly timing?: { readonly intervalMs: number; readonly deadlineMs: number; readonly clock?: MeterClock } | null;
  /** Run as the process runs it, with no device io: its own Ctrl+C, the addon beside the module and Device Center's own list port. */
  readonly processIo?: boolean;
}

/**
 * A clock for the reception deadlines whose time the test sets, which gives every receipt the time it is set to when
 * the reading is handled, and whose timers run only when the test runs them.
 */
function deadlineClock(start: number) {
  let time = start;
  let reads = 0;
  let next = 0;
  const timers = new Map<number, { readonly at: number; readonly run: () => void }>();
  return {
    set: (ms: number) => void (time = ms),
    /** How many times the watch has read the time. */
    reads: () => reads,
    /** Runs every timer due by the time set. */
    runDue: () => {
      for (const [id, timer] of [...timers]) {
        if (timer.at > time) continue;
        timers.delete(id);
        timer.run();
      }
    },
    /** Runs every timer whatever the time, as a system timer that runs before the deadline on the connection's clock. */
    runAll: () => {
      for (const [id, timer] of [...timers]) {
        timers.delete(id);
        timer.run();
      }
    },
    /** How many timers are waiting. */
    waiting: () => timers.size,
    clock: {
      now: () => ((reads += 1), time),
      receipt: () => time,
      setTimeout: (run: () => void, ms: number) => {
        next += 1;
        timers.set(next, { at: time + ms, run });
        return next;
      },
      clearTimeout: (handle: unknown) => void timers.delete(handle as number),
    } satisfies MeterClock,
  };
}

async function urx(args: string[], listPort: number, options: Options = {}) {
  const { main } = (await import(new URL("main.js", dist).href)) as typeof import("../src/main.js");
  const { BUILD_INFO } = (await import(new URL("build-info.js", dist).href)) as typeof import("../src/build-info.js");
  const stdout = options.stdout ?? output();
  const stderr: string[] = [];
  const exit = await main(args, {
    stdout: stdout.stream,
    stderr: {
      write: (chunk: string, done: (error?: Error | null) => void) => {
        const error = options.stderr?.(chunk) ?? null;
        if (error === null) stderr.push(chunk);
        done(error);
        return error === null;
      },
    },
    build: BUILD_INFO,
    runtime: { version: process.versions.node, platform: process.platform, arch: process.arch },
    ...(options.processIo === true
      ? {}
      : {
          device: {
            interrupts: options.interrupts?.value ?? { subscribe: () => () => {} },
            now: () => performance.now(),
            listPort,
            ...(options.timing === null ? {} : { meterTiming: options.timing ?? { intervalMs: 5, deadlineMs: 300 } }),
          },
        }),
  });
  return { exit, stdout: stdout.chunks.join(""), stderr: stderr.join("") };
}

const UNIT = { id: "<id-a>", model: "URX44", firmware: "1.5.0.1" };
const records = (text: string) => text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, any>);
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000 });
// waitFor advances fake timers by its interval. Let the peer and addon run without moving the row clock.
const waitForIo = (check: () => void) => vi.waitFor(check, { interval: 0, timeout: 5000 });

async function unit(settings: Partial<PeerUnit> = {}) {
  peer = await startPeer([{ ...UNIT, ...settings }]);
  return peer;
}

/** The registration requests of meter `uri`. */
const registered = (at: Peer, uri: string) => at.requests.filter((line) => line.startsWith(`<id-a> post ${uri}?operation=`)).map((line) => line.slice(line.indexOf("=") + 1));
const rows = (stdout: ReturnType<typeof output>) => stdout.chunks.length;

describe("a meter watch (F10-M-A, M6–M8, O15)", () => {
  it("show each new reading of a mono point, over included, and end on Ctrl+C, releasing the subscription", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/115:0", -125);
    await until(() => expect(rows(stdout)).toBe(1));
    at.notify("<id-a>", "/vd/meters/115:0", 32767);
    await until(() => expect(rows(stdout)).toBe(2));
    // An unchanged reading, newly received, is a row too.
    at.notify("<id-a>", "/vd/meters/115:0", 32767);
    await until(() => expect(rows(stdout)).toBe(3));
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    const lines = records(result.stdout);
    expect(lines.map((line) => line.type)).toEqual(["observation", "observation", "observation", "result"]);
    expect(lines[0]).toEqual({
      type: "observation",
      command: "meter level watch",
      data: {
        mode: "execute",
        device: { id: "<id-a>", model: "URX44" },
        target: { channel: 1, tap: "post" },
        reading: { value: -12.5, state: "finite", unit: "dBFS", observed_at: expect.any(String) },
        omitted_total: { value: 0 },
      },
      error: null,
    });
    expect(lines[1]?.data.reading).toMatchObject({ value: null, state: "over", unit: "dBFS" });
    expect(lines[3]).toMatchObject({ type: "result", data: { reading: null, omitted_total: { value: 0 } }, error: { code: "interrupted" } });
    expect(registered(at, "/vd/meters/115:0")).toEqual(["regist", "unregist"]);
    // No setting is read or written.
    expect(at.requests.filter((line) => line.includes("/vd/parameters/"))).toEqual([]);
  });

  // The connection's own clock starts at 0 when it is set up, so a reading can be received at 0 ms on it.
  it.each([1_000_000, 0])("take a reading that arrives before the registration is answered, and time that side from that reading, not from the registration, on a clock at %i ms (M8)", async (start) => {
    // Only the registration's reply is held, while the first reading arrives; the release is answered as usual. The
    // deadlines run on a clock the test sets, so how long each step takes on the machine does not matter.
    const at = await unit({ holdIf: (operation) => operation === "regist" });
    const stdout = output();
    const time = deadlineClock(start);
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { stdout, timing: { intervalMs: 5, deadlineMs: 1000, clock: time.clock } });
    let settled = false;
    void pending.then(() => (settled = true));
    await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
    // The first reading, received at 0 ms, is handled (its row is written) before the registration is answered.
    at.notify("<id-a>", "/vd/meters/115:0", -125);
    await until(() => expect(rows(stdout)).toBe(1));
    // The registration is answered at 600 ms; the watch reads the time once for it.
    time.set(start + 600);
    const reads = time.reads();
    at.answerHeld();
    await until(() => expect(time.reads()).toBeGreaterThan(reads));
    // The next reading, received at 1300 ms: within the deadline counted from the registration, past the one counted
    // from the first reading, which ends the watch without taking it.
    time.set(start + 1300);
    at.notify("<id-a>", "/vd/meters/115:0", -100);
    await until(() => expect(settled || rows(stdout) === 2).toBe(true));
    // A watch that took it ends at the deadlines' timers, so the run ends either way.
    time.set(start + 10_000);
    time.runDue();
    const result = await pending;
    expect(result.exit).toBe(1);
    const lines = records(result.stdout);
    expect(lines.map((line) => line.data.reading?.value ?? null)).toEqual([-12.5, null]);
    expect(lines.at(-1)).toMatchObject({ type: "result", error: { code: "meter_timeout" } });
    // The release was answered: nothing is reported beside the timeout.
    expect(registered(at, "/vd/meters/115:0")).toEqual(["regist", "unregist"]);
    expect(result.stderr).not.toContain("also:");
  });

  it("give no deadline to a side that has neither a reading nor the registration's answer when a timer runs before the other side's deadline (M8)", async () => {
    // Only the registration's reply is held. The deadlines run on a clock the test sets, and the left side's timer runs
    // before its deadline on that clock, as a system timer can run before the connection's clock reaches it.
    const at = await unit({ holdIf: (operation) => operation === "regist" });
    const interrupt = interrupts();
    const stdout = output();
    const time = deadlineClock(1_000_000);
    const pending = urx(["meter", "level", "watch", "--bus", "stereo", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout, timing: { intervalMs: 5, deadlineMs: 1000, clock: time.clock } });
    await until(() => expect(registered(at, "/vd/meters/125:0")).toEqual(["regist"]));
    // The left reading, received at the clock's start, starts the left side's deadline.
    at.notify("<id-a>", "/vd/meters/125:0", -100);
    await until(() => expect(time.waiting()).toBe(1));
    // 500 ms later neither side is past a deadline: the left side is timed again and the right side, without a start, not.
    time.set(1_000_500);
    const reads = time.reads();
    time.runAll();
    await until(() => expect(time.reads()).toBeGreaterThanOrEqual(reads + 2));
    expect(time.waiting()).toBe(1);
    // The registration, one reply per side, is answered 600 ms after the start, which starts the right side's deadline.
    time.set(1_000_600);
    at.answerHeld();
    await until(() => expect(registered(at, "/vd/meters/125:1")).toEqual(["regist"]));
    at.answerHeld();
    await until(() => expect(time.waiting()).toBe(2));
    at.notify("<id-a>", "/vd/meters/125:1", -200);
    await until(() => expect(rows(stdout)).toBe(1));
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    expect(records(result.stdout).at(-1)).toMatchObject({ type: "result", error: { code: "interrupted" } });
    expect(result.stderr).not.toContain("meter_timeout");
  });

  it("take a stop that comes while a deadline's timer waits for the readings received before it as the watch's end, not a gap (M8)", async () => {
    // The deadlines run on a clock the test sets: the timer runs past the deadline, and Ctrl+C comes before the readings
    // the connection received by then are handed over, in the same turn.
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    const time = deadlineClock(1_000_000);
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout, timing: { intervalMs: 5, deadlineMs: 1000, clock: time.clock } });
    await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/115:0", -125);
    await until(() => expect(rows(stdout)).toBe(1));
    time.set(1_002_000);
    time.runDue();
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    const lines = records(result.stdout);
    expect(lines.map((line) => line.data.reading?.value ?? null)).toEqual([-12.5, null]);
    expect(lines.at(-1)).toMatchObject({ type: "result", error: { code: "interrupted" } });
    // The gap is not reported beside the stop.
    expect(result.stderr).not.toContain("meter_timeout");
    expect(result.stderr).not.toContain("also:");
    expect(registered(at, "/vd/meters/115:0")).toEqual(["regist", "unregist"]);
  });

  it("start a stereo point once both sides have a reading, then write a row only once both have a new one, a lone new side omitted at the end", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    const pending = urx(["meter", "level", "watch", "--bus", "stereo", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(registered(at, "/vd/meters/125:1")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/125:0", -100);
    at.notify("<id-a>", "/vd/meters/125:0", -110); // replaces the left reading no row showed
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rows(stdout)).toBe(0);
    at.notify("<id-a>", "/vd/meters/125:1", -200);
    await until(() => expect(rows(stdout)).toBe(1));
    at.notify("<id-a>", "/vd/meters/125:1", -210); // the right side alone: no row
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rows(stdout)).toBe(1);
    interrupt.send();
    const result = await pending;
    const lines = records(result.stdout);
    expect(lines[0]?.data.reading.components).toEqual({
      left: { value: -11, state: "finite", unit: "dBFS", observed_at: expect.any(String) },
      right: { value: -20, state: "finite", unit: "dBFS", observed_at: expect.any(String) },
    });
    expect(lines[0]?.data.omitted_total).toEqual({ left: 1, right: 0 });
    expect(lines[1]).toMatchObject({ type: "result", data: { omitted_total: { left: 1, right: 1 } } });
    expect(registered(at, "/vd/meters/125:0")).toEqual(["regist", "unregist"]);
  });

  it("keep only each side's latest reading while a row is being written, counting the ones replaced", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    stdout.hold.add(0);
    const pending = urx(["meter", "reduction", "watch", "--channel", "1", "--processor", "comp", "--json"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(registered(at, "/vd/meters/110:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/110:0", -10);
    await until(() => expect(stdout.started).toHaveLength(1));
    for (const value of [-20, -30, -40]) at.notify("<id-a>", "/vd/meters/110:0", value);
    await new Promise((resolve) => setTimeout(resolve, 50));
    stdout.release(0);
    await until(() => expect(rows(stdout)).toBe(2));
    // No reduction reported (32767) is 0 dB, never over.
    at.notify("<id-a>", "/vd/meters/110:0", 32767);
    await until(() => expect(rows(stdout)).toBe(3));
    interrupt.send();
    const lines = records((await pending).stdout);
    expect(lines.map((line) => [line.data.reading?.value ?? null, line.data.omitted_total.value])).toEqual([
      [-1, 0],
      [-4, 2],
      [0, 2],
      [null, 2],
    ]);
    expect(lines[2]?.data.reading).toMatchObject({ state: "finite", unit: "dB" });
  });

  it("end with meter_timeout when the first readings, or any side's next one, do not arrive in time (M8)", async () => {
    const at = await unit();
    const first = await urx(["meter", "level", "watch", "--point", "oscillator", "--json"], at.listPort);
    expect(first.exit).toBe(1);
    expect(records(first.stdout)).toEqual([
      expect.objectContaining({ type: "result", data: expect.objectContaining({ target: { point: "oscillator" }, reading: null, omitted_total: { value: 0 } }), error: expect.objectContaining({ code: "meter_timeout" }) }),
    ]);
    expect(registered(at, "/vd/meters/135:0")).toEqual(["regist", "unregist"]);
    // The right side stops while the left goes on, and another point's readings refresh nothing.
    const stdout = output();
    const pending = urx(["meter", "level", "watch", "--point", "cue", "--json"], at.listPort, { stdout });
    await until(() => expect(registered(at, "/vd/meters/128:1")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/128:0", -300);
    at.notify("<id-a>", "/vd/meters/128:1", -300);
    await until(() => expect(rows(stdout)).toBe(1));
    const timer = setInterval(() => {
      at.notify("<id-a>", "/vd/meters/128:0", -301);
      at.notify("<id-a>", "/vd/meters/135:0", -301);
    }, 50);
    const gap = await pending;
    clearInterval(timer);
    expect(gap.exit).toBe(1);
    expect(records(gap.stdout).at(-1)).toMatchObject({ type: "result", error: { code: "meter_timeout" } });
  });

  it("keep a watch going past the deadline while each side keeps sending (M8)", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const pending = urx(["meter", "level", "watch", "--channel", "3", "--tap", "pre-eq", "--json"], at.listPort, { interrupts: interrupt });
    await until(() => expect(registered(at, "/vd/meters/111:2")).toEqual(["regist"]));
    // Silence at the floor, sent again and again, is reception: 700 ms of it outlasts the 300 ms deadline.
    for (let i = 0; i < 14; i += 1) {
      at.notify("<id-a>", "/vd/meters/111:2", -1280);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    expect(records(result.stdout)[0]?.data.reading).toMatchObject({ value: -128, state: "finite" });
  });

  it("end with invalid_response on a reading outside the meter's codes", async () => {
    const at = await unit();
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "input", "--json"], at.listPort);
    await until(() => expect(registered(at, "/vd/meters/100:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/100:0", 5);
    const result = await pending;
    expect(result.exit).toBe(1);
    expect(records(result.stdout)).toEqual([expect.objectContaining({ type: "result", error: expect.objectContaining({ code: "invalid_response" }) })]);
    expect(registered(at, "/vd/meters/100:0")).toEqual(["regist", "unregist"]);
  });

  it("write rows no faster than every 100 ms, with only new readings (M7)", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    const handed = await deliveries();
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      const pending = urx(["meter", "level", "watch", "--channel", "2", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout, timing: null });
      await waitForIo(() => expect(registered(at, "/vd/meters/115:1")).toEqual(["regist"]));
      // At 100 and 200 ms the row timer runs before the reading at that same instant.
      for (let i = 0; i < 30; i += 1) {
        if (i > 0) await vi.advanceTimersByTimeAsync(10);
        at.notify("<id-a>", "/vd/meters/115:1", -100 - i);
        await waitForIo(() => expect(handed.count()).toBe(i + 1));
      }
      await vi.advanceTimersByTimeAsync(9);
      expect(stdout.started).toEqual([0, 100, 200]);
      await vi.advanceTimersByTimeAsync(1);
      expect(stdout.started).toEqual([0, 100, 200, 300]);
      // No new reading in the next interval, so there is no fifth row.
      await vi.advanceTimersByTimeAsync(100);
      interrupt.send();
      const result = await pending;
      expect(result.exit).toBe(130);
      expect(records(result.stdout).map((line) => [line.type, line.data.reading?.value ?? null, line.data.omitted_total.value])).toEqual([
        ["observation", -10, 0],
        ["observation", -10.9, 8],
        ["observation", -11.9, 17],
        ["observation", -12.9, 26],
        ["result", null, 26],
      ]);
    } finally {
      vi.useRealTimers();
      handed.restore();
    }
  });

  it("show the readings to a person, a stereo point's sides each with its time", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    const pending = urx(["meter", "level", "watch", "--channel", "5", "--tap", "post"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(registered(at, "/vd/meters/120:1")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/120:0", -60);
    at.notify("<id-a>", "/vd/meters/120:1", 32767);
    await until(() => expect(rows(stdout)).toBe(1));
    interrupt.send();
    const result = await pending;
    expect(result.stdout).toMatch(/^channel 5 post: left -6 dBFS \(observed [^)]+\), right over \(observed [^)]+\); omitted so far: left 0, right 0\nchannel 5 post: watch ended; omitted in total: left 0, right 0\n$/);
  });

  it("refuse a selection before looking for a device, and a point the model lacks before registering", async () => {
    const at = await unit();
    for (const args of [
      ["meter", "level", "watch"],
      ["meter", "level", "watch", "--channel", "1", "--bus", "stereo", "--tap", "post"],
      ["meter", "level", "watch", "--channel", "1"],
      ["meter", "level", "watch", "--point", "cue", "--tap", "post"],
      ["meter", "level", "watch", "--channel", "1", "--tap", "after"],
      ["meter", "level", "watch", "--bus", "line", "--tap", "post"],
      ["meter", "level", "watch", "--point", "phones"],
      ["meter", "level", "watch", "--channel", "x", "--tap", "post"],
      ["meter", "reduction", "watch", "--channel", "1"],
      ["meter", "reduction", "watch", "--channel", "1", "--processor", "gate", "--band", "1"],
      ["meter", "reduction", "watch", "--engine", "output-insert"],
      ["meter", "reduction", "watch", "--engine", "input-insert", "--band", "1"],
      ["meter", "reduction", "watch", "--engine", "output-insert", "--band", "4"],
      ["meter", "reduction", "watch", "--engine", "output-insert", "--band", "1", "--processor", "comp"],
    ]) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(result.exit, args.join(" ")).toBe(2);
      expect(records(result.stdout), args.join(" ")).toEqual([expect.objectContaining({ data: expect.objectContaining({ device: null, reading: null }), error: expect.objectContaining({ code: "invalid_input" }) })]);
    }
    expect(at.requests).toEqual([]);
    for (const args of [
      ["meter", "level", "watch", "--channel", "5", "--tap", "pre-gate"],
      ["meter", "level", "watch", "--bus", "stream", "--tap", "pre-eq"],
      ["meter", "reduction", "watch", "--channel", "5", "--processor", "comp"],
      ["meter", "reduction", "watch", "--channel", "1", "--processor", "ducker"],
    ]) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(records(result.stdout)[0]?.error.code, args.join(" ")).toBe("unsupported_operation");
    }
    expect(at.requests.filter((line) => line.includes("/vd/meters/"))).toEqual([]);
  });

  it("report a refused release of the subscription beside the watch's own end", async () => {
    const at = await unit({ registrationResponses: { "/vd/meters/115:0?operation=unregist": 404 } });
    const interrupt = interrupts();
    const stdout = output();
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/115:0", -125);
    await until(() => expect(rows(stdout)).toBe(1));
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    expect(records(result.stdout).at(-1)).toMatchObject({ type: "result", error: { code: "interrupted" } });
    // The watch releases its own subscription before the connection closes, and reports that release's refusal.
    expect(result.stderr).toContain("urx: also: device_rejected: The device rejected the request while its response was awaited.\n");
    // One failed release is reported once.
    expect(result.stderr.split("\n").filter((line) => line.startsWith("urx: also: "))).toHaveLength(1);
  });

  it("start no subscription once a Ctrl+C or a failed standard error stopped the watch while its start was noted (U5)", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const noted = (chunk: string) => chunk.includes("execution") && chunk.includes("started");
    const stopped = await urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--verbose", "--json"], at.listPort, {
      interrupts: interrupt,
      stderr: (chunk) => (noted(chunk) && interrupt.send(), null),
    });
    expect(stopped.exit).toBe(130);
    expect(records(stopped.stdout)).toEqual([expect.objectContaining({ type: "result", error: expect.objectContaining({ code: "interrupted" }) })]);
    const failing = await urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--verbose", "--json"], at.listPort, {
      stderr: (chunk) => (noted(chunk) ? new Error("the reader went away") : null),
    });
    expect(failing.exit).toBe(1);
    expect(at.requests.filter((line) => line.includes("/vd/meters/"))).toEqual([]);
    // Each connection was closed.
    await until(() => expect(at.openSockets()).toBe(0));
  });

  it("end at a reading that arrives after its side's deadline, even before the deadline's timer runs (M8)", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    // The CLI's timers wait for the test; the readings' receipt times are the addon's, in real time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const poll = async (check: () => void) => {
        const end = Date.now() + 5000;
        for (;;) {
          try {
            check();
            return;
          } catch (error) {
            if (Date.now() > end) throw error;
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
      };
      const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout });
      await poll(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
      at.notify("<id-a>", "/vd/meters/115:0", -100);
      await poll(() => expect(rows(stdout)).toBe(1));
      // 400 ms with nothing received, past the 300 ms deadline, then a reading.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      at.notify("<id-a>", "/vd/meters/115:0", -200);
      // The watch ends of its own, releasing its subscription; were the reading adopted, a second row would come
      // instead, and only a Ctrl+C would end the watch, whose timers do not run here.
      await poll(() => expect(at.requests.some((line) => line.includes("operation=unregist")) || rows(stdout) > 1).toBe(true));
      if (rows(stdout) > 1) interrupt.send();
      const result = await pending;
      const lines = records(result.stdout);
      expect(lines.map((line) => line.type)).toEqual(["observation", "result"]);
      expect(lines[1]?.error.code).toBe("meter_timeout");
      expect(result.exit).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["forward", 60_000],
    ["back", -60_000],
  ] as const)("judge the deadlines on the connection's monotonic clock, whatever the system time does when it is set %s a minute (M8)", async (direction, shift) => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/115:0", -100);
    await until(() => expect(rows(stdout)).toBe(1));
    // The system time is set a minute away; the test waits on its own timers, which the change does not move.
    const system = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => system() + shift);
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    try {
      if (direction === "forward") {
        // Readings keep coming well within the 300 ms deadline: the watch goes on until Ctrl+C.
        for (let reading = 0; reading < 8; reading += 1) {
          at.notify("<id-a>", "/vd/meters/115:0", -110 - reading);
          await sleep(60);
        }
        interrupt.send();
      }
      // Set back, nothing more comes: the watch ends 300 ms after the last reading, not a minute later.
      const result = await Promise.race([pending, sleep(5000).then(() => null)]);
      if (result === null) interrupt.send();
      const ended = result ?? (await pending);
      const last = records(ended.stdout).at(-1);
      if (direction === "forward") {
        expect(last?.error.code).toBe("interrupted");
        expect(ended.exit).toBe(130);
      } else {
        expect(last?.error.code).toBe("meter_timeout");
        expect(ended.exit).toBe(1);
      }
    } finally {
      clock.mockRestore();
    }
  });

  it("keep a watch whose reading arrived in time though JavaScript handles it after the deadline's timer (M8)", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout, timing: { intervalMs: 5, deadlineMs: 1000 } });
    await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/115:0", -100);
    await until(() => expect(rows(stdout)).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 500));
    // Sent about 500 ms after the first and received in time, while JavaScript is busy until well past the 1-second
    // deadline. It is sent and JavaScript blocked in one check-phase callback, so the reading cannot reach JavaScript
    // before the block, and the deadline's timer is the first thing the next turn runs, before the reading the addon
    // already holds reaches JavaScript.
    await new Promise<void>((resolve) =>
      setImmediate(() => {
        at.notify("<id-a>", "/vd/meters/115:0", -200);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
        resolve();
      }),
    );
    await until(() => expect(rows(stdout)).toBe(2));
    // Then silence: the next deadline is 1 second from that reading's receipt, not from when JavaScript took it.
    const result = await pending;
    const ended = Date.now();
    const lines = records(result.stdout);
    expect(lines.map((line) => line.data.reading?.value ?? null)).toEqual([-10, -20, null]);
    expect(lines[2]?.error.code).toBe("meter_timeout");
    const received = Date.parse(lines[1]?.data.reading.observed_at as string);
    // The addon and Date.now read the PC clock through different calls, which differ by a millisecond or more on
    // Windows: the second is checked to within 10 ms, which still tells the receipt from when JavaScript took the
    // reading, 700 ms later.
    expect(ended - received).toBeGreaterThanOrEqual(990);
    expect(ended - received).toBeLessThan(1500);
    expect(result.exit).toBe(1);
    void interrupt;
  });

  it("judge a side's deadline only after the readings received before its timer ran are handed over (M8, K12)", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    const { AddonTransport } = (await import(new URL("native/transport.js", dist).href)) as typeof import("../src/native/transport.js");
    type Routed = Parameters<Parameters<InstanceType<typeof AddonTransport>["prepareMeterSubscription"]>[2]>[0];
    const { prepareMeterSubscription, notificationsAdopted } = AddonTransport.prototype;
    // The watch's readings, held back from it while `holding`: received in time, not yet handed to JavaScript.
    const held: (() => void)[] = [];
    let holding = false;
    let waits = 0;
    const subscribe = vi.spyOn(AddonTransport.prototype, "prepareMeterSubscription").mockImplementation(function (this: InstanceType<typeof AddonTransport>, addresses, operation, deliver) {
      return prepareMeterSubscription.call(this, addresses, operation, (routed: Routed) => (holding ? held.push(() => deliver(routed)) : deliver(routed)));
    });
    // A deadline's wait hands over what is held, later, as the addon would, then resolves.
    const wait = vi.spyOn(AddonTransport.prototype, "notificationsAdopted").mockImplementation(function (this: InstanceType<typeof AddonTransport>) {
      waits += 1;
      return new Promise<void>((resolve) =>
        setTimeout(() => {
          holding = false;
          for (const each of held.splice(0)) each();
          resolve(notificationsAdopted.call(this));
        }, 20),
      );
    });
    try {
      const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout });
      await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
      at.notify("<id-a>", "/vd/meters/115:0", -100);
      await until(() => expect(rows(stdout)).toBe(1));
      // A reading received well within the 300 ms deadline, held until the deadline's timer has run.
      holding = true;
      at.notify("<id-a>", "/vd/meters/115:0", -200);
      await until(() => expect(held).toHaveLength(1));
      // It keeps the watch; then silence, and the next deadline, with nothing held, ends it.
      const result = await pending;
      const lines = records(result.stdout);
      expect(lines.map((line) => line.data.reading?.value ?? null)).toEqual([-10, -20, null]);
      expect(lines[2]?.error.code).toBe("meter_timeout");
      expect(waits).toBeGreaterThanOrEqual(2);
      expect(result.exit).toBe(1);
    } finally {
      subscribe.mockRestore();
      wait.mockRestore();
    }
    void interrupt;
  });

  it("report what a refused registration's own cleanup could not undo, once, beside the refusal (K10, E3)", async () => {
    const at = await unit({ registrationResponses: { "/vd/meters/125:1?operation=regist": 404, "/vd/meters/125:0?operation=unregist": 404 } });
    const result = await urx(["meter", "level", "watch", "--bus", "stereo", "--tap", "post", "--json"], at.listPort);
    expect(result.exit).toBe(4);
    expect(records(result.stdout)).toEqual([expect.objectContaining({ type: "result", error: expect.objectContaining({ code: "device_rejected" }) })]);
    const also = result.stderr.split("\n").filter((line) => line.startsWith("urx: also: "));
    expect(also).toHaveLength(1);
    expect(also[0]).toContain("device_rejected");
    expect(result.stderr).not.toContain("not_connected");
    expect(at.requests.filter((line) => line.includes("/vd/meters/"))).toEqual([
      "<id-a> post /vd/meters/125:0?operation=regist",
      "<id-a> post /vd/meters/125:1?operation=regist",
      "<id-a> post /vd/meters/125:0?operation=unregist",
    ]);
  });

  it("release a subscription whose registration was refused, which sends nothing more, so its route and token name do not outlive it (K10, K37)", async () => {
    const at = await unit({ registrationResponses: { "/vd/meters/115:0?operation=regist": 404 } });
    const { AddonTransport } = (await import(new URL("native/transport.js", dist).href)) as typeof import("../src/native/transport.js");
    const { prepareMeterSubscription } = AddonTransport.prototype;
    const releases: Promise<unknown>[] = [];
    const spy = vi.spyOn(AddonTransport.prototype, "prepareMeterSubscription").mockImplementation(function (this: InstanceType<typeof AddonTransport>, ...args) {
      const subscription = prepareMeterSubscription.apply(this, args);
      const release = subscription.release.bind(subscription);
      return Object.assign(Object.create(subscription) as typeof subscription, {
        activate: subscription.activate.bind(subscription),
        release: () => {
          const released = release();
          releases.push(
            released.then(
              () => "released",
              (error: unknown) => (error as { failure?: { code?: unknown } } | null)?.failure?.code ?? error,
            ),
          );
          return released;
        },
      });
    });
    let result: Awaited<ReturnType<typeof urx>>;
    try {
      result = await urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort);
    } finally {
      spy.mockRestore();
    }
    expect(result.exit).toBe(4);
    expect(records(result.stdout)).toEqual([expect.objectContaining({ type: "result", error: expect.objectContaining({ code: "device_rejected" }) })]);
    // The watch does not wait for this release before it fails, and the command then closes the connection: the
    // release either reaches the addon first and succeeds, or comes after the close and is refused for want of the
    // connection, whose close has then freed the route and the token's name itself.
    const outcomes = await Promise.all(releases);
    expect(outcomes).toHaveLength(1);
    expect(["released", "not_connected"]).toContain(outcomes[0]);
    expect(result.stderr).not.toContain("urx: also:");
    expect(at.requests.filter((line) => line.includes("/vd/meters/"))).toEqual(["<id-a> post /vd/meters/115:0?operation=regist"]);
  });

  it("watch a shared Insert-FX engine by its engine and band alone", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    const pending = urx(["meter", "reduction", "watch", "--engine", "output-insert", "--band", "2", "--json"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(registered(at, "/vd/meters/133:1")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/133:1", -55);
    await until(() => expect(rows(stdout)).toBe(1));
    interrupt.send();
    const lines = records((await pending).stdout);
    expect(lines[0]?.data).toMatchObject({ target: { engine: "output-insert", band: 2 }, reading: { value: -5.5, state: "finite", unit: "dB" } });
  });
});

/**
 * Counts the readings the watch is handed, wrapping its subscription's handler; the handler itself is unchanged. The
 * spy is removed by `restore`.
 */
async function deliveries() {
  const { AddonTransport } = (await import(new URL("native/transport.js", dist).href)) as typeof import("../src/native/transport.js");
  type Routed = Parameters<Parameters<InstanceType<typeof AddonTransport>["prepareMeterSubscription"]>[2]>[0];
  const { prepareMeterSubscription } = AddonTransport.prototype;
  let count = 0;
  const spy = vi.spyOn(AddonTransport.prototype, "prepareMeterSubscription").mockImplementation(function (this: InstanceType<typeof AddonTransport>, addresses, operation, deliver) {
    return prepareMeterSubscription.call(this, addresses, operation, (routed: Routed) => ((count += 1), deliver(routed)));
  });
  return { count: () => count, restore: () => spy.mockRestore() };
}

/**
 * Holds each connection's end notice back by `ms`, as the addon may hand it to JavaScript after the requests the end
 * refused (the transport tells the end once what waited at it is completed). The spy is removed by `restore`.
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

describe("a meter watch's selections, rows and endings", () => {
  it("refuse a reduction watch without exactly one of --channel or --engine, or with a processor or an engine no list has, before looking for a device", async () => {
    const at = await unit();
    for (const [args, message] of [
      [["meter", "reduction", "watch"], "Give exactly one of --channel or --engine."],
      [["meter", "reduction", "watch", "--channel", "1", "--engine", "input-insert"], "Give exactly one of --channel or --engine."],
      [["meter", "reduction", "watch", "--channel", "1", "--processor", "limiter"], "--processor takes gate, comp or ducker."],
      [["meter", "reduction", "watch", "--engine", "side-chain"], "--engine takes input-insert or output-insert."],
    ] as const) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(result.exit, args.join(" ")).toBe(2);
      expect(records(result.stdout), args.join(" ")).toEqual([expect.objectContaining({ data: expect.objectContaining({ device: null, target: null }), error: { code: "invalid_input", message } })]);
    }
    expect(at.requests).toEqual([]);
  });

  it("show a mono point's readings to a person, over included, on the device --device names", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--device", "<id-a>"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/115:0", -125);
    await until(() => expect(rows(stdout)).toBe(1));
    at.notify("<id-a>", "/vd/meters/115:0", 32767);
    await until(() => expect(rows(stdout)).toBe(2));
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    expect(result.stdout).toMatch(/^channel 1 post: -12\.5 dBFS \(observed [^;]+; omitted so far: 0\)\nchannel 1 post: over \(observed [^;]+; omitted so far: 0\)\nchannel 1 post: watch ended; omitted in total: 0\n$/);
  });

  it("watch the shared input Insert-FX engine, which takes no band, and end at a reduction reading outside the meter's range", async () => {
    const at = await unit();
    const stdout = output();
    const pending = urx(["meter", "reduction", "watch", "--engine", "input-insert"], at.listPort, { stdout });
    await until(() => expect(registered(at, "/vd/meters/132:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/132:0", -55);
    await until(() => expect(rows(stdout)).toBe(1));
    // Above 0 dB is no reduction reading.
    at.notify("<id-a>", "/vd/meters/132:0", 5);
    const result = await pending;
    expect(result.exit).toBe(1);
    expect(result.stdout).toMatch(/^engine input-insert: -5\.5 dB \(observed [^;]+; omitted so far: 0\)\nengine input-insert: watch ended; omitted in total: 0\n$/);
    expect(result.stderr).toContain("urx: invalid_response: The device sent a engine input-insert reading outside the meter's range.\n");
    expect(registered(at, "/vd/meters/132:0")).toEqual(["regist", "unregist"]);
  });

  it("register nothing on a model this CLI does not support, nor for a channel no model has, which looks for no device (C12)", async () => {
    peer = await startPeer([UNIT, { id: "<id-b>", model: "URX99", firmware: "1.5.0.1" }]);
    const unknown = await urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--device", "<id-b>", "--json"], peer.listPort);
    expect(unknown.exit).toBe(1);
    expect(records(unknown.stdout)).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ device: { id: "<id-b>", model: "URX99" } }), error: { code: "unsupported_operation", message: "This CLI does not support the device's model." } }),
    ]);
    const before = peer.requests.length;
    for (const args of [
      ["level", "watch", "--channel", "99", "--tap", "post"],
      ["level", "watch", "--channel", "6", "--tap", "post"],
      ["reduction", "watch", "--channel", "13", "--processor", "comp"],
    ]) {
      const nowhere = await urx(["meter", ...args, "--device", "<id-a>", "--json"], peer.listPort);
      expect(nowhere.exit, args.join(" ")).toBe(2);
      expect(records(nowhere.stdout)[0], args.join(" ")).toMatchObject({ data: { device: null }, error: { code: "invalid_input", message: expect.stringMatching(/^channel \d+ .+ is no meter point\.$/) } });
    }
    expect(peer.requests.slice(before)).toEqual([]);
    expect(peer.requests.filter((line) => line.includes("/vd/meters/"))).toEqual([]);
    await until(() => expect(peer?.openSockets()).toBe(0));
  });

  it("leave a channel only some model has to the connected model, which refuses it as unsupported, registering nothing", async () => {
    // URX22 has no CH 11/12, a fixed stereo channel of URX44 and URX44V.
    const at = await unit({ model: "URX22" });
    const lacking = await urx(["meter", "level", "watch", "--channel", "11", "--tap", "post", "--json"], at.listPort);
    expect(lacking.exit).toBe(1);
    expect(records(lacking.stdout)[0]).toMatchObject({ data: { device: { id: "<id-a>", model: "URX22" } }, error: { code: "unsupported_operation", message: "This URX22 has no channel 11 post meter." } });
    expect(at.requests.filter((line) => line.includes("/vd/meters/"))).toEqual([]);
  });

  it("end at a row standard output does not take, writing nothing to it after (U5, O7)", async () => {
    const at = await unit();
    const stdout = output();
    stdout.fail.add(0);
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { stdout });
    await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/115:0", -125);
    const result = await pending;
    expect(result.exit).toBe(1);
    // The failed row was the only write: no row after it, and no result.
    expect(stdout.started).toHaveLength(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("urx: output_error: Standard output could not be written.\n");
    expect(registered(at, "/vd/meters/115:0")).toEqual(["regist", "unregist"]);
  });

  it("write nothing more, and release nothing, after a second Ctrl+C while a row is being written (I3)", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    stdout.hold.add(0);
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/115:0", -125);
    await until(() => expect(stdout.started).toHaveLength(1));
    interrupt.send();
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    expect(stdout.started).toHaveLength(1);
    expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]);
  });

  it("finish the row being written at a Ctrl+C, then write the reading that came meanwhile, before the release", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    stdout.hold.add(0);
    const handed = await deliveries();
    try {
      const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout });
      await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
      at.notify("<id-a>", "/vd/meters/115:0", -100);
      await until(() => expect(stdout.started).toHaveLength(1));
      at.notify("<id-a>", "/vd/meters/115:0", -200);
      await until(() => expect(handed.count()).toBe(2));
      interrupt.send();
      stdout.release(0);
      const result = await pending;
      expect(result.exit).toBe(130);
      const lines = records(result.stdout);
      expect(lines.map((line) => [line.type, line.data.reading?.value ?? null, line.data.omitted_total.value])).toEqual([
        ["observation", -10, 0],
        ["observation", -20, 0],
        ["result", null, 0],
      ]);
      expect(registered(at, "/vd/meters/115:0")).toEqual(["regist", "unregist"]);
    } finally {
      handed.restore();
    }
  });

  it("write the last row once its interval has passed at a Ctrl+C, end at its failed output, and write nothing at a second Ctrl+C (M7, U5, I3)", async () => {
    for (const ending of ["written", "failed", "abandoned"] as const) {
      const at = await unit();
      const interrupt = interrupts();
      const stdout = output();
      if (ending === "failed") stdout.fail.add(1);
      const handed = await deliveries();
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      try {
        const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout, timing: null });
        await waitForIo(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
        at.notify("<id-a>", "/vd/meters/115:0", -100);
        await waitForIo(() => expect(rows(stdout)).toBe(1));
        // Ctrl+C halfway through the interval leaves only the other half to wait for the last row.
        await vi.advanceTimersByTimeAsync(50);
        at.notify("<id-a>", "/vd/meters/115:0", -200);
        await waitForIo(() => expect(handed.count()).toBe(2));
        interrupt.send();
        await vi.advanceTimersByTimeAsync(49);
        expect(stdout.started).toEqual([0]);
        if (ending === "abandoned") interrupt.send();
        else {
          await vi.advanceTimersByTimeAsync(1);
          expect(stdout.started[1]).toBe(100);
        }
        const result = await pending;
        expect(result.exit, ending).toBe(130);
        const lines = records(result.stdout);
        if (ending === "written") {
          expect(lines.map((line) => [line.type, line.data.reading?.value ?? null])).toEqual([
            ["observation", -10],
            ["observation", -20],
            ["result", null],
          ]);
        } else {
          // The last row was not written, or failed, and no result follows it.
          expect(lines.map((line) => line.data.reading?.value ?? null), ending).toEqual([-10]);
          expect(stdout.started, ending).toHaveLength(ending === "failed" ? 2 : 1);
        }
        if (ending === "failed") expect(result.stderr).toContain("output_error: Standard output could not be written.");
        expect(registered(at, "/vd/meters/115:0"), ending).toEqual(ending === "abandoned" ? ["regist"] : ["regist", "unregist"]);
      } finally {
        vi.useRealTimers();
        handed.restore();
      }
      await at.close();
      peer = undefined;
    }
  });

  it.each(["before", "after"] as const)("report a connection lost while a Ctrl+C ends the watch beside the interruption, as the loss it is, its notice coming %s the release's refusal (E2, E3)", async (notice) => {
    const at = await unit();
    const late = notice === "after" ? lateEndNotices(1000) : null;
    const interrupt = interrupts();
    const stdout = output();
    stdout.hold.add(0);
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
    at.notify("<id-a>", "/vd/meters/115:0", -100);
    await until(() => expect(stdout.started).toHaveLength(1));
    // The watch is ending, waiting for its row, when the connection is lost: its release finds no connection.
    interrupt.send();
    await at.close();
    peer = undefined;
    await new Promise((resolve) => setTimeout(resolve, 300));
    stdout.release(0);
    const result = await pending;
    late?.restore();
    expect(result.exit).toBe(130);
    expect(records(result.stdout).at(-1)).toMatchObject({ type: "result", error: { code: "interrupted" } });
    expect(result.stderr.split("\n").filter((line) => line.startsWith("urx: also: "))).toEqual([`urx: also: connection_lost: The connection was lost.`]);
  });

  it("take nothing from a reading that arrives after a Ctrl+C, while the row being written finishes", async () => {
    const at = await unit();
    const interrupt = interrupts();
    const stdout = output();
    stdout.hold.add(0);
    const handed = await deliveries();
    try {
      const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout });
      await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
      at.notify("<id-a>", "/vd/meters/115:0", -100);
      await until(() => expect(stdout.started).toHaveLength(1));
      interrupt.send();
      // The subscription is released only after the row being written, so this reading still reaches the watch.
      at.notify("<id-a>", "/vd/meters/115:0", -200);
      await until(() => expect(handed.count()).toBe(2));
      stdout.release(0);
      const result = await pending;
      expect(result.exit).toBe(130);
      const lines = records(result.stdout);
      expect(lines.map((line) => [line.type, line.data.reading?.value ?? null, line.data.omitted_total.value])).toEqual([
        ["observation", -10, 0],
        ["result", null, 0],
      ]);
      expect(registered(at, "/vd/meters/115:0")).toEqual(["regist", "unregist"]);
    } finally {
      handed.restore();
    }
  });

  it.each(["after a reading", "while the registration is unanswered"] as const)(
    "end at once with the connection's loss as its cause, not a reception gap, and release nothing on the lost connection, when it is lost %s (M8, E2, K37)",
    async (when) => {
      const at = await unit(when === "after a reading" ? {} : { holdIf: (method) => method === "regist" });
      const stdout = output();
      // A minute's deadline: only the connection's own end can stop the watch within the test.
      const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { stdout, timing: { intervalMs: 5, deadlineMs: 60_000 } });
      await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
      if (when === "after a reading") {
        at.notify("<id-a>", "/vd/meters/115:0", -125);
        await until(() => expect(rows(stdout)).toBe(1));
      }
      await at.close();
      peer = undefined;
      const result = await pending;
      expect(result.exit).toBe(3);
      const lines = records(result.stdout);
      expect(lines.map((line) => line.type)).toEqual(when === "after a reading" ? ["observation", "result"] : ["result"]);
      expect(lines.at(-1)?.error.code).toBe("connection_lost");
      expect(result.stderr).not.toContain("urx: also:");
      expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]);
    },
  );

  it.each(["before", "after"] as const)("report the connection's loss, not the refusal of a registration it left unsent, when the connection ends before the registration goes out, its notice coming %s that refusal (E2, K37)", async (notice) => {
    const at = await unit();
    const late = notice === "after" ? lateEndNotices(1000) : null;
    const { AddonTransport } = (await import(new URL("native/transport.js", dist).href)) as typeof import("../src/native/transport.js");
    const { prepareMeterSubscription } = AddonTransport.prototype;
    const spy = vi.spyOn(AddonTransport.prototype, "prepareMeterSubscription").mockImplementation(function (this: InstanceType<typeof AddonTransport>, ...args) {
      const subscription = prepareMeterSubscription.apply(this, args);
      return Object.assign(Object.create(subscription) as typeof subscription, {
        // The connection ends, and its end is told, before the registration is asked for.
        activate: async () => {
          await at.close();
          await new Promise((resolve) => setTimeout(resolve, 300));
          return subscription.activate();
        },
        release: subscription.release.bind(subscription),
      });
    });
    let result: Awaited<ReturnType<typeof urx>>;
    try {
      result = await urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { timing: { intervalMs: 5, deadlineMs: 60_000 } });
    } finally {
      spy.mockRestore();
      late?.restore();
      peer = undefined;
    }
    expect(result.exit).toBe(3);
    expect(records(result.stdout)).toEqual([expect.objectContaining({ type: "result", error: expect.objectContaining({ code: "connection_lost" }) })]);
    expect(result.stderr).not.toContain("urx: also:");
    expect(at.requests.filter((line) => line.includes("/vd/meters/"))).toEqual([]);
  });

  it.each(["before", "after"] as const)("end with the connection's loss, releasing nothing, when the connection ends once the registration is answered, its notice coming %s the watch takes that answer (E2, K37)", async (notice) => {
    const at = await unit();
    const late = notice === "after" ? lateEndNotices(1000) : null;
    const { AddonTransport } = (await import(new URL("native/transport.js", dist).href)) as typeof import("../src/native/transport.js");
    const { prepareMeterSubscription } = AddonTransport.prototype;
    const spy = vi.spyOn(AddonTransport.prototype, "prepareMeterSubscription").mockImplementation(function (this: InstanceType<typeof AddonTransport>, ...args) {
      const subscription = prepareMeterSubscription.apply(this, args);
      return Object.assign(Object.create(subscription) as typeof subscription, {
        // The registration is answered, then the connection ends before the watch takes the answer.
        activate: async () => {
          await subscription.activate();
          await at.close();
          await new Promise((resolve) => setTimeout(resolve, 300));
        },
        release: subscription.release.bind(subscription),
      });
    });
    let result: Awaited<ReturnType<typeof urx>>;
    try {
      result = await urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { timing: { intervalMs: 5, deadlineMs: 60_000 } });
    } finally {
      spy.mockRestore();
      late?.restore();
      peer = undefined;
    }
    expect(result.exit).toBe(3);
    expect(records(result.stdout)).toEqual([expect.objectContaining({ type: "result", error: expect.objectContaining({ code: "connection_lost" }) })]);
    expect(result.stderr).not.toContain("urx: also:");
    expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]);
  });

  it.each(["before", "after"] as const)("report the connection's loss beside the interruption when a Ctrl+C comes and the connection ends before the registration goes out, its notice coming %s the registration's refusal (E2, E3, K37)", async (notice) => {
    const at = await unit();
    const late = notice === "after" ? lateEndNotices(1000) : null;
    const interrupt = interrupts();
    const { AddonTransport } = (await import(new URL("native/transport.js", dist).href)) as typeof import("../src/native/transport.js");
    const { prepareMeterSubscription } = AddonTransport.prototype;
    const spy = vi.spyOn(AddonTransport.prototype, "prepareMeterSubscription").mockImplementation(function (this: InstanceType<typeof AddonTransport>, ...args) {
      const subscription = prepareMeterSubscription.apply(this, args);
      return Object.assign(Object.create(subscription) as typeof subscription, {
        // A Ctrl+C comes, then the connection ends, before the registration is asked for.
        activate: async () => {
          interrupt.send();
          await at.close();
          await new Promise((resolve) => setTimeout(resolve, 300));
          return subscription.activate();
        },
        release: subscription.release.bind(subscription),
      });
    });
    let result: Awaited<ReturnType<typeof urx>>;
    try {
      result = await urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, timing: { intervalMs: 5, deadlineMs: 60_000 } });
    } finally {
      spy.mockRestore();
      late?.restore();
      peer = undefined;
    }
    expect(result.exit).toBe(130);
    expect(records(result.stdout)).toEqual([expect.objectContaining({ type: "result", error: expect.objectContaining({ code: "interrupted" }) })]);
    expect(result.stderr.split("\n").filter((line) => line.startsWith("urx: also: "))).toEqual([`urx: also: connection_lost: The connection was lost.`]);
    expect(at.requests.filter((line) => line.includes("/vd/meters/"))).toEqual([]);
  });

  it("stop waiting at a second Ctrl+C while the registration is unanswered, starting no watch and releasing nothing (I3)", async () => {
    const at = await unit({ holdIf: (method) => method === "regist" });
    const interrupt = interrupts();
    const stdout = output();
    const pending = urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt, stdout });
    await until(() => expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]));
    interrupt.send();
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    expect(stdout.started).toEqual([]);
    expect(registered(at, "/vd/meters/115:0")).toEqual(["regist"]);
  });

  it("load the addon beside the built module when run with the process's own io, and start no discovery once standard error fails (U5)", async () => {
    // The process's own io names no port, so a discovery would reach the Device Center this machine runs: the addon
    // the command loads (the one module of that path) has its discovery recorded and answered with no device instead.
    const addon = createRequire(import.meta.url)(fileURLToPath(new URL("native/urx-native.node", dist))) as { discover: (...args: unknown[]) => Promise<unknown> };
    const discoveries: unknown[][] = [];
    const discover = vi.spyOn(addon, "discover").mockImplementation((...args) => (discoveries.push(args), Promise.resolve({ kind: "success", value: [] })));
    const listeners = process.listenerCount("SIGINT");
    const noted = (chunk: string) => chunk.includes("discovery started");
    let result: Awaited<ReturnType<typeof urx>>;
    try {
      result = await urx(["meter", "level", "watch", "--channel", "1", "--tap", "post", "--verbose", "--json"], 0, { processIo: true, stderr: (chunk) => (noted(chunk) ? new Error("the reader went away") : null) });
    } finally {
      discover.mockRestore();
    }
    expect(discoveries).toEqual([]);
    expect(result.exit).toBe(1);
    // The addon loaded and checked its identity; the command stopped at the failed line, before any discovery.
    expect(records(result.stdout)).toEqual([expect.objectContaining({ data: expect.objectContaining({ device: null }), error: { code: "output_error", message: "Standard error could not be written." } })]);
    expect(result.stderr).not.toContain("discovery finished");
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  });

  it("report what a registration a Ctrl+C cancelled could not undo, once, beside the interruption (K10, E3)", async () => {
    for (const release of [200, 404]) {
      const at = await unit({ holdIf: (method) => method === "regist", registrationResponses: { "/vd/meters/125:0?operation=unregist": release } });
      const interrupt = interrupts();
      const pending = urx(["meter", "level", "watch", "--bus", "stereo", "--tap", "post", "--json"], at.listPort, { interrupts: interrupt });
      await until(() => expect(registered(at, "/vd/meters/125:0")).toEqual(["regist"]));
      interrupt.send();
      // The left side's registration is answered after the cancellation; the right side's is never sent.
      at.answerHeld();
      const result = await pending;
      expect(result.exit).toBe(130);
      expect(records(result.stdout)).toEqual([expect.objectContaining({ type: "result", data: expect.objectContaining({ omitted_total: { left: 0, right: 0 } }), error: { code: "interrupted", message: "Interrupted." } })]);
      expect(at.requests.filter((line) => line.includes("/vd/meters/"))).toEqual(["<id-a> post /vd/meters/125:0?operation=regist", "<id-a> post /vd/meters/125:0?operation=unregist"]);
      const also = result.stderr.split("\n").filter((line) => line.startsWith("urx: also: "));
      expect(also, `release ${release}`).toEqual(release === 200 ? [] : ["urx: also: device_rejected: The device rejected the request while its response was awaited."]);
      await at.close();
      peer = undefined;
    }
  });
});
