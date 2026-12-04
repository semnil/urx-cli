// `urx console` through the built CLI, the addon and the production Rust
// transport, on a fake terminal against a controlled local peer (K30): the
// terminal requirement (U5), startup's one connection or no prompt (U4), the
// prompts (U6), commands on the session's connection, an ordinary failure
// back at the prompt, the session-ending ones (N1, I4, U5), Ctrl+C at the
// prompt and during a command (I1–I3), input discarded while busy (U9), a
// paste refused whole (U8), and `device use` and `device current` (U4, U10).
// Needs `pnpm build` and `pnpm build:native`.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { LINE_BYTES } from "../src/command-file.js";
import { failure } from "../src/messages.js";
import type { AddonCheck } from "../src/native/addon.js";
import { startPeer, type Peer, type PeerUnit } from "./device-center-peer.js";
import { fullUnit } from "./self-test-fixture.js";
import { chunkBytes, currentOf, deviceValuesOf, fileBytes } from "./urxf-fixture.js";

const dist = new URL("../dist/", import.meta.url);

let peer: Peer | undefined;
afterEach(async () => {
  await peer?.close();
  peer = undefined;
});

const UNIT = { id: "<id-a>", model: "URX44", firmware: "1.5.0.1" };
const FIRMWARE = "urx: Firmware compatibility has not been verified.\n";
const get = (uri: string) => `<id-a> get /vd/parameters/${uri}`;

async function unit(settings: Partial<PeerUnit> = {}) {
  peer = await startPeer([{ ...UNIT, ...settings, parameters: { "895:0:0": 0, "139:0:0": -600, "140:0:0": 1, ...settings.parameters } }]);
  return peer;
}

/** A console session on a fake terminal: keys typed into its input, and what each stream received. */
async function session(
  listPort: number,
  args: string[] = [],
  options: {
    readonly terminal?: boolean;
    /** The addon check the session gets, in place of the built addon's. */
    readonly addon?: () => AddonCheck;
    /** Picks the writes to standard output and standard error that fail as a closed pipe's do. */
    readonly fails?: { readonly stdout?: (chunk: string) => boolean; readonly stderr?: (chunk: string) => boolean };
    /** The terminal's own Ctrl+C once, just after the nth listener (1-based) to it subscribes. */
    readonly signalAt?: number;
  } = {},
) {
  const { main } = (await import(new URL("main.js", dist).href)) as typeof import("../src/main.js");
  const { BUILD_INFO } = (await import(new URL("build-info.js", dist).href)) as typeof import("../src/build-info.js");
  const out = { stdout: [] as string[], stderr: [] as string[], editor: [] as string[] };
  // A stream's writes can be held, then completed in order when released.
  const held = { stdout: null as (() => void)[] | null, stderr: null as (() => void)[] | null };
  const picked = { stdout: (_chunk: string) => true, stderr: (_chunk: string) => true };
  const stream = (name: "stdout" | "stderr") => ({
    write: (chunk: string, done: (error?: Error | null) => void) => {
      if (options.fails?.[name]?.(chunk) === true) {
        done(Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
        return false;
      }
      const complete = () => (out[name].push(chunk), done(null));
      if (held[name] === null || !picked[name](chunk)) complete();
      else held[name].push(complete);
      return true;
    },
  });
  // The terminal's raw mode as set, with the number of requests the peer had seen by then.
  const raw: { readonly mode: boolean; readonly requests: number }[] = [];
  const input = Object.assign(new PassThrough(), { setRawMode: (mode: boolean) => raw.push({ mode, requests: peer?.requests.length ?? 0 }) });
  const editor = Object.assign(new PassThrough(), { columns: 200, isTTY: true });
  editor.on("data", (chunk: Buffer) => out.editor.push(chunk.toString("utf8")));
  // Once failing, every write to the terminal's standard error the predicate picks fails as a lost terminal's does.
  let editorFails: (chunk: string) => boolean = () => false;
  const write = editor.write.bind(editor) as (...args: unknown[]) => boolean;
  editor.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
    const done = (typeof encoding === "function" ? encoding : callback) as ((error?: Error | null) => void) | undefined;
    if (!editorFails(String(chunk))) return write(chunk, encoding, callback);
    done?.(Object.assign(new Error("EIO"), { code: "EIO" }));
    return false;
  }) as typeof editor.write;
  const signals = new Set<(count: number) => void>();
  let signalled = 0;
  let subscriptions = 0;
  const exit = main(["console", ...args], {
    stdout: stream("stdout"),
    stderr: stream("stderr"),
    build: BUILD_INFO,
    runtime: { version: process.versions.node, platform: process.platform, arch: process.arch },
    device: {
      interrupts: {
        subscribe: (handler) => {
          signals.add(handler);
          subscriptions += 1;
          if (subscriptions === options.signalAt) queueMicrotask(() => handler(++signalled));
          return () => signals.delete(handler);
        },
      },
      now: () => performance.now(),
      listPort,
      watchIntervalMs: 50,
      ...(options.addon === undefined ? {} : { addon: options.addon }),
      terminal: { input, inputIsTerminal: options.terminal ?? true, editorOutput: editor, errorIsTerminal: options.terminal ?? true },
    },
  });
  const text = (name: keyof typeof out) => out[name].join("");
  return {
    exit,
    /** Whether anything listens to the terminal's own Ctrl+C. */
    listening: () => signals.size > 0,
    /** Ctrl+C as the terminal's own signal, outside the prompt's raw mode. */
    signal: () => {
      signalled += 1;
      for (const handler of [...signals]) handler(signalled);
    },
    type: (keys: string) => input.write(keys),
    end: () => input.end(),
    /** The terminal input failing as a lost terminal's does. */
    fail: () => input.emit("error", Object.assign(new Error("EIO"), { code: "EIO" })),
    /** Holds the stream's later writes `picks` chooses, all by default, until `release`; how many are held. */
    hold: (name: "stdout" | "stderr", picks: (chunk: string) => boolean = () => true) => {
      held[name] ??= [];
      picked[name] = picks;
    },
    holding: (name: "stdout" | "stderr") => held[name]?.length ?? 0,
    release: (name: "stdout" | "stderr") => {
      const waiting = held[name] ?? [];
      held[name] = null;
      for (const complete of waiting) complete();
    },
    failEditor: (picks: (chunk: string) => boolean = () => true) => {
      editorFails = picks;
    },
    /** The terminal's standard error reporting an error of its own. */
    editorError: () => editor.emit("error", Object.assign(new Error("EIO"), { code: "EIO" })),
    raw: () => raw,
    stdout: () => text("stdout"),
    stderr: () => text("stderr"),
    editor: () => text("editor"),
    /** Waits until the editor has drawn `count` prompts. */
    prompts: async (count: number) => {
      await expect.poll(() => (text("editor").match(/urx(\(disconnected\))?> /g) ?? []).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(count);
    },
  };
}

