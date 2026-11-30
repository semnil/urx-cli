// One device command's run (U5, I1, I3, E1–E3): its stopping causes in the
// order the CLI detects them, the diagnostics of its stages, and the end that
// every device command shares, which decides the result, writes it, reports
// the other stops and returns the exit code.

import type { Diagnostics, Stage } from "./diagnostics.js";
import { ABANDONED, type CommandInterruption } from "./interrupts.js";
import { operationFailureOf, type OperationFailure } from "@urx/device-control/operations";
import { failure, failureLine, laterFailure, operationFailure, stderrFailure, stdoutFailure as stdoutFailureOf } from "./messages.js";
import { writeChunksWithDeadline, type OutputFailure, type OutputStream } from "./output.js";
import { baseExitCode, EXIT, jsonLinePieces, type CauseCode, type ResultError } from "./result.js";

/** The command's first stopping cause and the failures found after it (E3). */
class Stops {
  #first: ResultError | null = null;
  readonly #later: ResultError[] = [];

  /** Read through a method: an interruption can set it while the command awaits. */
  first(): ResultError | null {
    return this.#first;
  }

  stop(error: ResultError): void {
    if (this.#first === null) this.#first = error;
    else this.#later.push(error);
  }

  /** `error` placed before the stops from `index` on, in the order found. */
  stopBefore(error: ResultError, index: number): void {
    const all = this.all();
    if (index >= all.length) {
      this.stop(error);
      return;
    }
    all.splice(index, 0, error);
    this.#first = all[0] as ResultError;
    this.#later.splice(0, this.#later.length, ...all.slice(1));
  }

  /** Every stop, in the order found. */
  all(): ResultError[] {
    return this.#first === null ? [] : [this.#first, ...this.#later];
  }
}

/**
 * What a decided result contributes: its record's data, and its human-readable
 * text, which a failed result can have too, such as a write's outcome. A long
 * text can come in pieces, written as they are produced (F18-Z-A).
 */
export interface Outcome {
  readonly data: Readonly<Record<string, unknown>> | null;
  readonly human: string | Iterable<string> | null;
}

export class CommandRun {
  readonly #stops = new Stops();
  readonly #diagnostics: Diagnostics;
  readonly #interruption: CommandInterruption;
  /** A Ctrl+C is a stop only until the result is decided; after that it sets the exit code alone. */
  #decided = false;
  #stderrNoted = false;
  /** A watch row's failed output (U5): standard output is not written again, the result included. */
  #stdoutBroken: OutputFailure | null = null;
  /** The result's own failed write. */
  #resultFailure: OutputFailure | null = null;
  /** Removes this command's Ctrl+C handler once its result is out. */
  readonly #unsubscribe: () => void;

  constructor(diagnostics: Diagnostics, interruption: CommandInterruption) {
    this.#diagnostics = diagnostics;
    this.#interruption = interruption;
    this.#unsubscribe = interruption.onInterrupt((cause) => {
      if (!this.#decided) this.#stops.stop(failure(cause));
    });
  }

  get interruption(): CommandInterruption {
    return this.#interruption;
  }

  /** The first stopping cause so far; no new device work starts once there is one. */
  first(): ResultError | null {
    return this.#stops.first();
  }

  stop(error: ResultError): void {
    this.#stops.stop(error);
  }

  /**
   * A stop an operation found before a Ctrl+C reached it, though that Ctrl+C
   * was recorded first while the operation still ran its cleanup: it goes
   * before the stops found since `since`, a mark taken when the operation
   * started, so the first stopping cause stays first (E3).
   */
  stopBefore(error: ResultError, since: number): void {
    this.#stops.stopBefore(error, since);
  }

  /**
   * An operation's causes as stops, in the order it met them (E3): the first
   * `before` of `found` (an entry may be null) came before a Ctrl+C reached
   * the operation, which reported them after, so they go before the stops
   * found since `since`, a mark taken when it started; the rest after them.
   * One `asked` names, the cancellation the run asked for, is the stop already.
   */
  stopInOrder(found: readonly (ResultError | null)[], before: number, since: number, asked: (code: string) => boolean): void {
    let at = since;
    for (const [index, stop] of found.entries()) {
      if (stop === null || asked(stop.code)) continue;
      if (index < before) this.#stops.stopBefore(stop, at++);
      else this.#stops.stop(stop);
    }
  }

  /**
   * A stage event in the diagnostics. Standard error that stops accepting
   * lines is an output failure: it stops the command (U5).
   */
  async note(stage: Stage, event: "started" | "finished" | "failed", cause?: CauseCode): Promise<void> {
    await this.#diagnostics.stage(stage, event, cause);
    const broken = this.#diagnostics.failure;
    if (broken !== null && !this.#stderrNoted) {
      this.#stderrNoted = true;
      this.#stops.stop(stderrFailure(broken));
    }
  }

