import { BASIC_RULES, decimalValue, settingDefinitions, type SettingId } from "@urx/device-control/catalog";
import { describe, expect, it } from "vitest";
import { renderHelp } from "./cli/help.js";
import { parse } from "./cli/parse.js";
import { SETTING_BINDINGS, settingCommandOf } from "./cli/settings.js";
import {
  effectCandidateRules,
  effectValueHelp,
  effectValueRuleOf,
  isSupported,
  isSupportedSetting,
  pairDestinations,
  pairRuleOf,
  parseValue,
  ruleHelp,
  sameValue,
  settingValueHelp,
  valueJson,
  valueRuleOf,
  valueText,
} from "./values.js";

const rule = (id: keyof typeof BASIC_RULES) => {
  const value = (BASIC_RULES[id] as { value: unknown }).value;
  if (!isSupported(value as never)) throw new Error(`${id} is not supported`);
  return value as Parameters<typeof parseValue>[0];
};

describe("setting values at the CLI (C6, C8, O6)", () => {
  it("read on/off as booleans, and nothing else", () => {
    const on = rule("channel.on");
    expect([parseValue(on, "on"), parseValue(on, "off")]).toEqual([true, false]);
    for (const text of ["ON", "true", "1", "o", ""]) expect(parseValue(on, text), text).toBeUndefined();
    expect([valueJson(on, true), valueText(on, false)]).toEqual([true, "off"]);
  });

  it("read decimal numbers as their canonical decimal text, and exact named values only", () => {
    const fader = rule("channel.fader");
    expect(parseValue(fader, "-6")).toEqual({ decimal: "-6" });
    expect(parseValue(fader, "-15.005")).toEqual({ decimal: "-15.005" });
    expect(parseValue(fader, "007")).toEqual({ decimal: "7" });
    expect(parseValue(fader, "1.50")).toEqual({ decimal: "1.5" });
    // Negative zero is zero (C6).
    expect([parseValue(fader, "-0"), parseValue(fader, "-0.00")]).toEqual([{ decimal: "0" }, { decimal: "0" }]);
    // Digits a number would not keep stay, so the range check and rounding see them (W2).
    expect(parseValue(fader, "10.0000000000000001")).toEqual({ decimal: "10.0000000000000001" });
    expect(parseValue(fader, "9".repeat(309))).toEqual({ decimal: "9".repeat(309) });
    expect(parseValue(fader, "-inf")).toBe("-inf");
    for (const text of ["+1", "1e3", "5e-1", "1.", ".5", "1,000", "６", "-6dB", "NaN", "Infinity", "-Inf", "inf", "", " 1"]) {
      expect(parseValue(fader, text), text).toBeUndefined();
    }
  });

  it("show numbers with their O6 state and unit, and a named value as its state", () => {
    const fader = rule("channel.fader");
    expect(valueJson(fader, -6)).toEqual({ value: -6, state: "finite", unit: "dB" });
    // A decimal value is a JSON number with every digit of its text.
    expect(JSON.stringify(valueJson(fader, decimalValue("0.50000000000000001")))).toBe('{"value":0.50000000000000001,"state":"finite","unit":"dB"}');
    expect(JSON.stringify(valueJson(fader, decimalValue("-15")))).toBe('{"value":-15,"state":"finite","unit":"dB"}');
    expect([valueText(fader, decimalValue("10.0000000000000001")), valueText(rule("channel.pan"), decimalValue("-0.5"))]).toEqual(["10.0000000000000001 dB", "-0.5"]);
    expect([sameValue(decimalValue("1.50"), decimalValue("1.5")), sameValue(decimalValue("1"), decimalValue("1.5")), sameValue(true, true)]).toEqual([true, false, true]);
    expect(valueJson(fader, "-inf")).toEqual({ value: null, state: "negative_infinity", unit: "dB" });
    expect([valueText(fader, -15.01), valueText(fader, "-inf")]).toEqual(["-15.01 dB", "-inf dB"]);
    expect(valueJson(rule("channel.pan"), -63)).toEqual({ value: -63, state: "finite", unit: null });
    expect(valueText(rule("channel.pan"), 0)).toBe("0");
    expect([parseValue(rule("channel.polarity"), "inverted"), parseValue(rule("channel.polarity"), "Inverted")]).toEqual(["inverted", undefined]);
  });
});

describe("the setting commands (K35, F03-H)", () => {
  it("bind get and set of the four basic channel controls, with their required arguments", () => {
    for (const path of ["on", "fader", "pan", "polarity"].map((name) => ["channel", name])) {
      expect(settingCommandOf([...path, "get"])?.verb).toBe("get");
      expect(parse([...path, "get"], "one-shot")).toMatchObject({ kind: "error" });
      expect(parse([...path, "set", "--channel", "1"], "one-shot")).toMatchObject({ kind: "error" });
    }
    expect(settingCommandOf(["channel", "mute", "get"])).toBeUndefined();
    expect(parse(["channel", "fader", "set", "--channel", "1", "--value=-6"], "one-shot")).toMatchObject({ kind: "command" });
  });

  it("take --side only where a side exists, and --dry-run only from the shell", () => {
    expect(parse(["channel", "polarity", "get", "--channel", "5", "--side", "left"], "one-shot")).toMatchObject({ kind: "command" });
    expect(parse(["channel", "fader", "get", "--channel", "5", "--side", "left"], "one-shot")).toMatchObject({ kind: "error" });
    expect(parse(["channel", "fader", "set", "--channel", "1", "--value", "0", "--dry-run"], "one-shot")).toMatchObject({ kind: "command" });
    expect(parse(["channel", "fader", "set", "--channel", "1", "--value", "0", "--dry-run"], "console")).toMatchObject({ kind: "error" });
    expect(parse(["channel", "fader", "get", "--channel", "1", "--dry-run"], "one-shot")).toMatchObject({ kind: "error" });
  });

  it("select a device and choose JSON only where the line may (D13, O8)", () => {
    const get = ["channel", "on", "get", "--channel", "1"];
    expect(parse([...get, "--device", "x"], "one-shot")).toMatchObject({ kind: "command" });
    expect(parse([...get, "--device", "x"], "console")).toMatchObject({ kind: "error" });
    expect(parse([...get, "--device", "x"], "command-file")).toMatchObject({ kind: "error" });
    expect(parse([...get, "--json"], "console")).toMatchObject({ kind: "command" });
    expect(parse([...get, "--json"], "command-file")).toMatchObject({ kind: "error" });
    expect(renderHelp(["channel", "on", "get"], "console")).not.toContain("--device");
    expect(renderHelp(["channel", "on", "get"], "command-file")).not.toContain("--json");
  });

  it("name a stereo channel by its first number in help", () => {
    const help = renderHelp(["channel", "fader", "get"], "one-shot");
    expect(help).toContain("5 (CH 5/6)");
    expect(help).toContain("3 (CH 3/4)");
    expect(renderHelp(["channel", "pan", "set"], "one-shot")).toContain("PAN/BAL mode");
  });
});