describe("console startup (U4, U5, U6)", () => {
  it("refuse a session without a terminal before connecting", async () => {
    const at = await unit();
    const console_ = await session(at.listPort, [], { terminal: false });
    expect(await console_.exit).toBe(2);
    expect(console_.stderr()).toBe("urx: invalid_input: `urx console` needs a terminal for its input and for standard error.\n");
    expect(at.requests).toEqual([]);
  });

  it("open no prompt when no device can be selected", async () => {
    peer = await startPeer([]);
    const console_ = await session(peer.listPort);
    expect(await console_.exit).toBe(3);
    expect(console_.stderr()).toContain("urx: device_not_found:");
    expect(console_.editor()).not.toContain("urx> ");
  });

  it("show the device it connected to, then the prompt, and end at exit with the connection closed", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    expect(console_.stderr()).toBe(`${FIRMWARE}urx: Connected to URX44 <id-a>.\n`);
    console_.type("channel fader get --channel 1\r");
    await console_.prompts(2);
    expect(console_.stdout()).toMatch(/^channel 1: -6 dB \(observed .+\)\n$/);
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
    expect(at.requests).toContain(get("139:0:0"));
    await expect.poll(() => at.openSockets()).toBe(0);
  });
});

describe("console startup interrupted", () => {
  it("end with 130 and no prompt at a Ctrl+C before the connection is verified", async () => {
    // The opening waits on the device's record, which the peer holds.
    const at = await unit({ holdDevice: true });
    const console_ = await session(at.listPort);
    await expect.poll(() => at.requests.includes("<id-a> get /vd/device")).toBe(true);
    expect(console_.listening()).toBe(true);
    console_.signal();
    expect(await console_.exit).toBe(130);
    expect(console_.editor()).not.toContain("urx> ");
  });
});

describe("commands at the prompt (I1, I2, I4, U9)", () => {
  it("return to the prompt after an ordinary failure, and run the next command", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("channel fader set --channel 1 --value 99 --json\r");
    await console_.prompts(2);
    expect(JSON.parse(console_.stdout()).error.code).toBe("invalid_input");
    console_.type("frobnicate\r");
    await console_.prompts(3);
    expect(console_.stderr()).toContain("urx: invalid_input: Unknown command.");
    console_.type("channel fader get --channel 1 --json\r");
    await console_.prompts(4);
    expect(console_.stdout().trim().split("\n").map((line) => JSON.parse(line).command)).toEqual(["channel fader set", "channel fader get"]);
    console_.type("\x03");
    expect(await console_.exit).toBe(0);
  });

  it("end normally at Ctrl+C or the end of input at the prompt, running nothing half typed", async () => {
    for (const ending of ["\x03", "end", "\x04"]) {
      const at = await unit();
      const console_ = await session(at.listPort);
      await console_.prompts(1);
      if (ending === "end") console_.end();
      else console_.type(`${ending === "\x03" ? "channel fader get --channel 1" : ""}${ending}`);
      expect(await console_.exit, JSON.stringify(ending)).toBe(0);
      expect(at.requests.filter((request) => request.includes("139:0:0"))).toEqual([]);
      await at.close();
      peer = undefined;
    }
  });

  it("discard what is typed while a command runs, with one notice at the prompt", async () => {
    const at = await unit({ holdReads: ["/vd/parameters/139:0:0"] });
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("channel fader get --channel 1\r");
    await expect.poll(() => at.requests.includes(get("139:0:0"))).toBe(true);
    console_.type("channel on get --channel 1\rmore");
    await new Promise((resolve) => setTimeout(resolve, 50));
    at.answerHeld();
    await console_.prompts(2);
    expect(console_.stderr()).toContain("urx: Input received while the command ran was discarded.\n");
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
    // The line typed while busy never ran.
    expect(at.requests.filter((request) => request.includes("140:"))).toEqual([]);
  });

  it("cancel a command at the first Ctrl+C and return to the prompt; a second ends the session with 130", async () => {
    const at = await unit({ holdReads: ["/vd/parameters/139:0:0"] });
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("channel fader watch --channel 1\r");
    await expect.poll(() => at.requests.includes(get("139:0:0"))).toBe(true);
    console_.type("\x03");
    at.answerHeld();
    await console_.prompts(2);
    expect(console_.stderr()).toContain("urx: interrupted:");
    console_.type("channel fader get --channel 1\r");
    await expect.poll(() => at.requests.filter((request) => request === get("139:0:0")).length).toBe(2);
    console_.type("\x03\x03");
    expect(await console_.exit).toBe(130);
  });

  it("end the session when the input ends while a command runs (I4)", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("channel fader watch --channel 1\r");
    await expect.poll(() => at.requests.filter((request) => request === get("139:0:0")).length).toBeGreaterThan(1);
    console_.end();
    expect(await console_.exit).toBe(1);
    expect(console_.stderr()).toContain("urx: input_closed:");
    await expect.poll(() => at.openSockets()).toBe(0);
  });
});

