import { describe, expect, it } from "vitest";
import { parse } from "./cli/parse.js";
import { settingCommandOf } from "./cli/settings.js";
import { alternatives, knobResult, SettingCommand } from "./setting.js";

const base = { mode: "execute", device: { id: "<id-a>", model: "URX44" }, target: { bank: 2, knob: "c" } };
const steps = (outcomes: readonly string[]) =>
  ["function", "parameter1", "parameter2"].map((component, i) => ({ component, requested: `v${i}`, planned: `v${i}`, outcome: outcomes[i] as "not_sent" }));
const INTERRUPTED = { code: "interrupted", message: "Interrupted." } as const;
const LOST = { code: "connection_lost", message: "The connection was lost before the request was sent." } as const;
const REFUSED = { code: "device_rejected", message: "The device refused the request." } as const;
const TIMEOUT = { code: "response_timeout", message: "No response arrived in time." } as const;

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

  it("say a step whose acceptance is unknown is unknown, with the failure on it, and the rest not sent (O11, K34)", () => {
    const { data, human } = knobResult(base, "set", false, TIMEOUT, null, null, { steps: steps(["uncertain", "not_sent", "not_sent"]) }, TIMEOUT, false, [], "bank 2 knob c");
    expect((data.steps as { outcome: string; error: { code: string } | null }[]).map((step) => [step.outcome, step.error?.code ?? null])).toEqual([
      ["uncertain", "response_timeout"],
      ["not_sent", null],
      ["not_sent", null],
    ]);
    expect(human).toBe('bank 2 knob c function: "v0" whether the device received and accepted it is unknown\nbank 2 knob c parameter1: "v1" not sent\nbank 2 knob c parameter2: "v2" not sent\n');
  });

  it("preview a dry run whose guard passed as steps that would be sent, each unverified condition with no step (O13)", () => {
    const { data, human } = knobResult({ ...base, mode: "dry_run" }, "set", true, null, null, null, { steps: steps(["not_sent", "not_sent", "not_sent"]) }, null, true, ["precondition_failed"], "bank 2 knob c");
    expect((data.steps as { outcome: string }[]).map((step) => step.outcome)).toEqual(["not_sent", "not_sent", "not_sent"]);
    expect(data.unverified).toEqual([{ code: "precondition_failed", message: "This condition depends on a write that has not been sent.", step: null }]);
    expect(human).toBe(
      'bank 2 knob c function: "v0" would be sent; nothing was sent (dry run)\nbank 2 knob c parameter1: "v1" would be sent; nothing was sent (dry run)\nbank 2 knob c parameter2: "v2" would be sent; nothing was sent (dry run)\n',
    );
  });
});

describe("a knob read's result (O12)", () => {
  it("show each component with its own observation time, and no reading where the read failed", () => {
    const at = new Date().toISOString();
    const components = { function: { value: "Monitor", observedAt: at }, parameter1: { value: 'Mon "2"', observedAt: at }, parameter2: { value: "Level", observedAt: at } };
    const read = knobResult(base, "get", false, null, { value: components, observedAt: at }, null, null, null, false, [], "bank 2 knob c");
    expect(read.data).toEqual({
      ...base,
      reading: { components: { function: { value: "Monitor", observed_at: at }, parameter1: { value: 'Mon "2"', observed_at: at }, parameter2: { value: "Level", observed_at: at } } },
      failed_component: null,
    });
    // A device string is quoted and escaped for a person.
    expect(read.human).toBe(`bank 2 knob c function: "Monitor" (observed ${at})\nbank 2 knob c parameter1: "Mon \\"2\\"" (observed ${at})\nbank 2 knob c parameter2: "Level" (observed ${at})\n`);
    const failed = knobResult(base, "get", false, REFUSED, null, "parameter1", null, null, false, [], "bank 2 knob c");
    expect(failed).toEqual({ data: { ...base, reading: null, failed_component: "parameter1" }, human: null });
  });
});

describe("a list of alternatives for a refusal", () => {
  it("name one alternative alone, none as nothing, and more with a final or", () => {
    expect([alternatives([]), alternatives(["left"]), alternatives(["left", "right"]), alternatives(["a", "b", "c"])]).toEqual(["", "left", "left or right", "a, b or c"]);
  });
});

