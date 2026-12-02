import { afterEach, describe, expect, it, vi } from "vitest";
import { CHUNK_BYTES, fileOutput, processOutput, stdoutFailureLine, writeChunksWithDeadline, writeWithDeadline, type OutputStream, type ProcessOutput } from "./output.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("one output operation (O7)", () => {
  it("resolve null when the write completes", async () => {
    const written: string[] = [];
    const stream: OutputStream = { write: (chunk, done) => (written.push(chunk), done(), true) };
    expect(await writeWithDeadline(stream, "text")).toBeNull();
    expect(written).toEqual(["text"]);
  });

  it("report output_error for a failed or throwing write", async () => {
    expect(await writeWithDeadline({ write: (_, done) => (done(new Error("EPIPE")), false) }, "x")).toBe("output_error");
    expect(
      await writeWithDeadline(
        {
          write: () => {
            throw new Error("closed");
          },
        },
        "x",
      ),
    ).toBe("output_error");
  });

  it("report output_timeout 5 seconds after the write started, and ignore a later completion", async () => {
    vi.useFakeTimers();
    let complete: (() => void) | undefined;
    const pending = writeWithDeadline({ write: (_, done) => ((complete = () => done()), false) }, "x");
    let result: string | null | undefined;
    void pending.then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(4999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBe("output_timeout");
    complete?.();
    expect(await pending).toBe("output_timeout");
  });

  it("report output_timeout for a write that failed after blocking past the deadline", async () => {
    let clock = 0;
    const failing: OutputStream = { write: (_, done) => ((clock += 6100), done(new Error("EIO")), false) };
    expect(await writeWithDeadline(failing, "x", 5000, () => clock)).toBe("output_timeout");
    clock = 0;
    const early: OutputStream = { write: (_, done) => ((clock += 100), done(new Error("EIO")), false) };
    expect(await writeWithDeadline(early, "x", 5000, () => clock)).toBe("output_error");
  });

  it("report output_timeout for a write that blocked past the deadline and then completed", async () => {
    let clock = 0;
    const blocking: OutputStream = { write: (_, done) => ((clock += 5700), done(), true) };
    expect(await writeWithDeadline(blocking, "x", 5000, () => clock)).toBe("output_timeout");
    clock = 0;
    const quick: OutputStream = { write: (_, done) => ((clock += 4999), done(), true) };
    expect(await writeWithDeadline(quick, "x", 5000, () => clock)).toBeNull();
  });
});

