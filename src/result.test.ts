import { describe, expect, it } from "vitest";
import { escapeForDisplay } from "./escape.js";
import { lifecycleFailure } from "./messages.js";
import { baseExitCode, jsonLine, jsonLinePieces, type CauseCode } from "./result.js";

describe("exit codes from a cause (E1, OV-EXIT)", () => {
  it("take E1's category, and OV-EXIT's base code for the causes that fit none", () => {
    const expected: Record<number, CauseCode[]> = {
      1: [
        "unsupported_operation",
        "precondition_failed",
        "send_timeout",
        "response_timeout",
        "teardown_timeout",
        "output_timeout",
        "meter_timeout",
        "invalid_response",
        "notification_overflow",
        "input_closed",
        "input_error",
        "output_error",
        "internal_error",
      ],
      2: ["invalid_input", "file_error"],
      3: ["device_not_found", "multiple_devices", "identity_error", "not_connected", "connection_failed", "connection_lost", "discovery_timeout", "connect_timeout"],
      4: ["device_rejected"],
      130: ["interrupted"],
    };
    for (const [exit, codes] of Object.entries(expected)) {
      for (const code of codes) expect(baseExitCode(code), code).toBe(Number(exit));
    }
  });
});

describe("the result record (O9)", () => {
  it("is one JSON line with its four fields, non-ASCII text as UTF-8", () => {
    const line = jsonLine({ type: "result", command: "device list", data: { devices: [{ model: "名前\u0001" }] }, error: null });
    expect(line).toBe('{"type":"result","command":"device list","data":{"devices":[{"model":"名前\\u0001"}]},"error":null}\n');
    expect(JSON.parse(line)).toEqual({ type: "result", command: "device list", data: { devices: [{ model: "名前\u0001" }] }, error: null });
  });

  it("write in pieces an array member that has no JSON form as null, as the whole line does", () => {
    const record = { type: "result" as const, command: "device list", data: { values: [1, undefined, () => 0, Symbol("s"), "x"] }, error: null };
    const line = [...jsonLinePieces(record)].join("");
    expect(line).toBe(jsonLine(record));
    expect(line).toContain('"values":[1,null,null,null,"x"]');
  });
});

describe("display escaping", () => {
  it("write C0, DEL and C1 controls as \\xHH and keep everything else", () => {
    expect(escapeForDisplay("a\u001b[2Jb\n\u007f\u0085")).toBe("a\\x1b[2Jb\\x0a\\x7f\\x85");
    expect(escapeForDisplay("URX44V 名前 \\x1b 😀")).toBe("URX44V 名前 \\x1b 😀");
  });
});

describe("lifecycle failures (E2)", () => {
  it("keep the cause and name the stage, and report a cancellation as interrupted", () => {
    expect(lifecycleFailure({ kind: "cause", code: "discovery_timeout", phase: "discovery", request: null })).toEqual({
      code: "discovery_timeout",
      message: "Discovery did not finish within 10 seconds.",
    });
    expect(lifecycleFailure({ kind: "cause", code: "invalid_response", phase: "discovery", request: null })).toEqual({
      code: "invalid_response",
      message: "A response could not be read during discovery.",
    });
    expect(lifecycleFailure({ kind: "cancelled", phase: "discovery" })).toEqual({ code: "interrupted", message: "Interrupted." });
  });
});

describe("a JSON line in pieces (F18-Z-A)", () => {
  it("join to the same line as jsonLine, members without a JSON form left out or written null as JSON leaves them", () => {
    const data = {
      mode: "execute",
      steps: [
        { setting: "channel.fader", target: { channel: 1 }, requested: { value: -6, state: "finite", unit: "dB" }, error: null },
        { setting: "channel.name", target: { channel: 2 }, requested: "Vox \u0000 \"é\"", left: undefined },
      ],
      nested: { deeper: { deepest: { values: [1, undefined, () => 0, "x"] } } },
      none: undefined,
      empty: [],
      object: {},
    };
    const record = { type: "result" as const, command: "settings apply", data, error: null };
    const pieces = [...jsonLinePieces(record)];
    expect(pieces.join("")).toBe(jsonLine(record));
    expect(pieces.length).toBeGreaterThan(10);
  });
});