/** A setting's supported value rule, at `band` for a band setting. */
const ruleAt = (id: SettingId, band?: string) => {
  const value = valueRuleOf(id, band);
  if (!isSupported(value)) throw new Error(`${id} is not supported`);
  return value;
};

describe("the channel processing values (F04)", () => {
  it("read a stopped value as decimal text and its named value exactly, and show it with its unit", () => {
    const ratio = ruleAt("channel.comp.ratio");
    expect([parseValue(ratio, "4"), parseValue(ratio, "inf")]).toEqual([{ decimal: "4" }, "inf"]);
    for (const text of ["Infinity", "INF", "4:1", "", "-inf"]) expect(parseValue(ratio, text), text).toBeUndefined();
    // O6 (F04-D-B): an infinite ratio is null with its state; a finite one a number; people read N:1 and inf.
    expect(valueJson(ratio, "inf")).toEqual({ value: null, state: "positive_infinity", unit: "ratio" });
    expect(JSON.stringify(valueJson(ratio, decimalValue("4")))).toBe('{"value":4,"state":"finite","unit":"ratio"}');
    expect([valueText(ratio, 4), valueText(ratio, "inf")]).toEqual(["4:1", "inf"]);
    const attack = ruleAt("channel.gate.attack");
    expect([valueJson(attack, 0.092), valueText(attack, 0.092)]).toEqual([{ value: 0.092, state: "finite", unit: "ms" }, "0.092 ms"]);
    expect(valueText(ruleAt("channel.eq.one-knob.level"), 50)).toBe("50%");
    // A grid's named value keeps its unit for people, as before.
    expect(valueText(ruleAt("channel.gate.range"), "-inf")).toBe("-inf dB");
  });

  it("read a preset number as decimal text for urx-device to take as a whole number, and show it with no unit", () => {
    const preset = ruleAt("channel.ssmcs.preset");
    expect([parseValue(preset, "7"), parseValue(preset, "07"), parseValue(preset, "7.5")]).toEqual([{ decimal: "7" }, { decimal: "7" }, { decimal: "7.5" }]);
    expect(parseValue(preset, "01 AK Bass")).toBeUndefined();
    expect([valueJson(preset, 7), valueText(preset, 7)]).toEqual([{ value: 7, state: "finite", unit: null }, "7"]);
  });

  it("read a routing-source token some model has, or none, and nothing else", () => {
    const key = ruleAt("channel.ducker.key-source");
    // channel-4 is URX44's and URX44V's: urx-device refuses it on URX22 as one the model lacks.
    expect([parseValue(key, "mix-1"), parseValue(key, "none"), parseValue(key, "channel-4")]).toEqual(["mix-1", "none", "channel-4"]);
    for (const text of ["mix-3", "channel-6", "channel-12", "MIX-1", "", "bogus"]) expect(parseValue(key, text), text).toBeUndefined();
    expect([valueJson(key, "none"), valueText(key, "stereo")]).toEqual(["none", "stereo"]);
  });

  it("take each band's rule of a band setting, and none at a band without the setting", () => {
    expect(ruleAt("channel.eq.band.type", "low")).toEqual({ kind: "choice", choices: ["peaking", "shelving", "hpf"] });
    expect(ruleAt("channel.eq.band.type", "high")).toEqual({ kind: "choice", choices: ["peaking", "shelving", "lpf"] });
    for (const band of ["low-mid", "high-mid", "mid", undefined]) expect(valueRuleOf("channel.eq.band.type", band), String(band)).toBeUndefined();
    // A setting with one rule for every band takes it whatever the band.
    expect(valueRuleOf("channel.eq.band.gain", "low-mid")).toBe(valueRuleOf("channel.eq.band.gain"));
    expect([isSupportedSetting("channel.eq.band.type"), isSupportedSetting("knob.assignment")]).toEqual([true, false]);
  });

  it("bind every channel processing setting but SSMCS's internal Threshold and Makeup (F04-M-A)", () => {
    const processing = (Object.keys(settingDefinitions) as SettingId[]).filter((id) => /^channel\.(processing-mode|hpf|gate|comp|eq|ssmcs|ducker)(\.|$)/.test(id));
    const bound = new Set(SETTING_BINDINGS.map((each) => each.setting));
    expect(processing.filter((id) => !bound.has(id)).sort()).toEqual(["channel.ssmcs.internal-makeup", "channel.ssmcs.internal-threshold"]);
    expect(processing.filter((id) => bound.has(id))).toHaveLength(54);
  });

  it("write each value's help from its rule: its range, step or steps, named value and each band's", () => {
    expect(settingValueHelp("channel.comp.ratio")).toEqual({
      value: "A ratio (the N of N:1) from 1 to 500, set to the nearest of its 120 steps (a tie goes to the lower value), or inf",
      placeholder: "<N>|inf",
    });
    // HPF's write window, narrower than what a read takes (F04-S-A).
    expect(settingValueHelp("channel.hpf.frequency").value).toBe("A value from 40 Hz to 120 Hz, set to the nearest of its 20 steps (a tie goes to the lower value)");
    expect(settingValueHelp("channel.gate.range")).toEqual({
      value: "A value from -72 dB to 0 dB, set to the nearest 0.01 dB (a tie goes to the lower value), or -inf",
      placeholder: "<dB>|-inf",
    });
    expect(settingValueHelp("channel.ssmcs.comp-drive").value).toBe("A value from 0 to 10, set to the nearest 0.05 (a tie goes to the lower value)");
    expect(settingValueHelp("channel.ducker.threshold").value).toBe("A value from -60 dB to 0 dB, set to the nearest 1 dB (a tie goes to the lower value)");
    expect(settingValueHelp("channel.eq.band.type")).toEqual({
      value: "On the low band, peaking, shelving or hpf; on the high band, peaking, shelving or lpf. The low-mid and high-mid bands have none",
      placeholder: "peaking|shelving|hpf|lpf",
    });
    expect(settingValueHelp("channel.ssmcs.preset").value).toMatch(/^A preset number from 1 to 34: 1 01 Basic, 2 02 Color, .*, 7 01 AK Bass, /);
    expect(settingValueHelp("channel.ducker.key-source").value).toBe(
      "none, stereo, mix-1, mix-2 or channel-N, where N is a channel: 1, 2, 3, 5, 7, 9 on URX22; 1, 2, 3, 4, 5, 7, 9, 11 on URX44; 1, 2, 3, 4, 5, 7, 9, 11 on URX44V",
    );
  });

  it("take --band only on a band setting, as one of its bands, and name the channels a setting has", () => {
    expect(parse(["channel", "eq", "band", "gain", "get", "--channel", "1", "--band", "high-mid"], "one-shot").kind).toBe("command");
    expect(parse(["channel", "eq", "band", "gain", "get", "--channel", "1"], "one-shot").kind).toBe("error");
    expect(parse(["channel", "eq", "on", "get", "--channel", "1", "--band", "low"], "one-shot").kind).toBe("error");
    expect(parse(["channel", "comp", "ratio", "get", "--channel", "1", "--side", "left"], "one-shot").kind).toBe("error");
    expect(renderHelp(["channel", "ssmcs", "eq", "band", "q", "set"], "one-shot")).toContain("--band low|mid|high");
    expect(renderHelp(["channel", "comp", "on", "get"], "one-shot")).toContain("The channel number of a mono channel: 1, 2 on URX22; 1, 2, 3, 4 on URX44; 1, 2, 3, 4 on URX44V. A stereo channel does not have this setting");
    expect(renderHelp(["channel", "ducker", "on", "get"], "one-shot")).toContain("The channel number of a stereo channel: 3 (CH 3/4), 5 (CH 5/6), 7 (CH 7/8), 9 (CH 9/10) on URX22;");
    // A setting both kinds have keeps the whole list.
    expect(renderHelp(["channel", "eq", "on", "get"], "one-shot")).toContain("The channel number: 1, 2 mono and 3 (CH 3/4)");
    // SSMCS's internal fields have no command (F04-M-A).
    expect(parse(["channel", "ssmcs", "internal-threshold", "get", "--channel", "1"], "one-shot").kind).toBe("error");
  });
});

