// One-shot `get` and `set` of the bound settings through the built
// CLI, the addon and the production Rust transport, against a controlled
// local peer (K30). Each case compares the requests the command sent. Needs
// `pnpm build` and `pnpm build:native`.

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

interface Options {
  readonly stderrFailure?: (chunk: string) => Error | null;
  readonly interrupts?: ReturnType<typeof interrupts>;
}

/** Runs the built `main` with `args` against Device Center at `listPort`. */
async function urx(args: string[], listPort: number, options: Options = {}) {
  const { main } = (await import(new URL("main.js", dist).href)) as typeof import("../src/main.js");
  const { BUILD_INFO } = (await import(new URL("build-info.js", dist).href)) as typeof import("../src/build-info.js");
  const chunks = { stdout: [] as string[], stderr: [] as string[] };
  const stream = (name: "stdout" | "stderr") => ({
    write: (chunk: string, done: (error?: Error | null) => void) => {
      const error = name === "stderr" ? (options.stderrFailure?.(chunk) ?? null) : null;
      if (error === null) chunks[name].push(chunk);
      done(error);
      return error === null;
    },
  });
  const exit = await main(args, {
    stdout: stream("stdout"),
    stderr: stream("stderr"),
    build: BUILD_INFO,
    runtime: { version: process.versions.node, platform: process.platform, arch: process.arch },
    device: { interrupts: options.interrupts?.value ?? { subscribe: () => () => {} }, now: () => performance.now(), listPort },
  });
  return { exit, stdout: chunks.stdout.join(""), stderr: chunks.stderr.join("") };
}

const UNIT = { id: "<id-a>", model: "URX44", firmware: "1.5.0.1" };
/** The requests every command sends to reach the unit: the discovery's and the opening's. */
const CONNECT = ["list get /vddp_srv/devices", "<id-a> get /vd/synchronize", "<id-a> get /vd/synchronize", "<id-a> get /vd/device"];
const LOCK = "/vd/parameters/895:0:0";
/** The Console Lock guard around a write: its registration and one fresh read, then the release (F20-L-A). */
const guarded = (write: string) => [`<id-a> post ${LOCK}?operation=regist`, `<id-a> get ${LOCK}`, write, `<id-a> post ${LOCK}?operation=unregist`];

async function unit(settings: Partial<PeerUnit> = {}) {
  peer = await startPeer([{ ...UNIT, ...settings, parameters: { "895:0:0": 0, ...settings.parameters } }]);
  return peer;
}

const WARNING = "urx: Firmware compatibility has not been verified.\n";

describe("get of a basic channel control", () => {
  it("read the value with one GET and show it with its observation time", async () => {
    const at = await unit({ parameters: { "139:0:0": -600, "140:0:0": 1, "141:0:0": -63, "24:0:0": 1 } });
    const fader = await urx(["channel", "fader", "get", "--channel", "1", "--json"], at.listPort);
    expect(fader.exit).toBe(0);
    expect(fader.stderr).toBe(WARNING);
    const record = JSON.parse(fader.stdout);
    expect(record).toMatchObject({
      type: "result",
      command: "channel fader get",
      data: { mode: "execute", device: { id: "<id-a>", model: "URX44" }, target: { channel: 1 }, reading: { value: -6, state: "finite", unit: "dB" } },
      error: null,
    });
    expect(record.data.reading.observed_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(at.requests).toEqual([...CONNECT, "<id-a> get /vd/parameters/139:0:0"]);
    const human = await urx(["channel", "on", "get", "--channel", "1"], at.listPort);
    expect(human.stdout).toMatch(/^channel 1: on \(observed \d{4}-.+Z\)\n$/);
    expect(JSON.parse((await urx(["channel", "pan", "get", "--channel", "1", "--json"], at.listPort)).stdout).data.reading).toMatchObject({ value: -63, state: "finite", unit: null });
    expect(JSON.parse((await urx(["channel", "polarity", "get", "--channel", "1", "--json"], at.listPort)).stdout).data.reading.value).toBe("inverted");
  });

  it("read negative infinity as its O6 state, and a stereo channel's side", async () => {
    const at = await unit({ parameters: { "266:0:0": -32768, "212:0:0": 0 } });
    expect(JSON.parse((await urx(["channel", "fader", "get", "--channel", "5", "--json"], at.listPort)).stdout).data.reading).toMatchObject({
      value: null,
      state: "negative_infinity",
      unit: "dB",
    });
    const right = JSON.parse((await urx(["channel", "polarity", "get", "--channel", "5", "--side", "right", "--json"], at.listPort)).stdout);
    expect(right.data).toMatchObject({ target: { channel: 5, side: "right" }, reading: { value: "normal" } });
    expect(at.requests.filter((line) => line.includes("/vd/parameters/"))).toEqual(["<id-a> get /vd/parameters/266:0:0", "<id-a> get /vd/parameters/212:0:0"]);
  });

  it("refuse a target no model has, or a side on a channel that is mono on every model, before any device is looked for (C12)", async () => {
    const at = await unit();
    for (const args of [
      ["channel", "fader", "get", "--channel", "6"],
      ["channel", "fader", "set", "--channel", "0", "--value", "0"],
      ["channel", "eq", "on", "set", "--channel", "99", "--value", "on", "--dry-run"],
      ["channel", "polarity", "get", "--channel", "1", "--side", "left"],
      ["channel", "polarity", "get", "--channel", "5"],
      ["channel", "stereo-link", "get", "--channel", "13"],
    ]) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(result.exit, args.join(" ")).toBe(2);
      expect(JSON.parse(result.stdout).error, args.join(" ")).toEqual({ code: "invalid_input", message: "The target or value is not valid on any model." });
    }
    expect(at.requests).toEqual([]);
  });

  it("refuse a target only the connected model lacks once it is connected, without a parameter request, and leave an unsupported one to the model", async () => {
    // URX22 has no CH 11/12, a fixed stereo channel of URX44 and URX44V; a fixed stereo channel has no mono pair's link on any model.
    const at = await unit({ model: "URX22" });
    const lacking = await urx(["channel", "fader", "get", "--channel", "11", "--json"], at.listPort);
    expect(lacking.exit).toBe(2);
    expect(JSON.parse(lacking.stdout).error.code).toBe("invalid_input");
    expect(at.requests).toEqual(CONNECT);
    const unsupported = await urx(["channel", "stereo-link", "get", "--channel", "5", "--json"], at.listPort);
    expect(JSON.parse(unsupported.stdout).error.code).toBe("unsupported_operation");
    expect(at.requests.filter((line) => line.includes("/vd/parameters/"))).toEqual([]);
  });
});

describe("set of a basic channel control", () => {
  it("write the planned value once under the Console Lock guard, and report acceptance", async () => {
    const at = await unit({ parameters: { "139:0:0": 0 } });
    const result = await urx(["channel", "fader", "set", "--channel", "1", "--value=-15.005", "--json"], at.listPort);
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      type: "result",
      command: "channel fader set",
      data: {
        mode: "execute",
        device: { id: "<id-a>", model: "URX44" },
        target: { channel: 1 },
        requested: { value: -15.005, state: "finite", unit: "dB" },
        planned: { value: -15.01, state: "finite", unit: "dB" },
        outcome: "accepted",
      },
      error: null,
    });
    expect(at.requests).toEqual([...CONNECT, ...guarded("<id-a> post /vd/parameters/139:0:0?operation=value")]);
    const human = await urx(["channel", "on", "set", "--channel", "1", "--value", "off"], at.listPort);
    expect(human.stdout).toBe("channel 1: off accepted\n");
  });

  it("show the requested value beside a rounded one, and write -inf as its raw value", async () => {
    const at = await unit();
    expect((await urx(["channel", "pan", "set", "--channel", "1", "--value=-0.5"], at.listPort)).stdout).toBe("channel 1: -1 accepted (requested -0.5)\n");
    expect((await urx(["channel", "fader", "set", "--channel", "5", "--value=-inf"], at.listPort)).exit).toBe(0);
  });

  it("preview a write under the same Console Lock guard, without sending it (W3, O13, F20-L-A)", async () => {
    const at = await unit();
    const result = await urx(["channel", "fader", "set", "--channel", "1", "--value", "3", "--dry-run", "--json"], at.listPort);
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.stdout).data).toMatchObject({ mode: "dry_run", planned: { value: 3 }, outcome: "not_sent", unverified: [] });
    expect(at.requests).toEqual([...CONNECT, `<id-a> post ${LOCK}?operation=regist`, `<id-a> get ${LOCK}`, `<id-a> post ${LOCK}?operation=unregist`]);
    expect((await urx(["channel", "fader", "set", "--channel", "1", "--value", "3", "--dry-run"], at.listPort)).stdout).toBe(
      "channel 1: would send 3 dB; nothing was sent (dry run)\n",
    );
  });

  it("refuse a value outside the range or not in its syntax, sending no write", async () => {
    const at = await unit();
    const syntax = await urx(["channel", "fader", "set", "--channel", "1", "--value", "1e3", "--json"], at.listPort);
    expect(syntax.exit).toBe(2);
    expect(JSON.parse(syntax.stdout)).toMatchObject({ data: { device: null, requested: null, outcome: "not_sent" }, error: { code: "invalid_input" } });
    // Nothing is discovered for a value that cannot be read.
    expect(at.requests).toEqual([]);
    const range = await urx(["channel", "fader", "set", "--channel", "1", "--value=-96.5", "--json"], at.listPort);
    expect(range.exit).toBe(2);
    expect(JSON.parse(range.stdout)).toMatchObject({ data: { requested: { value: -96.5 }, outcome: "not_sent" }, error: { code: "invalid_input" } });
    // Just above the maximum in digits a number would not keep, and beyond any number: still out of range, shown exactly (W2).
    for (const value of ["10.0000000000000001", "9".repeat(309)]) {
      const above = await urx(["channel", "fader", "set", "--channel", "1", "--value", value, "--json"], at.listPort);
      expect(above.exit, value).toBe(2);
      expect(above.stdout, value).toContain(`"requested":{"value":${value},"state":"finite","unit":"dB"}`);
      expect(JSON.parse(above.stdout), value).toMatchObject({ data: { outcome: "not_sent" }, error: { code: "invalid_input" } });
    }
    expect(at.requests.filter((line) => line.includes("/vd/parameters/"))).toEqual([]);
  });

  it("round a value on its exact decimal, not on the number nearest to it (W2)", async () => {
    const at = await unit();
    // Above the midpoint by less than a number can tell: it rounds up.
    const pan = await urx(["channel", "pan", "set", "--channel", "1", "--value", "0.50000000000000001", "--json"], at.listPort);
    expect(pan.exit).toBe(0);
    expect(pan.stdout).toContain('"requested":{"value":0.50000000000000001,"state":"finite","unit":null}');
    expect(JSON.parse(pan.stdout).data).toMatchObject({ planned: { value: 1, state: "finite" }, outcome: "accepted" });
    expect((await urx(["channel", "pan", "set", "--channel", "1", "--value", "0.50000000000000001"], at.listPort)).stdout).toBe(
      "channel 1: 1 accepted (requested 0.50000000000000001)\n",
    );
    // The same value in another form is not shown as a different request.
    expect((await urx(["channel", "pan", "set", "--channel", "1", "--value", "2.0"], at.listPort)).stdout).toBe("channel 1: 2 accepted\n");
  });

  it("refuse a write, and its dry run, while the Console Lock is on, sending no setting write", async () => {
    const at = await unit({ parameters: { "895:0:0": 1 } });
    for (const dryRun of [[], ["--dry-run"]]) {
      const before = at.requests.length;
      const result = await urx(["channel", "on", "set", "--channel", "1", "--value", "on", ...dryRun, "--json"], at.listPort);
      expect(result.exit).toBe(1);
      // The guard's registration and lock read were sent; the message claims no less.
      expect(JSON.parse(result.stdout)).toMatchObject({
        data: { planned: true, outcome: "not_sent" },
        error: { code: "precondition_failed", message: "A required condition was not met while the operation was being prepared." },
      });
      expect(at.requests.slice(before + CONNECT.length)).toEqual([`<id-a> post ${LOCK}?operation=regist`, `<id-a> get ${LOCK}`, `<id-a> post ${LOCK}?operation=unregist`]);
    }
    const human = await urx(["channel", "on", "set", "--channel", "1", "--value", "on"], at.listPort);
    expect(human.stdout).toBe("channel 1: on not sent\n");
    expect(human.stderr).toContain("urx: precondition_failed: A required condition was not met while the operation was being prepared.");
  });

  it("start no request once standard error has failed", async () => {
    const at = await unit();
    for (const args of [
      ["channel", "on", "get", "--channel", "1"],
      ["channel", "on", "set", "--channel", "1", "--value", "on"],
    ]) {
      const failing = (chunk: string) => (chunk.includes("execution started") ? new Error("EPIPE") : null);
      const before = at.requests.length;
      const result = await urx([...args, "--json", "--verbose"], at.listPort, { stderrFailure: failing });
      expect(result.exit).toBe(1);
      expect(JSON.parse(result.stdout).error.code).toBe("output_error");
      expect(at.requests.slice(before + CONNECT.length)).toEqual([]);
    }
  });

  it.each([[[]], [["--dry-run"]]])("report a Ctrl+C once, as the first stop, when the operation it cancels ends (%j)", async (extra: string[]) => {
    const at = await unit({ holdRegistrations: true });
    const interrupt = interrupts();
    const pending = urx(["channel", "on", "set", "--channel", "1", "--value", "on", ...extra, "--json"], at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain(`<id-a> post ${LOCK}?operation=regist`));
    interrupt.send();
    // The held registration reply, and any later held reply, are answered from here on.
    const timer = setInterval(() => at.answerHeld(), 10);
    const result = await pending;
    clearInterval(timer);
    expect(result.exit).toBe(130);
    expect(JSON.parse(result.stdout)).toMatchObject({ data: { outcome: "not_sent" }, error: { code: "interrupted" } });
    // The cancelled registration is that Ctrl+C too, not another failure.
    expect(result.stderr).not.toContain("also:");
    expect(at.requests.filter((line) => line.endsWith("operation=value"))).toEqual([]);
  });

  it.each([[[]], [["--dry-run"]]])("report the unit's refusal of the lock registration's automatic release after a Ctrl+C beside that Ctrl+C, once (D30, E3) (%j)", async (extra: string[]) => {
    const at = await unit({ holdRegistrations: true, registrationResponses: { [`${LOCK}?operation=unregist`]: 403 } });
    const interrupt = interrupts();
    const pending = urx(["channel", "on", "set", "--channel", "1", "--value", "on", ...extra, "--json"], at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain(`<id-a> post ${LOCK}?operation=regist`));
    interrupt.send();
    // The held registration is accepted after the Ctrl+C, and the transport's release of it refused.
    const timer = setInterval(() => at.answerHeld(), 10);
    const result = await pending;
    clearInterval(timer);
    expect(result.exit).toBe(130);
    expect(JSON.parse(result.stdout)).toMatchObject({ data: { outcome: "not_sent" }, error: { code: "interrupted" } });
    expect(at.requests).toContain(`<id-a> post ${LOCK}?operation=unregist`);
    // The refused release, then the guard's own release, which finds the connection the transport
    // closed once it could not release what it had registered (K37's connection_closed cleanup).
    expect(result.stderr.split("\n").filter((line) => line.startsWith("urx: also:"))).toEqual([
      "urx: also: device_rejected: The device rejected the request while its response was awaited.",
      "urx: also: not_connected: There is no usable connection.",
    ]);
    expect(at.requests.filter((line) => line.endsWith("operation=value"))).toEqual([]);
  });

  it.each([[[]], [["--dry-run"]]])("report a lock read that the unit refuses after a Ctrl+C beside that Ctrl+C, once (D25, E3) (%j)", async (extra: string[]) => {
    const at = await unit({ parameters: { "895:0:0": 0 }, readResponses: { [LOCK]: 404 }, holdReads: [LOCK] });
    const interrupt = interrupts();
    const pending = urx(["channel", "on", "set", "--channel", "1", "--value", "on", ...extra, "--json"], at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain(`<id-a> get ${LOCK}`));
    interrupt.send();
    // The sent lock read is answered, refused, after the Ctrl+C; later held replies are answered too.
    const timer = setInterval(() => at.answerHeld(), 10);
    const result = await pending;
    clearInterval(timer);
    expect(result.exit).toBe(130);
    expect(JSON.parse(result.stdout)).toMatchObject({ data: { outcome: "not_sent" }, error: { code: "interrupted" } });
    expect(result.stderr.split("\n").filter((line) => line.startsWith("urx: also:"))).toEqual(["urx: also: device_rejected: The device rejected the request while its response was awaited."]);
    expect(at.requests.filter((line) => line.endsWith("operation=value"))).toEqual([]);
  });

  it("report a device rejection as rejected with exit 4", async () => {
    const at = await unit({ writeResponse: 403 });
    const result = await urx(["channel", "on", "set", "--channel", "1", "--value", "on", "--json"], at.listPort);
    expect(result.exit).toBe(4);
    expect(JSON.parse(result.stdout)).toMatchObject({ data: { outcome: "rejected" }, error: { code: "device_rejected" } });
    const human = await urx(["channel", "on", "set", "--channel", "1", "--value", "on"], at.listPort);
    expect(human.stdout).toBe("channel 1: on rejected by the device\n");
    expect(human.stderr).toMatch(/^urx: Firmware compatibility has not been verified\.\nurx: device_rejected: .+\.\n$/);
  });

  it("report an unanswered write as uncertain with exit 5", async () => {
    const at = await unit({ silent: ["/vd/parameters/140:0:0"] });
    const result = await urx(["channel", "on", "set", "--channel", "1", "--value", "on", "--json"], at.listPort);
    expect(result.exit).toBe(5);
    expect(JSON.parse(result.stdout)).toMatchObject({ data: { outcome: "uncertain" }, error: { code: "response_timeout" } });
    // The person is told only what the request's evidence shows: not that it was sent, nor that it was accepted.
    const human = await urx(["channel", "on", "set", "--channel", "1", "--value", "on"], at.listPort);
    expect(human.exit).toBe(5);
    expect(human.stdout).toBe("channel 1: whether the device received and accepted on is unknown\n");
  }, 30000);
});