  /** A watch row that could not be written: the stop, and no later write to standard output (U5, O7). */
  outputFailed(failure: OutputFailure): void {
    if (this.#stdoutBroken !== null) return;
    this.#stdoutBroken = failure;
    this.#stops.stop(stdoutFailureOf(failure));
  }

  /** Every stop so far, in the order found. */
  stops(): readonly ResultError[] {
    return this.#stops.all();
  }

  /**
   * An operation's failure as a stop: its cause, or an internal error for
   * anything else. The cancellation a Ctrl+C or the console's ended input
   * asked for is already the stop. A cause found after it, and the release a Console Lock
   * guard could not make after its registration failed (its `progress.cleanup`
   * code), are reported beside it once each (E3). A failed release's own
   * cleanup is that release's failure, which is the stop already. Of the
   * failure and its later cause, those the operation met before the Ctrl+C
   * reached it, though it reported them after (`beforeCancel`), go before the
   * stops found since `since`, a mark taken when the operation started.
   */
  stopWith(error: unknown, since?: number): void {
    const operation = operationFailureOf(error);
    if (operation === undefined) {
      this.#stops.stop({ code: "internal_error", message: "An internal error occurred." });
      return;
    }
    const asked = (code: string) => code === this.#interruption.stopped;
    const found = [operationFailure(operation as OperationFailure), operation.later === undefined ? null : laterFailure(operation.later)];
    this.stopInOrder(found, since === undefined ? 0 : (operation.beforeCancel ?? 0), since ?? 0, asked);
    const cleanup = (operation.progress as { readonly cleanup?: unknown } | null)?.cleanup;
    if (typeof cleanup === "string") this.#stops.stop(failure(cleanup as CauseCode));
  }

  /** Standard output's failure, once the result or a watch row could not be written; nothing is written to it after. */
  get outputFailure(): OutputFailure | null {
    return this.#stdoutBroken ?? this.#resultFailure;
  }

  /** A position in the stops, taken when a stage starts. */
  mark(): number {
    return this.#stops.all().length;
  }

  /** A stage that ends now: failed with the first stop found since `since`, or finished. */
  async ended(stage: Stage, since: number): Promise<void> {
    const cause = this.#stops.all()[since]?.code;
    await this.note(stage, cause === undefined ? "finished" : "failed", cause);
  }

  /**
   * Decides the result, writes it and reports every other stop, and returns
   * the exit code. `decide` builds the outcome for the decided error;
   * `exitOf` gives the exit code of a failed result, by default its cause's.
   */
  async finish(
    stdout: OutputStream,
    json: boolean,
    command: string,
    decide: (error: ResultError | null) => Outcome,
    exitOf: (error: ResultError) => number = (error) => baseExitCode(error.code),
    /**
     * The result's own exit code where it has no failure, such as a
     * self-test's findings (F22-T-A); it goes before a stop found after the
     * result was decided, as a failure's own code does.
     */
    settled: () => number = () => EXIT.success,
  ): Promise<number> {
    const diagnostics = this.#diagnostics;
    const interruption = this.#interruption;
    await this.note("result output", "started");
    // A second Ctrl+C stops every wait, and nothing more is written (I3).
    if (interruption.abandoned) return EXIT.interrupted;
    // The result is decided here. The only stop found after it is a failed write of the result; a Ctrl+C from here
    // on sets the exit code alone, which `interruption` keeps.
    this.#decided = true;
    this.#unsubscribe();
    const error = this.first();
    const outcome = decide(error);
    const record = { type: "result" as const, command, data: outcome.data, error };
    // JSON carries a failure in its record; human-readable output reports it on standard error,
    // beside whatever the result still has to show. Once standard output has failed, nothing is written to it.
    const broken = this.#stdoutBroken;
    // The record is written as it is encoded, in bounded writes under one deadline (O7, F18-Z-A).
    const human = outcome.human;
    const text = broken !== null ? null : json ? jsonLinePieces(record) : typeof human === "string" ? [human] : human;
    const written = text === null ? null : await interruption.race(writeChunksWithDeadline(stdout, text, undefined, undefined, () => interruption.abandoned));
    if (written === ABANDONED) return EXIT.interrupted;
    // A failed write of the result stops the command where the CLI detects it, after any earlier stop.
    const stdoutFailure: { readonly failure: OutputFailure; readonly error: ResultError } | null =
      written === null ? null : { failure: written, error: stdoutFailureOf(written) };
    if (stdoutFailure !== null) {
      this.#resultFailure = stdoutFailure.failure;
      this.#stops.stop(stdoutFailure.error);
    }
    // Every failure line carries its cause code, so none is reported without it. A JSON record that
    // could not be written leaves its failure to standard error too.
    if ((!json || broken !== null) && error !== null) await diagnostics.line(failureLine(error));
    // Every stop besides the recorded one, once each, in the order found (E3). After a result
    // without an error, the first of them is the command's own failure. No stop is added while
    // these lines are written.
    for (const [index, stop] of this.#stops.all().filter((stop) => stop !== error).entries()) {
      if (error === null && index === 0) await diagnostics.line(failureLine(stop));
      else await diagnostics.additional(stop);
    }
    const outputFailure = stdoutFailure?.failure ?? broken ?? undefined;
    await diagnostics.stage("result output", outputFailure === undefined ? "finished" : "failed", outputFailure);
    // Ctrl+C during the command takes precedence (E1), even once its result is out.
    if (interruption.interrupted || interruption.abandoned) return EXIT.interrupted;
    if (error !== null) return exitOf(error);
    const own = settled();
    if (own !== EXIT.success) return own;
    const first = this.first();
    if (first !== null) return baseExitCode(first.code);
    // A diagnostic that could not be written fails a command that otherwise succeeded (U5).
    return diagnostics.failure === null ? EXIT.success : EXIT.failure;
  }
}