describe("the physical inputs and source gain (F02-B, F03-G)", () => {
  it("write the value and target help from the shared rules: the range, the jacks and the sources", () => {
    expect(settingValueHelp("input.gain")).toEqual({ value: "A value from -8 dB to 70 dB, set to the nearest 1 dB (a tie goes to the lower value)", placeholder: "<dB>" });
    expect(settingValueHelp("source.gain").value).toBe("A value from -24 dB to 24 dB, set to the nearest 1 dB (a tie goes to the lower value)");
    expect(renderHelp(["input", "gain", "set"], "one-shot")).toContain("--input <n>           The number of a physical MIC/LINE input jack: 1, 2 on URX22; 1, 2, 3, 4 on URX44 and URX44V\n");
    // HI-Z names only the jacks that have it (F02-B).
    expect(renderHelp(["input", "hi-z", "get"], "one-shot")).toContain(
      "The number of a physical MIC/LINE input jack that has this setting: 2 on URX22; 3, 4 on URX44 and URX44V. Another jack does not have it\n",
    );
    const sources =
      "The input source: aux, usb-daw-1-2, usb-daw-3-4, usb-daw-5-6, usb-daw-7-8, usb-daw-9-10, usb-main-a, usb-main-b, usb-main-c and usb-sub on every model; sd-playback and usb-daw-11-12 on URX44 and URX44V; hdmi on URX44V";
    expect(renderHelp(["source", "gain", "get"], "one-shot")).toContain(`--source <source>     ${sources}\n`);
    // A write names the sources and models its write is defined for (F03-G).
    expect(renderHelp(["source", "gain", "set"], "one-shot")).toContain(
      `--source <source>     ${sources}. A write is defined for aux, usb-daw-1-2, usb-daw-3-4, usb-daw-5-6, usb-daw-7-8, usb-daw-9-10, usb-main-a, usb-main-b, usb-main-c and usb-sub on every model; sd-playback and usb-daw-11-12 on URX44 and URX44V; hdmi on URX44V; a write to another source, or on another model, is refused as unsupported\n`,
    );
  });

  it("give a read-only setting a get command and no set (F02-B)", () => {
    expect(settingCommandOf(["input", "clip-safe-active", "get"])?.verb).toBe("get");
    expect(settingCommandOf(["input", "clip-safe-active", "set"])).toBeUndefined();
    expect(parse(["input", "clip-safe-active", "set", "--input", "1", "--value", "on"], "one-shot").kind).toBe("error");
    expect(renderHelp(["input"], "one-shot")).not.toContain("clip-safe-active set");
    // A writable one keeps both.
    expect(settingCommandOf(["input", "clip-safe", "set"])?.verb).toBe("set");
  });

  it("take --input on a jack setting and --source on a source setting, and no channel", () => {
    expect(parse(["input", "gain", "get", "--input", "1"], "one-shot").kind).toBe("command");
    expect(parse(["input", "gain", "get", "--channel", "1"], "one-shot").kind).toBe("error");
    expect(parse(["source", "gain", "get", "--source", "aux"], "one-shot").kind).toBe("command");
    expect(parse(["source", "gain", "get", "--input", "1"], "one-shot").kind).toBe("error");
  });
});

