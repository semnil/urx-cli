import { describe, expect, it } from "vitest";
import { connectionClock } from "./meter.js";

describe("the deadlines' clock on a connection's monotonic clock (M8)", () => {
  const clockOf = (values: (() => unknown)[]) => {
    let invalid = 0;
    const clock = connectionClock(() => (values.shift() as () => unknown)(), () => (invalid += 1));
    return { clock, invalid: () => invalid };
  };

  it("read the connection's time, 0 included", () => {
    const { clock, invalid } = clockOf([() => "0", () => "250"]);
    expect(clock.now()).toBe(0);
    expect(clock.now()).toBe(250);
    expect(clock.receipt(250)).toBe(250);
    expect(invalid()).toBe(0);
  });

  it("report a time the addon cannot give, and stay at the last time it gave", () => {
    const { clock, invalid } = clockOf([
      () => "250",
      () => "2.5",
      () => {
        throw new Error("boom");
      },
    ]);
    expect(clock.now()).toBe(250);
    expect(clock.now()).toBe(250);
    expect(invalid()).toBe(1);
    expect(clock.now()).toBe(250);
    expect(invalid()).toBe(2);
  });
});
