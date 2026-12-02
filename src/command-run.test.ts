import { describe, expect, it } from "vitest";
import { OperationFailureError } from "@urx/device-control/operations";
import { CommandRun } from "./command-run.js";
import { Diagnostics } from "./diagnostics.js";
import { CommandInterruption, type InterruptHandler, type Interrupts } from "./interrupts.js";

function interrupts() {
  const handlers = new Set<InterruptHandler>();
  let count = 0;
  const value: Interrupts = { subscribe: (handler) => (handlers.add(handler), () => handlers.delete(handler)) };
  return { value, send: () => (count += 1, [...handlers].forEach((handler) => handler(count))) };
}

const build = { appVersion: "0.1.0", appCommit: "a".repeat(40), commonVersion: "0.1.0", commonCommit: "b".repeat(40) };
const runtime = { version: "26.13.0", platform: "darwin" as const, arch: "arm64" };

/** A run whose Ctrl+C `interrupt` sends. */
function started() {
  const interrupt = interrupts();
  const interruption = new CommandInterruption(interrupt.value);
  const stderr = { write: (_chunk: string, done: (error?: Error | null) => void) => (done(null), true) };
  const run = new CommandRun(new Diagnostics({ stderr, verbose: false, build, runtime, now: () => 0, interruption }, "settings apply"), interruption);
  return { run, interrupt };
}

const refused = (marks: { readonly beforeCancel?: 0 | 1 | 2; readonly later?: true } = {}) =>
  new OperationFailureError({
    code: "device_rejected",
    phase: "response",
    progress: null,
    ...(marks.later === true ? { later: { code: "response_timeout", phase: "response" } as const } : {}),
    ...(marks.beforeCancel === undefined ? {} : { beforeCancel: marks.beforeCancel }),
  });

describe("an operation's failure among the run's stops (E3)", () => {
  it("put a failure met before the Ctrl+C, and its later cause, before that Ctrl+C", () => {
    const { run, interrupt } = started();
    const since = run.mark();
    interrupt.send();
    run.stopWith(refused({ beforeCancel: 2, later: true }), since);
    expect(run.stops().map((stop) => stop.code)).toEqual(["device_rejected", "response_timeout", "interrupted"]);
    // The failure before the Ctrl+C, its later cause after it.
    const split = started();
    const mark = split.run.mark();
    split.interrupt.send();
    split.run.stopWith(refused({ beforeCancel: 1, later: true }), mark);
    expect(split.run.stops().map((stop) => stop.code)).toEqual(["device_rejected", "interrupted", "response_timeout"]);
  });

  it("put a failure met after the Ctrl+C after it, and one without a start mark too", () => {
    const after = started();
    const since = after.run.mark();
    after.interrupt.send();
    after.run.stopWith(refused({ beforeCancel: 0, later: true }), since);
    expect(after.run.stops().map((stop) => stop.code)).toEqual(["interrupted", "device_rejected", "response_timeout"]);
    const unmarked = started();
    unmarked.interrupt.send();
    unmarked.run.stopWith(refused({ beforeCancel: 1 }));
    expect(unmarked.run.stops().map((stop) => stop.code)).toEqual(["interrupted", "device_rejected"]);
  });

  it("place an operation's causes by how many came before the Ctrl+C, leaving out the one the run asked for", () => {
    const codes = (before: number, found: readonly (string | null)[]) => {
      const { run, interrupt } = started();
      const since = run.mark();
      interrupt.send();
      const asked = (code: string) => code === "interrupted";
      run.stopInOrder(
        found.map((code) => (code === null ? null : { code: code as "device_rejected", message: code })),
        before,
        since,
        asked,
      );
      return run.stops().map((stop) => stop.code);
    };
    expect(codes(0, ["device_rejected", "response_timeout"])).toEqual(["interrupted", "device_rejected", "response_timeout"]);
    expect(codes(1, ["device_rejected", "response_timeout"])).toEqual(["device_rejected", "interrupted", "response_timeout"]);
    expect(codes(2, ["device_rejected", "response_timeout"])).toEqual(["device_rejected", "response_timeout", "interrupted"]);
    expect(codes(1, ["device_rejected", null])).toEqual(["device_rejected", "interrupted"]);
    expect(codes(0, ["interrupted", "device_rejected"])).toEqual(["interrupted", "device_rejected"]);
  });

  it("leave out the Ctrl+C's own cancellation, wherever it goes", () => {
    const { run, interrupt } = started();
    const since = run.mark();
    interrupt.send();
    run.stopWith(new OperationFailureError({ code: "interrupted", phase: "response", progress: null, cancelled: true, later: { code: "device_rejected", phase: "response" } }), since);
    expect(run.stops().map((stop) => stop.code)).toEqual(["interrupted", "device_rejected"]);
  });
});

/** A run whose standard error fails each line `fails` names, with stage lines when `verbose`. */
function writing(fails: (line: string) => boolean, verbose = true) {
  const interrupt = interrupts();
  const interruption = new CommandInterruption(interrupt.value);
  const lines: string[] = [];
  const stderr = { write: (chunk: string, done: (error?: Error | null) => void) => (lines.push(chunk), done(fails(chunk) ? new Error("EPIPE") : null), true) };
  const run = new CommandRun(new Diagnostics({ stderr, verbose, build, runtime, now: () => 0, interruption }, "settings apply"), interruption);
  return { run, interrupt, lines };
}

const output = (onWrite: () => void = () => {}) => {
  const written: string[] = [];
  return { written, stream: { write: (chunk: string, done: (error?: Error | null) => void) => (written.push(chunk), onWrite(), done(null), true) } };
};

describe("a run's stops and its end", () => {
  it("record anything but an operation's failure as an internal error", () => {
    const { run } = started();
    run.stopWith(new Error("not an operation's"));
    expect(run.stops()).toEqual([{ code: "internal_error", message: "An internal error occurred." }]);
  });

  it("put a stop found before a Ctrl+C reached the operation before that Ctrl+C", () => {
    const { run, interrupt } = started();
    const since = run.mark();
    interrupt.send();
    run.stopBefore({ code: "device_rejected", message: "refused" }, since);
    expect(run.stops().map((stop) => stop.code)).toEqual(["device_rejected", "interrupted"]);
  });

  it("stop once for standard output's first failure, and keep that failure", () => {
    const { run } = started();
    run.outputFailed("output_timeout");
    run.outputFailed("output_error");
    expect(run.stops().map((stop) => stop.code)).toEqual(["output_timeout"]);
    expect(run.outputFailure).toBe("output_timeout");
  });

  it("let a Ctrl+C once the result is decided set the exit code alone, adding no stop", async () => {
    const { run, interrupt } = started();
    const { stream, written } = output(() => interrupt.send());
    const code = await run.finish(stream, false, "settings apply", () => ({ data: null, human: "done\n" }));
    expect(written).toEqual(["done\n"]);
    expect(run.stops()).toEqual([]);
    expect(code).toBe(130);
  });

  it("fail a command that otherwise succeeded when a diagnostic after its result could not be written (U5)", async () => {
    const { run, lines } = writing((line) => line.includes("result output finished"));
    const { stream, written } = output();
    const code = await run.finish(stream, false, "settings apply", () => ({ data: null, human: "done\n" }));
    expect(written).toEqual(["done\n"]);
    expect(lines.at(-1)).toContain("result output finished");
    expect(run.stops()).toEqual([]);
    expect(code).toBe(1);
  });
});
