import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LINE_BYTES } from "../command-file.js";
import { ConsoleInput, PASTE_END, PASTE_START } from "./input.js";

afterEach(() => {
  vi.useRealTimers();
});

/** An input over a fake terminal: what the editor receives, and the events. */
function keyboard() {
  const source = Object.assign(new PassThrough(), { setRawMode: vi.fn() });
  const events = { interrupts: 0, refused: 0, reasons: [] as string[], ended: [] as string[], lineBytes: 0 };
  const input = new ConsoleInput(source, {
    interrupt: () => (events.interrupts += 1),
    pasteRefused: (reason) => ((events.refused += 1), events.reasons.push(reason)),
    lineBytes: () => events.lineBytes,
    ended: (cause) => events.ended.push(cause),
  });
  const received: string[] = [];
  input.editor.on("data", (chunk: string) => received.push(chunk));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { source, input, events, edited: () => received.join(""), settle };
}

describe("typed input and a paste at the prompt (U8)", () => {
  it("pass typed input to the editor, and a paste inside the editor's own boundaries", async () => {
    const { source, events, edited, settle } = keyboard();
    source.write("ab\x1b[D");
    source.write(`${PASTE_START}x\ty${PASTE_END}c`);
    await settle();
    expect(edited()).toBe(`ab\x1b[D${PASTE_START}x\ty${PASTE_END}c`);
    expect(events.refused).toBe(0);
  });

  it("remove exactly one trailing CRLF, LF or CR, and refuse a paste with a line break left", async () => {
    const cases: [string, string | null][] = [
      ["one\r\n", "one"],
      ["one\n", "one"],
      ["one\r", "one"],
      ["one\n\n", null],
      ["a\nb", null],
      ['"a\nb"', null],
      ["\n", ""],
    ];
    for (const [paste, inserted] of cases) {
      const { source, events, edited, settle } = keyboard();
      source.write(`${PASTE_START}${paste}${PASTE_END}`);
      await settle();
      expect(edited(), JSON.stringify(paste)).toBe(inserted === null || inserted === "" ? "" : `${PASTE_START}${inserted}${PASTE_END}`);
      expect(events.refused, JSON.stringify(paste)).toBe(inserted === null ? 1 : 0);
    }
  });

  it("refuse a paste holding a control character the editor would take as a key", async () => {
    for (const control of ["\x03", "\x04", "\x1b[A", "\x7f", "\x00"]) {
      const { source, events, edited, settle } = keyboard();
      source.write(`${PASTE_START}a${control}b${PASTE_END}`);
      await settle();
      expect(edited(), JSON.stringify(control)).toBe("");
      expect(events.refused, JSON.stringify(control)).toBe(1);
      expect(events.interrupts).toBe(0);
    }
  });

  it("recognize boundaries and characters split across chunks", async () => {
    const { source, events, edited, settle } = keyboard();
    const bytes = Buffer.from(`${PASTE_START}日本語${PASTE_END}`, "utf8");
    for (const byte of bytes) source.write(Buffer.of(byte));
    await settle();
    expect(edited()).toBe(`${PASTE_START}日本語${PASTE_END}`);
    expect(events.refused).toBe(0);
  });

  it("pass on an Escape that begins no boundary once the key after it does not complete one", async () => {
    vi.useFakeTimers();
    const { source, edited } = keyboard();
    source.write("\x1b");
    await vi.advanceTimersByTimeAsync(1000);
    expect(edited()).toBe("");
    source.write("[A");
    await vi.advanceTimersByTimeAsync(0);
    expect(edited()).toBe("\x1b[A");
  });

  it("refuse a paste longer than a line without keeping it (C9)", async () => {
    const { source, input, events, edited, settle } = keyboard();
    source.write(PASTE_START);
    for (let sent = 0; sent < LINE_BYTES * 4; sent += 1024) source.write("x".repeat(1024));
    source.write(PASTE_END);
    await settle();
    expect(events.refused).toBe(1);
    expect(events.reasons).toEqual(["long"]);
    expect(edited()).toBe("");
    input.close();
  });

  it("measure a paste with the line being edited, refusing only the paste that would take the line past the bound (C9)", async () => {
    const { source, input, events, edited, settle } = keyboard();
    events.lineBytes = 10_000;
    // The line's bytes and the paste's, its trailing line break removed, exactly at the bound: inserted.
    const fits = "名".repeat(2128);
    expect(Buffer.byteLength(fits, "utf8") + 10_000).toBe(LINE_BYTES);
    source.write(`${PASTE_START}${fits}\r\n${PASTE_END}`);
    await settle();
    expect(edited()).toBe(`${PASTE_START}${fits}${PASTE_END}`);
    expect(events.refused).toBe(0);
    // One byte more is refused whole, as a paste too long, and nothing reaches the line.
    events.lineBytes = 10_001;
    source.write(`${PASTE_START}${fits}${PASTE_END}`);
    await settle();
    expect(events.reasons).toEqual(["long"]);
    expect(edited()).toBe(`${PASTE_START}${fits}${PASTE_END}`);
    // A line break is the reason a paste goes, even with a long line.
    source.write(`${PASTE_START}a\nb${PASTE_END}`);
    await settle();
    expect(events.reasons).toEqual(["long", "control"]);
    input.close();
  });
});