describe("input, endings and output around the prompt (U5, U8, U9, I1, I4, N1)", () => {
  const PASTE_START = "\x1b[200~";
  const PASTE_END = "\x1b[201~";
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  it("run one line of what arrives at once and discard the rest, while its command runs", async () => {
    const at = await unit({ holdReads: ["/vd/parameters/139:0:0"] });
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("channel fader get --channel 1\rchannel on get --channel 1\r");
    await expect.poll(() => at.requests.includes(get("139:0:0"))).toBe(true);
    await settle();
    // The second line did not start while the first ran.
    expect(at.requests.filter((request) => request.includes("140:"))).toEqual([]);
    at.answerHeld();
    await console_.prompts(2);
    expect(console_.stderr()).toContain("urx: Input received while the command ran was discarded.\n");
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
    expect(at.requests.filter((request) => request.includes("140:"))).toEqual([]);
  });

  it("give a Ctrl+C that arrives with a line to that line's command", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("channel fader get --channel 1\r\x03");
    // The Ctrl+C reaches the command before it sends anything, and the session goes on.
    await console_.prompts(2);
    expect(console_.stderr()).toContain("urx: interrupted:");
    expect(at.requests.filter((request) => request.includes("139:0:0"))).toEqual([]);
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
  });

  it("discard a paste that began while a command ran, though it ends at the prompt", async () => {
    const at = await unit({ holdReads: ["/vd/parameters/139:0:0"] });
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("channel fader get --channel 1\r");
    await expect.poll(() => at.requests.includes(get("139:0:0"))).toBe(true);
    console_.type(`${PASTE_START}channel on get --channel 1`);
    await settle();
    at.answerHeld();
    await console_.prompts(2);
    console_.type(`${PASTE_END}\r`);
    await console_.prompts(3);
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
    expect(at.requests.filter((request) => request.includes("140:"))).toEqual([]);
  });

  it("read the terminal key by key from the start, and stop the startup at a Ctrl+C key", async () => {
    const at = await unit({ holdDevice: true });
    const console_ = await session(at.listPort);
    await expect.poll(() => at.requests.includes("<id-a> get /vd/device")).toBe(true);
    // Raw mode before the first request: a line typed meanwhile is not held by the terminal for the prompt.
    expect(console_.raw()[0]).toEqual({ mode: true, requests: 0 });
    console_.type("\x03");
    expect(await console_.exit).toBe(130);
    expect(console_.editor()).not.toContain("urx> ");
    expect(console_.raw().at(-1)?.mode).toBe(false);
  });

  it("end the session with the input's failure at the prompt, and its end normally", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.fail();
    expect(await console_.exit).toBe(1);
    expect(console_.stderr()).toContain("urx: input_error:");
    await expect.poll(() => at.openSockets()).toBe(0);
  });

  it.each(["end", "fail", "lost"] as const)("end the session when the input or the connection ends while the discard notice is written (%s)", async (ending) => {
    const at = await unit({ holdReads: ["/vd/parameters/139:0:0"] });
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("channel fader get --channel 1\r");
    await expect.poll(() => at.requests.includes(get("139:0:0"))).toBe(true);
    console_.type("x");
    console_.hold("stderr");
    at.answerHeld();
    await expect.poll(() => console_.holding("stderr")).toBeGreaterThan(0);
    if (ending === "end") console_.end();
    else if (ending === "fail") console_.fail();
    else {
      await at.close();
      peer = undefined;
    }
    await settle();
    console_.release("stderr");
    expect(await console_.exit).toBe(ending === "lost" ? 3 : 1);
    // No prompt after the first.
    expect((console_.editor().match(/urx(\(disconnected\))?> /g) ?? []).length).toBe(1);
    if (at !== undefined && ending !== "lost") await expect.poll(() => at.openSockets()).toBe(0);
  });

  it("take no line once the connection is lost at the prompt, while its loss is reported", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.hold("stderr");
    await at.close();
    peer = undefined;
    await expect.poll(() => console_.holding("stderr")).toBeGreaterThan(0);
    console_.type("device current\rexit\r");
    await settle();
    console_.release("stderr");
    expect(await console_.exit).toBe(3);
    expect(console_.stdout()).toBe("");
    expect(console_.stderr()).toContain("urx: connection_lost:");
  }, 20_000);

  it.each(["a refused paste", "a typed key"] as const)("end the session when the terminal can no longer be written, and run nothing typed after (%s)", async (writer) => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.failEditor();
    // The session writes a refused paste's line; the editor echoes a typed key itself.
    console_.type(writer === "a refused paste" ? `${PASTE_START}a\nb${PASTE_END}` : "c");
    console_.type("hannel fader get --channel 1\r");
    expect(await console_.exit).toBe(1);
    expect(console_.stderr()).toContain("urx: output_error:");
    expect(at.requests.filter((request) => request.includes("139:0:0"))).toEqual([]);
    await expect.poll(() => at.openSockets()).toBe(0);
  });

  it.each(["device current\r", "exit\r"])("run nothing of a line whose own echo failed, and keep the failure (%j)", async (line) => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.failEditor();
    console_.type(line);
    expect(await console_.exit).toBe(1);
    expect(console_.stdout()).toBe("");
    await expect.poll(() => at.openSockets()).toBe(0);
  });

  it("stop a switch under way when the terminal fails, and close the connection it was opening", async () => {
    peer = await startPeer([
      { ...UNIT, parameters: { "895:0:0": 0 } },
      { id: "<id-b>", model: "URX44", firmware: "1.5.0.1", holdDevice: true, parameters: { "895:0:0": 0 } },
    ]);
    const at = peer;
    const console_ = await session(at.listPort, ["--device", "<id-a>"]);
    await console_.prompts(1);
    console_.type("device use --id <id-b>\r");
    await expect.poll(() => at.requests.includes("<id-b> get /vd/device")).toBe(true);
    // The failure's line alone is held: the switch stops at the failure, not once its line is out.
    console_.hold("stderr", (chunk) => chunk.includes("output_error"));
    console_.editorError();
    await settle();
    at.answerHeld();
    // Long enough for a switch the failure did not stop to verify the connection and write its line.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    console_.release("stderr");
    expect(await console_.exit).toBe(1);
    expect(console_.stderr()).not.toContain("Connected to URX44 <id-b>");
    await expect.poll(() => at.openSockets()).toBe(0);
  });

  it.each([1, 2, 3, 4, 5])("discard a paste whose start began to arrive while a command ran, split after %i bytes and 180 ms", async (split) => {
    const at = await unit({ holdReads: ["/vd/parameters/139:0:0"] });
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("channel fader get --channel 1\r");
    await expect.poll(() => at.requests.includes(get("139:0:0"))).toBe(true);
    console_.type(PASTE_START.slice(0, split));
    await settle();
    at.answerHeld();
    await console_.prompts(2);
    await new Promise((resolve) => setTimeout(resolve, 180));
    console_.type(`${PASTE_START.slice(split)}channel on get --channel 1${PASTE_END}\r`);
    await console_.prompts(3);
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
    expect(at.requests.filter((request) => request.includes("140:"))).toEqual([]);
  });

  it.each([1, 3, 5])("refuse a multiline paste at the prompt whose start came split after %i bytes and 180 ms", async (split) => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type(PASTE_START.slice(0, split));
    await new Promise((resolve) => setTimeout(resolve, 180));
    console_.type(`${PASTE_START.slice(split)}# note\rchannel on get --channel 1\r${PASTE_END}`);
    await expect.poll(() => console_.editor()).toContain("urx: invalid_input: The paste holds a line break");
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
    expect(at.requests.filter((request) => request.includes("140:"))).toEqual([]);
  });

  it("go on after Escape and then Enter, which the editor takes as no line", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("\x1b");
    await new Promise((resolve) => setTimeout(resolve, 180));
    console_.type("\r");
    await settle();
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
  });

  it.each(["exit\r", "\x03"])("take the next line after an Enter whose LF came apart from its CR (%j)", async (next) => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("device current\r");
    await console_.prompts(2);
    console_.type("\n");
    await settle();
    console_.type(next);
    expect(await console_.exit).toBe(0);
    expect(console_.stdout()).toBe("<id-a>  URX44\n");
  });

  it("fail a normal end whose last write to the terminal fails", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    // The write that turns bracketed paste off, at the end.
    console_.failEditor((chunk) => chunk === "\x1b[?2004l");
    console_.type("exit\r");
    expect(await console_.exit).toBe(1);
    await expect.poll(() => at.openSockets()).toBe(0);
  });
});

