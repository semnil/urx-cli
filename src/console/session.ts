// `urx console` (D03, U4–U6, U8–U10, I1–I4, N1, E1, E3): one session over one
// device connection. Startup requires terminal input and standard error and a
// verified connection, or no prompt opens. At the prompt one command runs at a
// time on the session's connection; input that arrives meanwhile is discarded.
// An ordinary failure returns to the prompt; a lost connection, a response
// deadline, an ended input or a failed output ends the session. `device use`
// closes the connection before opening the next; a failed switch leaves the
// session disconnected. Ctrl+C, `exit` or the end of input at the prompt end
// it normally.

import { createInterface, type Interface } from "node:readline";
import { BRIDGE_API_EXPECTED } from "../bridge.js";
import type { BuildInfo } from "../build-info.js";
import { renderHelp } from "../cli/help.js";
import { identifiedCommand, parse } from "../cli/parse.js";
import { settingCommandOf } from "../cli/settings.js";
import { renderVersion, type Runtime } from "../cli/version.js";
import { ignoredLine, LINE_BYTES, tokensOf } from "../command-file.js";
import { CommandRun } from "../command-run.js";
import { connect, disconnect, type Connected } from "../connect.js";
import { Diagnostics } from "../diagnostics.js";
import { escapeForDisplay } from "../escape.js";
import { CommandInterruption, type InterruptHandler, type Interrupts, type StopCause } from "../interrupts.js";
import { addonFailure, failure, failureLine } from "../messages.js";
import type { AddonCheck } from "../native/addon.js";
import type { MeterTiming } from "../meter.js";
import { writeWithDeadline, type OutputFailure, type OutputStream } from "../output.js";
import { baseExitCode, EXIT, jsonLine, type CauseCode, type ResultError } from "../result.js";
import type { SettingIo } from "../setting.js";
import { complete } from "./complete.js";
import { EditorOutput } from "./editor-output.js";
import { ConsoleInput, type TerminalSource } from "./input.js";

/** What every command the console runs is given: its streams, its diagnostics, the addon and its interruption. */
type Shared = SettingIo & { readonly meterTiming?: ConsoleIo["meterTiming"]; readonly selfTestTiming?: ConsoleIo["selfTestTiming"] };

/** The prompts (U6): the connection's device is shown when it connects, not at every prompt. */
export const PROMPT = "urx> ";
export const DISCONNECTED_PROMPT = "urx(disconnected)> ";

/** The history's bound (U7): entries, not bytes. */
export const HISTORY_ENTRIES = 100;

/** Bracketed paste on and off (U8): the terminal then marks where a paste starts and ends. */
const PASTE_MODE_ON = "\x1b[?2004h";
const PASTE_MODE_OFF = "\x1b[?2004l";

/** The terminal the console runs on: its input, and standard error, where the prompt and editing go (U5). */
export interface ConsoleTerminal {
  readonly input: TerminalSource;
  readonly inputIsTerminal: boolean;
  /** Standard error as the line editor writes it: the prompt, the line being edited, the cursor. */
  readonly editorOutput: NodeJS.WritableStream & { readonly columns?: number; readonly isTTY?: boolean };
  readonly errorIsTerminal: boolean;
}

export interface ConsoleIo {
  readonly stdout: OutputStream;
  readonly stderr: OutputStream;
  readonly build: BuildInfo;
  readonly runtime: Runtime;
  readonly terminal: ConsoleTerminal;
  readonly addon: () => AddonCheck;
  /** Ctrl+C while the terminal is not in raw mode: during startup and the final close. */
  readonly interrupts: Interrupts;
  readonly now: () => number;
  readonly listPort?: number;
  readonly watchIntervalMs?: number;
  readonly meterTiming?: MeterTiming;
  /** A self-test's notification deadline and no-change window, for tests. */
  readonly selfTestTiming?: { readonly deadlineMs: number; readonly windowMs: number };
}

/**
 * The causes that end the session (N1, U5, I4, K6): the connection is gone or
 * cannot be trusted, or input or output can no longer be used. Any other
 * failure returns to the prompt.
 */
