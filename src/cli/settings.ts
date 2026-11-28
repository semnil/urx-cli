// The setting commands' bindings (K35): each command path before its verb
// names one urx-device setting ID. The CLI owns only the spelling and the help
// text; targets, values, units and ranges come from the shared definitions.

import { MODELS, MONO_CHANNELS, STEREO_CHANNELS, settingDefinitions, type SettingId } from "@urx/device-control/catalog";
import { isSupportedSetting, settingValueHelp } from "../values.js";

export type SettingVerb = "get" | "set";

/** The target arguments a setting takes (C12): a channel, with its side or one of its bands where the setting has one. */
export type TargetSyntax = "channel" | "channel-side" | "channel-band";

export interface SettingBinding {
  /** The command path before its verb, such as `channel fader`. */
  readonly path: readonly string[];
  readonly setting: SettingId;
  readonly summary: string;
  readonly target: TargetSyntax;
  /** The help text of `--value`. */
  readonly value: string;
  readonly placeholder: string;
}

const binding = (spec: SettingBinding): SettingBinding => {
  // The target syntax is the shared definition's, so the two cannot drift apart; and a
  // setting is bound only once the CLI reads and shows its kind of value.
  if (settingDefinitions[spec.setting].rule.target !== spec.target) throw new Error(`the target syntax of ${spec.setting} is not its definition's`);
  if (!isSupportedSetting(spec.setting)) throw new Error(`the value of ${spec.setting} is not one this CLI reads`);
  return Object.freeze({ ...spec, path: Object.freeze([...spec.path]) });
};

/**
 * A binding whose `--value` help comes from the shared value rule (its range,
 * step or steps, choices, special value and, for a band setting, each band's),
 * so the help cannot drift from what urx-device takes.
 */
const ruled = (path: readonly string[], setting: SettingId, target: TargetSyntax, summary: string): SettingBinding =>
  binding({ path, setting, target, summary, ...settingValueHelp(setting) });

