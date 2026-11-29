import { describe, expect, it } from "vitest";
import { ConnectionEnd } from "./end.js";

describe("a connection's own end (K37)", () => {
  it("tell each listener the end's cause once, a later one at once, and none it removed", () => {
    const end = new ConnectionEnd();
    const told: string[] = [];
    const removed = end.onEnded((cause) => told.push(`removed ${cause}`));
    end.onEnded((cause) => told.push(`kept ${cause}`));
    // A listener that throws stops no other.
    end.onEnded(() => {
      throw new Error("listener");
    });
    removed();
    expect(end.cause).toBeNull();
    end.receive("connection_lost");
    end.receive("internal_error");
    expect(told).toEqual(["kept connection_lost"]);
    expect(end.cause).toBe("connection_lost");
    end.onEnded((cause) => told.push(`late ${cause}`));
    expect(told).toEqual(["kept connection_lost", "late connection_lost"]);
  });

  it("take a value that is no cause as an internal error", () => {
    for (const value of [undefined, 3, "lost", ""]) {
      const end = new ConnectionEnd();
      end.receive(value);
      expect(end.cause, String(value)).toBe("internal_error");
    }
  });
});