describe("file output", () => {
  const writer = (sizes: (number | Error)[]) => {
    const calls: [number, number][] = [];
    const write = ((_fd: number, _buffer: Buffer, offset: number, length: number) => {
      calls.push([offset, length]);
      const next = sizes.shift();
      if (next instanceof Error) throw next;
      return Math.min(next ?? length, length);
    }) as unknown as NonNullable<NonNullable<Parameters<typeof fileOutput>[1]>["write"]>;
    return { write, calls };
  };
  const result = (stream: OutputStream, text: string) =>
    new Promise<Error | null>((resolve) => stream.write(text, (error) => resolve(error ?? null)));

  it("write the remainder after a short write until every byte is written", async () => {
    const { write, calls } = writer([3, 2]);
    expect(await result(fileOutput(1, { write }), "abcdefgh")).toBeNull();
    expect(calls).toEqual([
      [0, 8],
      [3, 5],
      [5, 3],
    ]);
  });

  it("count UTF-8 bytes, not characters", async () => {
    const { write, calls } = writer([]);
    expect(await result(fileOutput(1, { write }), "名前")).toBeNull();
    expect(calls).toEqual([[0, 6]]);
  });

  it("start no further write once a short write returns at or past the deadline", async () => {
    let clock = 0;
    const calls: number[] = [];
    const slow = ((_fd: number, _buffer: Buffer, offset: number) => (calls.push(offset), (clock += 2800), 2)) as unknown as NonNullable<
      NonNullable<Parameters<typeof fileOutput>[1]>["write"]
    >;
    const output = fileOutput(1, { write: slow, now: () => clock });
    expect(await writeWithDeadline(output, "abcdefgh", 5000, () => clock)).toBe("output_timeout");
    expect(calls).toEqual([0, 2]);
  });

  it("judge the remainder against the operation's own deadline, not a later start time", async () => {
    for (const [returned, expected, remainder] of [
      [4999, null, true],
      [5000, "output_timeout", false],
      [5000.5, "output_timeout", false],
      [5001, "output_timeout", false],
    ] as const) {
      // The clock moves 1 ms between the operation's start and the file write's start.
      let clock = 0;
      const tick = () => clock;
      const calls: number[] = [];
      const write = ((_fd: number, _buffer: Buffer, offset: number, length: number) => {
        calls.push(offset);
        if (offset === 0) {
          clock = returned;
          return 1;
        }
        return length;
      }) as unknown as NonNullable<NonNullable<Parameters<typeof fileOutput>[1]>["write"]>;
      const output = fileOutput(1, { write, now: tick });
      const stepped: OutputStream = { write: output.write, writeBefore: (chunk, deadline, done) => ((clock += 1), output.writeBefore?.(chunk, deadline, done)) };
      expect(await writeWithDeadline(stepped, "abc", 5000, tick), String(returned)).toBe(expected);
      expect(calls.length > 1, String(returned)).toBe(remainder);
    }
  });

  it("fail when the remainder cannot be written or no byte is accepted", async () => {
    expect(await result(fileOutput(1, { write: writer([3, Object.assign(new Error("full"), { code: "ENOSPC" })]).write }), "abcdefgh")).toBeInstanceOf(Error);
    expect(await result(fileOutput(1, { write: writer([0]).write }), "abc")).toBeInstanceOf(Error);
  });

  it("fail with an Error even when the write throws something that is not one", async () => {
    const failed = await result(
      fileOutput(1, {
        write: () => {
          throw "EIO";
        },
      }),
      "abc",
    );
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toBe("EIO");
  });
});

describe("process output selection", () => {
  const stream = (handle: ProcessOutput["_handle"]) => {
    const listeners: ((error: Error) => void)[] = [];
    const calls: boolean[] = [];
    const value: ProcessOutput = {
      write: () => true,
      on: (_event: "error", listener: (error: Error) => void) => listeners.push(listener),
      _handle: handle === undefined || handle === null ? handle : { setBlocking: (blocking: boolean) => calls.push(blocking) },
    };
    return { value, listeners, calls };
  };

  it("make a terminal or pipe handle non-blocking and use the stream", () => {
    const { value, listeners, calls } = stream({ setBlocking: () => 0 });
    expect(processOutput(value, 1)).toBe(value);
    expect(calls).toEqual([false]);
    expect(listeners).toHaveLength(1);
    expect(() => listeners[0]?.(new Error("EPIPE"))).not.toThrow();
  });

  it("write a stream without such a handle (a file) through the file descriptor", () => {
    for (const handle of [undefined, null]) {
      const { value, listeners } = stream(handle);
      expect(processOutput(value, 1)).not.toBe(value);
      expect(listeners).toHaveLength(1);
    }
  });
});

