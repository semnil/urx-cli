import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandInterruption, type Interrupts } from "./interrupts.js";
import type { OutputStream } from "./output.js";
import { Pause, WatchOutput } from "./watch.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("the wait between a watch's reads (M4)", () => {
  it("end after its time, or at once when woken, and keep nothing once it has ended", async () => {
    vi.useFakeTimers();
    const pause = new Pause();
    let ended = false;
    void pause.for(1000).then(() => (ended = true));
    await vi.advanceTimersByTimeAsync(999);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    let woken = false;
    void pause.for(1000).then(() => (woken = true));
    pause.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(woken).toBe(true);
    // The timer of a woken pause is cleared, and every later pause ends at once.
    expect(vi.getTimerCount()).toBe(0);
    let later = false;
    void pause.for(1000).then(() => (later = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(later).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a watch's rows (M3, U5)", () => {
  it("write no row once a row's output failed, and tell of that failure once", async () => {
    const interrupts: Interrupts = { subscribe: () => () => {} };
    const written: string[] = [];
    const stdout: OutputStream = { write: (chunk, done) => (written.push(chunk), done(new Error("EPIPE")), false) };
    const failures: string[] = [];
    const output = new WatchOutput<number>(stdout, new CommandInterruption(interrupts), (value, omitted) => `${value} ${omitted}\n`, (failure) => failures.push(failure));
    output.offer(1);
    output.offer(2);
    await output.drain();
    output.offer(3);
    await output.drain();
    expect(written).toEqual(["1 0\n"]);
    expect(failures).toEqual(["output_error"]);
    expect(output.omitted).toBe(0);
  });
});