describe("device commands on the session's connection", () => {
  it("apply a settings file and list the devices without changing the target", async () => {
    const params = currentOf("URX44");
    const at = await unit({ parameters: deviceValuesOf(params) });
    const folder = mkdtempSync(join(tmpdir(), "urx-console-"));
    try {
      const path = join(folder, "setup.urxf");
      writeFileSync(path, fileBytes(chunkBytes("CURRENT", params)));
      const console_ = await session(at.listPort);
      await console_.prompts(1);
      console_.type(`settings apply ${path} --json\r`);
      await console_.prompts(2);
      const applied = JSON.parse(console_.stdout());
      expect(applied.error).toBeNull();
      expect((applied.data.steps as { outcome: string }[]).every((step) => step.outcome === "accepted")).toBe(true);
      console_.type("device list --json\r");
      await console_.prompts(3);
      expect(JSON.parse(console_.stdout().trim().split("\n").at(-1) as string).data.devices).toEqual([{ id: "<id-a>", model: "URX44", firmware: "1.5.0.1" }]);
      console_.type("device current\r");
      await console_.prompts(4);
      expect(console_.stdout().endsWith("<id-a>  URX44\n")).toBe(true);
      console_.type("exit\r");
      expect(await console_.exit).toBe(0);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 60_000);

  it("run a self-test on the session's connection and return to the prompt; refuse its dry run, which is the shell's (F22-T-A)", { timeout: 30_000 }, async () => {
    const at = await unit({ defaultValue: 0, notifyWrites: true, parameters: { ...fullUnit("URX44"), "139:0:0": -600, "140:0:0": 1 } });
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("self-test --json\r");
    await console_.prompts(2);
    const tested = JSON.parse(console_.stdout().trim().split("\n").at(-1) as string);
    expect(tested).toMatchObject({ command: "self-test", error: null, data: { mode: "execute", refused: false, restored: true } });
    expect((tested.data.items as { verdict: string }[]).some((item) => item.verdict === "round_tripped")).toBe(true);
    expect((tested.data.items as { verdict: string }[]).every((item) => ["round_tripped", "excluded", "not_applicable", "unread"].includes(item.verdict))).toBe(true);
    console_.type("self-test --dry-run\r");
    await console_.prompts(3);
    expect(console_.stderr()).toContain("urx: invalid_input: Unknown argument for `self-test`. See `self-test --help`.\n");
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
  });

  it("stop a self-test's write backs after its Ctrl+C once the input ends, sending no write after it (I4, ST-32)", { timeout: 30_000 }, async () => {
    let console_: Awaited<ReturnType<typeof session>> | undefined;
    // The second write is held while Ctrl+C is typed, then answered, so the run has taken the Ctrl+C before it writes
    // again, with two writes to put back: the next write is the first write back, which is held while the input ends,
    // then answered, and the second write back must not follow.
    let writes = 0;
    let heldAt = -1;
    const at = await unit({
      defaultValue: 0,
      notifyWrites: true,
      parameters: { ...fullUnit("URX44"), "139:0:0": -600, "140:0:0": 1 },
      holdIf: (method) => {
        if (method !== "post") return false;
        writes += 1;
        if (writes === 2) {
          setTimeout(() => {
            console_?.type("\x03");
            setTimeout(() => at.answerHeld(), 300);
          }, 0);
          return true;
        }
        if (writes !== 3) return false;
        heldAt = at.requests.length;
        setTimeout(() => {
          console_?.end();
          setTimeout(() => at.answerHeld(), 300);
        }, 0);
        return true;
      },
    });
    console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("self-test --json\r");
    const exit = await console_.exit;
    expect(heldAt).toBeGreaterThan(0);
    // No write is sent after the held one: only the subscriptions are ended.
    expect(at.requests.slice(heldAt).filter((request) => request.includes("operation=value"))).toEqual([]);
    // The run keeps its first cause, and the session ends as an input that closed while a command ran does.
    expect(JSON.parse(console_.stdout().trim().split("\n").at(-1) as string)).toMatchObject({ command: "self-test", error: { code: "interrupted" } });
    expect(exit).toBe(1);
  });

  it("keep a self-test stopped by Ctrl+C before any write as interrupted when the input ends while it releases its guard (I4)", { timeout: 30_000 }, async () => {
    // A capture read and the Console Lock guard's release are held, so the input ends while the stopped run still runs.
    const at = await unit({ defaultValue: 0, notifyWrites: true, parameters: fullUnit("URX44"), holdIf: (method, key) => (method === "get" && key === "139:0:0") || (method === "unregist" && key === "895:0:0") });
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("self-test --json\r");
    await expect.poll(() => at.requests.includes(get("139:0:0"))).toBe(true);
    // The Ctrl+C stops the run once the read it waits for is answered.
    console_.type("\x03");
    at.answerHeld();
    await expect.poll(() => at.requests.includes("<id-a> post /vd/parameters/895:0:0?operation=unregist")).toBe(true);
    console_.end();
    at.answerHeld();
    expect(await console_.exit).toBe(1);
    expect(JSON.parse(console_.stdout().trim().split("\n").at(-1) as string)).toMatchObject({ command: "self-test", error: { code: "interrupted" }, data: { restore_lines: [] } });
    // Stopped before its first write: nothing was written, and the later stop added no cause of its own.
    expect(at.requests.filter((request) => request.includes("operation=value"))).toEqual([]);
    expect(console_.stderr()).not.toContain("urx: also:");
  });

  it("end the session at a response deadline (N1)", async () => {
    const at = await unit({ silent: ["/vd/parameters/139:0:0"] });
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("channel fader get --channel 1\r");
    expect(await console_.exit).toBe(1);
    expect(console_.stderr()).toContain("urx: response_timeout:");
    expect(console_.editor().match(/urx> /g)).toHaveLength(1);
  }, 20_000);
});

describe("history and completion (U1, U2, U7)", () => {
  it("recall submitted lines, a refused one included, but no comment, blank line or repeat of the one before", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    for (const [line, count] of [
      ["frobnicate", 2],
      ["# a note", 3],
      ["   ", 4],
      ["channel fader get --channel 1", 5],
      ["channel fader get --channel 1", 6],
    ] as const) {
      console_.type(`${line}\r`);
      await console_.prompts(count);
    }
    // Up once is the read, twice the refused line: the comment, the blank line and the repeat were not kept.
    console_.type("\x1b[A\x1b[A\r");
    await console_.prompts(7);
    expect(console_.stderr().match(/urx: invalid_input: Unknown command\./g)).toHaveLength(2);
    expect(at.requests.filter((request) => request === get("139:0:0"))).toHaveLength(2);
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
  });

  it("keep no line past the line bound, which is refused once, and recall the line before it instead (C9, U7)", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("x1\r");
    await console_.prompts(2);
    console_.type(`${"y".repeat(LINE_BYTES + 1)}\r`);
    await console_.prompts(3);
    expect(console_.stderr().match(/urx: invalid_input: The line is longer than 16384 bytes\./g)).toHaveLength(1);
    const typed = console_.editor().length;
    console_.type("\x1b[A");
    await expect.poll(() => console_.editor().slice(typed)).toContain("x1");
    expect(console_.editor().slice(typed)).not.toContain("y");
    console_.type("\x03");
    expect(await console_.exit).toBe(0);
  });

  it("keep the latest 100 entries", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    for (let index = 1; index <= 101; index += 1) {
      console_.type(`x${index}\r`);
      await console_.prompts(index + 1);
    }
    const typed = console_.editor().length;
    console_.type("\x1b[A".repeat(101));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Recalled lines are redrawn whole: x101 back to x2, never x1, which went past the bound.
    const recalled = [...console_.editor().slice(typed).matchAll(/urx> (x\d+)\x1b\[/g)].map((match) => match[1]);
    expect(recalled).toEqual(Array.from({ length: 100 }, (_, index) => `x${101 - index}`));
    console_.type("\x03");
    expect(await console_.exit).toBe(0);
  }, 30_000);

  it("complete a command word with Tab, and run it only at Enter", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("device cu\t");
    await expect.poll(() => console_.editor()).toMatch(/device current ?(\x1b\[\d+G)?$/);
    expect(console_.stdout()).toBe("");
    console_.type("\r");
    await console_.prompts(2);
    expect(console_.stdout()).toBe("<id-a>  URX44\n");
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
  });
});

