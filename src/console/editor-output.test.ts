import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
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

  it("report a write not accepted within the deadline as output_timeout", async () => {
    const { target } = terminal(() => "never");
    const failures: string[] = [];
    const output = new EditorOutput(target, (failure) => failures.push(failure), 20);
    output.write("urx> ");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(failures).toEqual(["output_timeout"]);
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
