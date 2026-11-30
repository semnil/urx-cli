// Ctrl+C while a one-shot command runs (I1, I3). The first interruption asks
// the command to stop; a later one tells it to stop waiting for the device.
// The process keeps Node's own Ctrl+C handling whenever no command is
// listening, so help and version end on Ctrl+C as any program does.

/** Called with the number of interruptions received while subscribed: 1, 2, … */
export type InterruptHandler = (count: number) => void;

export interface Interrupts {
  subscribe(handler: InterruptHandler): () => void;
}

/** Interruptions from SIGINT, listened to only while a handler is subscribed. */
export function processInterrupts(target: NodeJS.Process = process): Interrupts {
  const handlers = new Set<InterruptHandler>();
  let count = 0;
  const listener = () => {
    count += 1;
    for (const handler of [...handlers]) handler(count);
  };
  return {
    subscribe(handler) {
      if (handlers.size === 0) {
        count = 0;
        target.on("SIGINT", listener);
      }
      handlers.add(handler);
      return () => {
        if (handlers.delete(handler) && handlers.size === 0) target.off("SIGINT", listener);
      };
    },
  };
}

export const ABANDONED: unique symbol = Symbol("abandoned");

/** Why a command is asked to stop from outside it: Ctrl+C, the console's input ending (I1, I4), or its terminal output failing (U5). */
export type StopCause = "interrupted" | "input_closed" | "input_error" | "output_error" | "output_timeout";

/**
 * Ctrl+C for one command, from the moment it is chosen until its result has
 * been written: an interruption in any part of it is the command's. The
 * console can also stop it when its input ends (I4).
 */
export class CommandInterruption {
  #interrupted = false;
  #abandoned = false;
  #stopped: StopCause | null = null;
  readonly #handlers: ((cause: StopCause) => void)[] = [];
  readonly #laterHandlers: ((cause: StopCause) => void)[] = [];
  /**
   * The waits under way, each ended by the second interruption. A wait leaves
   * once its work settles, so what is kept grows with the waits at one time,
   * not with every wait a long command such as a watch has made.
   */
  readonly #waits = new Set<() => void>();
  readonly #unsubscribe: () => void;

  constructor(interrupts: Interrupts) {
    this.#unsubscribe = interrupts.subscribe((count) => {
      if (count > 1) {
        this.#abandoned = true;
        for (const abandon of [...this.#waits]) abandon();
        this.#waits.clear();
        return;
      }
      this.#interrupted = true;
      this.stop("interrupted");
    });
  }

  get interrupted(): boolean {
    return this.#interrupted;
  }

  /** Whether a second interruption has stopped every wait: nothing more is awaited or written. */
  get abandoned(): boolean {
    return this.#abandoned;
  }

  /** The cause the command was first asked to stop with, or null. */
  get stopped(): StopCause | null {
    return this.#stopped;
  }

  /**
   * Asks the command to stop with `cause`: the first ask reaches its
   * handlers, and each later one the handlers of a command that keeps
   * working after the first (`onLaterStop`).
   */
  stop(cause: StopCause): void {
    if (this.#stopped !== null) {
      for (const handler of [...this.#laterHandlers]) handler(cause);
      return;
    }
    this.#stopped = cause;
    for (const handler of [...this.#handlers]) handler(cause);
  }

  /**
   * Calls `handler` at the first ask to stop, or now if it has come already;
   * the function returned removes it, as a command does once its own work is
   * over.
   */
  onInterrupt(handler: (cause: StopCause) => void): () => void {
    this.#handlers.push(handler);
    if (this.#stopped !== null) handler(this.#stopped);
    return () => {
      const index = this.#handlers.indexOf(handler);
      if (index >= 0) this.#handlers.splice(index, 1);
    };
  }

  /**
   * Calls `handler` at each ask to stop after the first, as a command that
   * keeps working after its first stop (the self-test writing everything
   * back after a Ctrl+C) stops at a later one, such as the console's input
   * ending; the first cause stays the command's. The function returned
   * removes it.
   */
  onLaterStop(handler: (cause: StopCause) => void): () => void {
    this.#laterHandlers.push(handler);
    return () => {
      const index = this.#laterHandlers.indexOf(handler);
      if (index >= 0) this.#laterHandlers.splice(index, 1);
    };
  }

  /** `work`, or ABANDONED once a second interruption stops the wait for it. */
  race<T>(work: Promise<T>): Promise<T | typeof ABANDONED> {
    if (this.#abandoned) return Promise.resolve(ABANDONED);
    return new Promise((resolve, reject) => {
      const abandon = () => resolve(ABANDONED);
      this.#waits.add(abandon);
      work.then(
        (value) => {
          this.#waits.delete(abandon);
          resolve(value);
        },
        (error: unknown) => {
          this.#waits.delete(abandon);
          reject(error);
        },
      );
    });
  }

  /** The waits a second interruption would end now. */
  get waits(): number {
    return this.#waits.size;
  }

  /** Stops listening; the command's result has been written. */
  dispose(): void {
    this.#unsubscribe();
  }
}