describe("a paste at the prompt (U8)", () => {
  it("insert a one-line paste without running it, and refuse a multiline one whole, keeping the line", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("\x1b[200~channel fader get --channel 1\r\n\x1b[201~");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(at.requests).not.toContain(get("139:0:0"));
    console_.type("\r");
    await console_.prompts(2);
    expect(at.requests).toContain(get("139:0:0"));
    console_.type("channel on");
    console_.type("\x1b[200~ get\nexit\x1b[201~");
    await expect.poll(() => console_.editor()).toContain("urx: invalid_input: The paste holds a line break or a control character; nothing was inserted.\n");
    console_.type(" get --channel 1 --json\r");
    await console_.prompts(4);
    expect(JSON.parse(console_.stdout().trim().split("\n").at(-1) as string).command).toBe("channel on get");
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
  });

  it("refuse a paste that would take the line being edited past the line bound, keeping that line (C9)", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    // A command whose value is padded with spaces to 10,000 bytes, then a paste of 10,000 more.
    const command = "channel fader get --channel 1 --json";
    const typed = `${command}${" ".repeat(10_000 - command.length)}`;
    expect(Buffer.byteLength(typed, "utf8")).toBe(10_000);
    console_.type(typed);
    console_.type(`\x1b[200~${"b".repeat(10_000)}\x1b[201~`);
    await expect.poll(() => console_.editor()).toContain(`urx: invalid_input: The paste would make the line longer than ${LINE_BYTES} bytes; nothing was inserted.\n`);
    // The line typed before the paste is still there, and runs; the refusal drew the second prompt.
    console_.type("\r");
    await console_.prompts(3);
    expect(JSON.parse(console_.stdout().trim()).command).toBe("channel fader get");
    expect(console_.stderr()).not.toContain("The line is longer than");
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
  });
});