describe("device selection for a setting command (D13)", () => {
  it("refuse a unit whose firm_list the version cannot be read from, sending no lock or setting request (D15-B)", async () => {
    const at = await unit({ firmList: [{ firm_name: "System", firm_version: "" }] });
    for (const args of [
      ["channel", "on", "get", "--channel", "1", "--json"],
      ["channel", "on", "set", "--channel", "1", "--value", "on", "--json"],
      ["channel", "on", "set", "--channel", "1", "--value", "on", "--dry-run", "--json"],
    ]) {
      const result = await urx(args, at.listPort);
      expect(result.exit, args.join(" ")).toBe(1);
      expect(JSON.parse(result.stdout), args.join(" ")).toMatchObject({ error: { code: "invalid_response" } });
    }
    expect(at.requests.filter((line) => line.includes("/vd/parameters/"))).toEqual([]);
  });

  it("refuse to choose among several online units, and an ID that is not online", async () => {
    peer = await startPeer([UNIT, { ...UNIT, id: "<id-b>" }]);
    const several = await urx(["channel", "on", "get", "--channel", "1", "--json"], peer.listPort);
    expect(several.exit).toBe(3);
    expect(JSON.parse(several.stdout)).toMatchObject({ data: { device: null }, error: { code: "multiple_devices" } });
    const absent = await urx(["channel", "on", "get", "--channel", "1", "--device", "<id-c>", "--json"], peer.listPort);
    expect(absent.exit).toBe(3);
    expect(JSON.parse(absent.stdout).error.code).toBe("device_not_found");
    expect(peer.requests.filter((line) => line.includes("/vd/parameters/") || line.endsWith("/vd/device"))).toEqual([]);
  });
});

