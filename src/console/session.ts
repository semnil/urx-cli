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
import { LINE_BYTES, tokensOf } from "../command-file.js";
import { CommandRun } from "../command-run.js";
import { connect, disconnect, type Connected } from "../connect.js";
import { Diagnostics } from "../diagnostics.js";
import { escapeForDisplay } from "../escape.js";
import { CommandInterruption, type InterruptHandler, type Interrupts, type StopCause } from "../interrupts.js";
import { addonFailure, failure, failureLine } from "../messages.js";
import type { AddonCheck } from "../native/addon.js";
import { writeWithDeadline, type OutputStream } from "../output.js";
import { baseExitCode, EXIT, jsonLine, type CauseCode, type ResultError } from "../result.js";
import type { SettingIo } from "../setting.js";
import { complete } from "./complete.js";
import { ConsoleInput, type TerminalSource } from "./input.js";

/** What every command the console runs is given: its streams, its diagnostics, the addon and its interruption. */
type Shared = SettingIo & { readonly meterTiming?: ConsoleIo["meterTiming"] };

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
  readonly meterTiming?: { readonly intervalMs: number; readonly deadlineMs: number };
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

/** Ctrl+C at the keyboard while a command runs, counted for that command (I1, I3). */
class KeyInterrupts implements Interrupts {
  readonly #handlers = new Set<InterruptHandler>();
  #count = 0;

