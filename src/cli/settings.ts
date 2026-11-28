// The setting commands' bindings (K35): each command path before its verb
// names one urx-device setting ID. The CLI owns only the spelling and the help
// text; targets, values, units and ranges come from the shared definitions.

import { MODELS, MONO_CHANNELS, STEREO_CHANNELS, settingDefinitions, type Model, type SettingId } from "@urx/device-control/catalog";
import { isSupportedSetting, settingValueHelp } from "../values.js";

export type SettingVerb = "get" | "set";

/**
 * The target arguments a setting takes: a physical jack (F02-B), a digital
 * input source (F03-G), a mono pair by its first channel (F03-J), or a
 * channel (C12) with its side or one of its bands where the setting has one.
 */
export type TargetSyntax = "input" | "source" | "pair" | "channel" | "channel-side" | "channel-band";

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

/** Every bound setting, in the order help lists them (F02-B, F03-G, F03-H to F03-K, F03-R, then F04). */
export const SETTING_BINDINGS: readonly SettingBinding[] = Object.freeze([
  // The physical MIC/LINE jacks (F02-B): the jack, not a channel routed from it.
  ruled(["input", "gain"], "input.gain", "input", "The gain of a physical input jack; turning HI-Z or Clip Safe on can change it on the device"),
  ruled(["input", "phantom"], "input.phantom", "input", "The +48V phantom power of a physical input jack on or off"),
  ruled(["input", "hi-z"], "input.hi-z", "input", "The HI-Z of a physical input jack on or off, which can change its gain on the device"),
  ruled(["input", "clip-safe"], "input.clip-safe", "input", "The Clip Safe of a physical input jack on or off, which can change its gain on the device"),
  ruled(["input", "clip-safe-active"], "input.clip-safe-active", "input", "Whether Clip Safe of a physical input jack is reducing its gain at the moment it is read"),
  // The gain of a digital input source (F03-G), shared by every channel it feeds.
  ruled(["source", "gain"], "source.gain", "source", "The digital gain of an input source, shared by every channel it feeds"),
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
  // The input port that feeds a channel (F03-I-A): one side of a stereo channel at a time.
  ruled(["channel", "source"], "channel.source", "channel-side", "The input port that feeds the channel, or one side of a stereo channel"),
  // A mono pair, by its first channel (F03-J-B). Its link is read only while its write is not established (F03-G).
  ruled(["channel", "stereo-link"], "channel.stereo-link", "pair", "Whether a mono pair is linked as one stereo channel"),
  ruled(["channel", "pan-mode"], "channel.pan-mode", "pair", "Whether the pan control of a mono pair works as PAN or as balance; a change can change other settings of the pair on the device"),
  // Names and colors (F03-K-A): a stereo channel has one of each.
  ruled(["channel", "name"], "channel.name", "channel", "The channel's name; a stereo channel has one name for both sides"),
  ruled(["channel", "color"], "channel.color", "channel", "The channel's color; a stereo channel has one color for both sides"),
  // The point of the channel's processing the recorder takes it from (F03-R).
  ruled(["channel", "rec-point"], "channel.rec-point", "channel", "The point of the channel's processing that the recorder takes the channel from"),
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

/** Whether a setting can be written: a read-only one has no `set` command. */
export const isWritable = (setting: SettingId): boolean => settingDefinitions[setting].writable;

/** The binding and verb of a command path, if it is a setting command. */
export function settingCommandOf(path: readonly string[]): { readonly binding: SettingBinding; readonly verb: SettingVerb } | undefined {
  const verb = path[path.length - 1];
  if (verb !== "get" && verb !== "set") return undefined;
  const found = SETTING_BINDINGS.find((candidate) => candidate.path.length === path.length - 1 && candidate.path.every((word, i) => word === path[i]));
  if (found === undefined || (verb === "set" && !isWritable(found.setting))) return undefined;
  return { binding: found, verb };
}

/** `a, b and c`. */
const all = (words: readonly string[]): string => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`);

/**
 * Each model's list as help writes it: `1, 2 on URX22; 1, 2, 3, 4 on URX44
 * and URX44V`, models with the same list named together, in model order.
 */
function byModel(list: (model: Model) => readonly (number | string)[]): string {
  const groups: { readonly items: string; readonly models: Model[] }[] = [];
  for (const model of MODELS) {
    const items = list(model).join(", ");
    const group = groups.find((each) => each.items === items);
    if (group === undefined) groups.push({ items, models: [model] });
    else group.models.push(model);
  }
  return groups.map(({ items, models }) => `${items} on ${all(models)}`).join("; ");
}

/**
 * The help text of `--input`, from the shared jack lists (F02-B): every jack,
 * or for a setting only some jacks have, those jacks and that the others
 * are refused.
 */
export function inputHelp(setting: SettingId): string {
  const rule = settingDefinitions[setting].rule as { readonly jacks: Readonly<Record<string, readonly number[]>>; readonly only?: Readonly<Record<string, readonly number[]>> };
  const jacks = rule.only ?? rule.jacks;
  const what = rule.only === undefined ? "The number of a physical MIC/LINE input jack" : "The number of a physical MIC/LINE input jack that has this setting";
  return `${what}: ${byModel((model) => jacks[model] ?? [])}${rule.only === undefined ? "" : ". Another jack does not have it"}`;
}

/** A source of the shared source-gain rule (F03-G): its models, and the models its write is bound on. */
interface SourceEntry {
  readonly models: readonly Model[];
  readonly write: { readonly on: true | readonly Model[] } | null;
}

/**
 * Tokens with the models each is on, as help writes them: `a and b on every
 * model; c on URX44 and URX44V`, tokens with the same models named together,
 * in the shared list's order.
 */
function tokensByModels(entries: readonly (readonly [string, readonly Model[]])[]): string {
  const groups: { readonly models: readonly Model[]; readonly tokens: string[] }[] = [];
  for (const [token, models] of entries) {
    const group = groups.find((each) => each.models.length === models.length && each.models.every((model) => models.includes(model)));
    if (group === undefined) groups.push({ models, tokens: [token] });
    else group.tokens.push(token);
  }
  return groups.map(({ models, tokens }) => `${all(tokens)} on ${models.length === MODELS.length ? "every model" : all(MODELS.filter((model) => models.includes(model)))}`).join("; ");
}

/**
 * The help text of `--source`, from the shared source list (F03-G): each
 * source with its models, and for `set` the sources and models a write is
 * defined for, the others being refused as unsupported.
 */
export function sourceHelp(setting: SettingId, verb: SettingVerb): string {
  const sources = Object.entries((settingDefinitions[setting].rule as { readonly sources: Readonly<Record<string, SourceEntry>> }).sources);
  const present = `The input source: ${tokensByModels(sources.map(([token, entry]) => [token, entry.models] as const))}`;
  if (verb === "get") return present;
  const written = sources.flatMap(([token, entry]) => {
    const on = entry.write?.on;
    if (on === undefined) return [];
    return [[token, on === true ? entry.models : entry.models.filter((model) => on.includes(model))] as const];
  });
  return `${present}. A write is defined for ${tokensByModels(written)}; a write to another source, or on another model, is refused as unsupported`;
}

/**
 * The help text of `--channel` for a mono pair setting (F03-J-B), from the
 * shared pair lists: each model's first channels, with the pair each names.
 */
export function pairHelp(setting: SettingId): string {
  const primaries = (settingDefinitions[setting].rule as { readonly primaries: Readonly<Record<string, readonly number[]>> }).primaries;
  return `The first channel of a mono pair: ${byModel((model) => (primaries[model] ?? []).map((first) => `${first} (CH ${first}/${first + 1})`))}. The pair's second channel, and a stereo channel, do not have this setting`;
}

/** The kinds of channel a setting has an address on, at any of its bands. */
function channelKindsOf(setting: SettingId): { readonly mono: boolean; readonly stereo: boolean } {
  const rule = settingDefinitions[setting].rule as { readonly address?: Record<string, unknown>; readonly bands?: readonly string[] };
  const addresses = rule.bands === undefined ? [rule.address ?? {}] : rule.bands.map((band) => (rule.address?.[band] ?? {}) as Record<string, unknown>);
  // A stereo channel's address is one for the channel, or one for each side.
  const stereo = (each: Record<string, unknown>) => Object.hasOwn(each, "stereo") || Object.hasOwn(each, "left") || Object.hasOwn(each, "right");
  return { mono: addresses.some((each) => Object.hasOwn(each, "mono")), stereo: addresses.some(stereo) };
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