describe("the channel source, pair, name, color and Rec Point settings (F03-I, F03-J, F03-K, F03-R)", () => {
  it("read and show a selector's token, refusing a token the rule does not name", () => {
    const source = valueRuleOf("channel.source") as Parameters<typeof parseValue>[0];
    expect(parseValue(source, "usb-daw-12")).toBe("usb-daw-12");
    expect(parseValue(source, "none")).toBe("none");
    for (const text of ["aux", "usb-daw-13", "", "None"]) expect(parseValue(source, text), text).toBeUndefined();
    expect(valueJson(source, "hdmi-left")).toBe("hdmi-left");
    expect(valueText(source, "hdmi-left")).toBe("hdmi-left");
  });

  it("take a name's text as it is, and show a name read as text or as a preset (F03-K-A)", () => {
    const name = valueRuleOf("channel.name") as Parameters<typeof parseValue>[0];
    for (const text of ["", " Lead ", "123456789", "a\u0001"]) expect(parseValue(name, text), JSON.stringify(text)).toBe(text);
    expect(valueJson(name, "Lead ")).toBe("Lead ");
    expect(valueJson(name, { kind: "text", text: "" })).toEqual({ value: "", name_kind: "text", preset_index: null });
    expect(valueJson(name, { kind: "preset", presetIndex: "9223372036854775807" })).toEqual({ value: null, name_kind: "preset", preset_index: "9223372036854775807" });
    expect(valueText(name, "")).toBe('""');
    expect(valueText(name, { kind: "text", text: 'a "b" \\ \u001b\u0085' })).toBe('"a \\"b\\" \\\\ \\x1b\\x85"');
    expect(valueText(name, { kind: "preset", presetIndex: "3" })).toBe("Preset name (index 3)");
  });

  it("read a Rec Point with every token either kind of channel takes, and write each kind's help (F03-R)", () => {
    const point = valueRuleOf("channel.rec-point") as Parameters<typeof parseValue>[0];
    for (const text of ["pre-gate", "pre-eq", "pre-fader"]) expect(parseValue(point, text), text).toBe(text);
    expect(parseValue(point, "post-fader")).toBeUndefined();
    expect(settingValueHelp("channel.rec-point")).toEqual({
      value: "On a mono channel, pre-gate, pre-comp, pre-eq, pre-insert-fx or pre-fader; on a stereo channel, pre-eq or pre-fader",
      placeholder: "<value>",
    });
  });

  it("write the help of the input ports, names, colors and pairs from the shared definitions", () => {
    expect(settingValueHelp("channel.source").value).toBe(
      "One of none, input-1, input-2, aux-left, aux-right, usb-main-a-left, usb-main-a-right, usb-main-b-left, usb-main-b-right, usb-main-c-left, usb-main-c-right, usb-sub-left, usb-sub-right, usb-daw-1, usb-daw-2, usb-daw-3, usb-daw-4, usb-daw-5, usb-daw-6, usb-daw-7, usb-daw-8, usb-daw-9 and usb-daw-10 on every model; input-3, input-4, sd-playback-left, sd-playback-right, usb-daw-11 and usb-daw-12 on URX44 and URX44V; hdmi-left and hdmi-right on URX44V",
    );
    expect(settingValueHelp("channel.name")).toEqual({
      value: "A name of up to 8 characters (Unicode code points), sent exactly as given, its spaces included; an empty value sets an empty name, and a control character is refused",
      placeholder: "<name>",
    });
    expect(settingValueHelp("channel.color")).toEqual({ value: "blue, orange, yellow, purple, cyan, magenta, red, green, light-green, white or off", placeholder: "<value>" });
    expect(renderHelp(["channel", "pan-mode", "set"], "one-shot")).toContain(
      "The first channel of a mono pair: 1 (CH 1/2) on URX22; 1 (CH 1/2), 3 (CH 3/4) on URX44 and URX44V. The pair's second channel, and a stereo channel, do not have this setting\n",
    );
    // A side setting names both kinds of channel (F03-I-A, and the polarity of F03-H).
    for (const path of [["channel", "source", "get"], ["channel", "polarity", "get"]]) {
      expect(renderHelp(path, "one-shot"), path.join(" ")).toContain("--channel <n>         The channel number: 1, 2 mono and 3 (CH 3/4)");
    }
  });

  it("give the pair link and mode get and set commands, say a change can change the pair's other settings, and refuse a side on a pair (F03-J-B)", () => {
    expect(settingCommandOf(["channel", "stereo-link", "get"])?.verb).toBe("get");
    expect(settingCommandOf(["channel", "stereo-link", "set"])?.verb).toBe("set");
    for (const setting of ["stereo-link", "pan-mode"]) {
      expect(renderHelp(["channel", setting, "set"], "one-shot"), setting).toContain("a change can change other settings of the pair on the device");
    }
    expect(settingCommandOf(["channel", "pan-mode", "set"])?.verb).toBe("set");
    expect(parse(["channel", "pan-mode", "get", "--channel", "1", "--side", "left"], "one-shot").kind).toBe("error");
    expect(parse(["channel", "source", "get", "--channel", "5", "--side", "left"], "one-shot").kind).toBe("command");
  });
});

describe("the sends and buses (F05-S, F05-B)", () => {
  it("write the --source and --destination help of a send from the shared channel lists and routes (F05-S-A)", () => {
    expect(renderHelp(["send", "on", "get"], "one-shot")).toContain(
      "The send's source: channel-N, a channel by its number (a stereo channel by its first): N is 1, 2, 3, 5, 7, 9 on URX22; 1, 2, 3, 4, 5, 7, 9, 11 on URX44 and URX44V; or fx-1 or fx-2, an FX return\n",
    );
    // The routes a setting has: a send pan has none to FX.
    expect(renderHelp(["send", "pan", "get"], "one-shot")).toContain(
      "This setting has the sends from a mono channel to mix-1 or mix-2, a stereo channel to mix-1 or mix-2 and fx-1 or fx-2 to mix-1 or mix-2; another send is refused as unsupported\n",
    );
    // A write list from each route's gate: every route of a send level writes on every model (F03-G).
    expect(renderHelp(["send", "level", "set"], "one-shot")).toContain(
      "A write is defined for a mono channel to mix-1 or mix-2, a stereo channel to mix-1 or mix-2, a mono channel to fx-1 or fx-2, a stereo channel to fx-1 or fx-2 and fx-1 or fx-2 to mix-1 or mix-2 on every model; a write to another send, or on another model, is refused as unsupported\n",
    );
    expect(renderHelp(["send", "tap", "set"], "one-shot")).toContain(
      "A write is defined for a mono channel to mix-1 or mix-2, a stereo channel to mix-1 or mix-2 and fx-1 or fx-2 to mix-1 or mix-2 on every model;",
    );
  });

  it("write the --bus help from the buses a setting has and the buses its write is defined for (F05-B-A)", () => {
    expect(renderHelp(["bus", "on", "get"], "one-shot")).toContain(
      "--bus <bus>           The bus, one this setting has: stereo, mix-1, mix-2, fx-1, fx-2, monitor-1 or monitor-2; another bus is refused as unsupported\n",
    );
    expect(renderHelp(["bus", "name", "set"], "one-shot")).toContain(
      "The bus, one this setting has: stereo, mix-1, mix-2, fx-1, fx-2 or stream; another bus is refused as unsupported. A write is defined for stereo, mix-1, mix-2, fx-1, fx-2 and stream on every model; a write to another bus, or on another model, is refused as unsupported\n",
    );
    expect(renderHelp(["bus", "pan-link", "get"], "one-shot")).toContain("one this setting has: mix-1 or mix-2;");
  });

  it("give the MIX type a get and a set command, and take --bus and the send's pair only on their settings", () => {
    expect(settingCommandOf(["bus", "type", "set"])?.verb).toBe("set");
    expect(settingCommandOf(["bus", "type", "get"])?.verb).toBe("get");
    // A MIX type change resets the bus's sends on the device: the set's help says so.
    expect(renderHelp(["bus", "type", "set"], "one-shot")).toContain("vari or fixed. A change can reset the sends to the bus on the device\n");
    expect(parse(["send", "on", "get", "--source", "channel-1", "--destination", "mix-1"], "one-shot").kind).toBe("command");
    expect(parse(["send", "on", "get", "--source", "channel-1"], "one-shot").kind).toBe("error");
    expect(parse(["bus", "on", "get", "--bus", "stereo", "--side", "left"], "one-shot").kind).toBe("error");
    expect(parse(["channel", "stereo-assign", "get", "--channel", "1"], "one-shot").kind).toBe("command");
  });
});

