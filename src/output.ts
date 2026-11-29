// One output operation with the O7 deadline: it fails when the write has not
// completed 5 seconds after it started, and partial progress does not extend it.

import { writeSync } from "node:fs";
import { performance } from "node:perf_hooks";

export const OUTPUT_DEADLINE_MS = 5000;

/** The part of a Node writable stream an output operation needs. */
export interface OutputStream {
  write(chunk: string, callback: (error?: Error | null) => void): boolean;
  /**
   * Writes with the operation's deadline, a `performance.now()` time. An output
   * that writes in several steps (a file) starts no step at or after it.
   */
  writeBefore?(chunk: string, deadline: number, callback: (error?: Error | null) => void): void;
}

export type OutputFailure = "output_error" | "output_timeout";

/** The standard-error line that reports a failure to write standard output. */
export const stdoutFailureLine = (failure: OutputFailure): string =>
  `urx: standard output ${failure === "output_timeout" ? "did not accept the output within 5 seconds" : "could not be written"}.\n`;

/**
 * Resolves with `null` once the write completes, or with the failure that ended
 * it. Whatever arrives at or after the deadline, success or error, is a timeout:
 * a write that blocks the thread (a file) keeps the timer from running until it
 * returns, and the deadline passed first.
 */
export function writeWithDeadline(
  stream: OutputStream,
  text: string,
  deadlineMs = OUTPUT_DEADLINE_MS,
  now: () => number = () => performance.now(),
): Promise<OutputFailure | null> {
  return writeBy(stream, text, now() + deadlineMs, now);
}

/** One write that must complete before `deadline`, a `now()` time. */
function writeBy(stream: OutputStream, text: string, deadline: number, now: () => number): Promise<OutputFailure | null> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (failure: OutputFailure | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(now() >= deadline ? "output_timeout" : failure);
    };
    // Whole milliseconds, rounded up: the timer never fires before the deadline.
    const timer = setTimeout(() => settle("output_timeout"), Math.max(0, Math.ceil(deadline - now())));
    const done = (error?: Error | null) => settle(error ? "output_error" : null);
    try {
      if (stream.writeBefore === undefined) stream.write(text, done);
      else stream.writeBefore(text, deadline, done);
    } catch {
      settle("output_error");
    }
  });
}

/** The most UTF-8 bytes the CLI hands an output in one write (F18-Z-A). */
export const CHUNK_BYTES = 64 * 1024;

/**
 * Writes `pieces` as one output operation (O7, F18-Z-A): gathered into writes
 * of at most `CHUNK_BYTES` UTF-8 bytes, each submitted once the one before it
 * completed, all under the one deadline that starts here. A piece is split
 * only between code points. The first failure ends the operation, and nothing
 * after it is written: no write is handed over once the deadline has come or
 * `abandoned` says the wait for it was given up (a second Ctrl+C).
 */
export async function writeChunksWithDeadline(
  stream: OutputStream,
  pieces: Iterable<string>,
  deadlineMs = OUTPUT_DEADLINE_MS,
  now: () => number = () => performance.now(),
  abandoned: () => boolean = () => false,
): Promise<OutputFailure | null> {
  const deadline = now() + deadlineMs;
  let held = "";
  let bytes = 0;
  const flush = async (): Promise<OutputFailure | null> => {
    if (held === "") return null;
    if (abandoned()) return "output_error";
    if (now() >= deadline) return "output_timeout";
    const text = held;
    held = "";
    bytes = 0;
    return writeBy(stream, text, deadline, now);
  };
  try {
    for (const piece of pieces) {
      for (const part of withinChunks(piece)) {
        const size = Buffer.byteLength(part, "utf8");
        if (bytes + size > CHUNK_BYTES) {
          const failure = await flush();
          if (failure !== null) return failure;
        }
        held += part;
        bytes += size;
      }
    }
  } catch {
    // A piece that cannot be produced is the operation's failure; what is held is not written.
    return "output_error";
  }
  return flush();
}

/** A piece as parts of at most `CHUNK_BYTES` UTF-8 bytes, cut between code points. */
function* withinChunks(piece: string): Generator<string> {
  if (Buffer.byteLength(piece, "utf8") <= CHUNK_BYTES) {
    yield piece;
    return;
  }
  let part = "";
  let size = 0;
  for (const point of piece) {
    const width = Buffer.byteLength(point, "utf8");
    if (size + width > CHUNK_BYTES) {
      yield part;
      part = "";
      size = 0;
    }
    part += point;
    size += width;
  }
  if (part !== "") yield part;
}

export interface FileOutputOptions {
  readonly write?: typeof writeSync;
  /** The clock the deadline is measured on; `writeWithDeadline` must use the same one. */
  readonly now?: () => number;
}

/**
 * Output to a file descriptor written with `writeSync` until every byte is
 * written. Node's own file stream ignores a short write, which would report a
 * truncated output (a full disk, a file size limit) as complete. After a short
 * write that returns at or past the deadline, the rest is not written.
 */
export function fileOutput(fd: number, { write = writeSync, now = () => performance.now() }: FileOutputOptions = {}): OutputStream {
  const output: Required<OutputStream> = {
    write(chunk, callback) {
      output.writeBefore(chunk, Number.POSITIVE_INFINITY, callback);
      return true;
    },
    writeBefore(chunk, deadline, callback) {
      const bytes = Buffer.from(chunk, "utf8");
      try {
        for (let offset = 0; offset < bytes.length; ) {
          if (offset > 0 && now() >= deadline) throw new Error("the output deadline passed");
          const written = write(fd, bytes, offset, bytes.length - offset);
          if (written <= 0) throw new Error("the output accepted no bytes");
          offset += written;
        }
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      callback(null);
    },
  };
  return output;
}

/** The parts of process.stdout and process.stderr that `processOutput` uses. */
export interface ProcessOutput extends OutputStream {
  on(event: "error", listener: (error: Error) => void): unknown;
  readonly _handle?: { setBlocking?: (blocking: boolean) => unknown } | null;
}

/**
 * The output to use for one of the process's streams.
 *
 * - A terminal (POSIX) or a pipe (Windows), which Node makes block until the
 *   reader takes the data, is switched to non-blocking, so the write completes
 *   through its callback and the deadline timer keeps running.
 * - A stream without such a handle is a file, written through `fileOutput`.
 *
 * A stream also emits "error" alongside the failed write's callback, which
 * already reports the failure, so the event is consumed instead of crashing.
 */
export function processOutput(stream: ProcessOutput, fd: number): OutputStream {
  stream.on("error", () => {});
  const handle = stream._handle;
  if (typeof handle?.setBlocking === "function") {
    handle.setBlocking(false);
    return stream;
  }
  return fileOutput(fd);
}
