import { describe, expect, it, vi } from "vitest";
import { CommandRun } from "./command-run.js";
import { connect, disconnect, onConnection, type Connected } from "./connect.js";
import { Diagnostics } from "./diagnostics.js";
import { CommandInterruption, type InterruptHandler, type Interrupts } from "./interrupts.js";
import type { AddonCheck, NativeAddon } from "./native/addon.js";
import type { OutputStream } from "./output.js";

const build = { appVersion: "0.1.0", appCommit: "a".repeat(40), commonVersion: "0.1.0", commonCommit: "b".repeat(40) };
const runtime = { version: "26.13.0", platform: "darwin" as const, arch: "arm64" };
const complete = { state: "complete", failure: null };
const cause = (code: string, phase: string) => ({ kind: "cause", code, phase, request: null });

/** Interruptions a test sends itself. */
function interrupts() {
  const handlers = new Set<InterruptHandler>();
  let count = 0;
  const value: Interrupts = { subscribe: (handler) => (handlers.add(handler), () => handlers.delete(handler)) };
  return { value, send: () => ((count += 1), [...handlers].forEach((handler) => handler(count))) };
}

/**
 * An addon whose discovery, opening and close answer with what the test gives, each a record or a promise of one,
 * and which records every call it gets, in order.
 */
function fakeAddon(answers: { readonly discover?: () => Promise<unknown>; readonly open?: () => Promise<unknown>; readonly close?: () => Promise<unknown>; readonly model?: string }) {
  const trace: string[] = [];
  class Control {
    cancel() {
      trace.push("cancel");
    }
  }
  class Connection {
    readonly firmware = "1.5.0.1";
    close() {
      trace.push("close");
      return answers.close?.() ?? Promise.resolve({ kind: "success", value: null });
    }
  }
  const module = {
    Control,
    Connection,
    discover: (_control: Control, metadata: boolean, listPort?: number) => {
      trace.push(`discover metadata=${metadata} port=${listPort}`);
      return answers.discover?.() ?? Promise.resolve({ kind: "success", value: [{ id: "<id-a>", model: answers.model ?? "URX44" }] });
    },
    openConnection: (deviceId: string) => {
      trace.push(`open ${deviceId}`);
      return answers.open?.() ?? Promise.resolve({ kind: "success", value: new Connection() });
    },
  };
  return { addon: module as unknown as NativeAddon, trace };
}

/** A run of one command; `stderrFails` picks the standard-error lines whose write fails. */
function command(options: { readonly verbose?: boolean; readonly stderrFails?: (chunk: string) => boolean } = {}) {
  const lines: string[] = [];
  const stderr: OutputStream = {
    write: (chunk, done) => {
      const fails = options.stderrFails?.(chunk) === true;
      if (!fails) lines.push(chunk);
      done(fails ? new Error("EPIPE") : null);
      return !fails;
    },
  };
  const interrupt = interrupts();
  const interruption = new CommandInterruption(interrupt.value);
  const diagnostics = new Diagnostics({ stderr, verbose: options.verbose ?? false, build, runtime, now: () => 0, interruption }, "channel fader get");
  const run = new CommandRun(diagnostics, interruption);
  return { run, diagnostics, interrupt, stderr: () => lines.join(""), codes: () => run.stops().map((stop) => stop.code) };
}

