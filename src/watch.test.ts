import { afterEach, describe, expect, it, vi } from "vitest";
import { Pause } from "./watch.js";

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