describe("the Insert-FX and FX return types (F06-I, F06-F)", () => {
  it("list a target's own effects with the catalog limits, and each FX bus's own menu", () => {
    expect(settingValueHelp("channel.insert-fx.type").value).toBe(
      "none, clean, crunch, lead, drive, pitch-fix, compander-h or compander-s; limits from the definitions, not checked before a write: clean, crunch, lead and drive up to 96 kHz, not on a stereo-linked pair, sharing the device-wide input amp slot; pitch-fix up to 48 kHz, not on a stereo-linked pair, sharing the device-wide input pitch slot; compander-h and compander-s up to 96 kHz, sharing the device-wide input compander slot",
    );
    expect(settingValueHelp("bus.insert-fx.type").value).toBe(
      "none, compander-h, compander-s or multi-band-comp; limits from the definitions, not checked before a write: compander-h, compander-s and multi-band-comp up to 96 kHz, sharing the device-wide output dynamics slot",
    );
    expect(settingValueHelp("bus.fx.type")).toEqual({
      value:
        "On fx-1, rev-x-hall, rev-x-room, rev-x-plate, mono-delay or ping-pong; on fx-2, rev-r3-hall, rev-r3-room, rev-r3-plate, mono-delay or ping-pong; limits from the definitions, not checked before a write: rev-r3-hall, rev-r3-room, rev-r3-plate, mono-delay and ping-pong up to 96 kHz",
      placeholder: "<value>",
    });
    // A selector without limits keeps its list alone.
    expect(settingValueHelp("channel.rec-point").value).not.toContain("limits");
  });

  it("read every effect either FX bus has, and no none (F06-F-A)", () => {
    const type = valueRuleOf("bus.fx.type") as Parameters<typeof parseValue>[0];
    for (const text of ["rev-x-hall", "rev-r3-hall", "ping-pong"]) expect(parseValue(type, text), text).toBe(text);
    expect(parseValue(type, "none")).toBeUndefined();
    const insert = valueRuleOf("channel.insert-fx.type") as Parameters<typeof parseValue>[0];
    expect(parseValue(insert, "none")).toBe("none");
    expect(parseValue(insert, "multi-band-comp")).toBe("multi-band-comp");
  });
});

describe("the FX return parameters (F06-F, F06-V)", () => {
  it("read each parameter with its effect's rule, and a REV-X Reverb Time as decimal text in seconds", () => {
    const time = effectValueRuleOf("bus.fx.parameter", "rev-x-hall", "reverb-time") as Parameters<typeof parseValue>[0];
    expect(JSON.parse(JSON.stringify(valueJson(time, parseValue(time, "1.25"))))).toEqual({ value: 1.25, state: "finite", unit: "s" });
    expect(valueText(time, parseValue(time, "1.25"))).toBe("1.25 s");
    const hpf = effectValueRuleOf("bus.fx.parameter", "mono-delay", "hpf") as Parameters<typeof parseValue>[0];
    expect(parseValue(hpf, "thru")).toBe("thru");
    expect(valueText(hpf, "thru")).toBe("thru");
    expect(valueJson(hpf, "thru")).toEqual({ value: null, state: "thru", unit: "Hz" });
    // A parameter the effect lacks has no rule there.
    expect(effectValueRuleOf("bus.fx.parameter", "mono-delay", "room-size")).toBeUndefined();
    expect(effectValueRuleOf("bus.fx.parameter", "reverb", "bpm")).toBeUndefined();
  });

  it("write the --effect, --parameter and --value help from the shared effects", () => {
    const help = renderHelp(["bus", "fx", "parameter", "set"], "one-shot");
    expect(help).toContain("rev-x-hall, rev-x-room and rev-x-plate on fx-1; rev-r3-hall, rev-r3-room and rev-r3-plate on fx-2; mono-delay and ping-pong on fx-1 and fx-2.");
    expect(help).toContain("delay-time, feedback, hi-ratio, hpf, lpf, sync, bpm, note for mono-delay and ping-pong");
    expect(help).toContain("reverb-time, a value from 0.103 s to 31 s on rev-x-hall, 0.152 s to 45.3 s on rev-x-room and 0.176 s to 52 s on rev-x-plate");
    expect(help).toContain("bpm, a value from 25 bpm to 300 bpm, set to the nearest 1 bpm (a tie goes to the lower value)");
    // FX 2's rate ceiling, from the FX type's limits, on reads and writes alike.
    for (const verb of ["get", "set"]) {
      expect(renderHelp(["bus", "fx", "parameter", verb], "one-shot"), verb).toContain(
        "The FX bus: fx-1 or fx-2; another bus is refused as unsupported; limits from the definitions, not checked before a read or write: fx-2 up to 96 kHz\n",
      );
    }
  });
});

