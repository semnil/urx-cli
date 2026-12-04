import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMMANDS, FILE_BYTES, ignoredLine, LINE_BYTES, linesOf, readCommandFile, tokensOf } from "./command-file.js";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("a command line's arguments (T1)", () => {
  it("split at unquoted spaces and tabs, group quoted text, and keep a backslash as it is", () => {
    expect(tokensOf("channel fader set --channel 1 --value=-6")).toEqual(["channel", "fader", "set", "--channel", "1", "--value=-6"]);
    expect(tokensOf("a\t\tb  c")).toEqual(["a", "b", "c"]);
    expect(tokensOf('--name "C:\\Audio Files\\scene.urxf"')).toEqual(["--name", "C:\\Audio Files\\scene.urxf"]);
    expect(tokensOf('"Vocal ""Main"""')).toEqual(['Vocal "Main"']);
    expect(tokensOf("'it''s' \"say 'hi'\"")).toEqual(["it's", "say 'hi'"]);
    expect(tokensOf('--value="a b"')).toEqual(["--value=a b"]);
    expect(tokensOf('--parameter1= --parameter2 "" x')).toEqual(["--parameter1=", "--parameter2", "", "x"]);
    expect(tokensOf("trailing\\")).toEqual(["trailing\\"]);
    // A `#` inside a line is ordinary text, not a comment.
    expect(tokensOf("--value #1")).toEqual(["--value", "#1"]);
    expect(tokensOf("名前 '名 前'")).toEqual(["名前", "名 前"]);
    expect(tokensOf("a b \t")).toEqual(["a", "b"]);
    expect(tokensOf("   ")).toEqual([]);
  });

  it("refuse an unterminated quote", () => {
    expect(tokensOf('--name "open')).toBeUndefined();
    expect(tokensOf("'")).toBeUndefined();
    expect(tokensOf('"a""')).toBeUndefined();
  });
});

describe("a command file's lines (B1, C9, O14)", () => {
  it("number every physical line, skipping blank and comment lines, with or without a BOM and CRLF", () => {
    const text = linesOf(bytes("\uFEFF# set the fader\r\n\r\nchannel fader set --channel 1 --value 0\r\n  \t\n  # indented\nchannel on get --channel 2"));
    expect(text).toEqual({
      commands: [
        { line: 3, tokens: ["channel", "fader", "set", "--channel", "1", "--value", "0"] },
        { line: 6, tokens: ["channel", "on", "get", "--channel", "2"] },
      ],
      inventory: [3, 6],
      invalid: null,
    });
    expect(linesOf(bytes(""))).toEqual({ commands: [], inventory: [], invalid: null });
    expect(linesOf(bytes("# only a comment\n\n"))).toEqual({ commands: [], inventory: [], invalid: null });
  });

  it("skip a line of any Unicode white space, and a comment after it, as the console does, while arguments still split at spaces and Tabs only", () => {
    const text = linesOf(bytes("\u3000\n\u3000# note\n\u00a0\t# another\n\u2003\u3000\r\n\u3000channel on get\nchannel\u3000on get\n\uFEFF\n"));
    expect(text).toEqual({
      commands: [
        { line: 5, tokens: ["\u3000channel", "on", "get"] },
        { line: 6, tokens: ["channel\u3000on", "get"] },
        // A BOM past the first is no white space: it is text, as anywhere but the file's start.
        { line: 7, tokens: ["\uFEFF"] },
      ],
      inventory: [5, 6, 7],
      invalid: null,
    });
    for (const line of ["", " ", "\t", "\u3000", "\u00a0", "\u3000#", "#", " \u3000 # x"]) expect(ignoredLine(line), JSON.stringify(line)).toBe(true);
    for (const line of ["x", "\u3000x", "\uFEFF", "\uFEFF#", "x # y"]) expect(ignoredLine(line), JSON.stringify(line)).toBe(false);
  });

  it("find the first invalid line, keep every command line in the inventory, and tokenize none after it", () => {
    const text = linesOf(bytes('device list\nchannel name set --channel 1 --value "open\nchannel on get --channel 1\n'));
    expect(text).toEqual({ commands: [{ line: 1, tokens: ["device", "list"] }], inventory: [1, 2, 3], invalid: { line: 2, message: "Line 2 has a quote that is not closed." } });
  });

  it("bound each line at 16 KiB of UTF-8 without its line ending, a comment's too", () => {
    const exact = "名".repeat(5461);
    expect(bytes(exact).length).toBe(16383);
    expect(linesOf(bytes(`x ${"a".repeat(LINE_BYTES - 2)}\r\n`))).toMatchObject({ invalid: null });
    // `#` and 5,461 three-byte characters are exactly 16,384 bytes; one more character is over.
    expect(linesOf(bytes(`#${exact}`))).toMatchObject({ invalid: null });
    expect(linesOf(bytes(`#${"名".repeat(5462)}`))).toMatchObject({ invalid: { line: 1 }, inventory: [] });
    expect(linesOf(bytes(`a\nx ${"a".repeat(LINE_BYTES - 1)}`))).toMatchObject({ invalid: { line: 2 }, inventory: [1, 2] });
  });

  it("refuse text that is not UTF-8, and more commands than the bound, with no inventory", () => {
    // Read, but not text: invalid content, not a file error (E2).
    expect(linesOf(new Uint8Array([0x61, 0xff, 0x0a]))).toEqual({ code: "invalid_input", message: "The command file is not UTF-8 text." });
    expect(linesOf(new Uint8Array([0x61, 0xe3, 0x81]))).toEqual({ code: "invalid_input", message: "The command file is not UTF-8 text." });
    const many = "device list\n".repeat(COMMANDS);
    expect(linesOf(bytes(many))).toMatchObject({ inventory: { length: COMMANDS } });
    expect(linesOf(bytes(`${many}device list\n`))).toMatchObject({ code: "invalid_input" });
    // Blank and comment lines do not count as commands.
    expect(linesOf(bytes(`${many}# a comment\n\n`))).toMatchObject({ invalid: null });
  });
});

describe("reading a command file (C9)", () => {
  let folder: string | undefined;
  afterEach(() => {
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
    folder = undefined;
  });

  it("read a file up to 1 MiB, refuse a larger one and one that cannot be opened", async () => {
    folder = mkdtempSync(join(tmpdir(), "urx-file-"));
    const exact = join(folder, "exact.txt");
    writeFileSync(exact, Buffer.alloc(FILE_BYTES, 0x23));
    expect(((await readCommandFile(exact)) as Uint8Array).length).toBe(FILE_BYTES);
    const over = join(folder, "over.txt");
    writeFileSync(over, Buffer.alloc(FILE_BYTES + 1, 0x23));
    expect(await readCommandFile(over)).toEqual({ code: "invalid_input", message: `The command file is larger than ${FILE_BYTES} bytes.` });
    expect(await readCommandFile(join(folder, "missing.txt"))).toEqual({ code: "file_error", message: "The command file could not be opened." });
    // A folder opens, but cannot be read as a file (Windows refuses to open one).
    if (process.platform !== "win32") expect(await readCommandFile(folder)).toEqual({ code: "file_error", message: "The command file could not be read." });
  });
});
