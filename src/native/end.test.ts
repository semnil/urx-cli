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

  it("know the end the connection recorded before its notice comes, telling it then and taking no later notice (K37)", () => {
    const end = new ConnectionEnd();
    const told: string[] = [];
    end.onEnded((cause) => told.push(cause));
    // Not yet bound to a connection, or bound to one that has not ended: nothing is known.
    expect(end.known()).toBeNull();
    let recorded: unknown = null;
    let reads = 0;
    end.bind(() => ((reads += 1), recorded));
    expect(end.known()).toBeNull();
    recorded = undefined;
    expect(end.known()).toBeNull();
    recorded = "connection_lost";
    expect(end.known()).toBe("connection_lost");
    expect(told).toEqual(["connection_lost"]);
    // Once known, the record is not read again, and the notice that comes after tells nothing more.
    expect(end.known()).toBe("connection_lost");
    expect(reads).toBe(3);
    end.receive("connection_lost");
    expect(told).toEqual(["connection_lost"]);
    // A recorded value that is no cause is an internal error, as a notice's is.
    const other = new ConnectionEnd();
    other.bind(() => "lost");
    expect(other.known()).toBe("internal_error");
  });

  it("take a value that is no cause as an internal error", () => {
    for (const value of [undefined, 3, "lost", ""]) {
      const end = new ConnectionEnd();
      end.receive(value);
      expect(end.cause, String(value)).toBe("internal_error");
    }
  });
});
