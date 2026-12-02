import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { ABANDONED, CommandInterruption, processInterrupts, type InterruptHandler } from "./interrupts.js";

describe("Ctrl+C while a command listens", () => {
  it("listen to SIGINT only while subscribed, counting from 1 for each subscription period", () => {
    const target = new EventEmitter();
    const interrupts = processInterrupts(target as unknown as NodeJS.Process);
    expect(target.listenerCount("SIGINT")).toBe(0);
    const counts: number[] = [];
    const unsubscribe = interrupts.subscribe((count) => counts.push(count));
    expect(target.listenerCount("SIGINT")).toBe(1);
    target.emit("SIGINT");
    target.emit("SIGINT");
    unsubscribe();
    expect(target.listenerCount("SIGINT")).toBe(0);
    const again = interrupts.subscribe((count) => counts.push(count));
    target.emit("SIGINT");
    again();
    expect(counts).toEqual([1, 2, 1]);
  });

  it("keep listening until the last of several handlers is taken off, and take one off only once", () => {
    const target = new EventEmitter();
    const interrupts = processInterrupts(target as unknown as NodeJS.Process);
    const counts: string[] = [];
    const first = interrupts.subscribe((count) => counts.push(`first ${count}`));
    const second = interrupts.subscribe((count) => counts.push(`second ${count}`));
    expect(target.listenerCount("SIGINT")).toBe(1);
    target.emit("SIGINT");
    first();
    first();
    expect(target.listenerCount("SIGINT")).toBe(1);
    target.emit("SIGINT");
    second();
    expect(target.listenerCount("SIGINT")).toBe(0);
    expect(counts).toEqual(["first 1", "second 1", "second 2"]);
  });
});

describe("a command's waits (I3)", () => {
  /** Interruptions a test sends itself. */
  function sent() {
    let handler: InterruptHandler = () => {};
    let count = 0;
    return {
      interrupts: { subscribe: (each: InterruptHandler) => ((handler = each), () => {}) },
      send: () => handler((count += 1)),
    };
  }

  it("keep only the waits under way, however many have ended, and end every one of them at the second Ctrl+C", async () => {
    const control = sent();
    const interruption = new CommandInterruption(control.interrupts);
    for (let i = 0; i < 1000; i += 1) expect(await interruption.race(Promise.resolve(i))).toBe(i);
    await expect(interruption.race(Promise.reject(new Error("refused")))).rejects.toThrow("refused");
    expect(interruption.waits).toBe(0);
    const never = new Promise<never>(() => {});
    const first = interruption.race(never);
    const second = interruption.race(never);
    expect(interruption.waits).toBe(2);
    control.send();
    expect(interruption.waits).toBe(2);
    control.send();
    expect(await Promise.all([first, second])).toEqual([ABANDONED, ABANDONED]);
    expect(interruption.waits).toBe(0);
    // Once abandoned, a wait ends at once.
    expect(await interruption.race(never)).toBe(ABANDONED);
    expect(interruption.waits).toBe(0);
  });
});

describe("a command's Ctrl+C handlers", () => {
  it("call the handlers still registered at the first Ctrl+C, each once, and none a command removed", () => {
    let handler: InterruptHandler = () => {};
    const interruption = new CommandInterruption({ subscribe: (each) => ((handler = each), () => {}) });
    const called: string[] = [];
    const removeDone = interruption.onInterrupt(() => called.push("done"));
    // A handler that removes another, and itself, while they are called skips neither.
    let removeOther = () => {};
    const removeSelf = interruption.onInterrupt(() => {
      called.push("self");
      removeSelf();
      removeOther();
    });
    removeOther = interruption.onInterrupt(() => called.push("other"));
    removeDone();
    handler(1);
    handler(2);
    expect(called).toEqual(["self", "other"]);
    // Removing twice is harmless; a handler registered after the Ctrl+C is called at once.
    removeDone();
    interruption.onInterrupt(() => called.push("late"));
    expect(called).toEqual(["self", "other", "late"]);
  });
});

describe("a command's later stops", () => {
  it("call the later-stop handlers at each ask to stop after the first, keep the first cause, and leave a second Ctrl+C to abandon", () => {
    let handler: InterruptHandler = () => {};
    const interruption = new CommandInterruption({ subscribe: (each) => ((handler = each), () => {}) });
    const later: string[] = [];
    const first: string[] = [];
    interruption.onInterrupt((cause) => first.push(cause));
    const remove = interruption.onLaterStop((cause) => later.push(cause));
    // Before the first stop no later-stop handler is called, and the first stop reaches only the first handlers.
    handler(1);
    expect([first, later]).toEqual([["interrupted"], []]);
    interruption.stop("input_closed");
    interruption.stop("output_error");
    expect([interruption.stopped, later]).toEqual(["interrupted", ["input_closed", "output_error"]]);
    // A second Ctrl+C abandons the waits; it is not a later stop.
    handler(2);
    expect([interruption.abandoned, later]).toEqual([true, ["input_closed", "output_error"]]);
    // A removed handler is not called again, and removing it twice is harmless.
    remove();
    remove();
    interruption.stop("input_error");
    expect(later).toEqual(["input_closed", "output_error"]);
  });
});