describe("the session's connection (U4, U6, U10, N1)", () => {
  it("leave the session disconnected after a failed switch, refuse device commands, and connect again", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("device use --id <id-z>\r");
    await expect.poll(() => console_.editor()).toContain("urx(disconnected)> ");
    expect(console_.stderr()).toContain("urx: device_not_found:");
    console_.type("channel fader get --channel 1 --json\r");
    await console_.prompts(3);
    expect(JSON.parse(console_.stdout()).error.code).toBe("not_connected");
    console_.type("device current\r");
    await console_.prompts(4);
    expect(console_.stdout()).toContain("disconnected\n");
    console_.type("device use --id <id-a>\r");
    await console_.prompts(5);
    expect(console_.editor()).toMatch(/urx> (\x1b\[\d+G)?$/);
    expect(console_.stderr().match(/urx: Connected to URX44 <id-a>\.\n/g)).toHaveLength(2);
    console_.type("device current --json\r");
    await console_.prompts(6);
    expect(JSON.parse(console_.stdout().trim().split("\n").at(-1) as string).data.device).toEqual({ id: "<id-a>", model: "URX44" });
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
  });

  it("end the session when the connection is lost while it waits at the prompt, with nothing typed (N1, K37)", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    await at.close();
    peer = undefined;
    // Nothing is typed: the connection's own end ends the session.
    expect(await console_.exit).toBe(3);
    expect(console_.stderr()).toBe(`${FIRMWARE}urx: Connected to URX44 <id-a>.\nurx: connection_lost: ${failure("connection_lost").message}\n`);
  }, 20_000);
});