describe("the Insert-FX parameters (F06-P-A, F06-G-A, F06-T-A, F06-M-A)", () => {
  it("read each parameter with its effect's rule, the input's and the output's apart", () => {
    const coarse = effectValueRuleOf("channel.insert-fx.parameter", "pitch-fix", "coarse") as Parameters<typeof parseValue>[0];
    expect(JSON.parse(JSON.stringify(valueJson(coarse, parseValue(coarse, "-12"))))).toEqual({ value: -12, state: "finite", unit: "semitone" });
    const gate = effectValueRuleOf("channel.insert-fx.parameter", "clean", "gate") as Parameters<typeof parseValue>[0];
    expect([parseValue(gate, "on"), valueText(gate, false)]).toEqual([true, "off"]);
    // A parameter the effect lacks, and an effect the domain lacks, have no rule.
    expect(effectValueRuleOf("channel.insert-fx.parameter", "clean", "gain")).toBeUndefined();
    expect(effectValueRuleOf("channel.insert-fx.parameter", "multi-band-comp", "attack")).toBeUndefined();
    expect(effectValueRuleOf("bus.insert-fx.parameter", "multi-band-comp", "attack")).toBeDefined();
  });

  it("write the holder, effect, parameter and band help from the shared domains, and the shared-engine notes on every verb", () => {
    const set = renderHelp(["channel", "insert-fx", "parameter", "set"], "one-shot");
    expect(set).toContain("Usage: urx channel insert-fx parameter set --channel <n> --effect <effect> --parameter <parameter> --value <value> [--device <device-id>]");
    expect(set).not.toContain("--band");
    expect(set).toContain("The number of the mono channel whose Insert-FX holds the effect: 1, 2 on URX22; 1, 2, 3, 4 on URX44 and URX44V. A stereo channel does not have this setting\n");
    expect(set).toContain("The effect the holder is expected to select: clean, crunch, lead, drive, pitch-fix, compander-h or compander-s; multi-band-comp is refused as unsupported.");
    expect(set).toContain("threshold, ratio, attack, release, gain, width for compander-h and compander-s;");
    const read = renderHelp(["bus", "insert-fx", "parameter", "get"], "one-shot");
    expect(read).toContain("Usage: urx bus insert-fx parameter get --bus <bus> --effect <effect> --parameter <parameter> [--band low|mid|high] [--device <device-id>]");
    expect(read).toContain("The band: low, mid or high, required for attack, threshold, ratio, gain and bypass of multi-band-comp; another parameter takes none, and a band given to one is refused as invalid\n");
    expect(read).toContain("The bus whose Insert-FX holds the effect: stereo, mix-1 or mix-2; another bus is refused as unsupported\n");
    for (const verb of ["get", "set", "watch"]) {
      const channel = renderHelp(["channel", "insert-fx", "parameter", verb], "one-shot");
      expect(channel, verb).toContain("A write changes the value for every input that holds the engine.\n");
      expect(channel, verb).toContain("the unit processed only the input of the channel that selected it last, and sent the result on both channels;");
      expect(channel, verb).toContain("Guitar's mod-speed and mod-depth act on the vibrato (modulation vib);");
      expect(channel, verb).toContain("Pitch Fix: midi-enable and midi-realtime each write their own switch.");
      const bus = renderHelp(["bus", "insert-fx", "parameter", verb], "one-shot");
      expect(bus, verb).toContain("one gain write to the Compander that stereo and mix-1 both selected lowered the output of both.\n");
      expect(bus, verb).toContain("Multi-band compressor: enabling one-knob-on changes the other parameter values on the device,");
      expect(bus, verb).toContain("disabling one-knob-on does not restore the previous values. The CLI sends writes to other parameters whether one-knob-on is enabled or disabled.");
      for (const text of [channel, bus]) expect(text, verb).toContain("a parameter that belongs only to another effect is rejected as unsupported");
    }
    // A value's help, each effect's parameters with their own rules.
    expect(set).toContain("For pitch-fix: coarse, ");
    expect(parse(["channel", "insert-fx", "parameter", "get", "--channel", "1", "--effect", "clean"], "one-shot").kind).toBe("error");
  });
});

describe("the output EQ, delay, MONITOR, PHONES and CUE settings (F07, F08)", () => {
  it("write the --bus help from each band's write gate, the --output help, and no target for a device-wide setting", () => {
    expect(renderHelp(["bus", "peq", "band", "gain", "set"], "one-shot")).toContain(
      "The bus, one this setting has: stereo, mix-1 or mix-2; another bus is refused as unsupported. A write is defined for stereo, mix-1 and mix-2 on every model (at one band or more);",
    );
    expect(renderHelp(["output", "level", "set"], "one-shot")).toContain(
      "--output <output>     The output, one this setting has: phones-1 and phones-2 on every model; another output is refused as unsupported. A write is defined for phones-1 and phones-2 on every model;",
    );
    expect(renderHelp(["cue", "mode", "set"], "one-shot")).toContain("Usage: urx cue mode set --value mix|last [--device <device-id>]");
    expect(parse(["cue", "mode", "get"], "one-shot").kind).toBe("command");
    expect(parse(["bus", "geq", "on", "get", "--bus", "stereo"], "one-shot").kind).toBe("error");
    // An EQ type writes on every bus (F03-G), and its set says what a change does on the device.
    expect(settingCommandOf(["bus", "eq", "type", "set"])?.verb).toBe("set");
    expect(renderHelp(["bus", "eq", "type", "set"], "one-shot")).toContain(
      "Selecting another type can turn the bus's EQ off and reset its PEQ 1-knob level on the device, and selecting flex12-geq on a MIX bus can turn its GEQ link off; a rate above flex12-geq's limit reverts the bus to PEQ and clears its GEQ values\n",
    );
  });

  it("say on a GEQ write, and only there, that the bus's EQ type is read first and must be flex12-geq (F07-G-A)", () => {
    for (const path of [["bus", "geq", "on"], ["bus", "geq", "link"], ["bus", "geq", "limit"]]) {
      expect(renderHelp([...path, "set"], "one-shot"), path.join(" ")).toContain(
        "A write, and its dry run, first reads the bus's EQ type and is refused (precondition_failed) unless it is flex12-geq; `bus eq type get --bus <bus>` reads it",
      );
      expect(renderHelp([...path, "get"], "one-shot"), path.join(" ")).not.toContain("flex12-geq");
    }
    expect(renderHelp(["bus", "eq", "on", "set"], "one-shot")).not.toContain("flex12-geq");
  });
});