describe("connecting a device command (D13, D15, N2)", () => {
  it("open no connection when the discovery fails, stopping with the discovery's cause", async () => {
    const { addon, trace } = fakeAddon({ discover: () => Promise.resolve({ kind: "failure", failure: cause("connection_failed", "discovery"), cleanup: complete }) });
    const at = command();
    expect(await connect(at.run, at.diagnostics, addon, undefined, 4321)).toBeNull();
    expect(trace).toEqual(["discover metadata=false port=4321"]);
    expect(at.run.stops()).toEqual([{ code: "connection_failed", message: "A connection could not be opened during discovery." }]);
  });

  it("report a discovery cancelled by Ctrl+C once, as the interruption, and one cancelled without it as interrupted", async () => {
    let cancelled!: () => void;
    const { addon, trace } = fakeAddon({
      discover: () => new Promise((resolve) => (cancelled = () => resolve({ kind: "failure", failure: { kind: "cancelled", phase: "discovery" }, cleanup: complete }))),
    });
    const at = command();
    const pending = connect(at.run, at.diagnostics, addon, undefined);
    await vi.waitFor(() => expect(trace).toEqual(["discover metadata=false port=undefined"]));
    at.interrupt.send();
    expect(trace).toEqual(["discover metadata=false port=undefined", "cancel"]);
    cancelled();
    expect(await pending).toBeNull();
    expect(at.codes()).toEqual(["interrupted"]);
    // A cancellation the command did not ask for is still no discovery: it stops the command as interrupted.
    const unasked = fakeAddon({ discover: () => Promise.resolve({ kind: "failure", failure: { kind: "cancelled", phase: "discovery" }, cleanup: complete }) });
    const other = command();
    expect(await connect(other.run, other.diagnostics, unasked.addon, undefined)).toBeNull();
    expect(other.run.stops()).toEqual([{ code: "interrupted", message: "Interrupted." }]);
    expect(unasked.trace).toEqual(["discover metadata=false port=undefined"]);
  });

  it("stop waiting for a discovery at a second Ctrl+C (I3), opening nothing", async () => {
    const { addon, trace } = fakeAddon({ discover: () => new Promise(() => {}) });
    const at = command();
    const pending = connect(at.run, at.diagnostics, addon, undefined);
    await vi.waitFor(() => expect(trace).toHaveLength(1));
    at.interrupt.send();
    at.interrupt.send();
    expect(await pending).toBeNull();
    expect(at.run.interruption.abandoned).toBe(true);
    expect(trace).toEqual(["discover metadata=false port=undefined", "cancel"]);
  });

  it("start no discovery, and no opening, once standard error failed while the stage was noted (U5)", async () => {
    const discovery = fakeAddon({});
    const early = command({ verbose: true, stderrFails: (chunk) => chunk.includes("discovery started") });
    expect(await connect(early.run, early.diagnostics, discovery.addon, undefined)).toBeNull();
    expect(discovery.trace).toEqual([]);
    expect(early.codes()).toEqual(["output_error"]);
    const opening = fakeAddon({});
    const later = command({ verbose: true, stderrFails: (chunk) => chunk.includes("connection started") });
    expect(await connect(later.run, later.diagnostics, opening.addon, undefined)).toBeNull();
    expect(opening.trace).toEqual(["discover metadata=false port=undefined"]);
    expect(later.codes()).toEqual(["output_error"]);
    expect(later.stderr()).toContain("channel fader get: discovery finished at 0 ms");
  });

  it("stop waiting for an opening at a second Ctrl+C (I3)", async () => {
    const { addon, trace } = fakeAddon({ open: () => new Promise(() => {}) });
    const at = command();
    const pending = connect(at.run, at.diagnostics, addon, "<id-a>");
    await vi.waitFor(() => expect(trace).toContain("open <id-a>"));
    at.interrupt.send();
    at.interrupt.send();
    expect(await pending).toBeNull();
    expect(trace).toEqual(["discover metadata=false port=undefined", "open <id-a>", "cancel"]);
    expect(at.codes()).toEqual(["interrupted"]);
  });

  it("report a failed opening, and what its own cleanup could not undo beside it (E3)", async () => {
    const leftOpen = { state: "incomplete", failure: cause("teardown_timeout", "teardown") };
    const { addon, trace } = fakeAddon({ open: () => Promise.resolve({ kind: "failure", failure: cause("connect_timeout", "connect"), cleanup: leftOpen }) });
    const at = command();
    expect(await connect(at.run, at.diagnostics, addon, undefined)).toBeNull();
    expect(trace).toEqual(["discover metadata=false port=undefined", "open <id-a>"]);
    expect(at.run.stops()).toEqual([
      { code: "connect_timeout", message: "The connection was not ready within 5 seconds." },
      { code: "teardown_timeout", message: "Closing the connection did not finish within 2 seconds." },
    ]);
  });

  it("stop at a model this CLI does not support, returning the opened connection so that it is closed", async () => {
    const { addon, trace } = fakeAddon({ model: "URX99" });
    const at = command();
    const connected = await connect(at.run, at.diagnostics, addon, undefined);
    expect(connected?.device).toEqual({ id: "<id-a>", model: "URX99" });
    expect(at.run.stops()).toEqual([{ code: "unsupported_operation", message: "This CLI does not support the device's model." }]);
    // No firmware warning for a model the CLI does not know.
    expect(at.stderr()).toBe("");
    await disconnect(at.run, connected as Connected);
    expect(trace).toEqual(["discover metadata=false port=undefined", "open <id-a>", "close"]);
  });

  it("report a failed close, and its cleanup's failure beside it only where there is one (N2, E3)", async () => {
    for (const [cleanup, codes] of [
      [{ state: "incomplete", failure: cause("connection_lost", "teardown") }, ["teardown_timeout", "connection_lost"]],
      [{ state: "connection_closed", failure: null }, ["teardown_timeout"]],
    ] as const) {
      const { addon, trace } = fakeAddon({ close: () => Promise.resolve({ kind: "failure", failure: cause("teardown_timeout", "teardown"), cleanup }) });
      const at = command();
      const connected = await connect(at.run, at.diagnostics, addon, undefined);
      expect(at.codes()).toEqual([]);
      await disconnect(at.run, connected as Connected);
      expect(trace.at(-1)).toBe("close");
      expect(at.codes(), JSON.stringify(cleanup)).toEqual(codes);
    }
  });

  it("refuse an addon that cannot be used before any discovery, calling nothing on the connection", async () => {
    const at = command();
    const use = vi.fn();
    const check: AddonCheck = { ok: false, problem: "bridge_mismatch" };
    await onConnection(at.run, { diagnostics: at.diagnostics, addon: () => check }, undefined, use);
    expect(use).not.toHaveBeenCalled();
    expect(at.run.stops()).toEqual([{ code: "internal_error", message: "The native addon was built for another bridge revision than this CLI." }]);
  });
});