describe("the physical inputs and source gain (F02-B, F03-G)", () => {
  const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;
  const parameterRequests = (requests: readonly string[]) => requests.filter((line) => line.includes("/vd/parameters/"));

  it("write a jack's gain rounded to whole dB at the jack's own address, and read it back with the jack as its target (F02-B)", async () => {
    const at = await unit({ parameters: { "1:0:1": 0 } });
    const set = await urx(["input", "gain", "set", "--input", "2", "--value", "10.5", "--json"], at.listPort);
    expect(set.exit).toBe(0);
    expect(JSON.parse(set.stdout).data).toMatchObject({
      target: { input: 2 },
      requested: { value: 10.5, state: "finite", unit: "dB" },
      planned: { value: 10, state: "finite", unit: "dB" },
      outcome: "accepted",
    });
    expect(at.requests).toEqual([...CONNECT, ...guarded(value("1:0:1"))]);
    expect((await urx(["input", "gain", "get", "--input", "2"], at.listPort)).stdout).toMatch(/^input 2: 10 dB \(observed .+\)\n$/);
    expect((await urx(["input", "gain", "set", "--input", "2", "--value=-8"], at.listPort)).stdout).toBe("input 2: -8 dB accepted\n");
  });

  it("read and write a jack's switches as on and off, and read Clip Safe's activity, which has no set (F02-B)", async () => {
    const at = await unit({ parameters: { "0:0:0": 1, "5:0:3": 0, "864:0:3": 1 } });
    expect(JSON.parse((await urx(["input", "phantom", "get", "--input", "1", "--json"], at.listPort)).stdout).data.reading).toMatchObject({ value: true });
    expect((await urx(["input", "phantom", "set", "--input", "1", "--value", "off"], at.listPort)).stdout).toBe("input 1: off accepted\n");
    expect((await urx(["input", "clip-safe", "set", "--input", "4", "--value", "on"], at.listPort)).stdout).toBe("input 4: on accepted\n");
    expect((await urx(["input", "clip-safe-active", "get", "--input", "4"], at.listPort)).stdout).toMatch(/^input 4: on \(observed/);
    // A read-only setting has no set command: refused by the parser, before anything else.
    const before = at.requests.length;
    const set = await urx(["input", "clip-safe-active", "set", "--input", "4", "--value", "on", "--json"], at.listPort);
    expect(set.exit).toBe(2);
    expect(JSON.parse(set.stdout).error.code).toBe("invalid_input");
    expect(at.requests.slice(before)).toEqual([]);
  });

  it("refuse HI-Z on a jack without it as unsupported, a jack the model lacks as invalid, and a jack that is not a number before any request (F02-B)", async () => {
    const at = await unit({ model: "URX22" });
    for (const [args, code] of [
      [["input", "hi-z", "get", "--input", "1"], "unsupported_operation"],
      [["input", "hi-z", "set", "--input", "1", "--value", "on"], "unsupported_operation"],
      [["input", "gain", "get", "--input", "3"], "invalid_input"],
      [["input", "phantom", "set", "--input", "0", "--value", "on"], "invalid_input"],
    ] as const) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe(code);
    }
    expect(parameterRequests(at.requests)).toEqual([]);
    const before = at.requests.length;
    const text = await urx(["input", "gain", "set", "--input", "one", "--value", "3", "--json"], at.listPort);
    expect(JSON.parse(text.stdout)).toMatchObject({
      data: { target: null, requested: { value: 3, state: "finite", unit: "dB" }, planned: null, outcome: "not_sent" },
      error: { code: "invalid_input", message: "--input takes an input jack number." },
    });
    expect(at.requests.slice(before)).toEqual([]);
  });

  it("refuse a jack or channel number that is not exactly a safe integer before looking for a device, and keep a leading zero's number", async () => {
    const at = await unit({ parameters: { "1:0:0": 0 } });
    for (const number of ["9007199254740993", "9".repeat(309)]) {
      for (const [args, message] of [
        [["input", "gain", "set", "--input", number, "--value", "3"], "--input takes an input jack number."],
        [["input", "gain", "set", "--input", number, "--value", "3", "--dry-run"], "--input takes an input jack number."],
        [["channel", "fader", "set", "--channel", number, "--value", "3"], "--channel takes a channel number."],
        [["channel", "eq", "band", "gain", "set", "--channel", number, "--band", "low", "--value", "3"], "--channel takes a channel number."],
      ] as const) {
        const result = JSON.parse((await urx([...args, "--json"], at.listPort)).stdout);
        expect(result.error, `${args.join(" ")}`).toEqual({ code: "invalid_input", message });
        expect(result.data, `${args.join(" ")}`).toMatchObject({ target: null, requested: { value: 3, state: "finite", unit: "dB" }, outcome: "not_sent" });
      }
      const read = JSON.parse((await urx(["input", "gain", "get", "--input", number, "--json"], at.listPort)).stdout);
      expect(read).toMatchObject({ data: { target: null, reading: null }, error: { code: "invalid_input" } });
    }
    expect(at.requests).toEqual([]);
    const padded = await urx(["input", "gain", "get", "--input", "0001", "--json"], at.listPort);
    expect(JSON.parse(padded.stdout).data.target).toEqual({ input: 1 });
  });

  it("refuse a gain outside -8 to 70 dB, sending no write (F02-B)", async () => {
    const at = await unit();
    for (const text of ["70.5", "-8.5", "x"]) {
      const before = at.requests.length;
      const result = await urx(["input", "gain", "set", "--input", "1", "--value", text, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, text).toBe("invalid_input");
      expect(parameterRequests(at.requests.slice(before)), text).toEqual([]);
    }
  });

  it("write a source's gain at its representative instance, and read it there (F03-G)", async () => {
    const at = await unit({ parameters: { "12:0:2": 0 } });
    const set = await urx(["source", "gain", "set", "--source", "usb-daw-3-4", "--value=-3", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({ target: { source: "usb-daw-3-4" }, planned: { value: -3, state: "finite", unit: "dB" }, outcome: "accepted" });
    expect(at.requests).toEqual([...CONNECT, ...guarded(value("12:0:2"))]);
    expect((await urx(["source", "gain", "get", "--source", "usb-daw-3-4"], at.listPort)).stdout).toMatch(/^source usb-daw-3-4: -3 dB \(observed/);
  });

  it("write USB MAIN A and AUX once at their representative instance, and refuse a source the model lacks as unsupported (F03-G)", async () => {
    const small = await unit({ model: "URX22", parameters: { "13:0:0": 0 } });
    expect((await urx(["source", "gain", "set", "--source", "usb-main-a", "--value", "2"], small.listPort)).stdout).toBe("source usb-main-a: 2 dB accepted\n");
    expect(small.requests).toEqual([...CONNECT, ...guarded(value("13:0:0"))]);
    await small.close();
    peer = undefined;
    // A pair source's one write goes to its first instance on URX44 too.
    const at = await unit({ parameters: { "9:0:0": 0 } });
    expect((await urx(["source", "gain", "set", "--source", "aux", "--value", "2"], at.listPort)).stdout).toBe("source aux: 2 dB accepted\n");
    expect(at.requests).toEqual([...CONNECT, ...guarded(value("9:0:0"))]);
    const before = at.requests.length;
    for (const args of [
      ["source", "gain", "set", "--source", "hdmi", "--value", "2"],
      ["source", "gain", "set", "--source", "hdmi", "--value", "2", "--dry-run"],
      ["source", "gain", "get", "--source", "hdmi"],
    ]) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe("unsupported_operation");
    }
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
  });

  it("refuse a source no model has before looking for a device (F03-G)", async () => {
    const at = await unit();
    for (const text of ["usb-daw", "AUX", "", "usb-daw-13-14"]) {
      const result = await urx(["source", "gain", "get", "--source", text, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, text).toBe("invalid_input");
    }
    const message = JSON.parse((await urx(["source", "gain", "set", "--source", "x", "--value", "1", "--json"], at.listPort)).stdout);
    expect(message.error.message).toBe(
      "--source takes aux, sd-playback, usb-daw-1-2, usb-daw-3-4, usb-daw-5-6, usb-daw-7-8, usb-daw-9-10, usb-daw-11-12, usb-main-a, usb-main-b, usb-main-c, usb-sub or hdmi.",
    );
    expect(message.data).toMatchObject({ target: null, requested: { value: 1, state: "finite", unit: "dB" }, outcome: "not_sent" });
    expect(at.requests).toEqual([]);
  });
});

describe("the channel source, pair, name, color and Rec Point settings (F03-I, F03-J, F03-K, F03-R)", () => {
  const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;
  const parameterRequests = (requests: readonly string[]) => requests.filter((line) => line.includes("/vd/parameters/"));

  it("write a stereo channel side's input port at that side's address, a mono channel's at its own, and read them back (F03-I-A)", async () => {
    const at = await unit({ parameters: { "209:0:0": 4294967295, "22:0:0": 0 } });
    const set = await urx(["channel", "source", "set", "--channel", "5", "--side", "left", "--value", "usb-main-a-right", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({ target: { channel: 5, side: "left" }, requested: "usb-main-a-right", planned: "usb-main-a-right", outcome: "accepted" });
    expect(at.requests).toEqual([...CONNECT, ...guarded(value("209:0:0"))]);
    expect((await urx(["channel", "source", "get", "--channel", "5", "--side", "left"], at.listPort)).stdout).toMatch(/^channel 5 left: usb-main-a-right \(observed/);
    expect((await urx(["channel", "source", "get", "--channel", "1"], at.listPort)).stdout).toMatch(/^channel 1: input-1 \(observed/);
    expect((await urx(["channel", "source", "set", "--channel", "1", "--value", "none"], at.listPort)).stdout).toBe("channel 1: none accepted\n");
    expect((await urx(["channel", "source", "get", "--channel", "1", "--json"], at.listPort)).stdout).toMatch(/"reading":\{"value":"none"/);
  });

  it("refuse an input port the model lacks as unsupported, and one no model has before looking for a device (F03-I-A)", async () => {
    const at = await unit();
    const absent = await urx(["channel", "source", "set", "--channel", "1", "--value", "hdmi-left", "--json"], at.listPort);
    expect(JSON.parse(absent.stdout).error.code).toBe("unsupported_operation");
    expect(parameterRequests(at.requests)).toEqual([]);
    const before = at.requests.length;
    for (const text of ["aux", "usb-daw-13", "input-5", "", "NONE"]) {
      const result = await urx(["channel", "source", "set", "--channel", "1", "--value", text, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, text).toBe("invalid_input");
    }
    expect(at.requests.slice(before)).toEqual([]);
  });

  it("read a pair's link and write it and its PAN or balance mode at its first channel, refusing its second channel and a stereo channel (F03-J-B)", async () => {
    const at = await unit({ parameters: { "23:0:0": 1, "23:0:2": 1, "891:0:2": 0 } });
    expect((await urx(["channel", "stereo-link", "get", "--channel", "1"], at.listPort)).stdout).toMatch(/^channel 1: on \(observed/);
    // One write of the link, at the pair's first channel only (urx-device v0.9.0).
    const unlink = await urx(["channel", "stereo-link", "set", "--channel", "3", "--value", "off", "--json"], at.listPort);
    expect(JSON.parse(unlink.stdout).data).toMatchObject({ target: { channel: 3 }, planned: false, outcome: "accepted" });
    expect(at.requests.slice(-4)).toEqual(guarded(value("23:0:2")));
    const set = await urx(["channel", "pan-mode", "set", "--channel", "3", "--value", "balance", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({ target: { channel: 3 }, planned: "balance", outcome: "accepted" });
    expect(at.requests.slice(-4)).toEqual(guarded(value("891:0:2")));
    expect((await urx(["channel", "pan-mode", "get", "--channel", "3"], at.listPort)).stdout).toMatch(/^channel 3: balance \(observed/);
    const before = at.requests.length;
    for (const [args, code] of [
      [["channel", "pan-mode", "set", "--channel", "2", "--value", "pan"], "invalid_input"],
      [["channel", "stereo-link", "get", "--channel", "4"], "invalid_input"],
      [["channel", "stereo-link", "set", "--channel", "4", "--value", "on"], "invalid_input"],
      [["channel", "stereo-link", "set", "--channel", "5", "--value", "on"], "unsupported_operation"],
      [["channel", "pan-mode", "get", "--channel", "5"], "unsupported_operation"],
    ] as const) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe(code);
    }
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
    // A pair takes no side.
    for (const args of [
      ["channel", "stereo-link", "set", "--channel", "1", "--value", "on", "--side", "left"],
      ["channel", "pan-mode", "get", "--channel", "1", "--side", "left"],
    ]) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(result.exit, args.join(" ")).toBe(2);
    }
  });

  it("write a name exactly as given, an empty one and its spaces included, and show it quoted (F03-K-A)", async () => {
    const at = await unit({ parameters: { "18:0:0": "Vox", "206:0:0": "" } });
    const set = await urx(["channel", "name", "set", "--channel", "1", "--value", "Lead ", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({ target: { channel: 1 }, requested: "Lead ", planned: "Lead ", outcome: "accepted" });
    expect(at.requests).toEqual([...CONNECT, ...guarded(value("18:0:0"))]);
    const read = await urx(["channel", "name", "get", "--channel", "1", "--json"], at.listPort);
    expect(JSON.parse(read.stdout).data.reading).toMatchObject({ value: "Lead ", name_kind: "text", preset_index: null });
    expect((await urx(["channel", "name", "get", "--channel", "1"], at.listPort)).stdout).toMatch(/^channel 1: "Lead " \(observed/);
    // An empty name is a name; a stereo channel has one at its own address.
    expect((await urx(["channel", "name", "set", "--channel", "5", "--value="], at.listPort)).stdout).toBe('channel 5: "" accepted\n');
    expect((await urx(["channel", "name", "get", "--channel", "5"], at.listPort)).stdout).toMatch(/^channel 5: "" \(observed/);
    // A quote and a backslash are escaped for a person, and kept as they are in JSON.
    expect((await urx(["channel", "name", "set", "--channel", "1", "--value", 'a"b\\c'], at.listPort)).stdout).toBe('channel 1: "a\\"b\\\\c" accepted\n');
    expect(JSON.parse((await urx(["channel", "name", "get", "--channel", "1", "--json"], at.listPort)).stdout).data.reading.value).toBe('a"b\\c');
  });

  it("read a preset name as its index, and a name with a control character escaped (F03-K-A)", async () => {
    const at = await unit({ parameters: { "18:0:0": 3, "18:0:1": "a\u0007b" } });
    const preset = await urx(["channel", "name", "get", "--channel", "1", "--json"], at.listPort);
    expect(JSON.parse(preset.stdout).data.reading).toMatchObject({ value: null, name_kind: "preset", preset_index: "3" });
    expect((await urx(["channel", "name", "get", "--channel", "1"], at.listPort)).stdout).toMatch(/^channel 1: Preset name \(index 3\) \(observed/);
    expect((await urx(["channel", "name", "get", "--channel", "2"], at.listPort)).stdout).toMatch(/^channel 2: "a\\x07b" \(observed/);
  });

  it("refuse a name longer than eight code points, or with a control character, sending no write (F03-K-A)", async () => {
    const at = await unit();
    for (const text of ["123456789", "a\u0001", "ab\u0085"]) {
      const result = await urx(["channel", "name", "set", "--channel", "1", "--value", text, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, JSON.stringify(text)).toBe("invalid_input");
      expect(JSON.parse(result.stdout).data.requested).toBe(text);
    }
    // Eight code points, one of them outside the BMP, are a name.
    const eight = await urx(["channel", "name", "set", "--channel", "1", "--value", "\u{1F3B5}ボーカル123", "--dry-run", "--json"], at.listPort);
    expect(JSON.parse(eight.stdout).data).toMatchObject({ planned: "\u{1F3B5}ボーカル123", outcome: "not_sent" });
    expect(parameterRequests(at.requests).filter((line) => !line.includes("895:0:0"))).toEqual([]);
  });

  it("write and read a color by its token (F03-K-A)", async () => {
    const at = await unit({ parameters: { "208:0:1": 10 } });
    expect((await urx(["channel", "color", "get", "--channel", "7"], at.listPort)).stdout).toMatch(/^channel 7: off \(observed/);
    expect((await urx(["channel", "color", "set", "--channel", "7", "--value", "light-green"], at.listPort)).stdout).toBe("channel 7: light-green accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("208:0:1")));
    expect((await urx(["channel", "color", "get", "--channel", "7"], at.listPort)).stdout).toMatch(/^channel 7: light-green \(observed/);
  });

  it("write a Rec Point a mono channel has, read a stereo channel's, and refuse a stage outside a stereo channel's set as invalid (F03-R)", async () => {
    const at = await unit({ parameters: { "137:0:0": 0, "264:0:0": 4 } });
    expect((await urx(["channel", "rec-point", "set", "--channel", "1", "--value", "pre-insert-fx"], at.listPort)).stdout).toBe("channel 1: pre-insert-fx accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("137:0:0")));
    expect((await urx(["channel", "rec-point", "get", "--channel", "5"], at.listPort)).stdout).toMatch(/^channel 5: pre-fader \(observed/);
    const before = at.requests.length;
    // A stage outside the target's set is invalid input (F03-R), told once the model gives the channel's kind.
    const lacking = await urx(["channel", "rec-point", "set", "--channel", "5", "--value", "pre-gate", "--json"], at.listPort);
    expect(JSON.parse(lacking.stdout)).toMatchObject({ data: { requested: "pre-gate", planned: null, outcome: "not_sent" }, error: { code: "invalid_input" } });
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
    const unknown = at.requests.length;
    expect(JSON.parse((await urx(["channel", "rec-point", "set", "--channel", "5", "--value", "post-fader", "--json"], at.listPort)).stdout).error.code).toBe("invalid_input");
    expect(at.requests.slice(unknown)).toEqual([]);
  });
});

describe("the sends and buses (F05-S, F05-B)", () => {
  const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;
  const parameterRequests = (requests: readonly string[]) => requests.filter((line) => line.includes("/vd/parameters/"));

  it("write a channel's send to FX at the send's own address, and read it back with the send as its target (F05-S-A)", async () => {
    const at = await unit({ parameters: { "198:0:2": 0 } });
    const set = await urx(["send", "level", "set", "--source", "channel-3", "--destination", "fx-2", "--value=-12.005", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({
      target: { source: "channel-3", destination: "fx-2" },
      requested: { value: -12.005, state: "finite", unit: "dB" },
      planned: { value: -12.01, state: "finite", unit: "dB" },
      outcome: "accepted",
    });
    expect(at.requests).toEqual([...CONNECT, ...guarded(value("198:0:2"))]);
    expect((await urx(["send", "level", "get", "--source", "channel-3", "--destination", "fx-2"], at.listPort)).stdout).toMatch(/^send channel-3 to fx-2: -12.01 dB \(observed/);
  });

  it("read a send to a MIX, and write it only where its write is defined (F05-S-A)", async () => {
    const at = await unit({ parameters: { "158:0:0": -32768, "151:0:0": 1 } });
    expect((await urx(["send", "level", "get", "--source", "channel-1", "--destination", "mix-2"], at.listPort)).stdout).toMatch(/^send channel-1 to mix-2: -inf dB \(observed/);
    expect((await urx(["send", "tap", "get", "--source", "channel-1", "--destination", "mix-1"], at.listPort)).stdout).toMatch(/^send channel-1 to mix-1: pre \(observed/);
    // A send's write to a MIX is one write at its representative on every model (F03-G).
    expect((await urx(["send", "level", "set", "--source", "channel-1", "--destination", "mix-2", "--value", "0"], at.listPort)).stdout).toBe(
      "send channel-1 to mix-2: 0 dB accepted\n",
    );
    expect(at.requests.slice(-4)).toEqual(guarded(value("158:0:0")));
    const before = at.requests.length;
    // A send from a channel to FX has no pan, and its tap has no write.
    for (const args of [
      ["send", "pan", "get", "--source", "channel-1", "--destination", "fx-1"],
      ["send", "tap", "set", "--source", "channel-1", "--destination", "fx-1", "--value", "post"],
      // A bus that is no send's source or destination.
      ["send", "on", "get", "--source", "mix-1", "--destination", "fx-1"],
      ["send", "on", "get", "--source", "channel-1", "--destination", "stereo"],
    ]) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe("unsupported_operation");
    }
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
    await at.close();
    peer = undefined;
    const small = await unit({ model: "URX22", parameters: { "148:0:0": 0 } });
    expect((await urx(["send", "on", "set", "--source", "channel-1", "--destination", "mix-1", "--value", "on"], small.listPort)).stdout).toBe("send channel-1 to mix-1: on accepted\n");
    expect(small.requests).toEqual([...CONNECT, ...guarded(value("148:0:0"))]);
    // A channel this model lacks.
    const lacking = await urx(["send", "on", "get", "--source", "channel-11", "--destination", "fx-1", "--json"], small.listPort);
    expect(JSON.parse(lacking.stdout).error.code).toBe("unsupported_operation");
    expect(parameterRequests(small.requests)).toEqual(parameterRequests(guarded(value("148:0:0"))));
  });

  it("refuse a send token no rule names before looking for a device (F05-S-A)", async () => {
    const at = await unit();
    for (const [args, message] of [
      [["--source", "channel-13", "--destination", "mix-1"], "--source takes channel-N, fx-1 or fx-2."],
      [["--source", "input-1", "--destination", "mix-1"], "--source takes channel-N, fx-1 or fx-2."],
      // A stereo channel's second number is no alias (C12).
      [["--source", "channel-6", "--destination", "mix-1"], "--source takes channel-N, fx-1 or fx-2."],
      [["--source", "channel-1", "--destination", "mix-3"], "--destination takes mix-1, mix-2, fx-1 or fx-2."],
      [["--source", "fx-1", "--destination", "MIX-1"], "--destination takes mix-1, mix-2, fx-1 or fx-2."],
    ] as const) {
      const result = JSON.parse((await urx(["send", "on", "set", ...args, "--value", "on", "--json"], at.listPort)).stdout);
      expect(result.error, args.join(" ")).toEqual({ code: "invalid_input", message });
      expect(result.data, args.join(" ")).toMatchObject({ target: null, requested: true, outcome: "not_sent" });
    }
    expect(at.requests).toEqual([]);
  });

  it("write and read a bus master fader and a MONITOR's on switch, at each bus's own address (F05-B-A, F08-M)", async () => {
    const at = await unit({ parameters: { "581:0:0": -32768, "723:0:1": 1 } });
    expect((await urx(["bus", "fader", "get", "--bus", "stereo"], at.listPort)).stdout).toMatch(/^bus stereo: -inf dB \(observed/);
    const set = await urx(["bus", "fader", "set", "--bus", "stereo", "--value=-6", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({ target: { bus: "stereo" }, planned: { value: -6, state: "finite", unit: "dB" }, outcome: "accepted" });
    expect(at.requests.slice(-4)).toEqual(guarded(value("581:0:0")));
    expect((await urx(["bus", "on", "set", "--bus", "monitor-2", "--value", "off"], at.listPort)).stdout).toBe("bus monitor-2: off accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("723:0:1")));
  });

  it("read and write a MIX type, and refuse a setting a bus does not have (F05-B-A)", async () => {
    const at = await unit({ parameters: { "587:0:2": 1, "333:0:0": "FX1" } });
    expect((await urx(["bus", "type", "get", "--bus", "mix-2"], at.listPort)).stdout).toMatch(/^bus mix-2: fixed \(observed/);
    // One write at the representative: the partner follows (F03-G).
    expect((await urx(["bus", "type", "set", "--bus", "mix-2", "--value", "vari"], at.listPort)).stdout).toBe("bus mix-2: vari accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("587:0:2")));
    const name = await urx(["bus", "name", "set", "--bus", "fx-1", "--value", "Reverb", "--json"], at.listPort);
    expect(JSON.parse(name.stdout).data).toMatchObject({ target: { bus: "fx-1" }, planned: "Reverb", outcome: "accepted" });
    expect(at.requests.slice(-4)).toEqual(guarded(value("333:0:0")));
    expect((await urx(["bus", "name", "get", "--bus", "fx-1"], at.listPort)).stdout).toMatch(/^bus fx-1: "Reverb" \(observed/);
    const before = at.requests.length;
    for (const args of [
      // STEREO has no Pan Link or type.
      ["bus", "pan-link", "get", "--bus", "stereo"],
      ["bus", "type", "get", "--bus", "fx-1"],
    ]) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe("unsupported_operation");
    }
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
  });

  it("write a MIX 1/2 name and color at the representative and then the partner instance, each a step (F05-B-A, O11)", async () => {
    const at = await unit();
    const name = await urx(["bus", "name", "set", "--bus", "mix-1", "--value", "Mon", "--json"], at.listPort);
    expect(name.exit).toBe(0);
    expect(JSON.parse(name.stdout).data.steps).toEqual(
      ["instance-1", "instance-2"].map((component) => ({ setting: "bus.name", target: { bus: "mix-1" }, component, requested: "Mon", planned: "Mon", outcome: "accepted", error: null })),
    );
    const [regist, lock, , unregist] = guarded(value("584:0:0"));
    expect(at.requests.slice(-5)).toEqual([regist, lock, value("584:0:0"), value("584:0:1"), unregist]);
    expect((await urx(["bus", "color", "set", "--bus", "mix-2", "--value", "cyan"], at.listPort)).stdout).toBe("bus mix-2 instance-1: cyan accepted\nbus mix-2 instance-2: cyan accepted\n");
    expect(at.requests.slice(-5)).toEqual([regist, lock, value("586:0:2"), value("586:0:3"), unregist]);
    const dry = await urx(["bus", "name", "set", "--bus", "mix-2", "--value", "Mon", "--dry-run"], at.listPort);
    expect(dry.stdout).toBe('bus mix-2 instance-1: "Mon" would be sent; nothing was sent (dry run)\nbus mix-2 instance-2: "Mon" would be sent; nothing was sent (dry run)\n');
    expect(at.requests.slice(-1)).toEqual([unregist]);
    expect(at.requests.filter((line) => line.includes("584:0:2") || line.includes("584:0:3"))).toEqual([]);
  });

  it("keep the representative's accepted write when the partner's is refused, with exit 6, and send no partner after a refused representative (O11, E1)", async () => {
    const at = await unit({ writeResponses: { "/vd/parameters/584:0:3": 400 } });
    const partial = await urx(["bus", "name", "set", "--bus", "mix-2", "--value", "Mon", "--json"], at.listPort);
    expect(partial.exit).toBe(6);
    const result = JSON.parse(partial.stdout);
    expect(result.data.steps.map((step: { component: string; outcome: string; error: { code: string } | null }) => [step.component, step.outcome, step.error?.code ?? null])).toEqual([
      ["instance-1", "accepted", null],
      ["instance-2", "rejected", "device_rejected"],
    ]);
    expect(result.error.code).toBe("device_rejected");
    await at.close();
    peer = undefined;
    const refused = await unit({ writeResponses: { "/vd/parameters/586:0:0": 400 } });
    const first = await urx(["bus", "color", "set", "--bus", "mix-1", "--value", "red", "--json"], refused.listPort);
    expect(first.exit).toBe(4);
    expect(JSON.parse(first.stdout).data.steps.map((step: { outcome: string }) => step.outcome)).toEqual(["rejected", "not_sent"]);
    expect(refused.requests.filter((line) => line.includes("586:0:1"))).toEqual([]);
  });

  it("refuse a bus token no rule names before looking for a device, and assign a channel to STEREO (F05-B-A)", async () => {
    const at = await unit({ parameters: { "269:0:0": 0 } });
    const unknown = JSON.parse((await urx(["bus", "on", "get", "--bus", "aux", "--json"], at.listPort)).stdout);
    expect(unknown.error).toEqual({ code: "invalid_input", message: "--bus takes stereo, mix-1, mix-2, fx-1, fx-2, stream, monitor-1 or monitor-2." });
    expect(at.requests).toEqual([]);
    expect((await urx(["channel", "stereo-assign", "set", "--channel", "5", "--value", "on"], at.listPort)).stdout).toBe("channel 5: on accepted\n");
    expect(at.requests).toEqual([...CONNECT, ...guarded(value("269:0:0"))]);
  });
});

describe("the Insert-FX and FX return types (F06-I, F06-F)", () => {
  const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;
  const parameterRequests = (requests: readonly string[]) => requests.filter((line) => line.includes("/vd/parameters/"));

  it("write and read a mono channel's Insert-FX effect and on switch at their own addresses, none included (F06-I-A)", async () => {
    const at = await unit({ parameters: { "135:0:0": 4294967295, "134:0:1": 1 } });
    expect((await urx(["channel", "insert-fx", "type", "get", "--channel", "1"], at.listPort)).stdout).toMatch(/^channel 1: none \(observed/);
    const set = await urx(["channel", "insert-fx", "type", "set", "--channel", "1", "--value", "pitch-fix", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({ target: { channel: 1 }, requested: "pitch-fix", planned: "pitch-fix", outcome: "accepted" });
    expect(at.requests.slice(-8)).toEqual([...CONNECT, ...guarded(value("135:0:0"))]);
    expect((await urx(["channel", "insert-fx", "type", "get", "--channel", "1"], at.listPort)).stdout).toMatch(/^channel 1: pitch-fix \(observed/);
    expect((await urx(["channel", "insert-fx", "on", "set", "--channel", "2", "--value", "off"], at.listPort)).stdout).toBe("channel 2: off accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("134:0:1")));
  });

  it("refuse an effect a target lacks, a stereo channel and a bus without the setting as unsupported, and an unknown effect before any request (F06-I-A)", async () => {
    const at = await unit();
    for (const args of [
      ["channel", "insert-fx", "type", "set", "--channel", "1", "--value", "multi-band-comp"],
      ["channel", "insert-fx", "type", "get", "--channel", "5"],
      ["bus", "insert-fx", "type", "set", "--bus", "stereo", "--value", "clean"],
      ["bus", "insert-fx", "type", "get", "--bus", "fx-1"],
    ]) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe("unsupported_operation");
    }
    expect(parameterRequests(at.requests)).toEqual([]);
    // A MIX bus's selection and on are one write at the representative on every model (F03-G).
    expect((await urx(["bus", "insert-fx", "type", "set", "--bus", "mix-1", "--value", "compander-h"], at.listPort)).stdout).toBe("bus mix-1: compander-h accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("671:0:0")));
    expect((await urx(["bus", "insert-fx", "on", "set", "--bus", "mix-2", "--value", "on"], at.listPort)).stdout).toBe("bus mix-2: on accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("670:0:2")));
    const before = at.requests.length;
    for (const text of ["reverb", "Clean", "", "1793"]) {
      const result = await urx(["channel", "insert-fx", "type", "set", "--channel", "1", "--value", text, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, text).toBe("invalid_input");
    }
    expect(at.requests.slice(before)).toEqual([]);
  });

  it("write and read a bus's Insert-FX effect (F06-I-A)", async () => {
    const at = await unit({ parameters: { "578:0:0": 1793 } });
    expect((await urx(["bus", "insert-fx", "type", "get", "--bus", "stereo"], at.listPort)).stdout).toMatch(/^bus stereo: compander-h \(observed/);
    expect((await urx(["bus", "insert-fx", "type", "set", "--bus", "stereo", "--value", "multi-band-comp"], at.listPort)).stdout).toBe("bus stereo: multi-band-comp accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("578:0:0")));
  });

  it("write and read an FX bus's effect type from its own menu, refusing the other bus's (F06-F-A)", async () => {
    const at = await unit({ parameters: { "679:0:0": 1025, "683:0:0": 1024 } });
    expect((await urx(["bus", "fx", "type", "get", "--bus", "fx-1"], at.listPort)).stdout).toMatch(/^bus fx-1: ping-pong \(observed/);
    expect((await urx(["bus", "fx", "type", "set", "--bus", "fx-2", "--value", "rev-r3-room"], at.listPort)).stdout).toBe("bus fx-2: rev-r3-room accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("683:0:0")));
    expect((await urx(["bus", "fx", "type", "get", "--bus", "fx-2"], at.listPort)).stdout).toMatch(/^bus fx-2: rev-r3-room \(observed/);
    const before = at.requests.length;
    for (const args of [
      ["bus", "fx", "type", "set", "--bus", "fx-2", "--value", "rev-x-hall"],
      ["bus", "fx", "type", "set", "--bus", "fx-1", "--value", "rev-r3-plate"],
      ["bus", "fx", "type", "get", "--bus", "stereo"],
    ]) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe("unsupported_operation");
    }
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
    // An FX menu has no none.
    const none = at.requests.length;
    expect(JSON.parse((await urx(["bus", "fx", "type", "set", "--bus", "fx-1", "--value", "none", "--json"], at.listPort)).stdout).error.code).toBe("invalid_input");
    expect(at.requests.slice(none)).toEqual([]);
  });
});

describe("the Insert-FX parameters (F06-P-A, F06-G-A, F06-T-A, F06-M-A)", () => {
  const get = (uri: string) => `<id-a> get /vd/parameters/${uri}`;
  const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;
  const parameterRequests = (requests: readonly string[]) => requests.filter((line) => line.includes("/vd/parameters/"));
  const input = ["channel", "insert-fx", "parameter"];
  const output = ["bus", "insert-fx", "parameter"];
  // URX44's input selectors, CH 1 to CH 4, and the output selectors, stereo, mix-1 and mix-2, in check order.
  const INPUTS = ["135:0:0", "135:0:1", "135:0:2", "135:0:3"];
  const OUTPUTS = ["578:0:0", "671:0:0", "671:0:2"];
  // Every selector at none.
  const NONE = Object.fromEntries([...INPUTS, ...OUTPUTS].map((at) => [at, 4294967295]));

  it("read a parameter after the target's selector and every other input's, at the engine's slot (F06-P-A)", async () => {
    const at = await unit({ parameters: { ...NONE, "135:0:0": 256, "697:0:9": 55 } });
    const read = JSON.parse((await urx([...input, "get", "--channel", "1", "--effect", "clean", "--parameter", "bass", "--json"], at.listPort)).stdout);
    expect(read.data).toMatchObject({ target: { channel: 1, effect: "clean", parameter: "bass" }, reading: { value: 5.5, state: "finite", unit: null } });
    expect(at.requests).toEqual([...CONNECT, ...INPUTS.map(get), get("697:0:9")]);
    expect((await urx([...input, "get", "--channel", "1", "--effect", "clean", "--parameter", "bass"], at.listPort)).stdout).toMatch(/^channel 1 clean bass: 5.5 \(observed/);
  });

  it("write a band parameter once at its band's slot, after every output's selector, under the guard (F06-P-A, F06-M-A)", async () => {
    const at = await unit({ parameters: { ...NONE, "578:0:0": 1792 } });
    const args = [...output, "set", "--bus", "stereo", "--effect", "multi-band-comp", "--parameter", "attack", "--band", "mid", "--value", "1"];
    const set = JSON.parse((await urx([...args, "--json"], at.listPort)).stdout);
    expect(set.data).toMatchObject({ target: { bus: "stereo", effect: "multi-band-comp", parameter: "attack", band: "mid" }, planned: { value: 1, state: "finite", unit: "ms" }, outcome: "accepted" });
    expect(at.requests.slice(CONNECT.length)).toEqual([
      `<id-a> post ${LOCK}?operation=regist`,
      get("895:0:0"),
      ...OUTPUTS.map(get),
      value("693:0:13"),
      `<id-a> post ${LOCK}?operation=unregist`,
    ]);
    expect((await urx(args, at.listPort)).stdout).toBe("bus stereo multi-band-comp attack band mid: 1 ms accepted\n");
    // A dry run makes the same reads and sends no write.
    const before = at.requests.length;
    const dry = JSON.parse((await urx([...args, "--json", "--dry-run"], at.listPort)).stdout);
    expect(dry.data).toMatchObject({ mode: "dry_run", planned: { value: 1, unit: "ms" }, outcome: "not_sent" });
    expect(parameterRequests(at.requests.slice(before))).toEqual([`<id-a> post ${LOCK}?operation=regist`, get("895:0:0"), ...OUTPUTS.map(get), `<id-a> post ${LOCK}?operation=unregist`]);
  });

  it("share an engine between holders of one layout, and refuse another layout or another type before the engine (F06-P-A)", async () => {
    // Compander-H on CH 1 and Compander-S on CH 2 share one layout: the parameter is read.
    const shared = await unit({ parameters: { ...NONE, "135:0:0": 1793, "135:0:1": 1794, "689:0:10": -1200 } });
    const gain = [...input, "get", "--channel", "2", "--effect", "compander-s", "--parameter", "gain", "--json"];
    expect(JSON.parse((await urx(gain, shared.listPort)).stdout).data.reading).toMatchObject({ value: -12, state: "finite", unit: "dB" });
    await shared.close();
    peer = undefined;
    for (const [parameters, args, reads] of [
      // Clean on CH 1 and Crunch on CH 3: one Guitar engine, two layouts. The reads stop at the conflict.
      [{ "135:0:0": 256, "135:0:2": 257 }, [...input, "get", "--channel", "1", "--effect", "clean", "--parameter", "bass"], INPUTS.slice(0, 3)],
      // A Compander on stereo and the Multi-band compressor on mix-2.
      [{ "578:0:0": 1793, "671:0:2": 1792 }, [...output, "get", "--bus", "stereo", "--effect", "compander-h", "--parameter", "gain"], OUTPUTS],
      // CH 1 selects none: one read, and nothing at the engine.
      [{}, [...input, "get", "--channel", "1", "--effect", "clean", "--parameter", "bass"], INPUTS.slice(0, 1)],
      // mix-1 selects Compander-S, not Compander-H, though their layouts are the same.
      [{ "671:0:0": 1794 }, [...output, "set", "--bus", "mix-1", "--effect", "compander-h", "--parameter", "gain", "--value", "-3"], OUTPUTS.slice(1, 2)],
    ] as const) {
      const at = await unit({ parameters: { ...NONE, ...parameters } });
      const result = JSON.parse((await urx([...args, "--json"], at.listPort)).stdout);
      expect(result.error.code, args.join(" ")).toBe("precondition_failed");
      expect(parameterRequests(at.requests).filter((line) => line.startsWith("<id-a> get /vd/parameters/") && !line.endsWith("895:0:0")), args.join(" ")).toEqual(reads.map(get));
      expect(parameterRequests(at.requests).filter((line) => line.endsWith("?operation=value")), args.join(" ")).toEqual([]);
      await at.close();
      peer = undefined;
    }
  });

  it("refuse a holder, effect, parameter, band or value the domain lacks before any parameter request (F06-P-A, F06-T-A, F06-M-A)", async () => {
    const at = await unit({ parameters: NONE });
    for (const [args, code] of [
      // A stereo channel holds no Insert-FX parameter on URX44, nor does an FX bus.
      [[...input, "get", "--channel", "5", "--effect", "clean", "--parameter", "bass"], "unsupported_operation"],
      [[...output, "get", "--bus", "fx-1", "--effect", "compander-h", "--parameter", "gain"], "unsupported_operation"],
      // An effect of the other domain, and a parameter another effect has.
      [[...input, "get", "--channel", "1", "--effect", "multi-band-comp", "--parameter", "attack"], "unsupported_operation"],
      [[...output, "get", "--bus", "stereo", "--effect", "pitch-fix", "--parameter", "coarse"], "unsupported_operation"],
      [[...input, "get", "--channel", "1", "--effect", "clean", "--parameter", "gain"], "unsupported_operation"],
      [[...input, "set", "--channel", "1", "--effect", "clean", "--parameter", "gain", "--value", "5"], "unsupported_operation"],
      // A name no effect has, Pitch Fix's midi-mode included.
      [[...input, "get", "--channel", "1", "--effect", "pitch-fix", "--parameter", "midi-mode"], "invalid_input"],
      [[...input, "get", "--channel", "1", "--effect", "reverb", "--parameter", "bass"], "invalid_input"],
      [[...input, "get", "--channel", "x", "--effect", "clean", "--parameter", "bass"], "invalid_input"],
      // A band parameter without its band, a band on a parameter without bands, and a band no parameter has.
      [[...output, "get", "--bus", "stereo", "--effect", "multi-band-comp", "--parameter", "attack"], "invalid_input"],
      [[...output, "get", "--bus", "stereo", "--effect", "multi-band-comp", "--parameter", "out-gain", "--band", "low"], "invalid_input"],
      [[...output, "get", "--bus", "stereo", "--effect", "multi-band-comp", "--parameter", "attack", "--band", "top"], "invalid_input"],
      // A value outside the parameter's range, and a fractional MIDI note.
      [[...input, "set", "--channel", "1", "--effect", "clean", "--parameter", "bass", "--value", "11"], "invalid_input"],
      [[...input, "set", "--channel", "1", "--effect", "pitch-fix", "--parameter", "limit-low", "--value", "60.5"], "invalid_input"],
    ] as const) {
      const result = JSON.parse((await urx([...args, "--json"], at.listPort)).stdout);
      expect(result.error.code, args.join(" ")).toBe(code);
    }
    expect(parameterRequests(at.requests)).toEqual([]);
    // A channel no model has as a mono channel is refused by its kind on the connected model, whatever the value:
    // CH 5 is stereo on every model, CH 11 is URX44's stereo channel and no URX22 channel, CH 6 is no channel's
    // first number. A mono channel's value is still checked.
    for (const [channel, parameter, text, code] of [
      ["5", "bass", "5", "unsupported_operation"],
      ["5", "bass", "on", "unsupported_operation"],
      ["11", "gate", "1", "unsupported_operation"],
      ["6", "modulation", "chorus", "invalid_input"],
      ["1", "bass", "on", "invalid_input"],
    ] as const) {
      const result = JSON.parse((await urx([...input, "set", "--channel", channel, "--effect", "clean", "--parameter", parameter, "--value", text, "--json"], at.listPort)).stdout);
      expect(result.error.code, `${channel} ${parameter} ${text}`).toBe(code);
    }
    // Likewise every setting of one kind of channel: a mono channel's, a stereo channel's and a mono pair's.
    for (const args of [
      ["channel", "comp", "on", "set", "--channel", "5", "--value", "maybe"],
      ["channel", "insert-fx", "type", "set", "--channel", "7", "--value", "reverb"],
      ["channel", "ducker", "on", "set", "--channel", "1", "--value", "maybe"],
      ["channel", "stereo-link", "set", "--channel", "5", "--value", "maybe"],
      ["channel", "ssmcs", "eq", "band", "gain", "set", "--channel", "9", "--band", "low", "--value", "maybe"],
    ]) {
      expect(JSON.parse((await urx([...args, "--json"], at.listPort)).stdout).error.code, args.join(" ")).toBe("unsupported_operation");
    }
    expect(parameterRequests(at.requests)).toEqual([]);
    // A channel command takes no --band.
    expect((await urx([...input, "get", "--channel", "1", "--effect", "clean", "--parameter", "bass", "--band", "low"], at.listPort)).exit).toBe(2);
  });
});

describe("the FX return parameters (F06-F, F06-V)", () => {
  const get = (uri: string) => `<id-a> get /vd/parameters/${uri}`;
  const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;
  const parameterRequests = (requests: readonly string[]) => requests.filter((line) => line.includes("/vd/parameters/"));
  const reverb = ["bus", "fx", "parameter"];
  const hall = ["--bus", "fx-1", "--effect", "rev-x-hall", "--parameter", "reverb-time"];

  it("read a REV-X Reverb Time in seconds after reading the type and the Room Size (F06-F-A)", async () => {
    const at = await unit({ parameters: { "679:0:0": 0, "681:0:12": 0, "681:0:7": 24 } });
    const read = await urx([...reverb, "get", ...hall, "--json"], at.listPort);
    expect(JSON.parse(read.stdout).data).toMatchObject({
      target: { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" },
      reading: { value: 0.927, state: "finite", unit: "s" },
    });
    expect(at.requests).toEqual([...CONNECT, get("679:0:0"), get("681:0:12"), get("681:0:7")]);
    expect((await urx([...reverb, "get", ...hall], at.listPort)).stdout).toMatch(/^bus fx-1 rev-x-hall reverb-time: 0.927 s \(observed/);
  });

  it("write a parameter once the type read finds the expected effect, at the bus's own array (F06-F-A)", async () => {
    const at = await unit({ parameters: { "683:0:0": 1024, "685:0:7": 0 } });
    const set = await urx([...reverb, "set", "--bus", "fx-2", "--effect", "mono-delay", "--parameter", "feedback", "--value=-20", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({ planned: { value: -20, state: "finite", unit: "%" }, outcome: "accepted" });
    expect(at.requests.slice(CONNECT.length)).toEqual([
      `<id-a> post /vd/parameters/895:0:0?operation=regist`,
      get("895:0:0"),
      get("683:0:0"),
      value("685:0:7"),
      `<id-a> post /vd/parameters/895:0:0?operation=unregist`,
    ]);
  });

  it("refuse a parameter when the bus has another effect, touching nothing at the parameter (F06-F-A)", async () => {
    const at = await unit({ parameters: { "679:0:0": 1, "681:0:7": 24 } });
    const result = await urx([...reverb, "get", ...hall, "--json"], at.listPort);
    expect(JSON.parse(result.stdout).error.code).toBe("precondition_failed");
    expect(parameterRequests(at.requests)).toEqual([get("679:0:0")]);
  });

  it("read a filter's THRU as its own state, shown alone (F06-V-B)", async () => {
    const at = await unit({ parameters: { "683:0:0": 1024, "685:0:9": 0 } });
    const args = [...reverb, "get", "--bus", "fx-2", "--effect", "mono-delay", "--parameter", "hpf"];
    expect(JSON.parse((await urx([...args, "--json"], at.listPort)).stdout).data.reading).toMatchObject({ value: null, state: "thru", unit: "Hz" });
    expect((await urx(args, at.listPort)).stdout).toMatch(/^bus fx-2 mono-delay hpf: thru \(observed/);
  });

  it("refuse a combination the effect or bus lacks as unsupported, and a time outside the effect's range, before any parameter request (F06-F-A)", async () => {
    const at = await unit();
    for (const [args, code] of [
      [[...reverb, "get", "--bus", "fx-2", "--effect", "rev-x-hall", "--parameter", "reverb-time"], "unsupported_operation"],
      [[...reverb, "get", "--bus", "fx-1", "--effect", "mono-delay", "--parameter", "room-size"], "unsupported_operation"],
      // A value for a parameter the effect lacks still reaches urx-device, which tells the combination is unsupported.
      [[...reverb, "set", "--bus", "fx-1", "--effect", "mono-delay", "--parameter", "room-size", "--value", "5"], "unsupported_operation"],
      [[...reverb, "get", "--bus", "stereo", "--effect", "mono-delay", "--parameter", "bpm"], "unsupported_operation"],
      [[...reverb, "set", ...hall, "--value", "31.5"], "invalid_input"],
    ] as const) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe(code);
    }
    expect(parameterRequests(at.requests)).toEqual([]);
  });

  it("refuse a target no model has as unsupported whatever its value, and a value its own rule lacks as invalid (F06-F-A, F05-S-A, F05-B-A)", async () => {
    const at = await unit();
    for (const args of [
      // An effect the bus does not offer, and a bus that is no FX bus: THRU is a value of other effects' HPF only.
      [...reverb, "set", "--bus", "fx-2", "--effect", "rev-x-hall", "--parameter", "hpf", "--value", "thru"],
      [...reverb, "set", "--bus", "stereo", "--effect", "rev-x-hall", "--parameter", "hpf", "--value", "thru", "--dry-run"],
      // A send no route has, and a bus the setting has no address on, with a value no rule reads.
      ["send", "pan", "set", "--source", "channel-1", "--destination", "fx-1", "--value", "abc"],
      ["send", "on", "set", "--source", "mix-1", "--destination", "fx-1", "--value", "maybe"],
      ["bus", "pan-link", "set", "--bus", "stereo", "--value", "maybe"],
      // A target every model reads but none writes (F03-G): a send tap to FX.
      ["send", "tap", "set", "--source", "channel-1", "--destination", "fx-1", "--value", "maybe"],
      ["send", "tap", "set", "--source", "channel-1", "--destination", "fx-1", "--value", "maybe", "--dry-run"],
    ]) {
      const result = JSON.parse((await urx([...args, "--json"], at.listPort)).stdout);
      expect(result.error.code, args.join(" ")).toBe("unsupported_operation");
      expect(result.data, args.join(" ")).toMatchObject({ requested: null, planned: null, outcome: "not_sent" });
    }
    expect(parameterRequests(at.requests)).toEqual([]);
    // Where the target is one some model has, a value its rule lacks is invalid before any request.
    const before = at.requests.length;
    for (const args of [
      [...reverb, "set", "--bus", "fx-1", "--effect", "rev-x-hall", "--parameter", "hpf", "--value", "thru"],
      ["send", "pan", "set", "--source", "channel-1", "--destination", "mix-1", "--value", "abc"],
      ["bus", "pan-link", "set", "--bus", "mix-1", "--value", "maybe"],
      // A write some model has: URX22's MIX on, a tap to a MIX, FX 1's and MIX 1's colors; and AUX's gain, whose value
      // urx-device checks before its unbound write (F03-G).
      ["bus", "on", "set", "--bus", "mix-1", "--value", "maybe"],
      ["send", "tap", "set", "--source", "channel-1", "--destination", "mix-1", "--value", "maybe"],
      ["bus", "color", "set", "--bus", "fx-1", "--value", "maybe"],
      ["bus", "color", "set", "--bus", "mix-1", "--value", "maybe"],
      ["source", "gain", "set", "--source", "aux", "--value", "abc"],
      // Sends to a MIX, which every model writes (F03-G).
      ["send", "on", "set", "--source", "fx-2", "--destination", "mix-2", "--value", "maybe"],
      ["send", "on", "set", "--source", "channel-3", "--destination", "mix-2", "--value", "maybe"],
    ]) {
      expect(JSON.parse((await urx([...args, "--json"], at.listPort)).stdout).error.code, args.join(" ")).toBe("invalid_input");
    }
    expect(at.requests.slice(before)).toEqual([]);
  });

  it("refuse a bus, effect or parameter no rule names before looking for a device, keeping the value asked for (F06-F-A)", async () => {
    const at = await unit();
    for (const [args, message] of [
      [["--bus", "aux", "--effect", "mono-delay", "--parameter", "bpm"], "--bus takes stereo, mix-1, mix-2, fx-1, fx-2, stream, monitor-1 or monitor-2."],
      [["--bus", "fx-1", "--effect", "reverb", "--parameter", "bpm"], "--effect takes rev-x-hall, rev-x-room, rev-x-plate, rev-r3-hall, rev-r3-room, rev-r3-plate, mono-delay or ping-pong."],
      [["--bus", "fx-1", "--effect", "mono-delay", "--parameter", "tempo"], expect.stringMatching(/^--parameter takes reverb-time, room-size, .* or note\.$/)],
    ] as const) {
      const result = JSON.parse((await urx([...reverb, "set", ...args, "--value", "120", "--json"], at.listPort)).stdout);
      expect(result.error, args.join(" ")).toEqual({ code: "invalid_input", message });
      expect(result.data, args.join(" ")).toMatchObject({ target: null, outcome: "not_sent" });
    }
    // Where the parameter is named, the value shows as every effect that has it reads it.
    const bpm = JSON.parse((await urx([...reverb, "set", "--bus", "fx-1", "--effect", "reverb", "--parameter", "bpm", "--value", "120", "--json"], at.listPort)).stdout);
    expect(bpm.data.requested).toEqual({ value: 120, state: "finite", unit: "bpm" });
    expect(at.requests).toEqual([]);
  });
});

describe("the output EQ, delay, MONITOR, PHONES and CUE settings (F07, F08)", () => {
  const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;
  const parameterRequests = (requests: readonly string[]) => requests.filter((line) => line.includes("/vd/parameters/"));

  it("write one side's GEQ at that side's address after one EQ type read, and read it back with the side in its target (F07-G-A)", async () => {
    const at = await unit({ parameters: { "497:0:0": 2, "543:0:1": 0, "894:0:2": 0 } });
    const set = await urx(["bus", "geq", "on", "set", "--bus", "stereo", "--side", "right", "--value", "on", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({ target: { bus: "stereo", side: "right" }, planned: true, outcome: "accepted" });
    // The GEQ is written only where the bus's EQ type is Flex12 GEQ, read just before.
    const [regist, lock, write, unregist] = guarded(value("543:0:1"));
    expect(at.requests).toEqual([...CONNECT, regist, lock, "<id-a> get /vd/parameters/497:0:0", write, unregist]);
    expect((await urx(["bus", "geq", "on", "get", "--bus", "stereo", "--side", "right"], at.listPort)).stdout).toMatch(/^bus stereo right: on \(observed/);
    expect((await urx(["bus", "geq", "limit", "get", "--bus", "mix-2", "--side", "left"], at.listPort)).stdout).toMatch(/^bus mix-2 left: plus-minus-15 \(observed/);
  });

  it("refuse a GEQ write while the bus's EQ type is PEQ, writing nothing (F07-G-A)", async () => {
    const at = await unit({ parameters: { "497:0:0": 0 } });
    const result = await urx(["bus", "geq", "link", "set", "--bus", "stereo", "--value", "left-to-right", "--json"], at.listPort);
    expect(JSON.parse(result.stdout).error.code).toBe("precondition_failed");
    expect(parameterRequests(at.requests).filter((line) => !line.includes("895:0:0"))).toEqual(["<id-a> get /vd/parameters/497:0:0"]);
  });

  it("write one PEQ band of a bus at its own address, and refuse a type at a middle band as unsupported (F07-P-A)", async () => {
    const at = await unit({ parameters: { "517:0:0": 0 } });
    const set = await urx(["bus", "peq", "band", "gain", "set", "--bus", "stereo", "--band", "high-mid", "--value", "-3.005", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({ target: { bus: "stereo", band: "high-mid" }, planned: { value: -3.01, state: "finite", unit: "dB" }, outcome: "accepted" });
    expect(at.requests).toEqual([...CONNECT, ...guarded(value("517:0:0"))]);
    expect((await urx(["bus", "peq", "band", "gain", "get", "--bus", "stereo", "--band", "high-mid"], at.listPort)).stdout).toMatch(/^bus stereo band high-mid: -3.01 dB \(observed/);
    const before = at.requests.length;
    for (const args of [
      ["bus", "peq", "band", "type", "get", "--bus", "stereo", "--band", "low-mid"],
      ["bus", "peq", "band", "type", "set", "--bus", "stereo", "--band", "high-mid", "--value", "peaking"],
      // FX has no output PEQ.
      ["bus", "peq", "band", "gain", "get", "--bus", "fx-1", "--band", "low"],
    ]) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe("unsupported_operation");
    }
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
    // A MIX PEQ write is one write at the representative on every model (F03-G).
    expect((await urx(["bus", "peq", "band", "gain", "set", "--bus", "mix-1", "--band", "low", "--value", "1"], at.listPort)).stdout).toBe("bus mix-1 band low: 1 dB accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("600:0:0")));
  });

  it("write a bus's PEQ 1-knob base gain at the representative alone, and refuse a bus with no PEQ (F07-P-B)", async () => {
    const at = await unit({ parameters: { "527:0:0": 0 } });
    const set = await urx(["bus", "peq", "one-knob", "base-gain", "set", "--bus", "stereo", "--band", "low", "--value", "-6", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({ target: { bus: "stereo", band: "low" }, planned: { value: -6, state: "finite", unit: "dB" }, outcome: "accepted" });
    expect(at.requests).toEqual([...CONNECT, ...guarded(value("527:0:0"))]);
    expect((await urx(["bus", "peq", "one-knob", "base-gain", "get", "--bus", "stereo", "--band", "low"], at.listPort)).stdout).toMatch(/^bus stereo band low: -6 dB \(observed/);
    // MIX 1 at y=0 and MIX 2 at y=2, one write each.
    for (const [bus, band, address] of [
      ["mix-1", "high", "635:0:0"],
      ["mix-2", "high-mid", "630:0:2"],
      ["stereo", "high", "542:0:0"],
    ] as const) {
      expect((await urx(["bus", "peq", "one-knob", "base-gain", "set", "--bus", bus, "--band", band, "--value", "2"], at.listPort)).stdout, address).toBe(`bus ${bus} band ${band}: 2 dB accepted\n`);
      expect(at.requests.slice(-4), address).toEqual(guarded(value(address)));
    }
    const before = at.requests.length;
    expect(JSON.parse((await urx(["bus", "peq", "one-knob", "base-gain", "get", "--bus", "fx-1", "--band", "low", "--json"], at.listPort)).stdout).error.code).toBe("unsupported_operation");
    expect(at.requests.slice(before).filter((line) => line.includes("/vd/parameters/"))).toEqual([]);
  });

  it("read and write an EQ type, and write the STREAMING delay time and a MONITOR's mono (F07-G-A, F07-D-A, F08-M-A)", async () => {
    const at = await unit({ parameters: { "497:0:0": 2, "708:0:0": 341, "722:0:1": 0 } });
    expect((await urx(["bus", "eq", "type", "get", "--bus", "stereo"], at.listPort)).stdout).toMatch(/^bus stereo: flex12-geq \(observed/);
    // STEREO's EQ type has one instance: one write.
    expect((await urx(["bus", "eq", "type", "set", "--bus", "stereo", "--value", "peq"], at.listPort)).stdout).toBe("bus stereo: peq accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("497:0:0")));
    expect((await urx(["bus", "delay", "time", "get", "--bus", "stream"], at.listPort)).stdout).toMatch(/^bus stream: 3.41 ms \(observed/);
    expect((await urx(["bus", "delay", "time", "set", "--bus", "stream", "--value", "12.345"], at.listPort)).stdout).toBe("bus stream: 12.34 ms accepted (requested 12.345 ms)\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("708:0:0")));
    expect((await urx(["bus", "mono", "set", "--bus", "monitor-2", "--value", "on"], at.listPort)).stdout).toBe("bus monitor-2: on accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("722:0:1")));
    const before = at.requests.length;
    expect(JSON.parse((await urx(["bus", "delay", "time", "get", "--bus", "stereo", "--json"], at.listPort)).stdout).error.code).toBe("unsupported_operation");
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
  });

  it("write a PHONES level by its output, and refuse an output without one (F08-M-A)", async () => {
    const at = await unit({ parameters: { "725:0:1": 25 } });
    const read = await urx(["output", "level", "get", "--output", "phones-2", "--json"], at.listPort);
    expect(JSON.parse(read.stdout).data).toMatchObject({ target: { output: "phones-2" }, reading: { value: 2.5, state: "finite", unit: null } });
    expect((await urx(["output", "level", "set", "--output", "phones-2", "--value", "0"], at.listPort)).stdout).toBe("output phones-2: 0 accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("725:0:1")));
    const before = at.requests.length;
    const main = await urx(["output", "level", "set", "--output", "main", "--value", "maybe", "--json"], at.listPort);
    expect(JSON.parse(main.stdout).error.code).toBe("unsupported_operation");
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
    const unknown = at.requests.length;
    const bad = JSON.parse((await urx(["output", "level", "get", "--output", "phones-3", "--json"], at.listPort)).stdout);
    expect(bad.error).toEqual({ code: "invalid_input", message: "--output takes main, line, usb-main-a, usb-main-b, usb-main-c, usb-sub, phones-1 or phones-2." });
    expect(at.requests.slice(unknown)).toEqual([]);
  });

  it("write a channel's and a bus's CUE, and the device-wide CUE mode with no target argument (F08-C-A)", async () => {
    const at = await unit({ parameters: { "897:0:0": 0 } });
    expect((await urx(["channel", "cue", "set", "--channel", "5", "--value", "on"], at.listPort)).stdout).toBe("channel 5: on accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("265:0:0")));
    expect((await urx(["bus", "cue", "set", "--bus", "stream", "--value", "off"], at.listPort)).stdout).toBe("bus stream: off accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("709:0:0")));
    const read = await urx(["cue", "mode", "get", "--json"], at.listPort);
    expect(JSON.parse(read.stdout).data).toMatchObject({ target: {}, reading: { value: "mix" } });
    expect((await urx(["cue", "mode", "set", "--value", "last"], at.listPort)).stdout).toBe("cue mode: last accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("897:0:0")));
    expect((await urx(["cue", "mode", "get", "--bus", "stereo", "--json"], at.listPort)).exit).toBe(2);
  });

  it("refuse a side or band the setting does not take, and a bus target no rule names, before any request (F07)", async () => {
    const at = await unit();
    for (const [args, message] of [
      [["bus", "geq", "on", "get", "--bus", "stereo", "--side", "up"], "--side takes left or right."],
      [["bus", "peq", "band", "q", "get", "--bus", "stereo", "--band", "mid"], "--band takes low, low-mid, high-mid or high."],
      [["bus", "geq", "limit", "get", "--bus", "aux", "--side", "left"], "--bus takes stereo, mix-1, mix-2, fx-1, fx-2, stream, monitor-1 or monitor-2."],
    ] as const) {
      expect(JSON.parse((await urx([...args, "--json"], at.listPort)).stdout).error, args.join(" ")).toEqual({ code: "invalid_input", message });
    }
    expect(at.requests).toEqual([]);
  });
});

describe("the routing sources and GEQ gain (F07-R, F08-M, F07-G)", () => {
  const get = (uri: string) => `<id-a> get /vd/parameters/${uri}`;
  const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;
  const parameterRequests = (requests: readonly string[]) => requests.filter((line) => line.includes("/vd/parameters/"));

  it("read an output's source as a pair or one side, and write it as a pair, left then right (F07-R-A, F07-R-B)", async () => {
    const at = await unit({ parameters: { "730:0:0": 256, "730:0:1": 257, "731:0:0": 256, "731:0:1": 290 } });
    const read = await urx(["output", "source", "get", "--output", "main", "--json"], at.listPort);
    expect(JSON.parse(read.stdout).data).toMatchObject({ target: { output: "main" }, reading: { value: "stereo" } });
    expect(parameterRequests(at.requests.slice(-2))).toEqual([get("730:0:0"), get("730:0:1")]);
    // Two sides that form no source in order read as split; one side alone reads as its lane.
    expect((await urx(["output", "source", "get", "--output", "line"], at.listPort)).stdout).toMatch(/^output line: split \(observed/);
    const side = await urx(["output", "source", "get", "--output", "line", "--side", "right", "--json"], at.listPort);
    expect(JSON.parse(side.stdout).data).toMatchObject({ target: { output: "line", side: "right" }, reading: { value: "mix-2-left" } });
    expect(parameterRequests(at.requests.slice(-1))).toEqual([get("731:0:1")]);
    // A write sends both sides, left first, under one guard: a mono pair in order, and a channel lane any source takes.
    expect((await urx(["output", "source", "set", "--output", "main", "--value", "channel-1-2"], at.listPort)).stdout).toBe("output main left: channel-1 accepted\noutput main right: channel-2 accepted\n");
    const [regist, lock, , unregist] = guarded(value("730:0:0"));
    expect(at.requests.slice(-5)).toEqual([regist, lock, value("730:0:0"), value("730:0:1"), unregist]);
    expect((await urx(["output", "source", "get", "--output", "main"], at.listPort)).stdout).toMatch(/^output main: channel-1-2 \(observed/);
    const json = JSON.parse((await urx(["output", "source", "set", "--output", "main", "--value", "mix-1", "--json"], at.listPort)).stdout);
    expect(json.data.steps.map((step: { component: string; planned: string; outcome: string }) => `${step.component} ${step.planned} ${step.outcome}`)).toEqual(["left mix-1-left accepted", "right mix-1-right accepted"]);
    // No model's source, split, a lane and a side are refused before any request.
    const before = at.requests.length;
    for (const [args, code] of [
      [["--value", "channel-6"], "invalid_input"],
      [["--value", "split"], "invalid_input"],
      [["--value", "stereo-left"], "invalid_input"],
      [["--side", "left", "--value", "stereo"], "invalid_input"],
    ] as const) {
      const run = await urx(["output", "source", "set", "--output", "main", ...args, "--json"], at.listPort);
      expect(run.stdout === "" ? "invalid_input" : JSON.parse(run.stdout).error.code, args.join(" ")).toBe(code);
    }
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
  });

  it("name the side a source pair's read stopped at, in a get and a watch (F07-R-B, O12)", async () => {
    for (const [side, key] of [["left", "730:0:0"], ["right", "730:0:1"]] as const) {
      const at = await unit({ parameters: { "730:0:0": 256, "730:0:1": 257 }, readResponses: { [`/vd/parameters/${key}`]: 400 } });
      const got = JSON.parse((await urx(["output", "source", "get", "--output", "main", "--json"], at.listPort)).stdout);
      expect(got, side).toMatchObject({ data: { reading: null, failed_component: side }, error: { code: "device_rejected" } });
      expect(parameterRequests(at.requests.slice(-2)).filter((line) => line.includes(" get ")), side).toEqual(side === "left" ? [get("730:0:0")] : [get("730:0:0"), get("730:0:1")]);
      const watched = (await urx(["output", "source", "watch", "--output", "main", "--json"], at.listPort)).stdout.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(watched.at(-1), side).toMatchObject({ type: "result", data: { reading: null, failed_component: side }, error: { code: "device_rejected" } });
      await at.close();
      peer = undefined;
    }
    const at = await unit({ parameters: { "730:0:0": 256, "730:0:1": 257 } });
    expect(JSON.parse((await urx(["output", "source", "get", "--output", "main", "--json"], at.listPort)).stdout).data).toMatchObject({ reading: { value: "stereo" }, failed_component: null });
  });

  it("refuse LINE's source on URX22, and write a bus's pair with that bus's own list (F08-M-A, F07-R-B)", async () => {
    const small = await unit({ model: "URX22" });
    for (const args of [["--output", "line"], ["--output", "line", "--side", "left"]]) {
      expect(JSON.parse((await urx(["output", "source", "get", ...args, "--json"], small.listPort)).stdout).error.code, args.join(" ")).toBe("unsupported_operation");
    }
    expect(parameterRequests(small.requests)).toEqual([]);
    await small.close();
    peer = undefined;
    const at = await unit({ parameters: { "719:0:0": 4294967295, "720:0:0": 4294967295 } });
    expect((await urx(["bus", "source", "get", "--bus", "monitor-1"], at.listPort)).stdout).toMatch(/^bus monitor-1: none \(observed/);
    expect((await urx(["bus", "source", "get", "--bus", "monitor-1", "--side", "right"], at.listPort)).stdout).toMatch(/^bus monitor-1 right: none \(observed/);
    expect((await urx(["bus", "source", "set", "--bus", "monitor-1", "--value", "monitor-2"], at.listPort)).stdout).toBe("bus monitor-1 left: monitor-2-left accepted\nbus monitor-1 right: monitor-2-right accepted\n");
    const before = at.requests.length;
    // A MONITOR takes no source of its own, and STREAMING only STEREO and MIX 1/2.
    for (const [bus, source] of [["monitor-1", "monitor-1"], ["stream", "channel-1"], ["stream", "none"]] as const) {
      expect(JSON.parse((await urx(["bus", "source", "set", "--bus", bus, "--value", source, "--json"], at.listPort)).stdout).error.code, `${bus} ${source}`).toBe("unsupported_operation");
    }
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
    expect((await urx(["bus", "source", "set", "--bus", "stream", "--value", "mix-2"], at.listPort)).stdout).toBe("bus stream left: mix-2-left accepted\nbus stream right: mix-2-right accepted\n");
  });
  it("write a GEQ band gain after reading the EQ type and the side's Limit, at the band's own address (F07-G-A)", async () => {
    const at = await unit({ parameters: { "590:0:0": 2, "894:0:0": 0, "655:0:0": 0 } });
    const set = await urx(["bus", "geq", "gain", "set", "--bus", "mix-1", "--side", "left", "--band", "1000", "--value", "3.3", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({
      target: { bus: "mix-1", side: "left", band: "1000" },
      requested: { value: 3.3, state: "finite", unit: "dB" },
      planned: { value: 3.5, state: "finite", unit: "dB" },
      outcome: "accepted",
    });
    const [regist, lock, write, unregist] = guarded(value("655:0:0"));
    expect(at.requests).toEqual([...CONNECT, regist, lock, get("590:0:0"), get("894:0:0"), write, unregist]);
    expect((await urx(["bus", "geq", "gain", "get", "--bus", "mix-1", "--side", "left", "--band", "1000"], at.listPort)).stdout).toMatch(/^bus mix-1 left band 1000: 3.5 dB \(observed/);
  });

  it("refuse a gain outside the side's Limit as invalid, and a STEREO band without a write as unsupported whatever its value (F07-G-A)", async () => {
    const at = await unit({ parameters: { "497:0:0": 2, "893:0:0": 2 } });
    const outside = await urx(["bus", "geq", "gain", "set", "--bus", "stereo", "--side", "left", "--band", "20", "--value", "9", "--json"], at.listPort);
    expect(JSON.parse(outside.stdout).error.code).toBe("invalid_input");
    expect(parameterRequests(at.requests).filter((line) => line.includes("operation=value"))).toEqual([]);
    const before = at.requests.length;
    for (const text of ["1", "maybe"]) {
      const result = await urx(["bus", "geq", "gain", "set", "--bus", "stereo", "--side", "left", "--band", "25", "--value", text, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, text).toBe("unsupported_operation");
    }
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
  });
});

describe("the oscillator, device, integration, panel, scene and recorder settings (F09, F11 to F16)", () => {
  const get = (uri: string) => `<id-a> get /vd/parameters/${uri}`;
  const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;
  const parameterRequests = (requests: readonly string[]) => requests.filter((line) => line.includes("/vd/parameters/"));

  it("write and read the oscillator's device-wide settings with no target argument (F09-O-A)", async () => {
    const at = await unit({ parameters: { "713:0:0": 10000, "711:0:0": -1425 } });
    expect((await urx(["oscillator", "frequency", "get"], at.listPort)).stdout).toMatch(/^oscillator frequency: 1000 Hz \(observed/);
    expect(JSON.parse((await urx(["oscillator", "level", "get", "--json"], at.listPort)).stdout).data).toMatchObject({ target: {}, reading: { value: -14.25, state: "finite", unit: "dB" } });
    expect((await urx(["oscillator", "frequency", "set", "--value", "440.04"], at.listPort)).stdout).toBe("oscillator frequency: 440 Hz accepted (requested 440.04 Hz)\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("713:0:0")));
  });

  it("assign the oscillator to one side of a stereo bus, and to an FX bus with no side (F09-O-A)", async () => {
    const at = await unit();
    expect((await urx(["oscillator", "assign", "set", "--bus", "stereo", "--side", "right", "--value", "on"], at.listPort)).stdout).toBe("bus stereo right: on accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("716:0:1")));
    expect((await urx(["oscillator", "assign", "set", "--bus", "fx-2", "--value", "on"], at.listPort)).stdout).toBe("bus fx-2: on accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("718:0:1")));
    const before = at.requests.length;
    for (const args of [
      ["oscillator", "assign", "set", "--bus", "fx-1", "--side", "left", "--value", "on"],
      ["oscillator", "assign", "set", "--bus", "stereo", "--value", "on"],
    ]) {
      expect(JSON.parse((await urx([...args, "--json"], at.listPort)).stdout).error.code, args.join(" ")).toBe("invalid_input");
    }
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
  });

  it("write the sample rate only from its set, after reading Follow USB and the recorder state (F11-C-A)", async () => {
    const at = await unit({ parameters: { "848:0:0": 0, "836:0:0": 0 } });
    const set = await urx(["device", "sample-rate", "set", "--value", "48000.0", "--json"], at.listPort);
    expect(JSON.parse(set.stdout).data).toMatchObject({ target: {}, planned: { value: 48000, state: "finite", unit: "Hz" }, outcome: "accepted" });
    const [regist, lock, write, unregist] = guarded(value("766:0:0"));
    expect(at.requests).toEqual([...CONNECT, regist, lock, get("848:0:0"), get("836:0:0"), write, unregist]);
    const before = at.requests.length;
    // A rate outside the set is refused, not rounded, before anything is read.
    expect(JSON.parse((await urx(["device", "sample-rate", "set", "--value", "46000", "--json"], at.listPort)).stdout).error.code).toBe("invalid_input");
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
    await at.close();
    peer = undefined;
    const following = await unit({ parameters: { "848:0:0": 1 } });
    expect(JSON.parse((await urx(["device", "sample-rate", "set", "--value", "96000", "--json"], following.listPort)).stdout).error.code).toBe("precondition_failed");
    expect(parameterRequests(following.requests).filter((line) => line.includes("operation=value"))).toEqual([]);
  });

  it("take a time-zone index as ASCII digits only, refusing a sign or a decimal point before any request (F11-U-A)", async () => {
    const at = await unit();
    for (const [text, written] of [["0139", 139], ["0", 0], ["153", 153]] as const) {
      const set = await urx(["device", "time-zone-index", "set", "--value", text, "--json"], at.listPort);
      expect(JSON.parse(set.stdout).data, text).toMatchObject({ planned: { value: written, state: "finite", unit: null }, outcome: "accepted" });
      expect(at.requests.slice(-4), text).toEqual(guarded(value("831:0:0")));
    }
    // Text that is no index is refused before discovery; an index past the catalog's, by urx-device before any parameter request.
    for (const [text, sent] of [...["139.0", "-0", "+139", "139.5", "1e2", ""].map((each) => [each, (requests: readonly string[]) => requests] as const), ["154", parameterRequests] as const]) {
      for (const extra of [[], ["--dry-run"]]) {
        const before = at.requests.length;
        const set = await urx(["device", "time-zone-index", "set", `--value=${text}`, ...extra, "--json"], at.listPort);
        expect(JSON.parse(set.stdout).error.code, `${text} ${extra.join(" ")}`).toBe("invalid_input");
        expect(sent(at.requests.slice(before)), `${text} ${extra.join(" ")}`).toEqual([]);
      }
    }
  });

  it("say what a clock or recorder source write can do, in its help and its dry run, reading nothing more (F11-C-A, F16-R-A)", async () => {
    const at = await unit({ parameters: { "848:0:0": 0, "836:0:0": 0 } });
    const rate = await urx(["device", "sample-rate", "set", "--value", "192000", "--dry-run"], at.listPort);
    expect(rate.stdout).toBe(
      "device sample-rate: would send 192000 Hz; nothing was sent (dry run)\n" +
        "A rate change can interrupt audio and USB, and the processing available depends on the rate: a bus's Flex12 GEQ is available up to 48 kHz, and a higher rate can revert it to PEQ and clear its GEQ values. On URX44 and URX44V the recorder has at most 16 tracks at 44.1 or 48 kHz, 8 at 88.2 or 96 kHz and 2 at 176.4 or 192 kHz, so a higher rate can lower its track count. A lower rate restores neither. An accepted write does not show that the rate stays.\n",
    );
    const [regist, lock, , unregist] = guarded(value("766:0:0"));
    expect(at.requests.slice(CONNECT.length)).toEqual([regist, lock, get("848:0:0"), get("836:0:0"), unregist]);
    const following = (await urx(["device", "follow-usb", "set", "--value", "on", "--dry-run"], at.listPort)).stdout;
    expect(following).toMatch(/^device follow-usb: would send on; nothing was sent \(dry run\)\nWith it on, the USB host sets the sample rate and can change it, .+\.\n$/);
    // The host's rate changes have a rate change's effects, said in full.
    expect(following).toContain("A rate change can interrupt audio and USB, and the processing available depends on the rate: a bus's Flex12 GEQ is available up to 48 kHz");
    expect(following).toContain("2 at 176.4 or 192 kHz, so a higher rate can lower its track count. A lower rate restores neither.\n");
    expect((await urx(["recorder", "source", "set", "--pair", "8", "--value", "none", "--dry-run"], at.listPort)).stdout).toMatch(
      /^track pair 8 left: none would be sent; nothing was sent \(dry run\)\ntrack pair 8 right: none would be sent; nothing was sent \(dry run\)\nChanging a track's source can affect what is recorded; .+\.\n$/,
    );
    // The JSON preview keeps its O13 fields, and a write's own result says nothing more.
    expect(Object.keys(JSON.parse((await urx(["device", "sample-rate", "set", "--value", "48000", "--dry-run", "--json"], at.listPort)).stdout).data)).toEqual(["mode", "device", "target", "requested", "planned", "outcome", "unverified"]);
    expect((await urx(["device", "sample-rate", "set", "--value", "48000"], at.listPort)).stdout).toBe("device sample-rate: 48000 Hz accepted\n");
    for (const [path, text] of [
      [["device", "sample-rate"], "A rate change can interrupt audio and USB"],
      [["device", "follow-usb"], "With it on, the USB host sets the sample rate and can change it"],
      [["device", "follow-usb"], "8 at 88.2 or 96 kHz and 2 at 176.4 or 192 kHz"],
      [["recorder", "source"], "Changing a track's source can affect what is recorded"],
    ] as const) {
      expect((await urx([...path, "set", "--help"], at.listPort)).stdout.replace(/\s+/g, " "), path.join(" ")).toContain(text);
      expect((await urx([...path, "get", "--help"], at.listPort)).stdout.replace(/\s+/g, " "), path.join(" ")).not.toContain(text);
    }
  });

  it("refuse a setting the model lacks as unsupported, and read the Console Lock, knob bank and integration state (F11-U-A, F12, F20-L)", async () => {
    const small = await unit({ model: "URX22" });
    expect(JSON.parse((await urx(["device", "date-format", "get", "--json"], small.listPort)).stdout).error.code).toBe("unsupported_operation");
    expect(parameterRequests(small.requests)).toEqual([]);
    await small.close();
    peer = undefined;
    const at = await unit({ parameters: { "895:0:0": 1, "769:0:0": 3, "816:0:0": 5 } });
    expect((await urx(["device", "console-lock", "get"], at.listPort)).stdout).toMatch(/^device console-lock: on \(observed/);
    expect(JSON.parse((await urx(["knob", "bank", "get", "--json"], at.listPort)).stdout).data.reading).toMatchObject({ value: 4, state: "finite", unit: null });
    expect(JSON.parse((await urx(["integration", "active", "get", "--json"], at.listPort)).stdout).data.reading).toMatchObject({ value: true });
    expect((await urx(["integration", "active", "set", "--value", "on", "--json"], at.listPort)).exit).toBe(2);
  });

  it("write a Post Fader Send source and the panel's SEND display target, and read the scene and recorder (F12-I-A, F13-S-A, F14-R-A, F16-R-A)", async () => {
    const at = await unit({ parameters: { "895:0:0": 0, "781:0:0": 32768, "836:0:0": 4, "839:0:0": 8 } });
    expect((await urx(["integration", "post-fader-source", "set", "--bus", "fx-2", "--value", "mix-2"], at.listPort)).stdout).toBe("bus fx-2: mix-2 accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("880:0:0")));
    expect((await urx(["panel", "sends-target", "set", "--value", "fx-2"], at.listPort)).stdout).toBe("panel sends-target: fx-2 accepted\n");
    expect(at.requests.slice(-4)).toEqual(guarded(value("763:0:0")));
    expect((await urx(["scene", "current", "get"], at.listPort)).stdout).toMatch(/^scene current: initial \(observed/);
    expect((await urx(["recorder", "state", "get"], at.listPort)).stdout).toMatch(/^recorder state: record-standby \(observed/);
    expect(JSON.parse((await urx(["recorder", "track-count", "get", "--json"], at.listPort)).stdout).data.reading).toMatchObject({ value: 16, state: "finite", unit: "tracks" });
    expect((await urx(["recorder", "source", "set", "--pair", "8", "--value", "channel-1"], at.listPort)).stdout).toBe("track pair 8 left: channel-1 accepted\ntrack pair 8 right: channel-1 accepted\n");
    const [regist, lock, , unregist] = guarded(value("736:0:14"));
    expect(at.requests.slice(-5)).toEqual([regist, lock, value("736:0:14"), value("736:0:15"), unregist]);
    expect((await urx(["recorder", "source", "get", "--pair", "8"], at.listPort)).stdout).toMatch(/^track pair 8: channel-1 \(observed/);
    expect((await urx(["recorder", "source", "get", "--track", "15"], at.listPort)).stdout).toMatch(/^track 15: channel-1 \(observed/);
    const before = at.requests.length;
    for (const [args, code] of [
      [["recorder", "source", "set", "--pair", "9", "--value", "channel-1"], "invalid_input"],
      [["recorder", "source", "set", "--pair", "1", "--value", "aux"], "invalid_input"],
      [["recorder", "source", "get", "--pair", "1", "--track", "1"], "invalid_input"],
      [["recorder", "source", "get"], "invalid_input"],
      [["recorder", "source", "set", "--pair", "one", "--value", "stereo"], "invalid_input"],
      [["output", "source", "get", "--output", "monitor"], "invalid_input"],
      [["output", "source", "set", "--output", "phones-1", "--value", "stereo"], "unsupported_operation"],
    ] as const) {
      expect(JSON.parse((await urx([...args, "--json"], at.listPort)).stdout).error.code, args.join(" ")).toBe(code);
    }
    expect(parameterRequests(at.requests.slice(before))).toEqual([]);
  });

  it("read the panel's selection as an element's token or unmapped, and write it from --channel, --channel and --side, or --bus (F13-L-A, F13-L-B)", async () => {
    const PANEL = "762:0:0";
    // URX44's mono channels 1 to 4 are raw 0 to 3, its fixed stereo channels 5, 7, 9 and 11 two slots each from 256, and the
    // buses each the first slot of two; the second slots, blocks 2, 6 and 7 and an index past the model's channels name none.
    for (const [raw, shown] of [
      [0, "channel-1"],
      [3, "channel-4"],
      [4, "unmapped"],
      [258, "channel-7-left"],
      [263, "channel-11-right"],
      [512, "unmapped"],
      [768, "fx-1"],
      [769, "unmapped"],
      [1026, "stream"],
      [1282, "mix-2"],
      [1792, "unmapped"],
      [65535, "unmapped"],
    ] as const) {
      const at = await unit({ parameters: { [PANEL]: raw } });
      const get = JSON.parse((await urx(["panel", "stereo-selection", "get", "--json"], at.listPort)).stdout);
      expect(get.data.target, `${raw}`).toEqual({});
      expect(get.data.reading, `${raw}`).toEqual({ value: shown, observed_at: expect.any(String) });
      expect((await urx(["panel", "stereo-selection", "get"], at.listPort)).stdout).toMatch(new RegExp(`^panel stereo-selection: ${shown} \\(observed`));
      // One read, nothing else.
      expect(parameterRequests(at.requests)).toEqual([`<id-a> get /vd/parameters/${PANEL}`, `<id-a> get /vd/parameters/${PANEL}`]);
      await at.close();
      peer = undefined;
    }
    for (const raw of [-1, 65536, 256.5]) {
      const at = await unit({ parameters: { [PANEL]: raw } });
      expect(JSON.parse((await urx(["panel", "stereo-selection", "get", "--json"], at.listPort)).stdout).error.code, `${raw}`).toBe("invalid_response");
      await at.close();
      peer = undefined;
    }
    const at = await unit({ parameters: { [PANEL]: 512 } });
    // Each form's write shows the arguments it was given (O10) and sends one write, even of the value already selected; the
    // element written reads back as itself.
    for (const [args, target, token] of [
      [["--channel", "5", "--side", "right"], { channel: 5, side: "right" }, "channel-5-right"],
      [["--channel", "3"], { channel: 3 }, "channel-3"],
      [["--bus", "mix-2"], { bus: "mix-2" }, "mix-2"],
    ] as const) {
      const set = JSON.parse((await urx(["panel", "stereo-selection", "set", ...args, "--json"], at.listPort)).stdout);
      expect(set.data, token).toMatchObject({ requested: token, planned: token, outcome: "accepted" });
      expect(set.data.target, token).toEqual(target);
      expect(at.requests.slice(-4), token).toEqual(guarded(value(PANEL)));
      expect((await urx(["panel", "stereo-selection", "set", ...args], at.listPort)).stdout, token).toBe(`panel stereo-selection: ${token} accepted\n`);
      expect(at.requests.slice(-4), token).toEqual(guarded(value(PANEL)));
      expect((await urx(["panel", "stereo-selection", "get"], at.listPort)).stdout, token).toMatch(new RegExp(`^panel stereo-selection: ${token} \\(observed`));
    }
    expect((await urx(["panel", "stereo-selection", "set", "--channel", "05", "--side", "right"], at.listPort)).stdout).toBe("panel stereo-selection: channel-5-right accepted\n");
    // A dry run of each form takes the guard and sends no write.
    const before = at.requests.length;
    for (const [args, target, token] of [
      [["--channel", "11", "--side", "left"], { channel: 11, side: "left" }, "channel-11-left"],
      [["--channel", "4"], { channel: 4 }, "channel-4"],
      [["--bus", "fx-1"], { bus: "fx-1" }, "fx-1"],
    ] as const) {
      const dry = JSON.parse((await urx(["panel", "stereo-selection", "set", ...args, "--json", "--dry-run"], at.listPort)).stdout);
      expect(dry.data, token).toMatchObject({ mode: "dry_run", target, requested: token, planned: token, outcome: "not_sent" });
    }
    expect(parameterRequests(at.requests.slice(before)).filter((line) => line.endsWith("?operation=value"))).toEqual([]);
    const refused = at.requests.length;
    for (const args of [
      // A stereo channel's second number, a channel URX44 lacks, a fixed stereo channel without a side and a mono one with one.
      ["--channel", "6", "--side", "left"],
      ["--channel", "13", "--side", "left"],
      ["--channel", "13"],
      ["--channel", "5"],
      ["--channel", "1", "--side", "left"],
      // An invalid side, channel or bus, a bus with a channel or side, a side alone, and none of the three.
      ["--channel", "5", "--side", "both"],
      ["--channel", "5/6", "--side", "left"],
      ["--bus", "fx-3"],
      ["--bus", "unmapped"],
      ["--bus", "stereo", "--channel", "5"],
      ["--bus", "stereo", "--side", "left"],
      ["--side", "left"],
      [],
    ]) {
      const result = JSON.parse((await urx(["panel", "stereo-selection", "set", ...args, "--json"], at.listPort)).stdout);
      expect(result.error.code, args.join(" ")).toBe("invalid_input");
    }
    // Each names an element no model has, or is no form the command takes: none looks for a device (C12).
    expect(at.requests.slice(refused)).toEqual([]);
    // The selection takes no --value.
    expect((await urx(["panel", "stereo-selection", "set", "--channel", "5", "--side", "left", "--value", "channel-5-left"], at.listPort)).exit).toBe(2);
  });
});

describe("the knob assignment (F12-K)", () => {
  const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;
  const parameterRequests = (requests: readonly string[]) => requests.filter((line) => line.includes("/vd/parameters/"));
  const knob = ["knob", "assignment"];
  const triple = ["--function", "Monitor", "--parameter1", "Monitor 2", "--parameter2", "Level"];

  it("read a knob's three components in order, each with its own observation time (O12)", async () => {
    const at = await unit({ parameters: { "770:0:6": "Phones", "771:0:6": "Phones 1", "772:0:6": "Level" } });
    const read = await urx([...knob, "get", "--bank", "2", "--knob", "c", "--json"], at.listPort);
    const data = JSON.parse(read.stdout).data;
    expect(data.target).toEqual({ bank: 2, knob: "c" });
    expect(Object.keys(data.reading.components)).toEqual(["function", "parameter1", "parameter2"]);
    expect(data.reading.components.parameter1).toMatchObject({ value: "Phones 1", observed_at: expect.any(String) });
    expect(data.failed_component).toBeNull();
    expect(parameterRequests(at.requests)).toEqual(["770:0:6", "771:0:6", "772:0:6"].map((uri) => `<id-a> get /vd/parameters/${uri}`));
    expect((await urx([...knob, "get", "--bank", "2", "--knob", "c"], at.listPort)).stdout).toMatch(/^bank 2 knob c function: "Phones" \(observed .+\)\nbank 2 knob c parameter1: "Phones 1" \(observed .+\)\nbank 2 knob c parameter2: "Level" \(observed .+\)\n$/);
  });

  it("fail a knob read at the component whose request failed, with no value and no later request (O12)", async () => {
    const at = await unit({ parameters: { "770:0:6": "Phones", "772:0:6": "Level" }, readResponses: { "/vd/parameters/771:0:6": 404 } });
    const read = await urx([...knob, "get", "--bank", "2", "--knob", "c", "--json"], at.listPort);
    expect(read.exit).not.toBe(0);
    const record = JSON.parse(read.stdout);
    expect(record.data).toMatchObject({ reading: null, failed_component: "parameter1" });
    expect(record.error).not.toBeNull();
    expect(parameterRequests(at.requests)).toEqual(["770:0:6", "771:0:6"].map((uri) => `<id-a> get /vd/parameters/${uri}`));
  });

  it("blame no component for a knob read a Ctrl+C stops, with no value and no later request (O12)", async () => {
    const at = await unit({ parameters: { "770:0:6": "Phones", "771:0:6": "Phones 1", "772:0:6": "Level" }, holdReads: ["/vd/parameters/770:0:6"] });
    const interrupt = interrupts();
    const pending = urx([...knob, "get", "--bank", "2", "--knob", "c", "--json"], at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain("<id-a> get /vd/parameters/770:0:6"));
    interrupt.send();
    const timer = setInterval(() => at.answerHeld(), 10);
    const read = await pending;
    clearInterval(timer);
    expect(read.exit).toBe(130);
    const record = JSON.parse(read.stdout);
    expect(record).toMatchObject({ data: { reading: null }, error: { code: "interrupted" } });
    expect(record.data.failed_component).toBeNull();
    expect(parameterRequests(at.requests)).not.toContain("<id-a> get /vd/parameters/771:0:6");
  });

  it("write a knob's three strings in order under one guard, each a step (O11)", async () => {
    const at = await unit();
    const set = await urx([...knob, "set", "--bank", "2", "--knob", "c", ...triple, "--json"], at.listPort);
    expect(set.exit).toBe(0);
    const data = JSON.parse(set.stdout).data;
    expect(data.steps).toEqual(
      [["function", "Monitor"], ["parameter1", "Monitor 2"], ["parameter2", "Level"]].map(([component, text]) => ({
        setting: "knob.assignment",
        target: { bank: 2, knob: "c" },
        component,
        requested: text,
        planned: text,
        outcome: "accepted",
        error: null,
      })),
    );
    const [regist, lock, , unregist] = guarded(value("770:0:6"));
    expect(at.requests).toEqual([...CONNECT, regist, lock, value("770:0:6"), value("771:0:6"), value("772:0:6"), unregist]);
    // An empty parameter is a string the triple names, sent as is.
    expect((await urx([...knob, "set", "--bank", "1", "--knob", "a", "--function", "No Assign", "--parameter1=", "--parameter2="], at.listPort)).stdout).toBe(
      'bank 1 knob a function: "No Assign" accepted\nbank 1 knob a parameter1: "" accepted\nbank 1 knob a parameter2: "" accepted\n',
    );
  });

  it("keep an accepted step when a later one is refused, with exit 6, and leave the rest unsent (O11, E1)", async () => {
    const at = await unit({ writeResponses: { "/vd/parameters/771:0:6": 400 } });
    const set = await urx([...knob, "set", "--bank", "2", "--knob", "c", ...triple, "--json"], at.listPort);
    expect(set.exit).toBe(6);
    const result = JSON.parse(set.stdout);
    expect(result.data.steps.map((step: { outcome: string }) => step.outcome)).toEqual(["accepted", "rejected", "not_sent"]);
    expect(result.data.steps[1].error.code).toBe("device_rejected");
    expect([result.data.steps[0].error, result.data.steps[2].error]).toEqual([null, null]);
    expect(result.error.code).toBe("device_rejected");
    expect(parameterRequests(at.requests).filter((line) => line.includes("operation=value"))).toEqual([value("770:0:6"), value("771:0:6")]);
  });

  it("refuse the first write with exit 4, a triple the catalog lacks before any write, and preview three unsent steps", async () => {
    const refused = await unit({ writeResponse: 400 });
    const first = await urx([...knob, "set", "--bank", "2", "--knob", "c", ...triple, "--json"], refused.listPort);
    expect(first.exit).toBe(4);
    expect(JSON.parse(first.stdout).data.steps.map((step: { outcome: string }) => step.outcome)).toEqual(["rejected", "not_sent", "not_sent"]);
    await refused.close();
    peer = undefined;
    const at = await unit();
    const bad = await urx([...knob, "set", "--bank", "2", "--knob", "c", "--function", "Monitor", "--parameter1", "Monitor 3", "--parameter2", "Level", "--json"], at.listPort);
    expect(JSON.parse(bad.stdout)).toMatchObject({ data: { steps: [] }, error: { code: "invalid_input" } });
    const dry = await urx([...knob, "set", "--bank", "2", "--knob", "c", ...triple, "--dry-run", "--json"], at.listPort);
    expect(JSON.parse(dry.stdout).data).toMatchObject({ mode: "dry_run", unverified: [] });
    expect(JSON.parse(dry.stdout).data.steps.map((step: { outcome: string }) => step.outcome)).toEqual(["not_sent", "not_sent", "not_sent"]);
    expect(parameterRequests(at.requests).filter((line) => line.includes("operation=value"))).toEqual([]);
    for (const args of [["--bank", "5", "--knob", "a"], ["--bank", "1", "--knob", "e"]]) {
      expect(JSON.parse((await urx([...knob, "get", ...args, "--json"], at.listPort)).stdout).error.code, args.join(" ")).toBe("invalid_input");
    }
  });

  it("refuse a bank, knob or triple no model has before looking for a device, for a read, a write and its dry run", async () => {
    const at = await unit();
    const lines = [
      [...knob, "get", "--bank", "5", "--knob", "a"],
      [...knob, "get", "--bank", "0", "--knob", "a"],
      [...knob, "get", "--bank", "1", "--knob", "e"],
      [...knob, "set", "--bank", "2", "--knob", "c", "--function", "Monitor", "--parameter1", "Monitor 3", "--parameter2", "Level"],
      [...knob, "set", "--bank", "2", "--knob", "c", "--function", "monitor", "--parameter1", "Monitor 2", "--parameter2", "Level"],
      [...knob, "set", "--bank", "2", "--knob", "c", "--function", "Monitor", "--parameter1", "Monitor 2", "--parameter2", "level", "--dry-run"],
    ];
    for (const args of lines) {
      const result = await urx([...args, "--json"], at.listPort);
      expect(result.exit, args.join(" ")).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ data: { device: null }, error: { code: "invalid_input" } });
    }
    expect(at.requests).toEqual([]);
  });

  it("keep a write's own failure on its step when a Ctrl+C came first, with the Ctrl+C the command's error (O11, E3)", async () => {
    const at = await unit({ writeResponses: { "/vd/parameters/771:0:6": 400 }, holdWrites: ["/vd/parameters/771:0:6"] });
    const interrupt = interrupts();
    const pending = urx([...knob, "set", "--bank", "2", "--knob", "c", ...triple, "--json"], at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain(value("771:0:6")));
    interrupt.send();
    const timer = setInterval(() => at.answerHeld(), 10);
    const result = await pending;
    clearInterval(timer);
    expect(result.exit).toBe(130);
    const record = JSON.parse(result.stdout);
    expect(record.error.code).toBe("interrupted");
    const steps = record.data.steps as { outcome: string; error: { code: string } | null }[];
    expect(steps.map((step) => step.outcome)).toEqual(["accepted", "rejected", "not_sent"]);
    // The refused write keeps the device's refusal; the steps before and after it have none.
    expect(steps.map((step) => step.error?.code ?? null)).toEqual([null, "device_rejected", null]);
  });

  it("keep the cause of a failure once every step is accepted, without a partial success (O11, E1)", async () => {
    const at = await unit({ registrationResponses: { [`${LOCK}?operation=unregist`]: 404 } });
    const set = await urx([...knob, "set", "--bank", "2", "--knob", "c", ...triple, "--json"], at.listPort);
    const record = JSON.parse(set.stdout);
    expect(record.data.steps.map((step: { outcome: string; error: unknown }) => [step.outcome, step.error])).toEqual([
      ["accepted", null],
      ["accepted", null],
      ["accepted", null],
    ]);
    expect(record.error.code).toBe("device_rejected");
    expect(set.exit).toBe(4);
  });

  it("show a dry run stopped by its guard as unsent with the cause on its first step, and one whose guard passed as a preview (O11, O13)", async () => {
    const locked = await unit({ parameters: { "895:0:0": 1 } });
    const stopped = await urx([...knob, "set", "--bank", "2", "--knob", "c", ...triple, "--dry-run", "--json"], locked.listPort);
    const record = JSON.parse(stopped.stdout);
    expect(record.error).not.toBeNull();
    const steps = record.data.steps as { outcome: string; error: { code: string } | null }[];
    expect(steps.map((step) => [step.outcome, step.error?.code ?? null])).toEqual([
      ["not_sent", record.error.code],
      ["not_sent", null],
      ["not_sent", null],
    ]);
    const human = await urx([...knob, "set", "--bank", "2", "--knob", "c", ...triple, "--dry-run"], locked.listPort);
    expect(human.stdout).toBe('bank 2 knob c function: "Monitor" not sent\nbank 2 knob c parameter1: "Monitor 2" not sent\nbank 2 knob c parameter2: "Level" not sent\n');
    expect(human.stdout).not.toContain("would be sent");
    await locked.close();
    peer = undefined;
    // A release that fails after the guard passed is no step's failure: the steps stay a preview.
    const releasing = await unit({ registrationResponses: { [`${LOCK}?operation=unregist`]: 404 } });
    const passed = await urx([...knob, "set", "--bank", "2", "--knob", "c", ...triple, "--dry-run"], releasing.listPort);
    expect(passed.stdout).toBe(
      'bank 2 knob c function: "Monitor" would be sent; nothing was sent (dry run)\nbank 2 knob c parameter1: "Monitor 2" would be sent; nothing was sent (dry run)\nbank 2 knob c parameter2: "Level" would be sent; nothing was sent (dry run)\n',
    );
    expect(JSON.parse((await urx([...knob, "set", "--bank", "2", "--knob", "c", ...triple, "--dry-run", "--json"], releasing.listPort)).stdout).data.steps.map((step: { error: unknown }) => step.error)).toEqual([null, null, null]);
  });
});

describe("the channel processing settings (F04)", () => {
  const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;

  it("write one band of the EQ at its own address, rounded on the band's grid, and read it back with the band in its target (F04-E-A)", async () => {
    const at = await unit({ parameters: { "63:0:0": 0 } });
    const set = await urx(["channel", "eq", "band", "gain", "set", "--channel", "1", "--band", "high-mid", "--value", "3.005", "--json"], at.listPort);
    expect(set.exit).toBe(0);
    expect(JSON.parse(set.stdout).data).toMatchObject({
      target: { channel: 1, band: "high-mid" },
      requested: { value: 3.005, state: "finite", unit: "dB" },
      planned: { value: 3, state: "finite", unit: "dB" },
      outcome: "accepted",
    });
    expect(at.requests).toEqual([...CONNECT, ...guarded(value("63:0:0"))]);
    const read = await urx(["channel", "eq", "band", "gain", "get", "--channel", "1", "--band", "high-mid"], at.listPort);
    expect(read.stdout).toMatch(/^channel 1 band high-mid: 3 dB \(observed .+\)\n$/);
  });

  it("write a 1-knob base gain at its band's address alone, with no 1-knob, type or level read, and read it back (F04-E-B)", async () => {
    // URX44: CH 3 is mono, its bank at y=2; CH 7/8 is the second fixed stereo channel, at stereo position 1.
    const at = await unit({ parameters: { "73:0:2": 0, "257:0:1": 0, "88:0:0": 1801 } });
    const set = await urx(["channel", "eq", "one-knob", "base-gain", "set", "--channel", "3", "--band", "low", "--value", "4.005", "--json"], at.listPort);
    expect(set.exit).toBe(0);
    expect(JSON.parse(set.stdout).data).toMatchObject({
      target: { channel: 3, band: "low" },
      requested: { value: 4.005, state: "finite", unit: "dB" },
      planned: { value: 4, state: "finite", unit: "dB" },
      outcome: "accepted",
    });
    expect(at.requests).toEqual([...CONNECT, ...guarded(value("73:0:2"))]);
    expect((await urx(["channel", "eq", "one-knob", "base-gain", "get", "--channel", "3", "--band", "low"], at.listPort)).stdout).toMatch(/^channel 3 band low: 4 dB \(observed .+\)\n$/);
    // Each band of each kind of channel at its own address, the range's ends included.
    for (const [channel, band, given, address] of [
      ["7", "high", "-18", "257:0:1"],
      ["7", "low", "18", "242:0:1"],
      ["1", "low-mid", "-0.005", "78:0:0"],
      ["4", "high-mid", "12.5", "83:0:3"],
    ] as const) {
      const before = at.requests.length;
      const write = await urx(["channel", "eq", "one-knob", "base-gain", "set", "--channel", channel, "--band", band, "--value", given], at.listPort);
      expect(write.exit, address).toBe(0);
      expect(at.requests.slice(before).filter((line) => line.includes("/vd/parameters/") && !line.includes("895:0:0")), address).toEqual([value(address)]);
    }
    // A value off the range is refused before any write; one read off the range is a reply the command cannot take.
    const refused = at.requests.length;
    for (const given of ["18.01", "-18.01", "loud"]) {
      const result = JSON.parse((await urx(["channel", "eq", "one-knob", "base-gain", "set", "--channel", "1", "--band", "low", "--value", given, "--json"], at.listPort)).stdout);
      expect(result.error.code, given).toBe("invalid_input");
    }
    expect(at.requests.slice(refused).filter((line) => line.includes("?operation=value"))).toEqual([]);
    expect(JSON.parse((await urx(["channel", "eq", "one-knob", "base-gain", "get", "--channel", "1", "--band", "high", "--json"], at.listPort)).stdout).error.code).toBe("invalid_response");
    // A dry run takes the guard and sends no write.
    const dryBefore = at.requests.length;
    const dry = JSON.parse((await urx(["channel", "eq", "one-knob", "base-gain", "set", "--channel", "5", "--band", "low-mid", "--value", "1", "--json", "--dry-run"], at.listPort)).stdout);
    expect(dry.data).toMatchObject({ mode: "dry_run", target: { channel: 5, band: "low-mid" }, planned: { value: 1, state: "finite", unit: "dB" }, outcome: "not_sent" });
    expect(at.requests.slice(dryBefore).filter((line) => line.includes("?operation=value"))).toEqual([]);
  });

  it("write and read an infinite COMP ratio as inf, and a finite one as N:1 (F04-D-B, O6)", async () => {
    const at = await unit({ parameters: { "36:0:0": 400 } });
    const finite = await urx(["channel", "comp", "ratio", "get", "--channel", "1", "--json"], at.listPort);
    expect(JSON.parse(finite.stdout).data.reading).toMatchObject({ value: 4, state: "finite", unit: "ratio" });
    expect((await urx(["channel", "comp", "ratio", "get", "--channel", "1"], at.listPort)).stdout).toMatch(/^channel 1: 4:1 \(observed/);
    expect((await urx(["channel", "comp", "ratio", "set", "--channel", "1", "--value", "inf"], at.listPort)).stdout).toBe("channel 1: inf accepted\n");
    const infinite = await urx(["channel", "comp", "ratio", "get", "--channel", "1", "--json"], at.listPort);
    expect(JSON.parse(infinite.stdout).data.reading).toMatchObject({ value: null, state: "positive_infinity", unit: "ratio" });
    expect((await urx(["channel", "comp", "ratio", "get", "--channel", "1"], at.listPort)).stdout).toMatch(/^channel 1: inf \(observed/);
  });

  it("write and read an SSMCS preset by its number, as four ASCII digits on the wire (F04-M-A)", async () => {
    const at = await unit({ parameters: { "91:0:0": "0007" } });
    const read = await urx(["channel", "ssmcs", "preset", "get", "--channel", "1", "--json"], at.listPort);
    expect(JSON.parse(read.stdout).data.reading).toMatchObject({ value: 7, state: "finite", unit: null });
    expect((await urx(["channel", "ssmcs", "preset", "set", "--channel", "1", "--value", "12"], at.listPort)).stdout).toBe("channel 1: 12 accepted\n");
    expect((await urx(["channel", "ssmcs", "preset", "get", "--channel", "1"], at.listPort)).stdout).toMatch(/^channel 1: 12 \(observed/);
    // A preset number is a selector: a fraction is refused, not rounded, and nothing is sent.
    const before = at.requests.length;
    const fraction = await urx(["channel", "ssmcs", "preset", "set", "--channel", "1", "--value", "7.5", "--json"], at.listPort);
    expect(JSON.parse(fraction.stdout).error.code).toBe("invalid_input");
    expect(at.requests.slice(before + CONNECT.length)).toEqual([]);
  });

  it("write and read a DUCKER key source on a stereo channel by its token, none included (F04-U-A)", async () => {
    const at = await unit({ parameters: { "259:0:0": 4294967295 } });
    expect((await urx(["channel", "ducker", "key-source", "get", "--channel", "5"], at.listPort)).stdout).toMatch(/^channel 5: none \(observed/);
    expect((await urx(["channel", "ducker", "key-source", "set", "--channel", "5", "--value", "mix-1"], at.listPort)).stdout).toBe("channel 5: mix-1 accepted\n");
    expect((await urx(["channel", "ducker", "key-source", "get", "--channel", "5"], at.listPort)).stdout).toMatch(/^channel 5: mix-1 \(observed/);
    // A token no model has is invalid; one another model has is unsupported here. Neither is sent.
    const before = at.requests.length;
    const unknown = await urx(["channel", "ducker", "key-source", "set", "--channel", "5", "--value", "channel-6", "--json"], at.listPort);
    expect(JSON.parse(unknown.stdout).error.code).toBe("invalid_input");
    expect(at.requests.slice(before).filter((line) => line.includes("/vd/parameters/"))).toEqual([]);
  });

  it("refuse a channel, band or value the setting lacks as unsupported, sending no parameter request", async () => {
    const at = await unit();
    for (const args of [
      // Mono only, on a stereo channel; stereo only, on a mono one.
      ["channel", "comp", "on", "get", "--channel", "5"],
      ["channel", "ducker", "on", "get", "--channel", "1"],
      // The EQ's middle bands have no type, the SSMCS EQ's low band no Q.
      ["channel", "eq", "band", "type", "get", "--channel", "1", "--band", "low-mid"],
      ["channel", "eq", "band", "type", "set", "--channel", "1", "--band", "high-mid", "--value", "peaking"],
      ["channel", "ssmcs", "eq", "band", "q", "get", "--channel", "1", "--band", "low"],
      // A filter type another band has.
      ["channel", "eq", "band", "type", "set", "--channel", "1", "--band", "low", "--value", "lpf"],
    ]) {
      const before = at.requests.length;
      const result = await urx([...args, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe("unsupported_operation");
      expect(at.requests.slice(before + CONNECT.length), args.join(" ")).toEqual([]);
    }
    // A write at a band without the setting still shows the value it was asked to take.
    const middle = await urx(["channel", "eq", "band", "type", "set", "--channel", "1", "--band", "high-mid", "--value", "shelving", "--json"], at.listPort);
    expect(JSON.parse(middle.stdout).data).toMatchObject({ requested: "shelving", planned: null, outcome: "not_sent" });
  });

  it("refuse a band the setting does not name, or a value out of its range, before any parameter request", async () => {
    const at = await unit();
    const band = await urx(["channel", "eq", "band", "gain", "get", "--channel", "1", "--band", "mid", "--json"], at.listPort);
    expect(JSON.parse(band.stdout).error).toEqual({ code: "invalid_input", message: "--band takes low, low-mid, high-mid or high." });
    expect(at.requests).toEqual([]);
    for (const args of [
      ["channel", "comp", "ratio", "set", "--channel", "1", "--value", "600"],
      ["channel", "hpf", "frequency", "set", "--channel", "1", "--value", "121"],
      ["channel", "gate", "range", "set", "--channel", "1", "--value", "-73"],
    ]) {
      const before = at.requests.length;
      const result = await urx([...args, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, args.join(" ")).toBe("invalid_input");
      expect(at.requests.slice(before + CONNECT.length), args.join(" ")).toEqual([]);
    }
  });

  it("keep the value a refused target was asked to take, for a write and its dry run, sending nothing", async () => {
    const at = await unit();
    for (const [args, requested] of [
      [["channel", "fader", "set", "--channel", "bad", "--value=-6"], { value: -6, state: "finite", unit: "dB" }],
      [["channel", "polarity", "set", "--channel", "5", "--side", "up", "--value", "normal"], "normal"],
      [["channel", "comp", "ratio", "set", "--channel", "bad", "--value", "inf"], { value: null, state: "positive_infinity", unit: "ratio" }],
      // A band the setting lacks still reads the value of a setting that has one rule for every band.
      [["channel", "eq", "band", "gain", "set", "--channel", "1", "--band", "mid", "--value", "3"], { value: 3, state: "finite", unit: "dB" }],
      [["channel", "eq", "band", "type", "set", "--channel", "bad", "--band", "low", "--value", "hpf"], "hpf"],
      // A band the setting lacks, with a value every band rule that reads it shows alike.
      [["channel", "eq", "band", "type", "set", "--channel", "1", "--band", "mid", "--value", "peaking"], "peaking"],
      [["channel", "ssmcs", "eq", "band", "frequency", "set", "--channel", "1", "--band", "high-mid", "--value", "1000"], { value: 1000, state: "finite", unit: "Hz" }],
      // ...and one no band rule reads.
      [["channel", "eq", "band", "type", "set", "--channel", "1", "--band", "mid", "--value", "typo"], null],
    ] as const) {
      for (const extra of [[], ["--dry-run"]]) {
        const result = await urx([...args, ...extra, "--json"], at.listPort);
        expect(result.exit, args.join(" ")).toBe(2);
        expect(JSON.parse(result.stdout).data, `${args.join(" ")} ${extra.join(" ")}`).toMatchObject({ requested, planned: null, outcome: "not_sent" });
        expect(JSON.parse(result.stdout).error.code).toBe("invalid_input");
      }
    }
    expect(at.requests).toEqual([]);
  });

  it("refuse a key source no model has before looking for a device, whether one is online or not (F04-U-A)", async () => {
    const at = await unit();
    for (const text of ["mix-3", "", "MIX-1", "channel-6"]) {
      const result = await urx(["channel", "ducker", "key-source", "set", "--channel", "5", "--value", text, "--json"], at.listPort);
      expect(JSON.parse(result.stdout).error.code, text).toBe("invalid_input");
    }
    expect(at.requests).toEqual([]);
  });

  it("refuse a key source the model lacks as unsupported, while another model has it (F04-U-A)", async () => {
    const at = await unit({ model: "URX22" });
    const result = await urx(["channel", "ducker", "key-source", "set", "--channel", "3", "--value", "channel-4", "--json"], at.listPort);
    expect(JSON.parse(result.stdout).error.code).toBe("unsupported_operation");
    expect(at.requests.filter((line) => line.includes("/vd/parameters/"))).toEqual([]);
  });
});

describe("a write's Console Lock guard at a Ctrl+C (F20-L-A, I3, U5)", () => {
  const write = "<id-a> post /vd/parameters/140:0:0?operation=value";

  it("end at a second Ctrl+C while the guard registers, writing no result and sending no value", async () => {
    const at = await unit({ holdRegistrations: true });
    const interrupt = interrupts();
    const pending = urx(["channel", "on", "set", "--channel", "1", "--value", "off", "--json"], at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain(`<id-a> post ${LOCK}?operation=regist`));
    interrupt.send();
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    expect(result.stdout).toBe("");
    expect(at.requests).not.toContain(write);
    expect(at.requests).not.toContain(`<id-a> get ${LOCK}`);
  });

  it("end at a second Ctrl+C while the write awaits its answer, writing no result", async () => {
    const at = await unit({ parameters: { "140:0:0": 1 }, holdWrites: ["/vd/parameters/140:0:0"] });
    const interrupt = interrupts();
    const pending = urx(["channel", "on", "set", "--channel", "1", "--value", "off", "--json"], at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain(write));
    interrupt.send();
    interrupt.send();
    const result = await pending;
    expect(result.exit).toBe(130);
    expect(result.stdout).toBe("");
    expect(at.requests.filter((line) => line.endsWith("operation=value"))).toEqual([write]);
  });

  it("send no value after a Ctrl+C that came while the lock was read, though the read found it off, and release the guard", async () => {
    const at = await unit({ holdReads: [LOCK] });
    const interrupt = interrupts();
    const pending = urx(["channel", "on", "set", "--channel", "1", "--value", "off", "--json"], at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain(`<id-a> get ${LOCK}`));
    interrupt.send();
    // The sent lock read is answered after the Ctrl+C, with the lock off.
    const timer = setInterval(() => at.answerHeld(), 10);
    const result = await pending;
    clearInterval(timer);
    expect(result.exit).toBe(130);
    expect(JSON.parse(result.stdout)).toMatchObject({ data: { outcome: "not_sent" }, error: { code: "interrupted" } });
    expect(result.stderr).not.toContain("also:");
    expect(at.requests).toEqual([...CONNECT, `<id-a> post ${LOCK}?operation=regist`, `<id-a> get ${LOCK}`, `<id-a> post ${LOCK}?operation=unregist`]);
  });
});

describe("a knob write whose first step is left unanswered (O11, K34, E1)", () => {
  const knob = ["knob", "assignment", "set", "--bank", "2", "--knob", "c", "--function", "Monitor", "--parameter1", "Monitor 2", "--parameter2", "Level", "--json"];
  const first = "<id-a> post /vd/parameters/770:0:6?operation=value";

  it("exit 5 for a step whose acceptance is unknown, the later steps not sent", async () => {
    const at = await unit({ holdWrites: ["/vd/parameters/770:0:6"] });
    const set = await urx(knob, at.listPort);
    expect(set.exit).toBe(5);
    const record = JSON.parse(set.stdout);
    expect(record.error.code).toBe("response_timeout");
    expect(record.data.steps.map((step: { outcome: string; error: { code: string } | null }) => [step.outcome, step.error?.code ?? null])).toEqual([
      ["uncertain", "response_timeout"],
      ["not_sent", null],
      ["not_sent", null],
    ]);
    expect(at.requests.filter((line) => line.endsWith("operation=value"))).toEqual([first]);
  });

  it("keep a Ctrl+C's exit 130 when the step it came during is left unanswered", async () => {
    const at = await unit({ holdWrites: ["/vd/parameters/770:0:6"] });
    const interrupt = interrupts();
    const pending = urx(knob, at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain(first));
    interrupt.send();
    // The held write is never answered.
    const set = await pending;
    expect(set.exit).toBe(130);
    const record = JSON.parse(set.stdout);
    expect(record.error.code).toBe("interrupted");
    expect(record.data.steps.map((step: { outcome: string }) => step.outcome)).toEqual(["uncertain", "not_sent", "not_sent"]);
    expect(at.requests.filter((line) => line.endsWith("operation=value"))).toEqual([first]);
  });
});