describe("lines the console answers itself, and its endings on failed output", () => {
  it("answer help and the version at the prompt, and refuse a line too long, an open quote and a refused --json line as the shell does (C9, O9)", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    const sent = at.requests.length;
    console_.type("--help\r");
    await console_.prompts(2);
    expect(console_.stdout()).toMatch(/^Usage: /);
    const help = console_.stdout().length;
    console_.type("--version\r");
    await console_.prompts(3);
    expect(console_.stdout().slice(help)).toMatch(/^urx [^\n]+\ncommon [^\n]+\nbridge-api-expected 7\nruntime /);
    const version = console_.stdout().length;
    console_.type(`channel fader get --channel "1\r`);
    await console_.prompts(4);
    expect(console_.stderr()).toContain("urx: invalid_input: A quote is not closed.\n");
    console_.type(`# ${"a".repeat(16383)}\r`);
    await console_.prompts(5);
    // A comment of 16385 bytes runs nothing and refuses nothing; a line of as many bytes is refused.
    expect(console_.stderr()).not.toContain("longer than");
    console_.type(`x ${"a".repeat(16383)}\r`);
    await console_.prompts(6);
    expect(console_.stderr()).toContain("urx: invalid_input: The line is longer than 16384 bytes.\n");
    console_.type("channel fader get --json\r");
    await console_.prompts(7);
    console_.type("frobnicate --json\r");
    await console_.prompts(8);
    // A command without --json keeps its refusal on standard error.
    console_.type("exit --json\r");
    await console_.prompts(9);
    expect(console_.stdout().slice(version).trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      { type: "result", command: "channel fader get", data: null, error: { code: "invalid_input", message: "`channel fader get` needs --channel. See `channel fader get --help`." } },
      { type: "result", command: null, data: null, error: { code: "invalid_input", message: expect.stringMatching(/^Unknown command\./) } },
    ]);
    expect(console_.stderr()).toMatch(/urx: invalid_input: Unknown argument for `exit`\. See `exit --help`\.\n$/);
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
    // None of these lines sent the device anything.
    expect(at.requests.slice(sent)).toEqual([]);
  });

  it("end the session when standard output does not take the help it asked for (U5)", async () => {
    const at = await unit();
    const console_ = await session(at.listPort, [], { fails: { stdout: () => true } });
    await console_.prompts(1);
    console_.type("--help\r");
    expect(await console_.exit).toBe(1);
    expect((console_.editor().match(/urx> /g) ?? []).length).toBe(1);
    await expect.poll(() => at.openSockets()).toBe(0);
  });

  it("run a meter watch on the session's connection until Ctrl+C, then refuse a reduction watch's selection at the prompt", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    console_.type("meter level watch --channel 1 --tap post --json\r");
    await expect.poll(() => at.requests.includes("<id-a> post /vd/meters/115:0?operation=regist")).toBe(true);
    at.notify("<id-a>", "/vd/meters/115:0", -125);
    await expect.poll(() => console_.stdout()).toContain('"type":"observation"');
    console_.type("\x03");
    await console_.prompts(2);
    console_.type("meter reduction watch --json\r");
    await console_.prompts(3);
    const lines = console_.stdout().trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => [line.type, line.command, line.data.reading?.value ?? null, line.error?.code ?? null])).toEqual([
      ["observation", "meter level watch", -12.5, null],
      ["result", "meter level watch", null, "interrupted"],
      ["result", "meter reduction watch", null, "invalid_input"],
    ]);
    // The watch ran on the session's connection, which it did not close.
    expect(lines[0].data.device).toEqual({ id: "<id-a>", model: "URX44" });
    expect(at.requests.filter((request) => request.includes("/vd/meters/"))).toEqual(["<id-a> post /vd/meters/115:0?operation=regist", "<id-a> post /vd/meters/115:0?operation=unregist"]);
    expect(at.requests.filter((request) => request === "<id-a> get /vd/device")).toHaveLength(1);
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
  });

  it("end the session with exit 1 when the connection's loss cannot be reported (U5, N1)", async () => {
    const at = await unit();
    let failing = false;
    const console_ = await session(at.listPort, [], { fails: { stderr: () => failing } });
    await console_.prompts(1);
    failing = true;
    await at.close();
    peer = undefined;
    // Exit 3 had its line been written.
    expect(await console_.exit).toBe(1);
    expect(console_.stderr()).not.toContain("connection_lost");
  }, 20_000);

  it("end the session when the notice of discarded input cannot be written (U5, U9)", async () => {
    const at = await unit({ holdReads: ["/vd/parameters/139:0:0"] });
    const console_ = await session(at.listPort, [], { fails: { stderr: (chunk) => chunk.startsWith("urx: Input received") } });
    await console_.prompts(1);
    console_.type("channel fader get --channel 1\r");
    await expect.poll(() => at.requests.includes(get("139:0:0"))).toBe(true);
    console_.type("x");
    at.answerHeld();
    expect(await console_.exit).toBe(1);
    expect(console_.stdout()).toMatch(/^channel 1: -6 dB/);
    expect((console_.editor().match(/urx> /g) ?? []).length).toBe(1);
    await expect.poll(() => at.openSockets()).toBe(0);
  });
});