const SESSION_ENDING: ReadonlySet<CauseCode> = new Set<CauseCode>([
  "connection_lost",
  "send_timeout",
  "response_timeout",
  "teardown_timeout",
  "notification_overflow",
  "input_closed",
  "input_error",
  "output_error",
  "output_timeout",
]);

/**
 * Ctrl+C at the keyboard while a command runs, counted for that command (I1,
 * I3). One pressed after a line was taken and before its command listens is
 * that command's; one no command took is dropped when the prompt takes the
 * keyboard again.
 */
class KeyInterrupts implements Interrupts {
  readonly #handlers = new Set<InterruptHandler>();
  #count = 0;
  #pending = 0;

  subscribe(handler: InterruptHandler): () => void {
    if (this.#handlers.size === 0) this.#count = 0;
    this.#handlers.add(handler);
    const pending = this.#pending;
    this.#pending = 0;
    for (let press = 0; press < pending; press += 1) {
      this.#count += 1;
      handler(this.#count);
    }
    return () => {
      this.#handlers.delete(handler);
    };
  }

  press(): void {
    if (this.#handlers.size === 0) {
      this.#pending += 1;
      return;
    }
    this.#count += 1;
    for (const handler of [...this.#handlers]) handler(this.#count);
  }

  /** Drops the presses no command took. */
  clear(): void {
    this.#pending = 0;
  }
}

/** Ctrl+C from either source, counted together: the terminal's signal or the key read in raw mode. */
function eitherInterrupts(first: Interrupts, second: Interrupts): Interrupts {
  return {
    subscribe: (handler) => {
      let count = 0;
      const each = () => handler((count += 1));
      const off = [first.subscribe(each), second.subscribe(each)];
      return () => off.forEach((unsubscribe) => unsubscribe());
    },
  };
}

const NOT_CONNECTED: ResultError = { code: "not_connected", message: "There is no connection; connect with `device use --id <device-id>`." };

/** Runs one console session and returns its exit code. */
export async function runConsole(io: ConsoleIo, args: ReadonlyMap<string, string | true>): Promise<number> {
  const { terminal } = io;
  // U5: refused before anything connects.
  if (!terminal.inputIsTerminal || !terminal.errorIsTerminal) {
    const written = await writeWithDeadline(io.stderr, failureLine({ code: "invalid_input", message: "`urx console` needs a terminal for its input and for standard error." }));
    return written === null ? EXIT.invalidInput : EXIT.failure;
  }
  const verbose = args.has("verbose");
  const keys = new KeyInterrupts();
  let session: Session | null = null;
  // Input is read from the start, key by key, so what is typed during startup is discarded, not run later (U9): a
  // terminal reading lines would hold a line typed but not ended until the prompt took it.
  const input = new ConsoleInput(terminal.input, {
    interrupt: () => keys.press(),
    pasteRefused: (reason) => session?.pasteRefused(reason),
    lineBytes: () => session?.lineBytes() ?? 0,
    ended: (cause) => (session === null ? startup.stop(cause) : session.inputEnded(cause)),
  });
  input.setBusy(true);
  input.editor.setRawMode(true);

  // U4: one verified connection, or no prompt. Ctrl+C, the key or the terminal's signal, stops the startup.
  const startup = new CommandInterruption(eitherInterrupts(io.interrupts, keys));
  const diagnostics = new Diagnostics({ stderr: io.stderr, verbose, build: io.build, runtime: io.runtime, now: io.now, interruption: startup }, "console");
  const run = new CommandRun(diagnostics, startup);
  let connected: Connected | null = null;
  const check = io.addon();
  if (!check.ok) run.stop(addonFailure(check.problem));
  else {
    const deviceId = args.get("device");
    connected = await connect(run, diagnostics, check.addon, typeof deviceId === "string" ? deviceId : undefined, io.listPort);
    if (connected !== null && run.first() === null) await diagnostics.line(connectedLine(connected));
    if (diagnostics.failure !== null) run.stop(failure(diagnostics.failure));
  }
  if (connected === null || run.first() !== null) {
    if (connected !== null) await disconnect(run, connected);
    input.editor.setRawMode(false);
    input.close();
    const exit = await run.finish(io.stdout, false, "console", () => ({ data: null, human: null }));
    startup.dispose();
    return exit;
  }
  startup.dispose();
  session = new Session(io, verbose, check.ok ? check : null, keys, input, connected);
  return session.run();
}

/** The line shown on standard error when a connection is verified (U6): the model and the whole ID. */
const connectedLine = (connected: Connected): string => `urx: Connected to ${connected.device.model} ${escapeForDisplay(connected.device.id)}.\n`;

class Session {
  readonly #io: ConsoleIo;
  readonly #verbose: boolean;
  readonly #addon: Extract<AddonCheck, { ok: true }> | null;
  readonly #keys: KeyInterrupts;
  readonly #input: ConsoleInput;
  /** Standard error as the editor and the session write it at the prompt; its failure ends the session (U5). */
  readonly #output: EditorOutput;
  readonly #editor: Interface;
  #connected: Connected | null = null;
  /** Removes the listener of the held connection's own end. */
  #unwatch: (() => void) | null = null;
  /** The submitted lines, newest first, in memory only (U2, U7). */
  readonly #history: string[] = [];
  /** The running command's interruption: Ctrl+C, and the input's end, reach it (I1, I4). */
  #current: CommandInterruption | null = null;
  #ended: StopCause | null = null;
  /** Settles once the running command has returned; null at the prompt. */
  #running: Promise<void> | null = null;
  /** Set once the session is to end: no line is taken and no prompt shown after it. */
  #closing = false;
  #ending = false;
  #finished!: (code: number) => void;
  readonly #done = new Promise<number>((resolve) => (this.#finished = resolve));

  constructor(io: ConsoleIo, verbose: boolean, addon: Extract<AddonCheck, { ok: true }> | null, keys: KeyInterrupts, input: ConsoleInput, connected: Connected) {
    this.#io = io;
    this.#verbose = verbose;
    this.#addon = addon;
    this.#keys = keys;
    this.#input = input;
    this.#output = new EditorOutput(io.terminal.editorOutput, (failure) => void this.#endWith(failure));
    this.#hold(connected);
    // The editor navigates the session's history and adds nothing to it itself: the session keeps it by U7's rules (U2).
    this.#editor = createInterface({
      input: input.editor,
      output: this.#output as unknown as NodeJS.WritableStream,
      terminal: true,
      historySize: 0,
      history: this.#history,
      completer: (line: string) => complete(line),
      prompt: PROMPT,
    });
    this.#editor.on("line", (line) => void this.#submit(line));
    // I2: Ctrl+C at the prompt ends the session, whatever is being edited.
    this.#editor.on("SIGINT", () => void this.#end(EXIT.success));
    // Ctrl+D on an empty line, or the input's end, at the prompt: a normal end.
    this.#editor.on("close", () => void this.#end(EXIT.success));
  }

  run(): Promise<number> {
    this.#output.write(PASTE_MODE_ON);
    void this.#prompt();
    return this.#done;
  }

  /** A refused paste (U8, C9): one input-error line, then the prompt again with the line as it was. */
  pasteRefused(reason: "control" | "long"): void {
    if (this.#ending || this.#closing) return;
    const output = this.#output;
    output.write("\r\x1b[K");
    const message =
      reason === "control" ? "The paste holds a line break or a control character; nothing was inserted." : `The paste would make the line longer than ${LINE_BYTES} bytes; nothing was inserted.`;
    output.write(failureLine({ code: "invalid_input", message }));
    this.#editor.prompt(true);
  }

  /** The UTF-8 bytes of the line being edited. */
  lineBytes(): number {
    return Buffer.byteLength(this.#editor.line, "utf8");
  }

  /**
   * The input ended (I4): at the prompt its end is a normal end and its
   * failure ends the session with that cause; while a command runs, it stops
   * and the session ends after it, as it does when it comes between a
   * command and the next prompt.
   */
  inputEnded(cause: StopCause): void {
    this.#ended = cause;
    if (this.#current !== null) this.#current.stop(cause);
    else if (!this.#input.busy && !this.#closing) {
      if (cause === "input_closed") this.#editor.close();
      else void this.#endWith(cause);
    }
  }

  /**
   * Holds `connected` as the session's connection, watching its own end
   * (K37): at the prompt that end ends the session at once; while a command
   * runs, the command's own failure ends it, or the prompt after it does.
   */
  #hold(connected: Connected | null): void {
    this.#unwatch?.();
    this.#unwatch = null;
    this.#connected = connected;
    if (connected === null) return;
    this.#unwatch = connected.opened.ended.onEnded(() => {
      if (!this.#input.busy && this.#current === null) void this.#lost();
    });
  }

  /** The held connection ended of itself: the session ends with that cause (N1). */
  async #lost(): Promise<void> {
    const cause = this.#connected?.opened.ended.cause ?? null;
    if (cause !== null) await this.#endWith(cause);
  }

  /**
   * Ends the session with `cause` (N1, U5, I4): no line is taken from now
   * on, its line goes on standard error over the prompt, and the session ends
   * with that cause's code.
   */
  async #endWith(cause: CauseCode | OutputFailure): Promise<void> {
    if (this.#ending || this.#closing) return;
    this.#closing = true;
    this.#input.setBusy(true);
    // A command still running stops now, before the cause's line is written, however long that takes.
    const output = cause === "output_error" || cause === "output_timeout" ? cause : undefined;
    if (output !== undefined) this.#current?.stop(output);
    this.#output.write("\r\x1b[K");
    const failed = await writeWithDeadline(this.#io.stderr, failureLine(failure(cause)));
    await this.#end(failed === null ? baseExitCode(cause) : EXIT.failure, output);
  }

  /** What ended the session since a command started, a connection's own end or the input's: it ends now, and true is returned. */
  async #stopping(): Promise<boolean> {
    if (this.#connected?.opened.ended.cause != null) {
      await this.#lost();
      return true;
    }
    if (this.#ended !== null) {
      await this.#end(baseExitCode(this.#ended));
      return true;
    }
    return this.#ending || this.#closing;
  }

  /** Back to the prompt: one notice if input was discarded meanwhile (U9), then the prompt for the connection's state (U6). */
  async #prompt(): Promise<void> {
    // A connection that ended of itself, or an input that ended, while a command ran ends the session before the
    // prompt, and so does one that ends while the notice below is written.
    if (await this.#stopping()) return;
    if (this.#input.discarded) {
      const failed = await writeWithDeadline(this.#io.stderr, "urx: Input received while the command ran was discarded.\n");
      if (failed !== null) {
        await this.#end(EXIT.failure);
        return;
      }
      if (await this.#stopping()) return;
    }
    // Input is taken again only once the prompt is shown: nothing typed before it is carried into it, a Ctrl+C no
    // command took included.
    this.#keys.clear();
    this.#input.setBusy(false);
    this.#editor.setPrompt(this.#connected === null ? DISCONNECTED_PROMPT : PROMPT);
    this.#editor.prompt();
  }

  async #submit(line: string): Promise<void> {
    // A line the editor read as the session began to end, such as in the same write as a failed echo, runs nothing.
    if (this.#ending || this.#closing) return;
    this.#input.setBusy(true);
    this.#remember(line);
    const ending = await this.#line(line);
    if (ending !== null) {
      await this.#end(ending);
      return;
    }
    await this.#prompt();
  }

  /**
   * Records a submitted line before it is parsed or run (U7): as typed, but
   * not a blank line, a comment, a line past the line bound (C9), or the same
   * line as the one just before; the oldest goes past the latest 100.
   */
  #remember(line: string): void {
    if (ignoredLine(line) || Buffer.byteLength(line, "utf8") > LINE_BYTES || this.#history[0] === line) return;
    this.#history.unshift(line);
    if (this.#history.length > HISTORY_ENTRIES) this.#history.length = HISTORY_ENTRIES;
  }

  /** Runs one submitted line; returns the session's exit code when the line ends the session, null otherwise. */
  async #line(line: string): Promise<number | null> {
    const io = this.#io;
    const refuse = async (message: string): Promise<number | null> => this.#written(await writeWithDeadline(io.stderr, failureLine({ code: "invalid_input", message })));
    // A comment or a blank line runs nothing (C9).
    if (ignoredLine(line)) return null;
    if (Buffer.byteLength(line, "utf8") > LINE_BYTES) return refuse(`The line is longer than ${LINE_BYTES} bytes.`);
    const tokens = tokensOf(line);
    if (tokens === undefined) return refuse("A quote is not closed.");
    const parsed = parse(tokens, "console");
    switch (parsed.kind) {
      case "empty":
        return null;
      case "help":
        return this.#written(await writeWithDeadline(io.stdout, renderHelp(parsed.path, "console")));
      case "version":
        return this.#written(await writeWithDeadline(io.stdout, renderVersion(io.build, BRIDGE_API_EXPECTED, io.runtime)));
      case "error": {
        // With --json, a refused line is a result too (O9), as in the shell.
        const command = identifiedCommand(tokens);
        if (tokens.includes("--json") && (command === undefined || command.arguments.some((argument) => argument.name === "json"))) {
          const record = jsonLine({ type: "result", command: command?.path.join(" ") ?? null, data: null, error: { code: "invalid_input", message: parsed.message } });
          return this.#written(await writeWithDeadline(io.stdout, record));
        }
        return refuse(parsed.message);
      }
      case "command":
        return this.#command(parsed.command.path.join(" "), parsed.arguments, parsed.positional);
    }
  }

  /** A write of a prompt-level output: a failure ends the session (U5). */
  #written(failed: "output_error" | "output_timeout" | null): number | null {
    return failed === null ? null : EXIT.failure;
  }

  async #command(path: string, args: ReadonlyMap<string, string | true>, positional: string | null): Promise<number | null> {
    if (path === "exit") return EXIT.success;
    const io = this.#io;
    const interruption = new CommandInterruption(this.#keys);
    this.#current = interruption;
    let returned!: () => void;
    this.#running = new Promise((resolve) => (returned = resolve));
    if (this.#ended !== null) interruption.stop(this.#ended);
    const diagnostics = new Diagnostics({ stderr: io.stderr, verbose: this.#verbose, build: io.build, runtime: io.runtime, now: io.now, interruption }, path);
    const run = new CommandRun(diagnostics, interruption);
    const json = args.has("json");
    const addon = () => (this.#addon ?? io.addon());
    const shared = { stdout: io.stdout, diagnostics, addon, interruption, listPort: io.listPort, watchIntervalMs: io.watchIntervalMs, meterTiming: io.meterTiming, selfTestTiming: io.selfTestTiming };
    let exit: number;
    try {
      exit = await this.#dispatch(path, args, positional, json, run, shared);
    } finally {
      interruption.dispose();
      this.#current = null;
      this.#running = null;
      returned();
    }
    // I3: a second Ctrl+C stops every wait, and the session with it.
    if (interruption.abandoned) return EXIT.interrupted;
    // A connection the transport no longer has ends the session as a lost one does; the CLI's own refusal while disconnected does not.
    const ending = run.stops().find((stop) => SESSION_ENDING.has(stop.code) || (stop.code === "not_connected" && stop !== NOT_CONNECTED));
    if (ending !== undefined || diagnostics.failure !== null || run.outputFailure !== null) {
      return exit === EXIT.success ? baseExitCode(ending?.code ?? "output_error") : exit;
    }
    return null;
  }

  async #dispatch(
    path: string,
    args: ReadonlyMap<string, string | true>,
    positional: string | null,
    json: boolean,
    run: CommandRun,
    shared: Shared,
  ): Promise<number> {
    if (path === "device current") {
      const device = this.#connected?.device ?? null;
      // The CLI's own record of the connection: nothing is asked of the device (U6).
      return run.finish(shared.stdout, json, path, () => ({
        data: { mode: "execute", device: device === null ? null : { id: device.id, model: device.model } },
        human: device === null ? "disconnected\n" : `${escapeForDisplay(device.id)}  ${device.model}\n`,
      }));
    }
    if (path === "device list") {
      const { runDeviceList } = await import("../device-list.js");
      return runDeviceList(shared, json, { run });
    }
    if (path === "device use") return this.#switch(args.get("id") as string, json, run, shared.diagnostics);
    const connected = this.#connected;
    if (connected === null) {
      // A device command while disconnected sends nothing (U4).
      run.stop(NOT_CONNECTED);
      return run.finish(shared.stdout, json, path, () => ({ data: null, human: null }));
    }
    const within = { held: connected, run };
    if (path === "settings apply") {
      const { runApply } = await import("../apply.js");
      return runApply(shared, { file: positional as string, arguments: args }, json, within);
    }
    if (path === "self-test") {
      const { runSelfTest } = await import("../self-test.js");
      return runSelfTest(shared, { arguments: args }, json, within);
    }
    if (path === "meter level watch" || path === "meter reduction watch") {
      const { runMeter } = await import("../meter.js");
      return runMeter(shared, { kind: path === "meter level watch" ? "level" : "reduction", arguments: args }, json, within);
    }
    const setting = settingCommandOf(path.split(" "));
    if (setting === undefined) {
      run.stop(failure("unsupported_operation"));
      return run.finish(shared.stdout, json, path, () => ({ data: null, human: null }));
    }
    const { runSetting } = await import("../setting.js");
    return runSetting(shared, { binding: setting.binding, verb: setting.verb, arguments: args }, json, within);
  }

  /**
   * `device use --id <id>` (U4, U10): the current connection is closed before
   * the next is opened. A failed or cancelled switch leaves the session
   * disconnected; a connection verified before a Ctrl+C is kept.
   */
  async #switch(id: string, json: boolean, run: CommandRun, diagnostics: Diagnostics): Promise<number> {
    const previous = this.#connected;
    this.#hold(null);
    if (previous !== null) await disconnect(run, previous);
    if (run.first() === null) {
      const check = this.#addon ?? this.#io.addon();
      if (!check.ok) run.stop(addonFailure(check.problem));
      else {
        const next = await connect(run, diagnostics, check.addon, id, this.#io.listPort);
        // A connection verified before a Ctrl+C is the session's: only an interruption stopped it (U10).
        const kept = next !== null && run.stops().every((stop) => stop.code === "interrupted");
        if (next !== null && kept) {
          this.#hold(next);
          await diagnostics.line(connectedLine(next));
        } else if (next !== null) await disconnect(run, next);
      }
    }
    const device = this.#connected?.device ?? null;
    return run.finish(this.#io.stdout, json, "device use", () => ({
      data: { mode: "execute", device: device === null ? null : { id: device.id, model: device.model } },
      human: null,
    }));
  }

  /**
   * Ends the session with `code`: the editor and the terminal let go, a
   * command still running stopped with `stopping` and waited for, then the
   * connection closed, the one such a command opened included (N2, E3). A
   * last write to the terminal that fails or is late fails a session that
   * would have ended normally.
   */
  async #end(code: number, stopping?: StopCause): Promise<void> {
    if (this.#ending) return;
    this.#ending = true;
    const io = this.#io;
    this.#editor.close();
    this.#input.close();
    let exit = code;
    const last = await this.#output.finish(PASTE_MODE_OFF);
    if (last !== null && exit === EXIT.success) exit = baseExitCode(last);
    const running = this.#running;
    if (running !== null) {
      this.#current?.stop(stopping ?? "interrupted");
      await running;
    }
    const connected = this.#connected;
    this.#hold(null);
    if (connected !== null) {
      // Ctrl+C is the terminal's own again: a second one stops the wait for the close (I3).
      const interruption = new CommandInterruption(io.interrupts);
      const diagnostics = new Diagnostics({ stderr: io.stderr, verbose: this.#verbose, build: io.build, runtime: io.runtime, now: io.now, interruption }, "console");
      const run = new CommandRun(diagnostics, interruption);
      await disconnect(run, connected);
      for (const stop of run.stops()) await diagnostics.line(failureLine(stop));
      if (exit === EXIT.success && run.first() !== null) exit = baseExitCode((run.first() as ResultError).code);
      if (interruption.interrupted) exit = EXIT.interrupted;
      interruption.dispose();
    }
    this.#finished(exit);
  }
}
