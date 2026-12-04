// The console's keyboard (U5, U8, U9, I2, C9): the terminal's raw input, read
// as text, before Node's line editor sees it. A paste is recognized only from
// the terminal's own bracketed-paste boundaries. At the prompt, typed input
// passes through; a paste is inserted, its Tab as text, only when it holds no
// line break once one trailing line break is removed, and no other control
// character, which the editor would take as a key; otherwise it is refused
// whole and the edit buffer is left as it was. While a command runs, input is
// discarded and nothing is carried into the next prompt, except Ctrl+C,
// which goes to the command. Once a line ending reaches the editor, the rest
// of the input waits until the session has taken that line: it is then read
// as the session's state says, so however the terminal splits what is typed,
// one line at a time reaches the editor. A tail that may begin a paste start
// boundary waits for the input that decides it, however long that takes: a
// boundary, or keys (a lone Escape reaches the editor with the next key). A
// paste whose start boundary began to arrive while a command ran is
// discarded to its end, and so is such a boundary's start that the input
// after it does not complete. The LF of an Enter sent as CR LF is part of
// the line its CR ended, wherever the terminal splits the two.

import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { LINE_BYTES } from "../command-file.js";

export const PASTE_START = "\x1b[200~";
export const PASTE_END = "\x1b[201~";
const INTERRUPT = "\x03";

/** The terminal input: Node's stdin, or a test's stream. */
export interface TerminalSource {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  setRawMode?(mode: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface InputEvents {
  /** Ctrl+C while a command runs. */
  interrupt(): void;
  /**
   * A paste at the prompt that was refused whole: one holding a line break or
   * a control character, or one that would make the line longer than C9's
   * bound.
   */
  pasteRefused(reason: "control" | "long"): void;
  /** The UTF-8 bytes of the line being edited, which a paste is measured with (C9). */
  lineBytes(): number;
  /** The input ended or failed: nothing more can be read. */
  ended(cause: "input_closed" | "input_error"): void;
}

/** The stream Node's line editor reads: a terminal as far as it can tell, its raw mode the source's. */
export type EditorInput = PassThrough & { readonly isTTY: true; setRawMode(mode: boolean): void };

/** The longest a tail of `text` is that begins `marker`, without being all of it. */
function partialSuffix(text: string, marker: string): number {
  for (let length = Math.min(marker.length - 1, text.length); length > 0; length -= 1) {
    if (marker.startsWith(text.slice(text.length - length))) return length;
  }
  return 0;
}

/**
 * The first line ending of `text` the editor takes as one: an Enter right
 * after Escape is Meta+Enter, which ends no line.
 */
function lineEnding(text: string): RegExpExecArray | null {
  const pattern = /\r\n|\r|\n/g;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (text[match.index - 1] !== "\x1b") return match;
  }
  return null;
}

/** C0 controls and DEL; a Tab is text. */
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;

export class ConsoleInput {
  readonly editor: EditorInput;
  readonly #source: TerminalSource;
  readonly #events: InputEvents;
  readonly #decoder = new StringDecoder("utf8");
  #busy = false;
  #discarded = false;
  /** A tail that may begin a paste boundary, held until the input after it decides it. */
  #held = "";
  /** Whether the held tail began to arrive while a command ran. */
  #heldBusy = false;
  /** Whether the last thing the editor was given was a CR ending a line: an LF next is its CR LF's. */
  #afterReturn = false;
  /** The text of a paste under way; null outside one. */
  #paste: string | null = null;
  /** Whether the paste under way passed the line bound: its text is no longer kept. */
  #pasteTooLong = false;
  /** Whether the paste under way began while a command ran: it is discarded to its end. */
  #pasteBusy = false;
  /** Input after a line ending the editor was given, held until the session takes that line (`setBusy`); null when none waits. */
  #gated: string | null = null;
  #ended = false;
  readonly #onData = (chunk: Buffer | string) => this.#feed(typeof chunk === "string" ? chunk : this.#decoder.write(chunk));
  readonly #onEnd = () => this.#end("input_closed");
  readonly #onError = () => this.#end("input_error");

