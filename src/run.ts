// `urx run <file>` (B1, B2, O3, O14, J1, F20-L-A): a command file's lines
// checked as a whole before anything is sent, then run in order over one
// connection, each line's result written with its line number, and a summary
// of every line's outcome at the end. The first failure stops the lines after
// it. The file is read once: what runs is what was checked.

import { ConsoleLockGuard, OperationContext, PendingEffects } from "@urx/device-control/operations";
import { ApplyCommand } from "./apply.js";
import { parse } from "./cli/parse.js";
import { settingCommandOf } from "./cli/settings.js";
import { CommandRun } from "./command-run.js";
import { linesOf, readCommandFile } from "./command-file.js";
import { connect, disconnect, type VerifiedDevice } from "./connect.js";
import { ABANDONED } from "./interrupts.js";
import { addonFailure, failureLine } from "./messages.js";
import { AddonTransport } from "./native/transport.js";
import { writeWithDeadline } from "./output.js";
import { baseExitCode, EXIT, jsonLine, type ResultError } from "./result.js";
import { SettingCommand, type SettingIo, type SharedRun } from "./setting.js";

export interface RunRequest {
  /** The command file, as given; a relative path is the working directory's (T2). */
  readonly file: string;
  /** The parsed named arguments of `run`: `--device`, `--json`, `--dry-run`. */
  readonly arguments: ReadonlyMap<string, string | true>;
}

type LineOutcome = "succeeded" | "failed" | "not_run";

/** A command a file's line can hold: a setting's get or set, or a settings file's application. */
type LineCommand = SettingCommand | ApplyCommand;

