// Standard error as the console's line editor and session write it at the
// prompt (U5): the prompt, the line being edited and its cursor, and a refused
// paste's line. Each write must be accepted within the output deadline, as a
// result's are; the first that fails or is not accepted in time is reported
// once, and nothing is written after it.

import { OUTPUT_DEADLINE_MS, type OutputFailure } from "../output.js";

/** The terminal's standard error: what Node's line editor reads of it and writes to it. */
export interface EditorTarget {
  write(chunk: string | Uint8Array, callback?: (error?: Error | null) => void): boolean;
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
  readonly columns?: number;
  readonly rows?: number;
  readonly isTTY?: boolean;
}

export class EditorOutput {
  readonly #target: EditorTarget;
  readonly #failed: (failure: OutputFailure) => void;
  readonly #deadlineMs: number;
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  #failure: OutputFailure | null = null;
  #disposed = false;
  readonly #onError = () => this.#fail("output_error");

  constructor(target: EditorTarget, failed: (failure: OutputFailure) => void, deadlineMs = OUTPUT_DEADLINE_MS) {
    this.#target = target;
    this.#failed = failed;
    this.#deadlineMs = deadlineMs;
    target.on("error", this.#onError);
  }

  get columns(): number | undefined {
    return this.#target.columns;
  }

  get rows(): number | undefined {
    return this.#target.rows;
  }

  get isTTY(): boolean | undefined {
    return this.#target.isTTY;
  }

  /** The first failure, once there is one. */
  get failure(): OutputFailure | null {
    return this.#failure;
  }

  on(event: string, listener: (...args: any[]) => void): this {
    this.#target.on(event, listener);
    return this;
  }

  removeListener(event: string, listener: (...args: any[]) => void): this {
    this.#target.removeListener(event, listener);
    return this;
  }

  off(event: string, listener: (...args: any[]) => void): this {
    return this.removeListener(event, listener);
  }

  /** Writes `chunk` unless a write has failed; `callback` is called as the target accepts it. */
  write(chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void): boolean {
    const done = typeof encoding === "function" ? encoding : callback;
    if (this.#failure !== null || this.#disposed) {
      done?.(null);
      return false;
    }
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      this.#fail("output_timeout");
    }, this.#deadlineMs);
    timer.unref?.();
    this.#timers.add(timer);
    try {
      return this.#target.write(chunk, (error) => {
        clearTimeout(timer);
        this.#timers.delete(timer);
        if (error) this.#fail("output_error");
        done?.(error);
      });
    } catch {
      clearTimeout(timer);
      this.#timers.delete(timer);
      this.#fail("output_error");
      return false;
    }
  }

  /** Stops watching the target: nothing more is written or reported. */
  dispose(): void {
    this.#disposed = true;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#target.removeListener("error", this.#onError);
  }

  #fail(failure: OutputFailure): void {
    if (this.#failure !== null || this.#disposed) return;
    this.#failure = failure;
    this.#failed(failure);
  }
}