describe("input while a command runs (U9, I1)", () => {
  it("discard everything but Ctrl+C, and say whether anything was discarded", async () => {
    const { source, input, events, edited, settle } = keyboard();
    input.setBusy(true);
    source.write(`channel on get\r\x03${PASTE_START}pasted${PASTE_END}`);
    await settle();
    expect(edited()).toBe("");
    expect(events.interrupts).toBe(1);
    expect(input.discarded).toBe(true);
    input.setBusy(false);
    expect(input.discarded).toBe(false);
    source.write("x");
    await settle();
    expect(edited()).toBe("x");
  });

  it("report no discard when only Ctrl+C arrived", async () => {
    const { source, input, settle } = keyboard();
    input.setBusy(true);
    source.write("\x03\x03");
    await settle();
    expect(input.discarded).toBe(false);
  });
});

describe("the input's end (I4)", () => {
  it("report the end once, and a failure as an input error", async () => {
    const ended = keyboard();
    ended.source.end();
    await ended.settle();
    expect(ended.events.ended).toEqual(["input_closed"]);
    const failed = keyboard();
    failed.source.destroy(new Error("EIO"));
    await failed.settle();
    expect(failed.events.ended[0]).toBe("input_error");
  });
});

describe("input split by the terminal (U8, U9)", () => {
  it.each([1, 2, 3, 4, 5])("discard a paste whose start began to arrive while busy, split after %i bytes", async (split) => {
    const { source, input, edited, settle } = keyboard();
    input.setBusy(true);
    source.write(PASTE_START.slice(0, split));
    await settle();
    input.setBusy(false);
    source.write(`${PASTE_START.slice(split)}device current${PASTE_END}`);
    await settle();
    expect(edited()).toBe("");
  });

  it("drop a held start the input after it does not complete, once it began while busy", async () => {
    vi.useFakeTimers();
    const { source, input, edited } = keyboard();
    input.setBusy(true);
    source.write("\x1b[");
    await vi.advanceTimersByTimeAsync(0);
    input.setBusy(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(edited()).toBe("");
    source.write("x");
    await vi.advanceTimersByTimeAsync(0);
    expect(edited()).toBe("x");
  });

  it.each([1, 3, 5])("refuse a multiline paste whose start came split by more than the Escape wait, at the prompt and while busy (%i bytes)", async (split) => {
    vi.useFakeTimers();
    for (const busy of [false, true]) {
      const { source, input, events, edited } = keyboard();
      input.setBusy(busy);
      source.write(PASTE_START.slice(0, split));
      await vi.advanceTimersByTimeAsync(300);
      if (busy) input.setBusy(false);
      source.write(`${PASTE_START.slice(split)}# note\rdevice use --id a\r${PASTE_END}`);
      await vi.advanceTimersByTimeAsync(0);
      expect([edited(), events.refused], `busy: ${busy}`).toEqual(["", busy ? 0 : 1]);
    }
  });

  it("give a lone Escape to the editor with the next key, and take an Enter right after it as no line", async () => {
    vi.useFakeTimers();
    const { source, edited } = keyboard();
    source.write("\x1b");
    await vi.advanceTimersByTimeAsync(300);
    expect(edited()).toBe("");
    source.write("b");
    await vi.advanceTimersByTimeAsync(0);
    expect(edited()).toBe("\x1bb");
    // Meta+Enter ends no line in the editor, so nothing waits on it: what follows goes on.
    source.write("\x1b");
    source.write("\r");
    source.write("y");
    await vi.advanceTimersByTimeAsync(0);
    expect(edited()).toBe("\x1bb\x1b\ry");
  });

  it("pass one line to the editor, the rest when the line is taken, and a split CR LF as one Enter", async () => {
    const { source, input, edited, settle } = keyboard();
    source.write("one\rtwo");
    await settle();
    expect(edited()).toBe("one\r");
    input.setBusy(false);
    await settle();
    expect(edited()).toBe("one\rtwo");
    source.write("\r");
    await settle();
    input.setBusy(false);
    // The LF that completes the CR LF reaches the editor as nothing; what follows it is typed.
    source.write("\nx");
    await settle();
    expect(edited()).toBe("one\rtwo\rx");
  });

  it("hold input that arrives after a line until the session takes that line", async () => {
    const { source, input, edited, settle } = keyboard();
    source.write("one\r");
    await settle();
    source.write("tw");
    source.write("o");
    await settle();
    expect(edited()).toBe("one\r");
    input.setBusy(false);
    await settle();
    expect(edited()).toBe("one\rtwo");
  });

  it("take text the terminal hands over already decoded as it is", async () => {
    const { source, edited, settle } = keyboard();
    source.emit("data", "a\u00e9");
    await settle();
    expect(edited()).toBe("a\u00e9");
  });
});