describe("one output operation in bounded writes (O7, F18-Z-A)", () => {
  it("gather pieces into writes of at most 64 KiB, each submitted once the one before it completed", async () => {
    const written: string[] = [];
    let pending: (() => void) | undefined;
    const stream: OutputStream = { write: (chunk, done) => (written.push(chunk), (pending = () => done()), true) };
    // 100 pieces of 1,000 bytes: 65 to a write, then the other 35.
    const writing = writeChunksWithDeadline(stream, Array.from({ length: 100 }, () => "x".repeat(1000)));
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toHaveLength(65_000);
    // The next write waits for the first to complete.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(written).toHaveLength(1);
    pending?.();
    await vi.waitFor(() => expect(written).toHaveLength(2));
    pending?.();
    expect(await writing).toBeNull();
    expect(written.map((chunk) => chunk.length)).toEqual([65_000, 35_000]);
  });

  it("hand over no write once the deadline has come or the wait was given up, whenever the last write completed", async () => {
    const pieces = () => Array.from({ length: 3 }, () => "x".repeat(CHUNK_BYTES));
    // The clock reaches the deadline before the first, the second or the third write is handed over.
    for (const at of [0, 1, 2]) {
      const written: string[] = [];
      let started = false;
      const stream: OutputStream = { write: (chunk, done) => (written.push(chunk), done(), true) };
      // The deadline starts at 0; the clock reads 5000 from the moment `at` writes were handed over.
      const now = () => (started ? (written.length >= at ? 5000 : 0) : ((started = true), 0));
      expect(await writeChunksWithDeadline(stream, pieces(), 5000, now), `${at}`).toBe("output_timeout");
      expect(written, `${at}`).toHaveLength(at);
    }
    // A second Ctrl+C after the first write: nothing more is handed over.
    const written: string[] = [];
    const stream: OutputStream = { write: (chunk, done) => (written.push(chunk), done(), true) };
    expect(await writeChunksWithDeadline(stream, pieces(), 5000, () => 0, () => written.length >= 1)).toBe("output_error");
    expect(written).toHaveLength(1);
  });

  it("split a piece longer than 64 KiB between code points, never inside one", async () => {
    const written: string[] = [];
    const stream: OutputStream = { write: (chunk, done) => (written.push(chunk), done(), true) };
    // 30,000 four-byte code points (two UTF-16 units each): 120,000 bytes.
    const piece = "😀".repeat(30_000);
    expect(await writeChunksWithDeadline(stream, [piece])).toBeNull();
    expect(written.join("")).toBe(piece);
    expect(written.map((chunk) => Buffer.byteLength(chunk))).toEqual([CHUNK_BYTES, 120_000 - CHUNK_BYTES]);
    // Each write starts and ends on a whole code point: no lone surrogate at either end.
    for (const chunk of written) expect(Buffer.from(chunk, "utf8").toString("utf8")).toBe(chunk);
  });

  it("hold every write to the one deadline that started with the first, and write nothing after a failure", async () => {
    vi.useFakeTimers();
    const written: string[] = [];
    const completions: (() => void)[] = [];
    const stream: OutputStream = { write: (chunk, done) => (written.push(chunk), completions.push(() => done()), true) };
    const pieces = Array.from({ length: 3 }, () => "y".repeat(CHUNK_BYTES));
    let result: string | null | undefined;
    // The fake timers' clock, which the deadline is measured on.
    void writeChunksWithDeadline(stream, pieces, 5000, () => Date.now()).then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(3000);
    completions.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(written).toHaveLength(2);
    // The second write has the 2 seconds left of the first's 5, not 5 of its own.
    await vi.advanceTimersByTimeAsync(2000);
    expect(result).toBe("output_timeout");
    expect(written).toHaveLength(2);
    completions.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(written).toHaveLength(2);
  });

  it("report output_error when a write fails, and send nothing after it", async () => {
    const written: string[] = [];
    const stream: OutputStream = { write: (chunk, done) => (written.push(chunk), done(written.length === 1 ? new Error("EPIPE") : null), true) };
    expect(await writeChunksWithDeadline(stream, ["a".repeat(CHUNK_BYTES), "b"])).toBe("output_error");
    expect(written).toHaveLength(1);
  });

  it("write nothing and succeed when there is nothing to write", async () => {
    const written: string[] = [];
    const stream: OutputStream = { write: (chunk, done) => (written.push(chunk), done(), true) };
    expect(await writeChunksWithDeadline(stream, [])).toBeNull();
    expect(await writeChunksWithDeadline(stream, ["", ""])).toBeNull();
    expect(written).toEqual([]);
  });

  it("report output_error and write nothing held when a piece cannot be produced", async () => {
    const written: string[] = [];
    const stream: OutputStream = { write: (chunk, done) => (written.push(chunk), done(), true) };
    function* pieces() {
      yield "held";
      throw new Error("a piece failed");
    }
    expect(await writeChunksWithDeadline(stream, pieces())).toBe("output_error");
    expect(written).toEqual([]);
  });
});

describe("the standard-error line of a failed standard output", () => {
  it("name the deadline for a timeout and the write for an error", () => {
    expect(stdoutFailureLine("output_timeout")).toBe("urx: standard output did not accept the output within 5 seconds.\n");
    expect(stdoutFailureLine("output_error")).toBe("urx: standard output could not be written.\n");
  });
});