  constructor(source: TerminalSource, events: InputEvents) {
    this.#source = source;
    this.#events = events;
    const editor = new PassThrough({ encoding: "utf8" }) as unknown as EditorInput;
    Object.defineProperty(editor, "isTTY", { value: true });
    editor.setRawMode = (mode: boolean) => {
      source.setRawMode?.(mode);
    };
    this.editor = editor;
    source.on("data", this.#onData);
    source.on("end", this.#onEnd);
    source.on("close", this.#onEnd);
    source.on("error", this.#onError);
    source.resume();
  }

  /** Whether a command is running: input is discarded then, Ctrl+C aside. */
  get busy(): boolean {
    return this.#busy;
  }

  /** Whether anything was discarded since the input was last taken (U9), for one notice at the prompt. */
  get discarded(): boolean {
    return this.#discarded;
  }

  /**
   * Starts discarding input, for a command's run, or takes it again at the
   * prompt; input held behind a line the editor was given is then read as
   * this says.
   */
  setBusy(busy: boolean): void {
    this.#busy = busy;
    this.#discarded = false;
    const gated = this.#gated;
    this.#gated = null;
    if (gated !== null) this.#feed(gated);
  }

  /** Stops reading the terminal. */
  close(): void {
    this.#source.off("data", this.#onData);
    this.#source.off("end", this.#onEnd);
    this.#source.off("close", this.#onEnd);
    this.#source.off("error", this.#onError);
    this.#source.pause();
  }

  #end(cause: "input_closed" | "input_error"): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#events.ended(cause);
  }

  #feed(text: string): void {
    if (this.#gated !== null) {
      this.#gated += text;
      return;
    }
    let heldLength = this.#held.length;
    const heldBusy = this.#heldBusy;
    let data = this.#held + text;
    this.#held = "";
    // A boundary's start that began to arrive while a command ran, which this input does not complete, was that
    // command's input: it is dropped at the prompt.
    if (heldLength > 0 && heldBusy && !this.#busy && !data.startsWith(PASTE_START) && !PASTE_START.startsWith(data)) {
      data = data.slice(heldLength);
      heldLength = 0;
    }
    if (this.#afterReturn && data !== "") {
      if (data.startsWith("\n")) data = data.slice(1);
      this.#afterReturn = false;
    }
    // Whether what starts at `index` of the data began to arrive while a command ran.
    const busyAt = (index: number) => this.#busy || (index < heldLength && heldBusy);
    while (data.length > 0) {
      if (this.#paste !== null) {
        const end = data.indexOf(PASTE_END);
        if (end < 0) {
          const keep = partialSuffix(data, PASTE_END);
          this.#pasted(data.slice(0, data.length - keep));
          this.#held = data.slice(data.length - keep);
          break;
        }
        this.#pasted(data.slice(0, end));
        data = data.slice(end + PASTE_END.length);
        this.#endPaste();
        continue;
      }
      const start = data.indexOf(PASTE_START);
      const typed = start < 0 ? data.slice(0, data.length - partialSuffix(data, PASTE_START)) : data.slice(0, start);
      const ending = this.#busy ? null : lineEnding(typed);
      if (ending !== null) {
        // A line goes to the editor, and the rest waits for the session to take it, which it can do as the editor
        // reads the line: the rest is set aside first.
        const used = ending.index + ending[0].length;
        this.#gated = data.slice(used);
        this.#afterReturn = ending[0] === "\r";
        this.editor.write(typed.slice(0, used));
        return;
      }
      this.#typed(typed);
      if (start < 0) {
        this.#held = data.slice(typed.length);
        this.#heldBusy = busyAt(typed.length);
        break;
      }
      this.#paste = "";
      this.#pasteTooLong = false;
      this.#pasteBusy = busyAt(start);
      data = data.slice(start + PASTE_START.length);
    }
  }

  /** Passes typed `text` on: to the editor at the prompt, where it holds no line ending, and dropped while busy. */
  #typed(text: string): void {
    if (text === "") return;
    if (!this.#busy) {
      this.editor.write(text);
      return;
    }
    // Busy: Ctrl+C goes to the command, and everything else is dropped (U9).
    for (const character of text) {
      if (character === INTERRUPT) this.#events.interrupt();
      else this.#discarded = true;
    }
  }

  #pasted(text: string): void {
    if (this.#pasteTooLong || text === "") return;
    const paste = (this.#paste ?? "") + text;
    // A paste longer than a line can be is not kept: it is refused at its end (C9).
    if (Buffer.byteLength(paste, "utf8") > LINE_BYTES + 2) {
      this.#paste = "";
      this.#pasteTooLong = true;
      return;
    }
    this.#paste = paste;
  }

  #endPaste(): void {
    const tooLong = this.#pasteTooLong;
    const began = this.#pasteBusy;
    let text = this.#paste ?? "";
    this.#paste = null;
    this.#pasteTooLong = false;
    this.#pasteBusy = false;
    if (this.#busy || began) {
      this.#discarded = true;
      return;
    }
    // Exactly one trailing line break is removed: CRLF, LF or CR (U8).
    if (text.endsWith("\r\n")) text = text.slice(0, -2);
    else if (text.endsWith("\n") || text.endsWith("\r")) text = text.slice(0, -1);
    if (CONTROL.test(text)) {
      this.#events.pasteRefused("control");
      return;
    }
    // The paste is measured with the line it goes into; the line is kept as it was (C9).
    if (tooLong || this.#events.lineBytes() + Buffer.byteLength(text, "utf8") > LINE_BYTES) {
      this.#events.pasteRefused("long");
      return;
    }
    // Inside the editor's own paste boundaries a Tab is inserted as text, not taken as completion.
    if (text !== "") this.editor.write(`${PASTE_START}${text}${PASTE_END}`);
  }
}