/** Runs one command file and returns its exit code. */
export async function runFile(io: SettingIo, request: RunRequest, json: boolean): Promise<number> {
  const dryRun = request.arguments.has("dry-run");
  const mode = dryRun ? "dry_run" : "execute";
  const { interruption, diagnostics } = io;
  // The run's own stops: reading and checking the file, the connection, the guard and the teardown.
  const run = new CommandRun(diagnostics, interruption);
  let device: VerifiedDevice | null = null;
  let inventory: number[] | null = null;
  let outcomes = new Map<number, LineOutcome>();
  let failureLine_: number | null = null;
  let error: ResultError | null = null;
  let exit: number = EXIT.success;
  let stdoutBroken = false;
  /** Whether the failed line's result reported a Ctrl+C, so the run's own stop for it is not reported again. */
  let lineInterrupted = false;
  /** Whether the failed line's result reported its error, so the summary does not report it again (E3). */
  let lineReported = false;
  const fail = (cause: ResultError, line: number | null) => {
    error ??= cause;
    if (failureLine_ === null) failureLine_ = line;
  };

  const bytes = await interruption.race(readCommandFile(request.file));
  const text = bytes === ABANDONED ? null : bytes instanceof Uint8Array ? linesOf(bytes) : bytes;
  const settings: { readonly line: number; readonly setting: LineCommand }[] = [];
  if (bytes === ABANDONED) return EXIT.interrupted;
  if (text !== null && "code" in text) {
    fail({ code: text.code, message: text.message }, null);
  } else if (text !== null) {
    inventory = [...text.inventory];
    outcomes = new Map(inventory.map((line) => [line, "not_run"]));
    // The whole file is checked before anything is sent (B2): the first line that cannot run is the failure.
    for (const { line, tokens } of text.commands) {
      if (text.invalid !== null && text.invalid.line < line) break;
      const parsed = parse(tokens, "command-file");
      if (parsed.kind !== "command") {
        fail({ code: "invalid_input", message: `Line ${line}: ${parsed.kind === "error" ? parsed.message : "the line is not a command."}` }, line);
        break;
      }
      const found = settingCommandOf(parsed.command.path);
      const applies = parsed.command.path.join(" ") === "settings apply";
      if (found === undefined && !applies) {
        fail({ code: "invalid_input", message: `Line ${line}: \`${parsed.command.path.join(" ")}\` does not run in a command file.` }, line);
        break;
      }
      // A settings file is read when its line runs (F18-U-B), a relative path from the command file's folder (T2).
      const setting =
        found === undefined
          ? new ApplyCommand(parsed.positional as string, dryRun, request.file)
          : new SettingCommand({ binding: found.binding, verb: found.verb, arguments: parsed.arguments }, dryRun);
      if (setting.refusal !== null) {
        fail({ code: setting.refusal.code, message: `Line ${line}: ${setting.refusal.message}` }, line);
        break;
      }
      settings.push({ line, setting });
    }
    if (error === null && text.invalid !== null) fail({ code: "invalid_input", message: text.invalid.message }, text.invalid.line);
  }

  // A file of blank and comment lines needs no device.
  if (error === null && settings.length > 0) {
    const check = io.addon();
    if (!check.ok) fail(addonFailure(check.problem), null);
    else {
      const deviceId = request.arguments.get("device");
      const connected = await connect(run, diagnostics, check.addon, typeof deviceId === "string" ? deviceId : undefined, io.listPort);
      if (connected !== null) device = connected.device;
      if (connected !== null && run.first() === null) {
        const transport = new AddonTransport(connected.opened.connection, connected.opened.notifications);
        // The model's checks of every line, still before anything is sent (B2).
        for (const { line, setting } of settings) {
          setting.device = connected.device;
          // A settings file's values are checked when its line runs, against the file read then (F18-U-B).
          const refused = setting instanceof ApplyCommand ? null : setting.check(connected.device.model);
          if (refused !== null) {
            fail({ code: refused.code, message: `Line ${line}: ${refused.message}` }, line);
            break;
          }
        }
        if (error === null) {
          const result = await runLines(io, json, run, transport, settings, outcomes, dryRun);
          stdoutBroken = result.stdoutBroken;
          if (result.failed !== null) fail(result.failed.error, result.failed.line);
          lineInterrupted = result.failed?.interrupted ?? false;
          lineReported = result.failed?.reported ?? false;
          exit = result.exit;
        }
      }
      if (connected !== null) await disconnect(run, connected);
    }
  }

  // A stop of the run itself (the connection, an interruption between lines, the guard's release) is its failure
  // where no line failed; beside one, it is reported once on standard error (E3).
  const stops = run.stops();
  if (error === null && stops.length > 0) fail(stops[0] as ResultError, null);
  // A Ctrl+C during a line is the run's own stop too, and that line's error or a failure beside it: it is reported once.
  const reported = (error as ResultError | null)?.code === "interrupted" || lineInterrupted;
  const later = stops.filter((stop) => stop !== error && !(stop.code === "interrupted" && reported));
  // The exit, by one precedence (E1): a Ctrl+C; else the failed line's own exit, which already counts an earlier
  // line's success as a partial success; else, for a failure of the run itself (the guard's release, the
  // connection's end) or a failed write of the summary, a partial success where a line succeeded and the cause's
  // own code where none did.
  const partial = [...outcomes.values()].includes("succeeded");
  if (interruption.interrupted) exit = EXIT.interrupted;
  else if (error !== null && exit === EXIT.success) exit = partial ? EXIT.partial : baseExitCode((error as ResultError).code);
  if (stdoutBroken || interruption.abandoned) {
    for (const stop of later) await diagnostics.additional(stop);
    return interruption.interrupted || interruption.abandoned ? EXIT.interrupted : exit === EXIT.success ? (partial ? EXIT.partial : EXIT.failure) : exit;
  }
  const commands = inventory === null ? null : inventory.map((line) => ({ line, outcome: outcomes.get(line) as LineOutcome }));
  const summary = { type: "summary" as const, command: "run", data: { mode, device: device === null ? null : { id: device.id, model: device.model }, commands, failure_line: failureLine_ }, error };
  const written = await interruption.race(writeWithDeadline(io.stdout, json ? jsonLine(summary) : summaryText(commands, failureLine_)));
  if (written === ABANDONED) return EXIT.interrupted;
  if (!json && error !== null && !lineReported) await diagnostics.line(failureLine(error));
  for (const stop of later) await diagnostics.additional(stop);
  if (written !== null) {
    await diagnostics.line(failureLine({ code: written, message: written === "output_timeout" ? "Standard output did not accept the output within 5 seconds." : "Standard output could not be written." }));
    return interruption.interrupted ? EXIT.interrupted : exit !== EXIT.success ? exit : partial ? EXIT.partial : EXIT.failure;
  }
  // A Ctrl+C while the summary was written sets the exit code alone (E1).
  return interruption.interrupted ? EXIT.interrupted : exit;
}

/**
 * The line that failed: its number, its error, whether its result reported a
 * Ctrl+C, as its error or beside it, and whether its result reported that
 * error on standard error to a person.
 */
interface FailedLine {
  readonly line: number;
  readonly error: ResultError;
  readonly interrupted: boolean;
  readonly reported: boolean;
}

/**
 * A summary for a person (O14): the counts, and the line that failed as it
 * ran, or the first invalid line the check before the run found, when
 * nothing ran.
 */
function summaryText(commands: readonly { readonly line: number; readonly outcome: LineOutcome }[] | null, line: number | null): string {
  if (commands === null) return "run: the command lines are unknown; nothing ran\n";
  const count = (outcome: LineOutcome) => commands.filter((each) => each.outcome === outcome).length;
  const ran = commands.some((each) => each.line === line && each.outcome === "failed");
  const failed = line === null ? "" : ran ? `; line ${line} failed` : `; line ${line} is invalid, so nothing ran`;
  return `run: ${count("succeeded")} succeeded, ${count("failed")} failed, ${count("not_run")} not run${failed}\n`;
}