/** The setting command a one-shot line names, as the shell would run it, before any device is involved. */
function command(...tokens: string[]): SettingCommand {
  const parsed = parse(tokens, "one-shot");
  if (parsed.kind !== "command") throw new Error(`${tokens.join(" ")} does not parse`);
  const found = settingCommandOf(parsed.command.path);
  if (found === undefined) throw new Error(`${tokens.join(" ")} is no setting command`);
  return new SettingCommand({ binding: found.binding, verb: found.verb, arguments: parsed.arguments });
}

const UNSUPPORTED = { code: "unsupported_operation", message: "The setting or target is not supported on this device." };

describe("a setting command's target and value, checked before discovery (B2, C12)", () => {
  it("refuse what every model's check refuses as invalid, and leave to the model what one model takes or refuses otherwise (C12)", () => {
    const ANY = { code: "invalid_input", message: "The target or value is not valid on any model." };
    for (const tokens of [
      ["channel", "fader", "get", "--channel", "13"],
      ["channel", "fader", "set", "--channel", "2", "--value", "50"],
      ["channel", "polarity", "get", "--channel", "1", "--side", "left"],
      ["panel", "stereo-selection", "set", "--channel", "5"],
      ["panel", "stereo-selection", "set", "--channel", "2", "--side", "right"],
    ]) {
      expect(command(...tokens).refusal, tokens.join(" ")).toEqual(ANY);
    }
    for (const tokens of [
      // CH 11/12 is URX44's alone, CH 3 mono on URX44 and stereo on URX22, and a fixed stereo channel has no link on any model.
      ["channel", "fader", "get", "--channel", "11"],
      ["panel", "stereo-selection", "set", "--channel", "3"],
      ["panel", "stereo-selection", "set", "--channel", "3", "--side", "left"],
      ["channel", "stereo-link", "get", "--channel", "5"],
    ]) {
      expect(command(...tokens).refusal, tokens.join(" ")).toBeNull();
    }
  });

  it("refuse a holder, track, side or band outside the closed lists, naming what each takes, with no target", () => {
    const cases: [string[], string][] = [
      [["bus", "insert-fx", "parameter", "set", "--bus", "aux", "--effect", "compander-h", "--parameter", "ratio", "--value", "2"], "--bus takes stereo, mix-1, mix-2, fx-1, fx-2, stream, monitor-1 or monitor-2."],
      // A source pair's read of one track or side reads it alone (F07-R-B), with that one's own target.
      [["recorder", "source", "get", "--track", "first"], "--track takes a recorder track number."],
      [["output", "source", "get", "--output", "line", "--side", "centre"], "--side takes left or right."],
    ];
    for (const [tokens, message] of cases) {
      const refused = command(...tokens);
      expect(refused.refusal, tokens.join(" ")).toEqual({ code: "invalid_input", message });
      expect(refused.target).toBeNull();
      expect(refused.where).toBe(refused.command);
    }
    const band = command("bus", "geq", "gain", "set", "--bus", "mix-1", "--side", "left", "--band", "1001", "--value", "0");
    expect(band.refusal?.code).toBe("invalid_input");
    expect(band.refusal?.message).toMatch(/^--band takes 20, 25, 31\.5, .+, 16000 or 20000\.$/);
    expect(band.target).toBeNull();
  });

  it("send a value no rule reads to urx-device as given where the shared rule has the target on no model, which it refuses as unsupported", () => {
    const cases: [string[], object][] = [
      // A bus without the band setting's address (F07), an output without the setting's (F08-M), and a source pair's bus its sides lack (F07-R-B).
      [["bus", "peq", "band", "gain", "set", "--bus", "fx-1", "--band", "low", "--value", "loud"], { bus: "fx-1", band: "low" }],
      [["output", "level", "set", "--output", "main", "--value", "loud"], { output: "main" }],
      [["bus", "source", "set", "--bus", "mix-1", "--value", "loud"], { bus: "mix-1" }],
      // A band the setting has no channel address at, whatever the channel (C12).
      [["channel", "ssmcs", "eq", "band", "q", "set", "--channel", "1", "--band", "low", "--value", "loud"], { channel: 1, band: "low" }],
      // An FX return parameter the effect lacks (F06-F).
      [["bus", "fx", "parameter", "set", "--bus", "fx-1", "--effect", "mono-delay", "--parameter", "reverb-time", "--value", "1"], { bus: "fx-1", effect: "mono-delay", parameter: "reverb-time" }],
      // An Insert-FX effect the bus domain names but does not take (F06-P-A), with a value none of its effects reads.
      [["bus", "insert-fx", "parameter", "set", "--bus", "stereo", "--effect", "clean", "--parameter", "ratio", "--value", "loud"], { bus: "stereo", effect: "clean", parameter: "ratio" }],
    ];
    for (const [tokens, target] of cases) {
      const unread = command(...tokens);
      expect(unread.refusal, tokens.join(" ")).toBeNull();
      expect(unread.step).toEqual({ setting: unread.binding.setting, target, requested: tokens[tokens.length - 1] });
      expect(unread.check("URX44"), tokens.join(" ")).toEqual(UNSUPPORTED);
      // The value was never read with a rule, so the result shows none for it.
      expect(unread.outcome(null).data).toMatchObject({ target, requested: null, planned: null, outcome: "not_sent" });
    }
  });

  it("refuse a value no rule reads where the shared rule has the target and writes it on some model", () => {
    const cases: [string[], object][] = [
      [["bus", "fader", "set", "--bus", "mix-1", "--value", "loud"], { bus: "mix-1" }],
      [["bus", "peq", "band", "gain", "set", "--bus", "mix-1", "--band", "low", "--value", "loud"], { bus: "mix-1", band: "low" }],
      [["output", "level", "set", "--output", "phones-1", "--value", "loud"], { output: "phones-1" }],
      [["channel", "fader", "set", "--channel", "1", "--value", "loud"], { channel: 1 }],
      [["bus", "insert-fx", "parameter", "set", "--bus", "stereo", "--effect", "compander-h", "--parameter", "ratio", "--value", "loud"], { bus: "stereo", effect: "compander-h", parameter: "ratio" }],
    ];
    for (const [tokens, target] of cases) {
      const refused = command(...tokens);
      expect(refused.refusal, tokens.join(" ")).toEqual({ code: "invalid_input", message: `--value is not one of the values \`${refused.command}\` takes.` });
      expect(refused.target).toEqual(target);
      expect(refused.outcome(refused.refusal).data).toMatchObject({ requested: null, planned: null, outcome: "not_sent" });
      // A refused write's exit is its cause's: it sent nothing.
      expect(refused.exit({ code: "invalid_input", message: "x" })).toBe(2);
    }
  });

  it("show the requested value as every rule that reads it shows it, where the named band or effect gives none", () => {
    // EQ type has rules at its low and high bands only: both read `peaking` alike (F04).
    const band = command("channel", "eq", "band", "type", "set", "--channel", "1", "--band", "low-mid", "--value", "peaking");
    expect(band.refusal).toBeNull();
    expect(band.outcome(null).data).toMatchObject({ target: { channel: 1, band: "low-mid" }, requested: "peaking" });
    expect(band.check("URX44")).toEqual(UNSUPPORTED);
    // An effect no FX bus has: every effect's parameter of that name reads the value, alike or not at all.
    const agreed = command("bus", "fx", "parameter", "set", "--bus", "fx-1", "--effect", "chorus", "--parameter", "decay", "--value", "1");
    expect(agreed.refusal?.message).toBe("--effect takes rev-x-hall, rev-x-room, rev-x-plate, rev-r3-hall, rev-r3-room, rev-r3-plate, mono-delay or ping-pong.");
    const shown = agreed.outcome(agreed.refusal).data as Record<string, unknown>;
    expect(shown.target).toBeNull();
    // A decimal value is a JSON number with every digit of its text.
    expect(JSON.stringify(shown.requested)).toBe('{"value":1,"state":"finite","unit":null}');
    const unread = command("bus", "fx", "parameter", "set", "--bus", "fx-1", "--effect", "chorus", "--parameter", "reverb-time", "--value", "long");
    expect(unread.refusal?.code).toBe("invalid_input");
    expect(unread.step.requested).toBeUndefined();
    expect(unread.outcome(unread.refusal).data).toMatchObject({ target: null, requested: null });
  });

  it("check a GEQ gain read's target against the model without a value check of its own (F07-G)", () => {
    expect(command("bus", "geq", "gain", "get", "--bus", "stereo", "--side", "left", "--band", "1000").check("URX44")).toBeNull();
    expect(command("bus", "geq", "gain", "get", "--bus", "fx-1", "--side", "left", "--band", "1000").check("URX44")).toEqual(UNSUPPORTED);
  });
});
