// A connection's own end, as the addon tells it once (K37's terminal handler):
// a lost link, a frame or an overflow that ended it, or another failure that
// ended it. A close the CLI makes is not such an end and is not told.

import type { CauseCode } from "../result.js";

/** The causes the transport ends a connection with (E2). */
const ENDS: ReadonlySet<string> = new Set<CauseCode>([
  "invalid_input",
  "precondition_failed",
  "not_connected",
  "send_timeout",
  "response_timeout",
  "teardown_timeout",
  "device_rejected",
  "invalid_response",
  "connection_lost",
  "notification_overflow",
  "internal_error",
]);

export class ConnectionEnd {
  #cause: CauseCode | null = null;
  readonly #listeners = new Set<(cause: CauseCode) => void>();
  /** Reads the cause the transport recorded, which it has before it tells the end (`bind`). */
  #recorded: (() => unknown) | null = null;

  /** Reads the end the connection recorded through `recorded`, once it is open. */
  bind(recorded: () => unknown): void {
    this.#recorded = recorded;
  }

  /**
   * The cause the connection ended with of itself, or null: the one told,
   * or else the one the connection has recorded, which it is told now. The
   * transport completes what waited at the end before it tells the end, so a
   * request refused for want of the connection can be answered first.
   */
  known(): CauseCode | null {
    if (this.#cause === null && this.#recorded !== null) {
      const recorded = this.#recorded();
      if (recorded !== null && recorded !== undefined) this.receive(recorded);
    }
    return this.#cause;
  }

  /**
   * The function the addon calls with the end's cause. It never throws: a
   * value that is no cause is an internal error, and a listener that throws
   * stops no other.
   */
  readonly receive = (cause: unknown): void => {
    if (this.#cause !== null) return;
    this.#cause = typeof cause === "string" && ENDS.has(cause) ? (cause as CauseCode) : "internal_error";
    for (const listener of [...this.#listeners]) {
      try {
        listener(this.#cause);
      } catch {
        // A listener's own failure is its own.
      }
    }
  };

  /** The cause the connection ended with of itself, or null. */
  get cause(): CauseCode | null {
    return this.#cause;
  }

  /** Calls `listener` once the connection ends of itself, or now if it has; the function returned removes it. */
  onEnded(listener: (cause: CauseCode) => void): () => void {
    this.#listeners.add(listener);
    if (this.#cause !== null) listener(this.#cause);
    return () => this.#listeners.delete(listener);
  }
}
