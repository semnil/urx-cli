// A command file's text (B1, T1, C9, O14): its bytes read once up to the
// 1 MiB bound, decoded as UTF-8 with an optional BOM, split into physical
// lines at LF or CRLF and numbered from 1, each line's command, blank or
// comment kind, and a command line's arguments by the quoting rules the
// console shares. Nothing is reread once read: what runs is what was checked.

import { readBounded } from "./bounded-file.js";

/** The bounds of C9: per line, per file, and of commands per file. */
export const LINE_BYTES = 16 * 1024;
export const FILE_BYTES = 1024 * 1024;
export const COMMANDS = 10_000;

/** One physical line that holds a command: its number and its arguments. */
export interface CommandLine {
  readonly line: number;
  readonly tokens: readonly string[];
}

/** A line that could not be read as arguments, by its number: an over-long line or an unterminated quote. */
export interface LineError {
  readonly line: number;
  readonly message: string;
}

/**
 * A file's lines: the command lines in source order, and the first line that
 * cannot be a command, if any. Blank and comment lines are numbered and
 * skipped.
 */
export interface CommandText {
  readonly commands: readonly CommandLine[];
  /** The line numbers of every non-blank, non-comment line, in order, the invalid ones included (O14). */
  readonly inventory: readonly number[];
  readonly invalid: LineError | null;
}

/** Why there is no line inventory: the file could not be read or decoded, or it is past a bound. */
export interface FileFailure {
  readonly code: "file_error" | "invalid_input";
  readonly message: string;
}

/** Reads at most one byte past the file bound, so a larger file is known to be one without reading it all. */
export async function readCommandFile(path: string): Promise<Uint8Array | FileFailure> {
  const read = await readBounded(path, FILE_BYTES);
  if (read === "unopened") return { code: "file_error", message: "The command file could not be opened." };
  if (read === "unread") return { code: "file_error", message: "The command file could not be read." };
  if (read === "too_large") return { code: "invalid_input", message: `The command file is larger than ${FILE_BYTES} bytes.` };
  return read;
}

const BOM = [0xef, 0xbb, 0xbf];

/**
 * Whether a line runs nothing, in a command file and in the console alike:
 * one of Unicode white space alone, or a comment, `#` after any of it. The
 * arguments of a line that runs are still separated by spaces and Tabs (T1).
 */
export const ignoredLine = (text: string): boolean => /^\p{White_Space}*(?:#|$)/u.test(text);

/** The file's lines, or why it has none: text that is not UTF-8, or more commands than the bound. */
export function linesOf(bytes: Uint8Array): CommandText | FileFailure {
  const body = bytes.length >= 3 && BOM.every((byte, i) => bytes[i] === byte) ? bytes.subarray(3) : bytes;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return { code: "invalid_input", message: "The command file is not UTF-8 text." };
  }
  const encoder = new TextEncoder();
  const physical = text.split("\n");
  // A final line ending ends the last line; it does not start an empty one.
  if (physical.length > 1 && physical[physical.length - 1] === "") physical.pop();
  const commands: CommandLine[] = [];
  const inventory: number[] = [];
  let invalid: LineError | null = null;
  for (const [index, raw] of physical.entries()) {
    const line = index + 1;
    const content = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const ignored = ignoredLine(content);
    if (!ignored) {
      inventory.push(line);
      if (inventory.length > COMMANDS) return { code: "invalid_input", message: `The command file has more than ${COMMANDS} commands.` };
    }
    // The bound counts every line's bytes, a blank or comment line's too, without its line ending.
    if (encoder.encode(content).length > LINE_BYTES) {
      invalid ??= { line, message: `Line ${line} is longer than ${LINE_BYTES} bytes.` };
      continue;
    }
    if (ignored || invalid !== null) continue;
    const tokens = tokensOf(content);
    if (tokens === undefined) invalid = { line, message: `Line ${line} has a quote that is not closed.` };
    else commands.push({ line, tokens });
  }
  return { commands, inventory, invalid };
}

/**
 * An argument as a command-file line writes it, which `tokensOf` reads back
 * (T1): as it is, or double-quoted with a quote doubled where it is empty or
 * holds a space, a tab or a quote.
 */
export const argumentText = (text: string): string => (text !== "" && !/[ \t"']/.test(text) ? text : `"${text.replaceAll('"', '""')}"`);

/**
 * A line's arguments (T1): spaces and tabs outside quotes separate them; a
 * single or a double quote groups text, a doubled quote inside stands for
 * one, and the other quote and a backslash are ordinary characters. Quoted
 * and unquoted text next to each other make one argument, and `""` alone is
 * an empty one. Undefined for an unterminated quote.
 */
export function tokensOf(text: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i] as string;
    if (quote !== null) {
      if (character !== quote) current += character;
      else if (text[i + 1] === quote) {
        current += quote;
        i += 1;
      } else quote = null;
      continue;
    }
    if (character === " " || character === "\t") {
      if (started) tokens.push(current);
      current = "";
      started = false;
    } else if (character === '"' || character === "'") {
      quote = character;
      started = true;
    } else {
      current += character;
      started = true;
    }
  }
  if (quote !== null) return undefined;
  if (started) tokens.push(current);
  return tokens;
}
