import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { main, type Io } from "./main.js";
import { addonFailure } from "./messages.js";
import type { OutputStream } from "./output.js";

// A device command loads every device command's module. The meter watch and the command file have no unit tests of
// their own: they run through the built CLI (test/), and the device commands here never reach them.
vi.mock("./meter.js", () => ({ runMeter: vi.fn() }));
vi.mock("./run.js", () => ({ runFile: vi.fn() }));

const capture = (fail?: Error) => {
  const chunks: string[] = [];
  const stream: OutputStream = { write: (chunk, done) => (chunks.push(chunk), done(fail ?? null), fail === undefined) };
  return { stream, text: () => chunks.join("") };
};

function io(stdoutFailure?: Error, stderrFailure?: Error) {
  const stdout = capture(stdoutFailure);
  const stderr = capture(stderrFailure);
  const value: Io = {
    stdout: stdout.stream,
    stderr: stderr.stream,
    build: { appVersion: "0.1.0", appCommit: "unknown", commonVersion: "0.1.0", commonCommit: "unknown" },
    runtime: { version: "26.13.0", platform: "darwin", arch: "arm64" },
  };
  return { value, stdout: stdout.text, stderr: stderr.text };
}

describe("one-shot invocation", () => {
  it("print help on stdout and exit 0", async () => {
    for (const args of [[], ["--help"], ["device", "--help"], ["run", "--help"]]) {
      const run = io();
      expect(await main(args, run.value), args.join(" ")).toBe(0);
      expect(run.stdout().startsWith("Usage: urx ")).toBe(true);
      expect(run.stderr()).toBe("");
    }
  });

  it("print the version on stdout and exit 0", async () => {
    const run = io();
    expect(await main(["--version"], run.value)).toBe(0);
    expect(run.stdout()).toBe("urx 0.1.0 (unknown)\ncommon 0.1.0 (unknown)\nbridge-api-expected 9\nruntime 26.13.0 macos arm64\n");
  });

  it("report an input error on stderr only and exit 2", async () => {
    for (const args of [["device"], ["--version", "--json"], ["run"], ["console", "--json"], ["exit"]]) {
      const run = io();
      expect(await main(args, run.value), args.join(" ")).toBe(2);
      expect(run.stdout()).toBe("");
      expect(run.stderr()).toMatch(/^urx: .+\n$/);
    }
  });

  it("report an input error as a JSON result when --json is given, naming the command where the line names one", async () => {
    const run = io();
    expect(await main(["channel", "fader", "get", "--json"], run.value)).toBe(2);
    expect(JSON.parse(run.stdout())).toEqual({
      type: "result",
      command: "channel fader get",
      data: null,
      error: { code: "invalid_input", message: "`urx channel fader get` needs --channel. See `urx channel fader get --help`." },
    });
    expect(run.stderr()).toBe("");
    const unknown = io();
    expect(await main(["channel", "mute", "get", "--json"], unknown.value)).toBe(2);
    expect(JSON.parse(unknown.stdout())).toMatchObject({ command: null, data: null, error: { code: "invalid_input" } });
    // A command without --json keeps its error on standard error.
    const plain = io();
    expect(await main(["console", "--json"], plain.value)).toBe(2);
    expect(plain.stdout()).toBe("");
  });

  it("refuse arguments over 16 KiB of UTF-8 with their separators before parsing them (C9)", async () => {
    // A name no command has, so a line within the bound fails parsing and never reaches a device.
    const at = (bytes: number) => ["no-such-command", "a".repeat(bytes - "no-such-command".length - 1)];
    const exact = io();
    expect(await main(at(16384), exact.value)).toBe(2);
    expect(exact.stderr()).not.toContain("longer than");
    const over = io();
    expect(await main(at(16385), over.value)).toBe(2);
    expect(over.stderr()).toBe("urx: The arguments are longer than 16384 bytes.\n");
    const japanese = io();
    expect(await main(["名".repeat(5462)], japanese.value)).toBe(2);
    expect(japanese.stderr()).toContain("longer than 16384 bytes");
    expect(await main(["名".repeat(5461)], io().value)).toBe(2);
  });

  it("exit 1 when the input error cannot be written to stderr", async () => {
    const run = io(undefined, new Error("EPIPE"));
    expect(await main(["device"], run.value)).toBe(1);
    expect(run.stdout()).toBe("");
  });

  it("try stderr once when both stdout and stderr fail, and exit 1", async () => {
    const run = io(new Error("EPIPE"), new Error("EPIPE"));
    expect(await main(["--version"], run.value)).toBe(1);
    expect(run.stderr()).toBe("urx: standard output could not be written.\n");
  });

  it("exit 1 with a stderr line when stdout fails", async () => {
    const run = io(new Error("EPIPE"));
    expect(await main(["--help"], run.value)).toBe(1);
    expect(run.stderr()).toBe("urx: standard output could not be written.\n");
  });

  it("refuse `urx console` without a terminal before loading the addon or connecting (U5)", async () => {
    const run = io();
    const addon = vi.fn();
    const terminal = { input: { on: vi.fn(), off: vi.fn(), resume: vi.fn(), pause: vi.fn() }, inputIsTerminal: false, editorOutput: process.stderr, errorIsTerminal: true };
    const exit = await main(["console"], { ...run.value, device: { interrupts: { subscribe: () => () => {} }, now: () => 0, addon, terminal } });
    expect(exit).toBe(2);
    expect(run.stdout()).toBe("");
    expect(run.stderr()).toBe("urx: invalid_input: `urx console` needs a terminal for its input and for standard error.\n");
    expect(addon).not.toHaveBeenCalled();
    expect(terminal.input.on).not.toHaveBeenCalled();
  });

  it("exit 1 when an input error's JSON result cannot be written to stdout, saying so on stderr", async () => {
    const run = io(new Error("EPIPE"));
    expect(await main(["channel", "fader", "get", "--json"], run.value)).toBe(1);
    expect(run.stderr()).toBe("urx: standard output could not be written.\n");
  });

  it("run a device command on the process's own Ctrl+C when no device io is given, with the addon beside the module", async () => {
    const run = io();
    const listeners = process.listenerCount("SIGINT");
    expect(await main(["device", "list", "--json"], run.value)).toBe(1);
    // The build here names no urx-device commit, so the addon is refused before any discovery: as missing beside src/,
    // and, beside dist/ (which a coverage run loads instead), as one whose source cannot be verified.
    const record = JSON.parse(run.stdout());
    expect(record).toMatchObject({ type: "result", command: "device list", data: { devices: null }, error: { code: "internal_error" } });
    expect([addonFailure("missing"), addonFailure("unverifiable")]).toContainEqual(record.error);
    expect(run.stderr()).toBe("");
    // The command listened to SIGINT only while it ran.
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  });

  it("refuse `urx console` on the process's own standard input, which is not a terminal under the test runner (U5)", async () => {
    // The test runner's workers read their standard input from a pipe.
    expect(process.stdin.isTTY).not.toBe(true);
    const run = io();
    const addon = vi.fn();
    expect(await main(["console"], { ...run.value, device: { interrupts: { subscribe: () => () => {} }, now: () => 0, addon } })).toBe(2);
    expect(run.stderr()).toBe("urx: invalid_input: `urx console` needs a terminal for its input and for standard error.\n");
    expect(addon).not.toHaveBeenCalled();
  });

  it("refuse `urx console` with no device io on the process's own standard input, which is not a terminal under the test runner (U5)", async () => {
    expect(process.stdin.isTTY).not.toBe(true);
    const run = io();
    const listeners = process.listenerCount("SIGINT");
    expect(await main(["console"], run.value)).toBe(2);
    expect(run.stdout()).toBe("");
    expect(run.stderr()).toBe("urx: invalid_input: `urx console` needs a terminal for its input and for standard error.\n");
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  });

  it("stop waiting for a device command's modules at a second Ctrl+C (I3), loading no addon and writing nothing", async () => {
    const run = io();
    const handlers = new Set<(count: number) => void>();
    const addon = vi.fn();
    const pending = main(["device", "list", "--json"], { ...run.value, device: { interrupts: { subscribe: (handler) => (handlers.add(handler), () => handlers.delete(handler)) }, now: () => 0, addon } });
    // Both arrive while the modules are still being loaded: main has not yet returned to the event loop.
    for (const count of [1, 2]) for (const handler of [...handlers]) handler(count);
    expect(await pending).toBe(130);
    expect(addon).not.toHaveBeenCalled();
    expect(run.stdout()).toBe("");
    expect(run.stderr()).toBe("");
    expect(handlers.size).toBe(0);
  });

  it("run nothing when the module is loaded by another program, whatever that program's first argument is", () => {
    // The built module, in a process whose argv[1] is absent (`node -e`) or names no file.
    const url = new URL("../dist/main.js", import.meta.url).href;
    const script = `await import(${JSON.stringify(url)}); process.stdout.write("loaded\\n");`;
    for (const args of [[], ["/nonexistent/urx-entry-point"]]) {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, ...args], { encoding: "utf8" });
      expect(child.status, args.join(" ")).toBe(0);
      expect(child.stdout).toBe("loaded\n");
      expect(child.stderr).toBe("");
    }
  });
});