describe("the routing sources and GEQ gain (F07-R, F08-M, F07-G)", () => {
  it("write each output's and bus's source pair help, the outputs and buses alike named together, and say what a read gives (F07-R-B)", () => {
    const output = settingValueHelp("output.source-pair").value;
    expect(output).toMatch(/^One source for both sides, written left then right: /);
    expect(output).toContain("A write takes on main, usb-main-a, usb-main-b, usb-main-c and usb-sub: none, stereo, stream, mix-1, mix-2, monitor-1, monitor-2, channel-1, channel-2, channel-1-2, channel-3, channel-5, channel-7 and channel-9 on URX22; ");
    // LINE is on URX44 and URX44V only.
    expect(output).toMatch(/; on line: [^;]* on URX44 and URX44V; another source is refused as unsupported/);
    // STREAMING takes STEREO and MIX 1/2; each MONITOR every source but itself, so the two are given apart.
    const bus = settingValueHelp("bus.source-pair").value;
    expect(bus).toContain("on stream: stereo, mix-1 and mix-2 on every model; ");
    expect(bus).toMatch(/on monitor-1: none, stereo, stream, mix-1, mix-2, monitor-2, channel-1, /);
    expect(bus).toMatch(/on monitor-2: none, stereo, stream, mix-1, mix-2, monitor-1, channel-1, /);
    expect(output).toMatch(/A read gives split where the two sides form no source in order$/);
    expect(renderHelp(["output", "source", "get"], "one-shot")).toContain("main, usb-main-a, usb-main-b, usb-main-c and usb-sub on every model; line on URX44 and URX44V;");
    expect(renderHelp(["output", "source", "set"], "one-shot")).toContain("One source for both sides, written left then right");
  });

  it("write the GEQ gain help from the Limits, and STEREO's one writable band on set only (F07-G-A)", () => {
    expect(settingValueHelp("bus.geq.gain").value).toBe(
      "A gain in steps of 0.5 dB within the side's Limit: -15 dB to 15 dB under plus-minus-15, -12 dB to 12 dB under plus-minus-12, -6 dB to 6 dB under plus-minus-6 and -24 dB to 0 dB under minus-24-to-0. A write, and its dry run, first reads the bus's EQ type, refused (precondition_failed) unless it is flex12-geq, then the side's Limit, a value outside it being invalid; `bus geq limit get` reads the Limit",
    );
    expect(renderHelp(["bus", "geq", "gain", "set"], "one-shot")).toContain("or 20000; on stereo, a write is defined at 20 only, another band being refused as unsupported\n");
    expect(renderHelp(["bus", "geq", "gain", "get"], "one-shot")).not.toContain("a write is defined at");
  });
});

describe("the oscillator, device, integration, panel, scene and recorder settings (F09, F11 to F16)", () => {
  it("write a numeric set's members, a consecutive set as a range, and a flag as on or off", () => {
    expect(settingValueHelp("device.sample-rate").value).toMatch(/^Exactly 44100 Hz, 48000 Hz, 88200 Hz, 96000 Hz, 176400 Hz or 192000 Hz, with no rounding to the nearest$/);
    expect(settingValueHelp("device.time-zone-index").value).toBe("A whole number from 0 to 153");
    const flag = valueRuleOf("integration.active") as Parameters<typeof parseValue>[0];
    expect(valueText(flag, true)).toBe("on");
    expect(parseValue(flag, "on")).toBeUndefined();
  });

  it("take an element's token as given, and say what a read gives (F13-L-B)", () => {
    const selection = valueRuleOf("panel.stereo-selection") as Parameters<typeof parseValue>[0];
    // The token as given: urx-device maps it on the model, or refuses it.
    expect([parseValue(selection, "channel-3-right"), parseValue(selection, "channel-1"), parseValue(selection, "mix-1"), parseValue(selection, "")]).toEqual(["channel-3-right", "channel-1", "mix-1", ""]);
    expect([valueJson(selection, "unmapped"), valueText(selection, "channel-5-left"), valueText(selection, "stream")]).toEqual(["unmapped", "channel-5-left", "stream"]);
    expect(settingValueHelp("panel.stereo-selection")).toEqual({
      value: "channel-N for a mono channel, channel-N-left or channel-N-right for a fixed stereo channel by its first number, the bus's name for a bus (fx-1, fx-2, stereo, stream, mix-1 or mix-2), or unmapped for a selection that names none of them",
      placeholder: "<element>",
    });
  });

  it("write a panel selection from --channel, --side or --bus, with no --value, and say what a read gives (F13-L-A, F13-L-B)", () => {
    const set = renderHelp(["panel", "stereo-selection", "set"], "one-shot");
    expect(set).toContain("Usage: urx panel stereo-selection set [--channel <n>] [--side left|right] [--bus <bus>] [--device <device-id>] [--json] [--verbose] [--dry-run]\n");
    expect(set).not.toContain("--value");
    expect(set).toContain(
      "--channel <n>         The channel to select. Without --side, a mono channel by its number: 1, 2 on URX22; 1, 2, 3, 4 on URX44 and URX44V. With --side, a fixed stereo channel by its first number: 3, 5, 7, 9 on URX22; 5, 7, 9, 11 on URX44 and URX44V. A stereo channel's second number, a channel the model lacks, a mono channel with --side or a fixed stereo channel without it is refused as invalid\n",
    );
    expect(set).toContain("--side left|right     With --channel, the side of the fixed stereo channel to select\n");
    expect(set).toContain("--bus <bus>           The bus to select, given without --channel or --side: fx-1, fx-2, stereo, stream, mix-1 or mix-2\n");
    expect(set).toContain("\nA write changes the LCD's selection only, no audio setting and no other command's target; an accepted write does not show which page the LCD shows.\n");
    for (const verb of ["get", "watch"]) {
      const read = renderHelp(["panel", "stereo-selection", verb], "one-shot");
      expect(read, verb).toContain(
        "\nA read gives channel-N for a mono channel, channel-N-left or channel-N-right for a fixed stereo channel by its first number, the bus's name for a bus (fx-1, fx-2, stereo, stream, mix-1 or mix-2), or unmapped for a selection that names none of them.\n",
      );
      // A read takes no target: the selection is the unit's one.
      expect(read, verb).not.toContain("--channel");
      expect(read, verb).not.toContain("--bus");
    }
    expect(parse(["panel", "stereo-selection", "get", "--channel", "5"], "one-shot").kind).toBe("error");
    expect(parse(["panel", "stereo-selection", "get", "--bus", "stereo"], "one-shot").kind).toBe("error");
  });

  it("say what a write reads first, and the models a setting is on, from the shared rule (F11-C-A, F11-U-A)", () => {
    expect(renderHelp(["device", "sample-rate", "set"], "one-shot")).toContain(
      "A write, and its dry run, first reads `device follow-usb`, which must be off; then on URX44 and URX44V, `recorder state`, which must be stopped; otherwise it is refused (precondition_failed). A rate change can interrupt audio and USB",
    );
    // Follow USB is written with no recorder prerequisite (F11-C-A): its write reads nothing first.
    expect(renderHelp(["device", "follow-usb", "set"], "one-shot")).not.toContain("first reads");
    expect(renderHelp(["device", "sample-rate", "get"], "one-shot")).not.toContain("first reads");
    expect(renderHelp(["device", "hdmi-hdcp", "get"], "one-shot")).toContain("Read the HDCP of the HDMI input on or off (URX44V only).");
    expect(renderHelp(["device", "date-format", "get"], "one-shot")).toContain("(URX44 and URX44V only).");
    expect(renderHelp(["device", "brightness", "get"], "one-shot")).not.toContain(" only).");
    // An identifier's grammar (F11-U-A) is said where --value is.
    expect(renderHelp(["device", "time-zone-index", "set"], "one-shot")).toContain("A whole number from 0 to 153, as ASCII digits only (leading zeros allowed), with no sign or decimal point\n");
  });

  it("take an optional --side where a bus has none, and a source pair's --side or --track on a read only (F07-R-B)", () => {
    expect(parse(["oscillator", "assign", "get", "--bus", "fx-1"], "one-shot").kind).toBe("command");
    expect(parse(["channel", "source", "get", "--channel", "1"], "one-shot").kind).toBe("command");
    expect(parse(["bus", "geq", "on", "get", "--bus", "stereo"], "one-shot").kind).toBe("error");
    expect(renderHelp(["recorder", "source", "get"], "one-shot")).toContain("--pair <n>            The recorder track pair: 1 to 8, pair p being tracks 2p-1 and 2p, whatever the track count\n");
    expect(renderHelp(["recorder", "source", "get"], "one-shot")).toContain("--track <n>           Read this track's source alone instead of a pair: the recorder track: 1 to 16, whatever the track count; give --pair or --track\n");
    expect(renderHelp(["output", "source", "get"], "one-shot")).toContain("--side left|right     Read this side's source alone instead of the pair; a write takes no side\n");
    for (const [path, target] of [
      [["output", "source"], ["--output", "main"]],
      [["bus", "source"], ["--bus", "stream"]],
      [["recorder", "source"], ["--pair", "1"]],
    ] as const) {
      expect(parse([...path, "get", ...target], "one-shot").kind, path.join(" ")).toBe("command");
      expect(parse([...path, "watch", ...target], "one-shot").kind, path.join(" ")).toBe("command");
      expect(parse([...path, "set", ...target, "--value", "stereo"], "one-shot").kind, path.join(" ")).toBe("command");
    }
    expect(parse(["output", "source", "get", "--output", "main", "--side", "left"], "one-shot").kind).toBe("command");
    expect(parse(["recorder", "source", "watch", "--track", "3"], "one-shot").kind).toBe("command");
    // A write names no side or track.
    expect(parse(["output", "source", "set", "--output", "main", "--side", "left", "--value", "stereo"], "one-shot").kind).toBe("error");
    expect(parse(["bus", "source", "set", "--bus", "stream", "--side", "left", "--value", "stereo"], "one-shot").kind).toBe("error");
    expect(parse(["recorder", "source", "set", "--track", "3", "--value", "stereo"], "one-shot").kind).toBe("error");
  });
});

