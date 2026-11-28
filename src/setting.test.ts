import { describe, expect, it } from "vitest";
import { knobResult } from "./setting.js";

const base = { mode: "execute", device: { id: "<id-a>", model: "URX44" }, target: { bank: 2, knob: "c" } };
const steps = (outcomes: readonly string[]) =>
  ["function", "parameter1", "parameter2"].map((component, i) => ({ component, requested: `v${i}`, planned: `v${i}`, outcome: outcomes[i] as "not_sent" }));
const INTERRUPTED = { code: "interrupted", message: "Interrupted." } as const;
const LOST = { code: "connection_lost", message: "The connection was lost before the request was sent." } as const;
const REFUSED = { code: "device_rejected", message: "The device refused the request." } as const;

/** Each step's outcome and its error's code, of a knob write's result. */
function written(error: typeof INTERRUPTED | typeof LOST | typeof REFUSED | null, outcomes: readonly string[], stepError: typeof INTERRUPTED | typeof LOST | typeof REFUSED | null) {
  const { data } = knobResult(base, "set", false, error, null, null, { steps: steps(outcomes) }, stepError, false, [], "bank 2 knob c");
  return (data.steps as { outcome: string; error: { code: string } | null }[]).map((step) => [step.outcome, step.error?.code ?? null]);
}

describe("a knob write's steps (O11)", () => {
  it("put each step's own failure on it, sent or not, and keep a Ctrl+C the command's alone", () => {
    // A write refused, or lost before it was sent, after a Ctrl+C: its own failure, on its step.
    expect(written(INTERRUPTED, ["accepted", "rejected", "not_sent"], REFUSED)).toEqual([["accepted", null], ["rejected", "device_rejected"], ["not_sent", null]]);
    expect(written(INTERRUPTED, ["accepted", "not_sent", "not_sent"], LOST)).toEqual([["accepted", null], ["not_sent", "connection_lost"], ["not_sent", null]]);
    // A write the Ctrl+C cancelled before it was sent is no step's failure.
    expect(written(INTERRUPTED, ["accepted", "not_sent", "not_sent"], INTERRUPTED)).toEqual([["accepted", null], ["not_sent", null], ["not_sent", null]]);
    // Without a Ctrl+C the lost write is the command's error and its step's.
    expect(written(LOST, ["not_sent", "not_sent", "not_sent"], LOST)).toEqual([["not_sent", "connection_lost"], ["not_sent", null], ["not_sent", null]]);
    // A failure once every step is accepted is no step's.
    expect(written(REFUSED, ["accepted", "accepted", "accepted"], null)).toEqual([["accepted", null], ["accepted", null], ["accepted", null]]);
  });
});
