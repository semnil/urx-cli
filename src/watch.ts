// A setting watch's output (M1, M3, M4, O7, O15): one row per observation,
// written one output operation at a time, each with the O7 deadline. While a
// row is being written the reads go on, and only the latest observation waits
// for output; each one it replaces is an omission, counted from zero for this
// watch. A row's count is frozen when its output starts, so the omissions made
// while it is out appear in a later row or in the terminal result.

import { ABANDONED, type CommandInterruption } from "./interrupts.js";
import { writeWithDeadline, type OutputFailure, type OutputStream } from "./output.js";

/** The fixed wait between the end of one read and the start of the next (M4). */
export const WATCH_INTERVAL_MS = 1000;

export class WatchOutput<T> {
  readonly #stdout: OutputStream;
  readonly #interruption: CommandInterruption;
  readonly #row: (observation: T, omitted: number) => string;
  readonly #failed: (failure: OutputFailure) => void;
  #omitted = 0;
  #pending: { readonly observation: T } | null = null;
  #writing: Promise<void> | null = null;
  #stopped = false;

  /**
   * `row` writes an observation with the omissions so far; `failed` is told of
   * the output failure that ends the watch (U5), once.
   */
  constructor(stdout: OutputStream, interruption: CommandInterruption, row: (observation: T, omitted: number) => string, failed: (failure: OutputFailure) => void) {
    this.#stdout = stdout;
    this.#interruption = interruption;
    this.#row = row;
    this.#failed = failed;
  }

  /** The omissions since the watch started (O15). */
  get omitted(): number {
    return this.#omitted;
  }

  /** Takes an observation eligible for output: written now, or held as the latest, replacing the one held. */
  offer(observation: T): void {
    if (this.#stopped) return;
    if (this.#writing === null) {
      this.#start(observation);
      return;
    }
    if (this.#pending !== null) this.#omitted += 1;
    this.#pending = { observation };
  }

  #start(observation: T): void {
    // The row's count is the one at the start of its output, and the row does not change afterwards.
    const text = this.#row(observation, this.#omitted);
    this.#writing = this.#write(text);
  }

  async #write(text: string): Promise<void> {
    const written = await this.#interruption.race(writeWithDeadline(this.#stdout, text));
    this.#writing = null;
    // A second Ctrl+C stops every wait, and nothing more is written (I3).
    if (written === ABANDONED) {
      this.#stopped = true;
      return;
    }
    // Output that failed ends the watch; nothing more is written (U5).
    if (written !== null) {
      this.#stopped = true;
      this.#pending = null;
      this.#failed(written);
      return;
    }
    const next = this.#pending;
    this.#pending = null;
    if (next !== null) this.#start(next.observation);
  }

  /** Resolves once the row being written and the one held are out, or output has stopped. */
  async drain(): Promise<void> {
    while (this.#writing !== null) await this.#writing;
  }
}

/**
 * The wait between a watch's reads, which a stop ends early. One pause runs at
 * a time and nothing of it is kept once it ends, however long the watch runs.
 */
export class Pause {
  #woken = false;
  #end: (() => void) | null = null;

  /** Ends the pause under way, and every later one at once. */
  wake(): void {
    this.#woken = true;
    this.#end?.();
  }

  /** Resolves after `ms`, or as soon as `wake` is called. */
  for(ms: number): Promise<void> {
    if (this.#woken) return Promise.resolve();
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        this.#end = null;
        resolve();
      };
      const timer = setTimeout(end, ms);
      this.#end = end;
    });
  }
}