describe("the source pair help against urx-device (F07-R-B)", () => {
  it("names, for each destination and model, exactly the pairs urx-device writes there", async () => {
    const { previewSetting } = await import("@urx/device-control/operations");
    const { MODELS: models } = await import("@urx/device-control/catalog");
    for (const setting of ["output.source-pair", "bus.source-pair", "recorder.source-pair"] as const) {
      const rule = pairRuleOf(setting) as NonNullable<ReturnType<typeof pairRuleOf>>;
      const help = settingValueHelp(setting).value;
      const writes = help.slice(help.indexOf("A write takes ") + "A write takes ".length, help.indexOf("; another source is refused"));
      // "on KEYS: a, b and c on M1 and M2; d on M3; on KEYS: …", a recorder's keys "track pair 1, 2 … and 8".
      const segments = writes.split(/; (?=on )/).map((segment) => {
        const colon = segment.indexOf(": ");
        const keys = segment.slice("on ".length, colon);
        const groups = segment
          .slice(colon + 2)
          .split("; ")
          .map((group) => {
            const at = group.lastIndexOf(" on ");
            return { tokens: group.slice(0, at).split(/, | and /), on: group.slice(at + " on ".length).split(/, | and /) };
          });
        return { keys: keys.replace(/^track pair /, "").split(/, | and /), groups };
      });
      for (const { key, target, models: present } of pairDestinations(rule)) {
        const segment = segments.find((each) => each.keys.includes(key));
        expect(segment, `${setting} ${key}`).toBeDefined();
        for (const model of models) {
          for (const pair of rule.value.byModel[model] ?? []) {
            let accepted = present.includes(model);
            if (accepted) {
              try {
                previewSetting(model, setting as never, target as never, pair.token as never);
              } catch {
                accepted = false;
              }
            }
            const named = (segment?.groups ?? []).some((group) => group.tokens.includes(pair.token) && (group.on.includes("every model") || group.on.includes(model)));
            expect(named, `${setting} ${key} ${pair.token} on ${model}`).toBe(accepted);
          }
        }
      }
      expect(help).toContain("A read gives split where the two sides form no source in order");
    }
  });
});

describe("the value help of a rule and of an effect parameter (K35, F06-F)", () => {
  it("name a choice of one token as that token alone, and a choice of more with a final or", () => {
    expect(ruleHelp({ kind: "choice", choices: ["thru"] })).toEqual({ value: "thru", placeholder: "thru" });
    expect(ruleHelp({ kind: "choice", choices: ["off", "low", "high"] })).toEqual({ value: "off, low or high", placeholder: "off|low|high" });
  });

  it("give no candidate rules and no effect help for a setting that is no effect parameter", () => {
    expect(effectCandidateRules("channel.fader", "rev-x-hall", "decay")).toEqual([]);
    expect(() => effectValueHelp("channel.fader")).toThrow("channel.fader is not an effect parameter");
    // An effect parameter's candidates: the named parameter of every effect that has it, where no effect is the rule's.
    expect(effectCandidateRules("bus.fx.parameter", "chorus", "reverb-time")).toHaveLength(6);
    expect(effectValueHelp("bus.fx.parameter").value).toMatch(/^The parameter's value\. For rev-x-hall, rev-x-room and rev-x-plate: reverb-time, /);
  });
});
