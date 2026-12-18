// `urx run <file>` through the built CLI, the addon and the production Rust
// transport, against a controlled local peer (K30): the whole-file check
// before anything is sent (B2), the lines in order over one connection under
// one Console Lock guard (O3, F20-L-A), each line's result with its line
// number and the summary (O14, J1), the first failure stopping the rest, and
// a dry run's later lines after earlier unsent writes (O13, W4). Needs
// `pnpm build` and `pnpm build:native`.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPeer, type Peer, type PeerUnit } from "./device-center-peer.js";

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

/** Writes `text` to a command file of its own and returns its path. */
function file(text: string | Buffer): string {
  folder ??= mkdtempSync(join(tmpdir(), "urx-run-"));
  const path = join(folder, `commands-${Math.random().toString(36).slice(2)}.urx`);
  writeFileSync(path, text);
  return path;
}

interface Options {
  readonly interrupts?: ReturnType<typeof interrupts>;
  /** Called with each standard-output write and its index before it completes; an error fails that write. */
  readonly stdout?: (chunk: string, index: number) => Error | null;
}

async function urx(args: string[], listPort: number, options: Options = {}) {
  const { main } = (await import(new URL("main.js", dist).href)) as typeof import("../src/main.js");
  const { BUILD_INFO } = (await import(new URL("build-info.js", dist).href)) as typeof import("../src/build-info.js");
  const chunks = { stdout: [] as string[], stderr: [] as string[] };
  let writes = 0;
  const stream = (name: "stdout" | "stderr") => ({
    write: (chunk: string, done: (error?: Error | null) => void) => {
      const error = name === "stdout" ? (options.stdout?.(chunk, writes++) ?? null) : null;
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
const CONNECT = ["list get /vddp_srv/devices", "<id-a> get /vd/synchronize", "<id-a> get /vd/synchronize", "<id-a> get /vd/device"];
const LOCK = "/vd/parameters/895:0:0";
const records = (text: string) => text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, any>);
const value = (uri: string) => `<id-a> post /vd/parameters/${uri}?operation=value`;
const get = (uri: string) => `<id-a> get /vd/parameters/${uri}`;

async function unit(settings: Partial<PeerUnit> = {}) {
  peer = await startPeer([{ ...UNIT, ...settings, parameters: { "895:0:0": 0, ...settings.parameters } }]);
  return peer;
}

describe("a command file (B1, B2, O3, O14, J1)", () => {
  it("run its lines in order over one connection, one Console Lock guard for its writes and a fresh lock read for each, then the summary", async () => {
    const at = await unit({ parameters: { "139:0:0": -600 } });
    const path = file("# levels\n\nchannel fader get --channel 1\r\nchannel fader set --channel 1 --value=-10\n  # again\nchannel on set --channel 2 --value on\n");
    const run = await urx(["run", path, "--json"], at.listPort);
    expect(run.exit).toBe(0);
    const lines = records(run.stdout);
    expect(lines.map((line) => [line.type, line.command, line.data.line ?? null])).toEqual([
      ["result", "channel fader get", 3],
      ["result", "channel fader set", 4],
      ["result", "channel on set", 6],
      ["summary", "run", null],
    ]);
    expect(lines[0]?.data).toMatchObject({ mode: "execute", target: { channel: 1 }, reading: { value: -6 }, line: 3 });
    expect(lines[1]?.data).toMatchObject({ outcome: "accepted", line: 4 });
    expect(lines[3]).toEqual({
      type: "summary",
      command: "run",
      data: {
        mode: "execute",
        device: { id: "<id-a>", model: "URX44" },
        commands: [
          { line: 3, outcome: "succeeded" },
          { line: 4, outcome: "succeeded" },
          { line: 6, outcome: "succeeded" },
        ],
        failure_line: null,
      },
      error: null,
    });
    expect(at.requests).toEqual([
      ...CONNECT,
      get("139:0:0"),
      `<id-a> post ${LOCK}?operation=regist`,
      `<id-a> get ${LOCK}`,
      value("139:0:0"),
      `<id-a> get ${LOCK}`,
      value("140:0:1"),
      `<id-a> post ${LOCK}?operation=unregist`,
    ]);
  });

  it("check the whole file before sending anything: a bad last line leaves every line unrun", async () => {
    const at = await unit();
    for (const [last, message] of [
      ["channel fader frobnicate --channel 1", "Line 3:"],
      ["channel fader set --channel 1", "Line 3:"],
      ["channel fader watch --channel 1", "Line 3:"],
      ["channel fader get --channel 1 --json", "Line 3:"],
      ["channel fader get --channel 1 --device <id-a>", "Line 3:"],
      ['channel name set --channel 1 --value "open', "Line 3 has a quote that is not closed."],
      ["channel fader set --channel x --value 0", "Line 3:"],
    ] as const) {
      const path = file(`channel fader set --channel 1 --value 0\n# a comment\n${last}\n`);
      const run = await urx(["run", path, "--json"], at.listPort);
      expect(run.exit, last).toBe(2);
      expect(records(run.stdout), last).toEqual([
        {
          type: "summary",
          command: "run",
          data: { mode: "execute", device: null, commands: [{ line: 1, outcome: "not_run" }, { line: 3, outcome: "not_run" }], failure_line: 3 },
          error: { code: "invalid_input", message: expect.stringContaining(message) },
        },
      ]);
    }
    expect(at.requests).toEqual([]);
  });

  it("check every line against the model before the first runs: a channel URX22 lacks on the last line sends no parameter request", async () => {
    // URX22 has no CH 11/12, a fixed stereo channel of URX44 and URX44V, so only the connected model refuses it.
    const at = await unit({ model: "URX22" });
    const path = file("channel fader set --channel 1 --value 0\nchannel fader set --channel 11 --value 0\n");
    const run = await urx(["run", path, "--json"], at.listPort);
    expect(run.exit).toBe(2);
    expect(records(run.stdout)).toEqual([
      expect.objectContaining({
        type: "summary",
        data: { mode: "execute", device: { id: "<id-a>", model: "URX22" }, commands: [{ line: 1, outcome: "not_run" }, { line: 2, outcome: "not_run" }], failure_line: 2 },
        error: expect.objectContaining({ code: "invalid_input" }),
      }),
    ]);
    expect(at.requests).toEqual(CONNECT);
  });

  it("refuse a line that every model refuses as invalid, a value out of range or a channel no model has, before any device is looked for (C12)", async () => {
    const at = await unit();
    for (const line of ["channel fader set --channel 2 --value 50", "channel fader get --channel 13"]) {
      const run = await urx(["run", file(`channel fader set --channel 1 --value 0\n${line}\n`), "--json"], at.listPort);
      expect(run.exit, line).toBe(2);
      expect(records(run.stdout), line).toEqual([
        expect.objectContaining({
          type: "summary",
          data: { mode: "execute", device: null, commands: [{ line: 1, outcome: "not_run" }, { line: 2, outcome: "not_run" }], failure_line: 2 },
          error: expect.objectContaining({ code: "invalid_input", message: "Line 2: The target or value is not valid on any model." }),
        }),
      ]);
    }
    expect(at.requests).toEqual([]);
  });

  it("check every read's target against the model before the first line runs: an FX parameter its bus or effect lacks sends nothing (B2)", async () => {
    const at = await unit();
    for (const read of [
      "bus fx parameter get --bus fx-2 --effect rev-x-hall --parameter decay",
      "bus fx parameter get --bus fx-1 --effect mono-delay --parameter room-size",
      "bus fx parameter get --bus stereo --effect mono-delay --parameter bpm",
    ]) {
      const before = at.requests.length;
      const run = await urx(["run", file(`channel on set --channel 1 --value on\n${read}\n`), "--json"], at.listPort);
      expect(run.exit, read).toBe(1);
      expect(records(run.stdout), read).toEqual([
        expect.objectContaining({
          type: "summary",
          data: expect.objectContaining({ commands: [{ line: 1, outcome: "not_run" }, { line: 2, outcome: "not_run" }], failure_line: 2 }),
          error: expect.objectContaining({ code: "unsupported_operation" }),
        }),
      ]);
      // Discovery and the opening only: no lock registration, no parameter request.
      expect(at.requests.slice(before), read).toEqual(CONNECT);
    }
  });

  it("stop at the first failure, keep the lines before it, and exit 6 after an earlier success or with the line's own code without one", async () => {
    const at = await unit({ writeResponses: { "/vd/parameters/140:0:1": 400 } });
    const path = file("channel on set --channel 1 --value on\nchannel on set --channel 2 --value on\nchannel on set --channel 3 --value on\n");
    const run = await urx(["run", path, "--json"], at.listPort);
    expect(run.exit).toBe(6);
    const lines = records(run.stdout);
    expect(lines.map((line) => [line.type, line.data.line ?? null, line.data.outcome ?? null])).toEqual([
      ["result", 1, "accepted"],
      ["result", 2, "rejected"],
      ["summary", null, null],
    ]);
    expect(lines[2]).toMatchObject({ data: { commands: [{ line: 1, outcome: "succeeded" }, { line: 2, outcome: "failed" }, { line: 3, outcome: "not_run" }], failure_line: 2 }, error: { code: "device_rejected" } });
    expect(at.requests.filter((line) => line.includes("operation=value"))).toEqual([value("140:0:0"), value("140:0:1")]);
    expect(at.requests.at(-1)).toBe(`<id-a> post ${LOCK}?operation=unregist`);
    const first = await urx(["run", file("channel on set --channel 2 --value on\nchannel on get --channel 1\n"), "--json"], at.listPort);
    expect(first.exit).toBe(4);
  });

  it("succeed with no device for a file of comments and blank lines, and say what is unknown when the file is not text", async () => {
    const at = await unit();
    const empty = await urx(["run", file("# nothing\n\n   \n"), "--json"], at.listPort);
    expect(empty.exit).toBe(0);
    expect(records(empty.stdout)).toEqual([{ type: "summary", command: "run", data: { mode: "execute", device: null, commands: [], failure_line: null }, error: null }]);
    const binary = await urx(["run", file(Buffer.from([0x63, 0xff, 0x0a])), "--json"], at.listPort);
    expect(binary.exit).toBe(2);
    expect(records(binary.stdout)[0]).toMatchObject({ data: { commands: null, failure_line: null }, error: { code: "invalid_input" } });
    const human = await urx(["run", file(Buffer.from([0x63, 0xff, 0x0a]))], at.listPort);
    expect(human.stdout).toBe("run: the command lines are unknown; nothing ran\n");
    expect(human.stderr).toContain("urx: invalid_input: ");
    expect(at.requests).toEqual([]);
  });

  it("leave every line unrun when no device is found", async () => {
    peer = await startPeer([]);
    const run = await urx(["run", file("channel on get --channel 1\n"), "--json"], peer.listPort);
    expect(run.exit).toBe(3);
    expect(records(run.stdout)).toEqual([expect.objectContaining({ data: { mode: "execute", device: null, commands: [{ line: 1, outcome: "not_run" }], failure_line: null }, error: expect.objectContaining({ code: "device_not_found" }) })]);
  });

  it("mark the line a Ctrl+C stops as failed and the rest unrun, exiting 130", async () => {
    const at = await unit({ parameters: { "140:0:0": 1, "140:0:1": 1 }, holdReads: ["/vd/parameters/140:0:1"] });
    const interrupt = interrupts();
    const pending = urx(["run", file("channel on get --channel 1\nchannel on get --channel 2\nchannel on get --channel 3\n"), "--json"], at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain(get("140:0:1")));
    interrupt.send();
    const timer = setInterval(() => at.answerHeld(), 10);
    const run = await pending;
    clearInterval(timer);
    expect(run.exit).toBe(130);
    // The Ctrl+C is the run's error once: not again beside it.
    expect(run.stderr).not.toContain("also: interrupted");
    const lines = records(run.stdout);
    expect(lines.at(-1)).toMatchObject({ data: { commands: [{ line: 1, outcome: "succeeded" }, { line: 2, outcome: "failed" }, { line: 3, outcome: "not_run" }], failure_line: 2 }, error: { code: "interrupted" } });
  });

  it("preview a dry run's write after an earlier unsent one as unverified, not refused, and write nothing (O13, W4)", async () => {
    const at = await unit({ parameters: { "848:0:0": 1, "836:0:0": 0 } });
    const path = file("device follow-usb set --value off\ndevice sample-rate set --value 96000\n");
    const run = await urx(["run", path, "--dry-run", "--json"], at.listPort);
    expect(run.exit).toBe(0);
    const lines = records(run.stdout);
    expect(lines.map((line) => line.data.mode)).toEqual(["dry_run", "dry_run", "dry_run"]);
    expect(lines[1]?.data).toMatchObject({ outcome: "not_sent", unverified: [{ code: "follow_usb_off", message: expect.any(String), step: null }], line: 2 });
    expect(at.requests.filter((line) => line.includes("operation=value"))).toEqual([]);
    // The same line alone, with Follow USB on, is refused.
    const alone = await urx(["run", file("device sample-rate set --value 96000\n"), "--dry-run", "--json"], at.listPort);
    expect(alone.exit).toBe(1);
    expect(records(alone.stdout)[0]?.error.code).toBe("precondition_failed");
  });

  it("refuse a file past 1 MiB with no line inventory, and a line past 16 KiB at its number, before any device is involved (C9)", async () => {
    const at = await unit();
    const big = await urx(["run", file(Buffer.alloc(1024 * 1024 + 1, 0x23)), "--json"], at.listPort);
    expect(big.exit).toBe(2);
    expect(records(big.stdout)[0]).toMatchObject({ data: { commands: null, failure_line: null }, error: { code: "invalid_input" } });
    const long = await urx(["run", file(`channel on get --channel 1\n# ${"x".repeat(16 * 1024)}\nchannel on get --channel 2\n`), "--json"], at.listPort);
    expect(long.exit).toBe(2);
    expect(records(long.stdout)[0]).toMatchObject({ data: { commands: [{ line: 1, outcome: "not_run" }, { line: 3, outcome: "not_run" }], failure_line: 2 }, error: { code: "invalid_input" } });
    expect(at.requests).toEqual([]);
  });

  it("show the lines and the counts to a person", async () => {
    const at = await unit({ parameters: { "140:0:0": 1 } });
    const run = await urx(["run", file("channel on get --channel 1\nchannel on set --channel 1 --value off\n")], at.listPort);
    expect(run.exit).toBe(0);
    expect(run.stdout).toMatch(/^channel 1: on \(observed [^)]+\)\nchannel 1: off accepted\nrun: 2 succeeded, 0 failed, 0 not run\n$/);
  });
});

describe("a Ctrl+C, or a failed write, while the output is written (E1, O14, U5)", () => {
  const parameters = { "140:0:0": 1, "140:0:1": 1, "140:0:2": 1 };

  it("keep a line whose result was decided as it was, and stop before the next line, at a Ctrl+C while that result is written", async () => {
    for (const first of ["channel on get --channel 1", "channel on set --channel 1 --value on"]) {
      const at = await unit({ parameters });
      const interrupt = interrupts();
      const run = await urx(["run", file(`${first}\nchannel on get --channel 2\n`), "--json"], at.listPort, {
        interrupts: interrupt,
        stdout: (_chunk, index) => {
          if (index === 0) interrupt.send();
          return null;
        },
      });
      expect(run.exit, first).toBe(130);
      const lines = records(run.stdout);
      expect(lines[0], first).toMatchObject({ type: "result", data: { line: 1 }, error: null });
      expect(lines.at(-1), first).toMatchObject({
        type: "summary",
        data: { commands: [{ line: 1, outcome: "succeeded" }, { line: 2, outcome: "not_run" }], failure_line: null },
        error: { code: "interrupted" },
      });
      expect(at.requests, first).not.toContain(get("140:0:1"));
      await at.close();
      peer = undefined;
    }
  });

  it("exit 130 at a Ctrl+C while the summary is written, whatever the summary says", async () => {
    const at = await unit({ parameters });
    for (const [text, summary] of [
      ["channel on get --channel 1\nchannel on get --channel 2\n", 2],
      ["# nothing\n", 0],
      ["channel on get --channel 1\nfrobnicate\n", 0],
    ] as const) {
      const interrupt = interrupts();
      const run = await urx(["run", file(text), "--json"], at.listPort, {
        interrupts: interrupt,
        stdout: (_chunk, index) => {
          if (index === summary) interrupt.send();
          return null;
        },
      });
      expect(run.exit, text).toBe(130);
      expect(records(run.stdout).at(-1)?.type, text).toBe("summary");
    }
  });

  it("keep exit 6 after an earlier line's success when a later result or the summary cannot be written, and exit 1 without one (E1)", async () => {
    const at = await unit({ parameters });
    const closed = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    for (const [text, failing, exit] of [
      // The second line's result, after an accepted write.
      ["channel on set --channel 1 --value on\nchannel on get --channel 2\n", 1, 6],
      // The summary, after two lines that succeeded.
      ["channel on get --channel 1\nchannel on get --channel 2\n", 2, 6],
      // The first line's own result: nothing succeeded before it.
      ["channel on get --channel 1\nchannel on get --channel 2\n", 0, 1],
      // The summary of a file of comments.
      ["# nothing\n", 0, 1],
    ] as const) {
      const run = await urx(["run", file(text), "--json"], at.listPort, { stdout: (_chunk, index) => (index === failing ? closed() : null) });
      expect(run.exit, `${failing}: ${text}`).toBe(exit);
      expect(run.stderr, `${failing}: ${text}`).toContain("output_error");
    }
  });

  it("keep a failed line's own exit when the summary cannot be written, and exit 6 for a failure of the run itself after a success (E1)", async () => {
    const closed = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const knob = 'knob assignment set --bank 2 --knob c --function Monitor --parameter1 "Monitor 2" --parameter2 Level\n';
    const cases = [
      // The line's second write refused after its first was accepted: a partial success of its own.
      [{ writeResponses: { "/vd/parameters/771:0:6": 400 } }, knob, 6],
      // Its first write refused: nothing was accepted.
      [{ writeResponse: 400 }, knob, 4],
      // Both lines succeeded, then the guard's release failed: a failure of the run after a success.
      [{ parameters, registrationResponses: { [`${LOCK}?operation=unregist`]: 404 } }, "channel on set --channel 1 --value on\nchannel on get --channel 2\n", 6],
    ] as const;
    for (const [settings, text, exit] of cases) {
      for (const summaryFails of [false, true]) {
        const at = await unit(settings as Partial<PeerUnit>);
        const lines = text.split("\n").length - 1;
        const run = await urx(["run", file(text), "--json"], at.listPort, { stdout: (_chunk, index) => (summaryFails && index === lines ? closed() : null) });
        expect(run.exit, `${exit} ${summaryFails}`).toBe(exit);
        if (summaryFails) expect(run.stderr, `${exit}`).toContain("output_error");
        else expect(records(run.stdout).at(-1)?.type, `${exit}`).toBe("summary");
        await at.close();
        peer = undefined;
      }
    }
  });

  it("cancel the connection's operations once at a Ctrl+C, however many lines ran before it (U5)", async () => {
    const at = await unit({ parameters, holdReads: ["/vd/parameters/140:0:2"] });
    const { AddonTransport } = (await import(new URL("native/transport.js", dist).href)) as typeof import("../src/native/transport.js");
    const cancels = vi.spyOn(AddonTransport.prototype, "cancelAll");
    try {
      const interrupt = interrupts();
      const pending = urx(["run", file("channel on get --channel 1\nchannel on get --channel 2\nchannel on get --channel 3\n"), "--json"], at.listPort, { interrupts: interrupt });
      await vi.waitFor(() => expect(at.requests).toContain(get("140:0:2")));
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
  });
});

/**
 * Runs the built `runFile` on `path` with an io of the test's own: its Ctrl+C,
 * standard output and error, and an addon that cannot be loaded unless a run
 * that reaches a device names a listening peer (`listPort`).
 */
async function runWith(
  path: string,
  options: {
    readonly json?: boolean;
    readonly interrupts?: ReturnType<typeof interrupts>;
    /** Called once the run's Ctrl+C is subscribed, before the run starts. */
    readonly started?: () => void;
    readonly stdout?: (chunk: string, done: (error?: Error | null) => void) => void;
  } = {},
) {
  const { runFile } = (await import(new URL("run.js", dist).href)) as typeof import("../src/run.js");
  const { CommandInterruption } = (await import(new URL("interrupts.js", dist).href)) as typeof import("../src/interrupts.js");
  const { Diagnostics } = (await import(new URL("diagnostics.js", dist).href)) as typeof import("../src/diagnostics.js");
  const { BUILD_INFO } = (await import(new URL("build-info.js", dist).href)) as typeof import("../src/build-info.js");
  const interruption = new CommandInterruption((options.interrupts ?? interrupts()).value);
  const chunks = { stdout: [] as string[], stderr: [] as string[] };
  const stderr = { write: (chunk: string, done: (error?: Error | null) => void) => (chunks.stderr.push(chunk), done(null), true) };
  const runtime = { version: process.versions.node, platform: process.platform, arch: process.arch };
  const diagnostics = new Diagnostics({ stderr, verbose: false, build: BUILD_INFO, runtime, now: () => performance.now(), interruption }, "run");
  const stdout = {
    write: (chunk: string, done: (error?: Error | null) => void) => {
      chunks.stdout.push(chunk);
      if (options.stdout === undefined) done(null);
      else options.stdout(chunk, done);
      return true;
    },
  };
  const io = { stdout, diagnostics, addon: () => ({ ok: false, problem: "missing" }) as const, interruption };
  options.started?.();
  const exit = await runFile(io, { file: path, arguments: new Map() }, options.json ?? true);
  return { exit, stdout: chunks.stdout.join(""), stderr: chunks.stderr.join("") };
}

describe("a command file's run before and after its lines (B1, O14, E1)", () => {
  it("end at a second Ctrl+C before the file is read, with nothing read, run or written", async () => {
    const signals = interrupts();
    // The file holds a line that a read would refuse: nothing reports it.
    const run = await runWith(file("channel fader frobnicate --channel 1\n"), { interrupts: signals, started: () => (signals.send(), signals.send()) });
    expect(run).toEqual({ exit: 130, stdout: "", stderr: "" });
  });

  it("report an addon that cannot be loaded as the run's failure, every checked line unrun and no line failed", async () => {
    const run = await runWith(file("channel on get --channel 1\n# a comment\nchannel on set --channel 2 --value off\n"));
    expect(run.exit).toBe(1);
    expect(records(run.stdout)).toEqual([
      {
        type: "summary",
        command: "run",
        data: { mode: "execute", device: null, commands: [{ line: 1, outcome: "not_run" }, { line: 3, outcome: "not_run" }], failure_line: null },
        error: { code: "internal_error", message: "The native addon could not be loaded." },
      },
    ]);
  });

  it("tell a person which line the check before the run found invalid, after the counts, as no line that ran", async () => {
    const at = await unit();
    const run = await urx(["run", file("channel on get --channel 1\nchannel fader set --channel 1 --value loud\n")], at.listPort);
    expect(run.exit).toBe(2);
    expect(run.stdout).toBe("run: 0 succeeded, 0 failed, 2 not run; line 2 is invalid, so nothing ran\n");
    expect(run.stderr).toBe("urx: invalid_input: Line 2: --value is not one of the values `channel fader set` takes.\n");
    expect(at.requests).toEqual([]);
    // A line past the line bound is no command, and the count shows no line for it.
    const long = await urx(["run", file(`#${"a".repeat(16_384)}\n`)], at.listPort);
    expect(long.exit).toBe(2);
    expect(long.stdout).toBe("run: 0 succeeded, 0 failed, 0 not run; line 1 is invalid, so nothing ran\n");
  });

  it("tell a person which line failed as it ran, its error once: the line's result reports it, and the summary does not again (E3)", async () => {
    const at = await unit({ parameters: { "139:0:0": -600 }, writeResponse: 500 });
    const run = await urx(["run", file("channel fader get --channel 1\nchannel fader set --channel 1 --value=-10\n")], at.listPort);
    expect(run.exit).toBe(6);
    expect(run.stdout.split("\n").at(-2)).toBe("run: 1 succeeded, 1 failed, 0 not run; line 2 failed");
    expect(run.stderr.match(/^urx: device_rejected: /gm)).toHaveLength(1);
    expect(run.stderr).not.toContain("urx: also:");
  });

  it("point a line that is no command to the help as the shell asks for it", async () => {
    const at = await unit();
    const run = await urx(["run", file("channel on get --channel 1\nbogus\n")], at.listPort);
    expect(run.exit).toBe(2);
    expect(run.stderr).toBe("urx: invalid_input: Line 2: Unknown command. See `urx --help`.\n");
  });

  it("run on the device --device names", async () => {
    const at = await unit({ parameters: { "140:0:0": 1 } });
    const run = await urx(["run", file("channel on get --channel 1\n"), "--device", "<id-a>", "--json"], at.listPort);
    expect(run.exit).toBe(0);
    expect(records(run.stdout).at(-1)).toMatchObject({ type: "summary", data: { device: { id: "<id-a>", model: "URX44" }, commands: [{ line: 1, outcome: "succeeded" }] }, error: null });
    expect(at.requests).toEqual([...CONNECT, get("140:0:0")]);
  });

  it("end at a second Ctrl+C while the summary is written, writing nothing more", async () => {
    const signals = interrupts();
    let summaries = 0;
    // The summary's write never completes.
    const pending = runWith(file("# nothing\n"), { interrupts: signals, stdout: () => (summaries += 1) });
    await vi.waitFor(() => expect(summaries).toBe(1));
    signals.send();
    signals.send();
    const run = await pending;
    expect(run.exit).toBe(130);
    expect(run.stderr).toBe("");
  });

  it("report a summary standard output did not take within 5 seconds, or refused after a Ctrl+C, exiting 1 or 130", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let summaries = 0;
      const pending = runWith(file("# nothing\n"), { stdout: () => (summaries += 1) });
      await vi.waitFor(() => expect(summaries).toBe(1));
      await vi.advanceTimersByTimeAsync(5_000);
      const late = await pending;
      expect(late.exit).toBe(1);
      expect(late.stderr).toBe("urx: output_timeout: Standard output did not accept the output within 5 seconds.\n");
    } finally {
      vi.useRealTimers();
    }
    const signals = interrupts();
    const run = await runWith(file("# nothing\n"), {
      interrupts: signals,
      stdout: (_chunk, done) => {
        signals.send();
        done(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      },
    });
    expect(run.exit).toBe(130);
    expect(run.stderr).toBe("urx: output_error: Standard output could not be written.\n");
  });

  it("report the guard's failed release beside a line whose result could not be written, keeping that line's exit (E3)", async () => {
    const at = await unit({ parameters: { "140:0:0": 1 }, registrationResponses: { [`${LOCK}?operation=unregist`]: 404 } });
    const closed = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const run = await urx(["run", file("channel on set --channel 1 --value off\nchannel on get --channel 2\n"), "--json"], at.listPort, { stdout: (_chunk, index) => (index === 0 ? closed() : null) });
    expect(run.exit).toBe(1);
    // Nothing more is written once standard output failed: no summary.
    expect(run.stdout).toBe("");
    expect(run.stderr.split("\n").filter((line) => line.startsWith("urx: "))).toEqual([
      "urx: Firmware compatibility has not been verified.",
      "urx: output_error: Standard output could not be written.",
      "urx: also: device_rejected: The device rejected the request while its response was awaited.",
    ]);
    expect(at.requests.filter((line) => line.includes("operation=value"))).toEqual([value("140:0:0")]);
    expect(at.requests).not.toContain(get("140:0:1"));
  });
});

describe("a command file's one Console Lock guard at a Ctrl+C (F20-L-A, I3, U5)", () => {
  const lines = "channel on set --channel 1 --value off\nchannel on get --channel 2\n";

  it("end at a second Ctrl+C while the guard registers for a write line, or the line's fresh lock read or write awaits its answer, writing nothing more", async () => {
    const cases = [
      [{ holdRegistrations: true }, `<id-a> post ${LOCK}?operation=regist`],
      [{ holdReads: [LOCK] }, `<id-a> get ${LOCK}`],
      [{ holdWrites: ["/vd/parameters/140:0:0"] }, value("140:0:0")],
    ] as const;
    for (const [held, awaited] of cases) {
      const at = await unit({ parameters: { "140:0:0": 1, "140:0:1": 1 }, ...held });
      const interrupt = interrupts();
      const pending = urx(["run", file(lines), "--json"], at.listPort, { interrupts: interrupt });
      await vi.waitFor(() => expect(at.requests).toContain(awaited));
      interrupt.send();
      interrupt.send();
      const run = await pending;
      expect(run.exit, awaited).toBe(130);
      // Neither the line's result nor the summary is written, and the next line never starts.
      expect(run.stdout, awaited).toBe("");
      expect(at.requests, awaited).not.toContain(get("140:0:1"));
      await at.close();
      peer = undefined;
    }
  });

  it("send no value after a Ctrl+C that came while a write line's lock was read, though the read found it off", async () => {
    const at = await unit({ parameters: { "140:0:0": 1, "140:0:1": 1 }, holdReads: [LOCK] });
    const interrupt = interrupts();
    const pending = urx(["run", file(lines), "--json"], at.listPort, { interrupts: interrupt });
    await vi.waitFor(() => expect(at.requests).toContain(`<id-a> get ${LOCK}`));
    interrupt.send();
    const timer = setInterval(() => at.answerHeld(), 10);
    const run = await pending;
    clearInterval(timer);
    expect(run.exit).toBe(130);
    const [result, summary] = records(run.stdout);
    expect(result).toMatchObject({ type: "result", data: { outcome: "not_sent", line: 1 }, error: { code: "interrupted" } });
    expect(summary).toMatchObject({ type: "summary", data: { commands: [{ line: 1, outcome: "failed" }, { line: 2, outcome: "not_run" }], failure_line: 1 }, error: { code: "interrupted" } });
    expect(at.requests.filter((line) => line.endsWith("operation=value"))).toEqual([]);
    expect(at.requests.at(-1)).toBe(`<id-a> post ${LOCK}?operation=unregist`);
  });
});