/**
 * Runs the checked lines in order over one connection. Each line is its own
 * command with its own result; a write line takes the run's one Console Lock
 * guard, opened before the first write line and released after the last
 * line (F20-L-A). The first line that fails stops the rest.
 */
async function runLines(
  io: SettingIo,
  json: boolean,
  run: CommandRun,
  transport: AddonTransport,
  settings: readonly { readonly line: number; readonly setting: LineCommand }[],
  outcomes: Map<number, LineOutcome>,
  dryRun: boolean,
): Promise<{ readonly failed: FailedLine | null; readonly exit: number; readonly stdoutBroken: boolean }> {
  const { interruption, diagnostics } = io;
  const guardContext = new OperationContext(transport, (settings[0]?.setting.device as VerifiedDevice).model);
  interruption.onInterrupt((cause) => guardContext.cancel(cause));
  let opening: Promise<ConsoleLockGuard> | null = null;
  const effects = new PendingEffects();
  let succeeded = false;
  let failed: FailedLine | null = null;
  let exit: number = EXIT.success;
  let stdoutBroken = false;
  for (const { line, setting } of settings) {
    // An interruption between lines stops the run: no later line starts.
    if (interruption.interrupted || run.first() !== null) break;
    const lineRun = new CommandRun(diagnostics, interruption);
    const guard = () => (opening ??= ConsoleLockGuard.open(guardContext));
    await lineRun.note("execution", "started");
    const executing = lineRun.mark();
    if (setting instanceof ApplyCommand) {
      // The file is read, checked and planned as its line runs; a failure is this line's (F18-U-B).
      await setting.capture(lineRun);
      setting.plan(lineRun, (setting.device as VerifiedDevice).model);
      // A dry run's application is previewed after the earlier lines' unsent writes, and adds its own for the later
      // lines (O13, W4).
      await setting.execute(lineRun, transport, { guard, ...(dryRun ? { pending: effects } : {}) });
    } else {
      const shared: SharedRun = {
        guard,
        // A dry run's write is planned after the earlier lines' unsent writes, whose effects stay unverified (O13, W4).
        ...(dryRun && setting.writes ? { affected: effects.affecting(setting.step) } : {}),
      };
      await setting.execute(lineRun, io, json, transport, shared);
      if (dryRun && setting.writes) effects.add(setting.step);
    }
    await lineRun.ended("execution", executing);
    const lineExit = await lineRun.finish(
      io.stdout,
      json,
      setting.command,
      (error) => {
        const outcome = setting.outcome(error);
        // A file line's result names its line (O14).
        return { ...outcome, data: outcome.data === null ? null : { ...outcome.data, line } };
      },
      (error) => (succeeded && error.code !== "interrupted" ? EXIT.partial : setting.exit(error)),
    );
    // An applied settings file's plan and outcomes are not kept once its result is written (F18-U-B).
    if (setting instanceof ApplyCommand) setting.release();
    const own = lineRun.first();
    if (lineRun.outputFailure !== null) stdoutBroken = true;
    // A line whose result was decided without a failure and written succeeded, though a Ctrl+C came while it was
    // written: that Ctrl+C stops the run before the next line, and is the run's, not this line's (E1, O14).
    const interruptedAfter = lineExit === EXIT.interrupted && interruption.interrupted && !interruption.abandoned;
    if (own === null && !stdoutBroken && (lineExit === EXIT.success || interruptedAfter)) {
      outcomes.set(line, "succeeded");
      succeeded = true;
      continue;
    }
    outcomes.set(line, "failed");
    failed = {
      line,
      error: own ?? { code: "internal_error", message: "An internal error occurred." },
      interrupted: lineRun.stops().some((stop) => stop.code === "interrupted"),
      // A person's line result reports its own error on standard error (E3).
      reported: !json && own !== null,
    };
    // After an earlier line's success, a failure that is no interruption, a failed write of this line's result
    // included, is a partial success (E1).
    exit = lineExit !== EXIT.interrupted && succeeded ? EXIT.partial : lineExit;
    break;
  }
  // Assigned by a line's first write, which TypeScript cannot follow into the closure.
  const opened = opening as Promise<ConsoleLockGuard> | null;
  if (opened !== null) {
    // The guard is released whatever happened; a failed release is the run's, beside any line's failure (E3).
    const released = await interruption.race(
      opened.then(
        (guard) => guard.release().then(() => null, (error: unknown) => error),
        () => null,
      ),
    );
    if (released !== ABANDONED && released !== null) run.stopWith(released);
  }
  guardContext.finish();
  return { failed, exit, stdoutBroken };
}