  subscribe(handler: InterruptHandler): () => void {
    if (this.#handlers.size === 0) this.#count = 0;
    this.#handlers.add(handler);
    return () => {
      this.#handlers.delete(handler);
    };
  }

  press(): void {
    if (this.#handlers.size === 0) return;
    this.#count += 1;
    for (const handler of [...this.#handlers]) handler(this.#count);
  }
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
  // Input is read from the start, so what is typed during startup is discarded, not run later (U9).
  const input = new ConsoleInput(terminal.input, {
    interrupt: () => keys.press(),
    pasteRefused: () => session?.pasteRefused(),
    ended: (cause) => (session === null ? startup.stop(cause) : session.inputEnded(cause)),
  });
  input.setBusy(true);

  // U4: one verified connection, or no prompt. Ctrl+C is the terminal's own until the prompt takes the keyboard.
  const startup = new CommandInterruption(io.interrupts);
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
  readonly #editor: Interface;
  #connected: Connected | null = null;
  /** Removes the listener of the held connection's own end. */
  #unwatch: (() => void) | null = null;
  /** The submitted lines, newest first, in memory only (U2, U7). */
  readonly #history: string[] = [];
  /** The running command's interruption: Ctrl+C, and the input's end, reach it (I1, I4). */
  #current: CommandInterruption | null = null;
  #ended: StopCause | null = null;
  #ending = false;
  #finished!: (code: number) => void;
  readonly #done = new Promise<number>((resolve) => (this.#finished = resolve));

  constructor(io: ConsoleIo, verbose: boolean, addon: Extract<AddonCheck, { ok: true }> | null, keys: KeyInterrupts, input: ConsoleInput, connected: Connected) {
    this.#io = io;
    this.#verbose = verbose;
    this.#addon = addon;
    this.#keys = keys;
    this.#input = input;
    this.#hold(connected);
    // The editor navigates the session's history and adds nothing to it itself: the session keeps it by U7's rules (U2).
    this.#editor = createInterface({
      input: input.editor,
      output: io.terminal.editorOutput,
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
    this.#io.terminal.editorOutput.write(PASTE_MODE_ON);
    void this.#prompt();
    return this.#done;
  }

  /** A refused paste (U8): one input-error line, then the prompt again with the line as it was. */
  pasteRefused(): void {
    if (this.#ending) return;
    const output = this.#io.terminal.editorOutput;
    output.write("\r\x1b[K");
    output.write(failureLine({ code: "invalid_input", message: "The paste holds a line break or a control character; nothing was inserted." }));
    this.#editor.prompt(true);
  }

  /** The input ended (I4): at the prompt a normal end; while a command runs, it stops and the session ends after it. */
  inputEnded(cause: StopCause): void {
    this.#ended = cause;
    if (this.#current !== null) this.#current.stop(cause);
    else if (!this.#input.busy) this.#editor.close();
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

  /** The held connection ended of itself: its cause on standard error, over the prompt, then the session ends with that cause's code (N1). */
  async #lost(): Promise<void> {
    const cause = this.#connected?.opened.ended.cause ?? null;
    if (this.#ending || cause === null) return;
    this.#io.terminal.editorOutput.write("\r\x1b[K");
    const failed = await writeWithDeadline(this.#io.stderr, failureLine(failure(cause)));
    await this.#end(failed === null ? baseExitCode(cause) : EXIT.failure);
  }

  /** Back to the prompt: one notice if input was discarded meanwhile (U9), then the prompt for the connection's state (U6). */
  async #prompt(): Promise<void> {
    if (this.#ending) return;
    // A connection that ended of itself while a command ran ends the session before the prompt.
    if (this.#connected?.opened.ended.cause != null) {
      await this.#lost();
      return;
    }
    if (this.#input.discarded) {
      const failed = await writeWithDeadline(this.#io.stderr, "urx: Input received while the command ran was discarded.\n");
      if (failed !== null) {
        await this.#end(EXIT.failure);
        return;
      }
    }
    // Input is taken again only once the prompt is shown: nothing typed before it is carried into it.
    this.#input.setBusy(false);
    this.#editor.setPrompt(this.#connected === null ? DISCONNECTED_PROMPT : PROMPT);
    this.#editor.prompt();
  }

  async #submit(line: string): Promise<void> {
    if (this.#ending) return;
    this.#input.setBusy(true);
    this.#remember(line);
    const ending = await this.#line(line);
    if (ending !== null) {
      await this.#end(ending);
      return;
    }
    // The input ended while the command ran, though nothing was left to stop.
    if (this.#ended !== null) {
      await this.#end(baseExitCode(this.#ended));
      return;
    }
    await this.#prompt();
  }

  /**
   * Records a submitted line before it is parsed or run (U7): as typed, but
   * not a blank line, a comment, or the same line as the one just before;
   * the oldest goes past the latest 100.
   */
  #remember(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || this.#history[0] === line) return;
    this.#history.unshift(line);
    if (this.#history.length > HISTORY_ENTRIES) this.#history.length = HISTORY_ENTRIES;
  }

  /** Runs one submitted line; returns the session's exit code when the line ends the session, null otherwise. */
  async #line(line: string): Promise<number | null> {
    const io = this.#io;
    const refuse = async (message: string): Promise<number | null> => this.#written(await writeWithDeadline(io.stderr, failureLine({ code: "invalid_input", message })));
    // A comment or a blank line runs nothing (C9).
    const trimmed = line.trimStart();
    if (trimmed === "" || trimmed.startsWith("#")) return null;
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
    if (this.#ended !== null) interruption.stop(this.#ended);
    const diagnostics = new Diagnostics({ stderr: io.stderr, verbose: this.#verbose, build: io.build, runtime: io.runtime, now: io.now, interruption }, path);
    const run = new CommandRun(diagnostics, interruption);
    const json = args.has("json");
    const addon = () => (this.#addon ?? io.addon());
    const shared = { stdout: io.stdout, diagnostics, addon, interruption, listPort: io.listPort, watchIntervalMs: io.watchIntervalMs, meterTiming: io.meterTiming };
    let exit: number;
    try {
      exit = await this.#dispatch(path, args, positional, json, run, shared);
    } finally {
      interruption.dispose();
      this.#current = null;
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

  /** Ends the session with `code`: the editor and the terminal let go, then the connection closed (N2, E3). */
  async #end(code: number): Promise<void> {
    if (this.#ending) return;
    this.#ending = true;
    const io = this.#io;
    this.#editor.close();
    this.#input.close();
    io.terminal.editorOutput.write(PASTE_MODE_OFF);
    let exit = code;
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