/** Every bound setting, in the order help lists them (F03-H, then F04). */
export const SETTING_BINDINGS: readonly SettingBinding[] = Object.freeze([
  binding({
    path: ["channel", "on"],
    setting: "channel.on",
    summary: "The channel master on or off, apart from its STEREO assignment",
    target: "channel",
    value: "on or off",
    placeholder: "on|off",
  }),
  binding({
    path: ["channel", "fader"],
    setting: "channel.fader",
    summary: "The channel fader level",
    target: "channel",
    value: "A level from -96 to 10 dB, set to the nearest 0.01 dB (a tie goes to the lower value), or -inf",
    placeholder: "<dB>|-inf",
  }),
  binding({
    path: ["channel", "pan"],
    setting: "channel.pan",
    summary: "The channel's pan or balance position; which of the two follows the device's PAN/BAL mode",
    target: "channel",
    value: "A position from -63 (left) through 0 (center) to 63 (right), set to the nearest whole step (a tie goes to the lower value)",
    placeholder: "<position>",
  }),
  binding({
    path: ["channel", "polarity"],
    setting: "channel.polarity",
    summary: "The channel's input polarity",
    target: "channel-side",
    value: "normal or inverted",
    placeholder: "normal|inverted",
  }),
  // Processing mode and section switches (F04-S-A): each path names its processing bank.
  ruled(["channel", "processing-mode"], "channel.processing-mode", "channel", "The channel's processing mode: the COMP and EQ bank, or SSMCS"),
  ruled(["channel", "hpf", "on"], "channel.hpf.on", "channel", "The channel's high-pass filter on or off"),
  ruled(["channel", "hpf", "frequency"], "channel.hpf.frequency", "channel", "The channel's high-pass filter frequency, whether the filter is on or off"),
  ruled(["channel", "gate", "on"], "channel.gate.on", "channel", "The channel's GATE on or off, in either processing mode"),
  ruled(["channel", "comp", "on"], "channel.comp.on", "channel", "The COMP of the channel's COMP and EQ bank on or off, whichever bank is selected"),
  ruled(["channel", "eq", "on"], "channel.eq.on", "channel", "The EQ of the channel's COMP and EQ bank on or off, whichever bank is selected"),
  ruled(["channel", "ssmcs", "on"], "channel.ssmcs.on", "channel", "The channel's SSMCS strip on or off: its overall switch, not the processing mode"),
  ruled(["channel", "ssmcs", "comp", "on"], "channel.ssmcs.comp.on", "channel", "The COMP of the channel's SSMCS strip on or off"),
  ruled(["channel", "ssmcs", "eq", "on"], "channel.ssmcs.eq.on", "channel", "The EQ of the channel's SSMCS strip on or off"),
  // GATE and the COMP and EQ bank's COMP (F04-D-B, F18-P-A): no 1-knob or Auto Makeup state is read first.
  ruled(["channel", "gate", "threshold"], "channel.gate.threshold", "channel", "The channel's GATE threshold"),
  ruled(["channel", "gate", "range"], "channel.gate.range", "channel", "The channel's GATE range"),
  ruled(["channel", "gate", "attack"], "channel.gate.attack", "channel", "The channel's GATE attack time"),
  ruled(["channel", "gate", "hold"], "channel.gate.hold", "channel", "The channel's GATE hold time"),
  ruled(["channel", "gate", "decay"], "channel.gate.decay", "channel", "The channel's GATE decay time"),
  ruled(["channel", "comp", "threshold"], "channel.comp.threshold", "channel", "The threshold of the COMP of the channel's COMP and EQ bank"),
  ruled(["channel", "comp", "ratio"], "channel.comp.ratio", "channel", "The ratio of the COMP of the channel's COMP and EQ bank, as N:1"),
  ruled(["channel", "comp", "knee"], "channel.comp.knee", "channel", "The knee of the COMP of the channel's COMP and EQ bank"),
  ruled(["channel", "comp", "gain"], "channel.comp.gain", "channel", "The gain of the COMP of the channel's COMP and EQ bank"),
  ruled(["channel", "comp", "attack"], "channel.comp.attack", "channel", "The attack time of the COMP of the channel's COMP and EQ bank"),
  ruled(["channel", "comp", "release"], "channel.comp.release", "channel", "The release time of the COMP of the channel's COMP and EQ bank"),
  ruled(["channel", "comp", "auto-makeup"], "channel.comp.auto-makeup", "channel", "Auto Makeup of the COMP of the channel's COMP and EQ bank on or off; turning it on can change other COMP settings on the device"),
  ruled(["channel", "comp", "one-knob", "on"], "channel.comp.one-knob.on", "channel", "The channel's COMP 1-knob on or off; turning it on can change other COMP settings on the device"),
  ruled(["channel", "comp", "one-knob", "level"], "channel.comp.one-knob.level", "channel", "The channel's COMP 1-knob level, which can change other COMP settings on the device"),
  // The COMP and EQ bank's four-band EQ and EQ 1-knob (F04-E-A).
  ruled(["channel", "eq", "band", "on"], "channel.eq.band.on", "channel-band", "One band of the EQ of the channel's COMP and EQ bank on or off"),
  ruled(["channel", "eq", "band", "type"], "channel.eq.band.type", "channel-band", "The filter type of the low or high band of the EQ of the channel's COMP and EQ bank; the low-mid and high-mid bands are fixed peaking"),
  ruled(["channel", "eq", "band", "q"], "channel.eq.band.q", "channel-band", "The Q of one band of the EQ of the channel's COMP and EQ bank"),
  ruled(["channel", "eq", "band", "frequency"], "channel.eq.band.frequency", "channel-band", "The frequency of one band of the EQ of the channel's COMP and EQ bank"),
  ruled(["channel", "eq", "band", "gain"], "channel.eq.band.gain", "channel-band", "The gain of one band of the EQ of the channel's COMP and EQ bank"),
  ruled(["channel", "eq", "one-knob", "on"], "channel.eq.one-knob.on", "channel", "The channel's EQ 1-knob on or off; turning it on can reset its type and level on the device"),
  ruled(["channel", "eq", "one-knob", "type"], "channel.eq.one-knob.type", "channel", "The channel's EQ 1-knob type, which can reset its level on the device"),
  ruled(["channel", "eq", "one-knob", "level"], "channel.eq.one-knob.level", "channel", "The channel's EQ 1-knob level"),
  // The SSMCS strip (F04-M-A): its internal Threshold and Makeup fields have no command.
  ruled(["channel", "ssmcs", "preset"], "channel.ssmcs.preset", "channel", "The built-in sound preset of the channel's SSMCS strip, which can change its other settings on the device"),
  ruled(["channel", "ssmcs", "comp-drive"], "channel.ssmcs.comp-drive", "channel", "The COMP drive of the channel's SSMCS strip"),
  ruled(["channel", "ssmcs", "morphing"], "channel.ssmcs.morphing", "channel", "The Morphing amount of the channel's SSMCS strip, which can change its other settings on the device"),
  ruled(["channel", "ssmcs", "output-gain"], "channel.ssmcs.output-gain", "channel", "The output gain of the channel's SSMCS strip"),
  ruled(["channel", "ssmcs", "comp", "attack"], "channel.ssmcs.comp.attack", "channel", "The attack time of the COMP of the channel's SSMCS strip"),
  ruled(["channel", "ssmcs", "comp", "release"], "channel.ssmcs.comp.release", "channel", "The release time of the COMP of the channel's SSMCS strip"),
  ruled(["channel", "ssmcs", "comp", "ratio"], "channel.ssmcs.comp.ratio", "channel", "The ratio of the COMP of the channel's SSMCS strip, as N:1"),
  ruled(["channel", "ssmcs", "comp", "knee"], "channel.ssmcs.comp.knee", "channel", "The knee of the COMP of the channel's SSMCS strip"),
  ruled(["channel", "ssmcs", "sidechain", "on"], "channel.ssmcs.sidechain.on", "channel", "The sidechain filter of the channel's SSMCS strip on or off"),
  ruled(["channel", "ssmcs", "sidechain", "q"], "channel.ssmcs.sidechain.q", "channel", "The Q of the sidechain filter of the channel's SSMCS strip"),
  ruled(["channel", "ssmcs", "sidechain", "frequency"], "channel.ssmcs.sidechain.frequency", "channel", "The frequency of the sidechain filter of the channel's SSMCS strip"),
  ruled(["channel", "ssmcs", "sidechain", "gain"], "channel.ssmcs.sidechain.gain", "channel", "The gain of the sidechain filter of the channel's SSMCS strip"),
  ruled(["channel", "ssmcs", "eq", "band", "on"], "channel.ssmcs.eq.band.on", "channel-band", "One band of the EQ of the channel's SSMCS strip on or off; the low and high bands are fixed shelves and the mid band fixed peaking"),
  ruled(["channel", "ssmcs", "eq", "band", "frequency"], "channel.ssmcs.eq.band.frequency", "channel-band", "The frequency of one band of the EQ of the channel's SSMCS strip"),
  ruled(["channel", "ssmcs", "eq", "band", "gain"], "channel.ssmcs.eq.band.gain", "channel-band", "The gain of one band of the EQ of the channel's SSMCS strip"),
  ruled(["channel", "ssmcs", "eq", "band", "q"], "channel.ssmcs.eq.band.q", "channel-band", "The Q of the mid band of the EQ of the channel's SSMCS strip"),
  // DUCKER, on fixed stereo channels (F04-U-A).
  ruled(["channel", "ducker", "on"], "channel.ducker.on", "channel", "The channel's DUCKER on or off"),
  ruled(["channel", "ducker", "threshold"], "channel.ducker.threshold", "channel", "The channel's DUCKER threshold"),
  ruled(["channel", "ducker", "range"], "channel.ducker.range", "channel", "The channel's DUCKER range"),
  ruled(["channel", "ducker", "attack"], "channel.ducker.attack", "channel", "The channel's DUCKER attack time"),
  ruled(["channel", "ducker", "decay"], "channel.ducker.decay", "channel", "The channel's DUCKER decay time"),
  ruled(["channel", "ducker", "key-source"], "channel.ducker.key-source", "channel", "The key source of the channel's DUCKER; none selects no key source"),
]);

