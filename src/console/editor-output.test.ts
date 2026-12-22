import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { EditorOutput } from "./editor-output.js";

/** A terminal whose writes complete as `answer` says: at once, with an error, or never. */
function terminal(answer: () => "accept" | "fail" | "never") {
  const written: string[] = [];
  const events = new EventEmitter();
  const target = {
    columns: 80,
    rows: 24,
    isTTY: true,
    write: (chunk: string | Uint8Array, callback?: (error?: Error | null) => void) => {
      const result = answer();
      if (result === "never") return true;
      if (result === "fail") {
        callback?.(new Error("EIO"));
        return false;
      }
      written.push(String(chunk));
      callback?.(null);
      return true;
    },
    on: (event: string, listener: (...args: any[]) => void) => events.on(event, listener),
    removeListener: (event: string, listener: (...args: any[]) => void) => events.removeListener(event, listener),
  };
  return { target, written, events };
}

describe("the terminal output at the prompt (U5)", () => {
  it("pass writes and the terminal's size on while it accepts them", () => {
    const { target, written } = terminal(() => "accept");
    const failures: string[] = [];
    const output = new EditorOutput(target, (failure) => failures.push(failure));
    let accepted = 0;
    output.write("urx> ", () => (accepted += 1));
    output.write("x", "utf8", () => (accepted += 1));
    expect([written, accepted, output.columns, output.rows, output.isTTY, failures]).toEqual([["urx> ", "x"], 2, 80, 24, true, []]);
  });

  it("report a failed write once and write nothing after it", () => {
    let answer: "accept" | "fail" = "fail";
    const { target, written } = terminal(() => answer);
    const failures: string[] = [];
    const output = new EditorOutput(target, (failure) => failures.push(failure));
    output.write("urx> ");
    answer = "accept";
    expect(output.write("x")).toBe(false);
    expect([written, failures, output.failure]).toEqual([[], ["output_error"], "output_error"]);
  });

  it("report a write the terminal throws on as output_error, once, and write nothing after it", () => {
    let throws = true;
    const { target, written } = terminal(() => "accept");
    const accepting = target.write;
    target.write = (chunk, callback) => {
      if (throws) throw new Error("EBADF");
      return accepting(chunk, callback);
    };
    const failures: string[] = [];
    const output = new EditorOutput(target, (failure) => failures.push(failure));
    expect(output.write("urx> ")).toBe(false);
    throws = false;
    expect(output.write("x")).toBe(false);
    expect([written, failures, output.failure]).toEqual([[], ["output_error"], "output_error"]);
  });

  it("stop passing the terminal's events to a listener taken off with off", () => {
    const { target, events } = terminal(() => "accept");
    const output = new EditorOutput(target, () => {});
    let resized = 0;
    const listener = () => (resized += 1);
    output.on("resize", listener);
    events.emit("resize");
    expect(output.off("resize", listener)).toBe(output);
    events.emit("resize");
    expect(resized).toBe(1);
  });

  it("report a write not accepted within the deadline as output_timeout", async () => {
    const { target } = terminal(() => "never");
    const failures: string[] = [];
    const output = new EditorOutput(target, (failure) => failures.push(failure), 20);
    output.write("urx> ");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(failures).toEqual(["output_timeout"]);
  });

  it("report a write accepted after the deadline as late, whatever its answer", () => {
    for (const answer of [null, new Error("EIO")]) {
      const failures: string[] = [];
      const target = {
        write: (_chunk: string | Uint8Array, callback?: (error?: Error | null) => void) => {
          // The acceptance comes after the deadline, on the same thread, before any timer runs.
          const until = performance.now() + 40;
          while (performance.now() < until);
          callback?.(answer);
          return true;
        },
        on: () => undefined,
        removeListener: () => undefined,
      };
      new EditorOutput(target, (failure) => failures.push(failure), 20).write("urx> ");
      expect(failures, String(answer)).toEqual(["output_timeout"]);
    }
  });

  it("wait for the last write, and give its failure or an earlier one", async () => {
    const accept = terminal(() => "accept");
    expect(await new EditorOutput(accept.target, () => undefined).finish("\x1b[?2004l")).toBeNull();
    expect(accept.written).toEqual(["\x1b[?2004l"]);
    expect(await new EditorOutput(terminal(() => "fail").target, () => undefined).finish("x")).toBe("output_error");
    const earlier = new EditorOutput(terminal(() => "fail").target, () => undefined);
    earlier.write("urx> ");
    expect(await earlier.finish("x")).toBe("output_error");
  });

  it.each([0, 2])("report a stalled last write only once when the write starts %i ms into finish", async (delay) => {
    vi.useFakeTimers();
    try {
      const { target } = terminal(() => "never");
      const failures: string[] = [];
      const output = new EditorOutput(target, (failure) => failures.push(failure), 20);
      // The wait ends at 21 ms. Starting the write at 0 or 2 ms puts its deadline on either side of that wait.
      const write = output.write.bind(output);
      output.write = (...args) => {
        vi.advanceTimersByTime(delay);
        return write(...args);
      };
      const result = output.finish("x");
      vi.advanceTimersByTime(20 - delay);
      expect(failures).toEqual(delay === 0 ? ["output_timeout"] : []);
      vi.advanceTimersByTime(1);
      expect(failures).toEqual(["output_timeout"]);
      expect(await result).toBe("output_timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("report the terminal's error event, and nothing once disposed", async () => {
    const first = terminal(() => "accept");
    const failures: string[] = [];
    new EditorOutput(first.target, (failure) => failures.push(failure));
    first.events.emit("error", new Error("EIO"));
    expect(failures).toEqual(["output_error"]);
    const second = terminal(() => "never");
    const later: string[] = [];
    const output = new EditorOutput(second.target, (failure) => later.push(failure), 20);
    output.write("urx> ");
    output.dispose();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect([later, output.write("x"), second.events.listenerCount("error")]).toEqual([[], false, 0]);
  });
});
