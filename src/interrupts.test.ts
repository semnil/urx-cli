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