/** The binding and verb of a command path, if it is a setting command. */
export function settingCommandOf(path: readonly string[]): { readonly binding: SettingBinding; readonly verb: SettingVerb } | undefined {
  const verb = path[path.length - 1];
  if (verb !== "get" && verb !== "set") return undefined;
  const found = SETTING_BINDINGS.find((candidate) => candidate.path.length === path.length - 1 && candidate.path.every((word, i) => word === path[i]));
  return found === undefined ? undefined : { binding: found, verb };
}

/** The kinds of channel a setting has an address on, at any of its bands. */
function channelKindsOf(setting: SettingId): { readonly mono: boolean; readonly stereo: boolean } {
  const rule = settingDefinitions[setting].rule as { readonly address?: Record<string, unknown>; readonly bands?: readonly string[] };
  const addresses = rule.bands === undefined ? [rule.address ?? {}] : rule.bands.map((band) => (rule.address?.[band] ?? {}) as Record<string, unknown>);
  return { mono: addresses.some((each) => Object.hasOwn(each, "mono")), stereo: addresses.some((each) => Object.hasOwn(each, "stereo")) };
}

/**
 * The help text of `--channel`, from the shared channel lists (C12): every
 * channel, or for a setting only one kind of channel has, those channels and
 * that the other kind is refused.
 */
export function channelHelp(setting?: SettingId): string {
  const stereo = (first: number) => `${first} (CH ${first}/${first + 1})`;
  const kinds = setting === undefined ? { mono: true, stereo: true } : channelKindsOf(setting);
  const named = "A stereo channel is named by its first number only";
  if (kinds.mono && !kinds.stereo) {
    const byModel = MODELS.map((model) => `${(MONO_CHANNELS[model] as readonly number[]).join(", ")} on ${model}`);
    return `The channel number of a mono channel: ${byModel.join("; ")}. A stereo channel does not have this setting`;
  }
  if (kinds.stereo && !kinds.mono) {
    const byModel = MODELS.map((model) => `${(STEREO_CHANNELS[model] as readonly number[]).map(stereo).join(", ")} on ${model}`);
    return `The channel number of a stereo channel: ${byModel.join("; ")}. ${named}; a mono channel does not have this setting`;
  }
  const byModel = MODELS.map((model) => `${(MONO_CHANNELS[model] as readonly number[]).join(", ")} mono and ${(STEREO_CHANNELS[model] as readonly number[]).map(stereo).join(", ")} stereo on ${model}`);
  return `The channel number: ${byModel.join("; ")}. ${named}`;
}