describe("the console's terminal and its final close (U5, I3, N2)", () => {
  it("exit 1 when the refusal of a session without a terminal cannot be written (U5)", async () => {
    const at = await unit();
    const console_ = await session(at.listPort, [], { terminal: false, fails: { stderr: () => true } });
    expect(await console_.exit).toBe(1);
    expect(console_.stdout()).toBe("");
    expect(at.requests).toEqual([]);
  });

  it("end a session with 130 at a Ctrl+C while the connection closes after exit, still closing it (I3, N2)", async () => {
    const at = await unit();
    // The startup listens first; the second listener is the final close's, which gets the Ctrl+C.
    const console_ = await session(at.listPort, [], { signalAt: 2 });
    await console_.prompts(1);
    console_.type("exit\r");
    expect(await console_.exit).toBe(130);
    expect(console_.stderr()).toBe(`${FIRMWARE}urx: Connected to URX44 <id-a>.\nurx: interrupted: Interrupted.\n`);
    await expect.poll(() => at.openSockets()).toBe(0);
  });
});

describe("console startup and switches that end without a connection", () => {
  it("open no prompt when the addon cannot be used, connecting nothing (U4)", async () => {
    const at = await unit();
    const console_ = await session(at.listPort, [], { addon: () => ({ ok: false, problem: "missing" }) });
    expect(await console_.exit).toBe(1);
    expect(console_.stderr()).toBe("urx: internal_error: The native addon could not be loaded.\n");
    expect(at.requests).toEqual([]);
    expect(console_.editor()).not.toContain("urx> ");
  });

  it("close the connection and open no prompt when standard error does not take the connected line (U5, U6)", async () => {
    const at = await unit();
    const console_ = await session(at.listPort, [], { fails: { stderr: (chunk) => chunk.startsWith("urx: Connected to") } });
    expect(await console_.exit).toBe(1);
    expect(console_.editor()).not.toContain("urx> ");
    expect(at.requests).toContain("<id-a> get /vd/device");
    await expect.poll(() => at.openSockets()).toBe(0);
  });

  it("stop the startup when the input ends before the connection is verified (I4)", async () => {
    const at = await unit({ holdDevice: true });
    const console_ = await session(at.listPort);
    await expect.poll(() => at.requests.includes("<id-a> get /vd/device")).toBe(true);
    console_.end();
    expect(await console_.exit).toBe(1);
    expect(console_.stderr()).toContain("urx: input_closed:");
    expect(console_.editor()).not.toContain("urx> ");
  });

  it("close a switch's connection to a model this CLI does not support, leaving the session disconnected", async () => {
    peer = await startPeer([
      { ...UNIT, parameters: { "895:0:0": 0 } },
      { id: "<id-b>", model: "URX99", firmware: "1.5.0.1", parameters: { "895:0:0": 0 } },
    ]);
    const at = peer;
    const console_ = await session(at.listPort, ["--device", "<id-a>"]);
    await console_.prompts(1);
    console_.type("device use --id <id-b> --json\r");
    await expect.poll(() => console_.editor()).toContain("urx(disconnected)> ");
    expect(JSON.parse(console_.stdout())).toMatchObject({ command: "device use", data: { device: null }, error: { code: "unsupported_operation" } });
    expect(at.requests).toContain("<id-b> get /vd/device");
    // The URX99's connection was closed; the session holds none.
    await expect.poll(() => at.openSockets()).toBe(0);
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
  });

  it("connect nothing when a Ctrl+C comes with the switch's line, leaving the session disconnected (U10)", async () => {
    const at = await unit();
    const console_ = await session(at.listPort);
    await console_.prompts(1);
    const discoveries = () => at.requests.filter((request) => request.startsWith("list ")).length;
    expect(discoveries()).toBe(1);
    console_.type("device use --id <id-a> --json\r\x03");
    await expect.poll(() => console_.editor()).toContain("urx(disconnected)> ");
    expect(JSON.parse(console_.stdout())).toMatchObject({ command: "device use", data: { device: null }, error: { code: "interrupted" } });
    // The session's connection was closed, and no discovery started for the switch.
    expect(discoveries()).toBe(1);
    await expect.poll(() => at.openSockets()).toBe(0);
    console_.type("exit\r");
    expect(await console_.exit).toBe(0);
  });
});
