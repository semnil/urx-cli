// The setting commands' bindings (K35): each command path before its verb
// names one urx-device setting ID. The CLI owns only the spelling and the help
// text; targets, values, units and ranges come from the shared definitions.

import { MODELS, MONO_CHANNELS, STEREO_CHANNELS, settingDefinitions, type Model, type SettingId } from "@urx/device-control/catalog";
import { fxRuleOfSetting, insertRuleOfSetting, isSupportedSetting, settingValueHelp } from "../values.js";

/** The verbs whose help differs: a read's (`get`, `watch`) and a write's. */
export type SettingVerb = "get" | "set";

/** The verbs of a setting command: a read, a write, and a watch of repeated reads (M1, M4). */
export type SettingCommandVerb = SettingVerb | "watch";

/**
 * The target arguments a setting takes: a physical jack (F02-B), a digital
 * input source (F03-G), a mono pair by its first channel (F03-J), a channel
 * (C12) with its side or one of its bands where the setting has one, a send
 * by its source and destination (F05-S), a bus (F05-B) with its side or one
 * of its bands where the setting has one (F07), an FX return's parameter by
 * its bus, expected effect and name (F06-F), an output (F08-M), or the
 * device as a whole (F08-C).
 */
export type TargetSyntax =
  | "input"
  | "source"
  | "pair"
  | "channel"
  | "channel-side"
  | "channel-band"
  | "send"
  | "bus"
  | "bus-side"
  | "bus-band"
  | "bus-side-band"
  | "fx-parameter"
  | "insert-parameter"
  | "output"
  | "output-side"
  | "output-pair"
  | "bus-pair"
  | "track"
  | "track-pair"
  | "knob"
  | "device";

export interface SettingBinding {
  /** The command path before its verb, such as `channel fader`. */
  readonly path: readonly string[];
  readonly setting: SettingId;
  readonly summary: string;
  readonly target: TargetSyntax;
  /** The help text of `--value`. */
  readonly value: string;
  readonly placeholder: string;
  /** A value that is an identifier (F11-U-A): ASCII digits only, with no sign, decimal point or rounding. */
  readonly identifier?: boolean;
  /** What a write can do beyond its value (F11-C-A, F16-R-A), for the help and a dry run's preview. */
  readonly effects?: string;
  /**
   * A panel selection (F13-L-A, F13-L-B): `set` takes the selected element as
   * `--channel`, `--channel` and `--side`, or `--bus`, not `--value`, and
   * `value` says what a read gives.
   */
  readonly selection?: boolean;
  /** Paragraphs every command of the setting prints in its help (F06-P-A, F06-G-A, F06-T-A, F06-M-A). */
  readonly notes?: readonly string[];
  /**
   * A source pair's one side or track (F07-R-B): the read-only setting `get`
   * and `watch` read in place of the pair when given `--side` or `--track`.
   */
  readonly sideRead?: SettingBinding;
}

const binding = (spec: SettingBinding): SettingBinding => {
  // The target syntax is the shared definition's, so the two cannot drift apart; and a
  // setting is bound only once the CLI reads and shows its kind of value.
  if (settingDefinitions[spec.setting].rule.target !== spec.target) throw new Error(`the target syntax of ${spec.setting} is not its definition's`);
  // A knob assignment is three strings, each its own component (F12-K-A), read and shown apart from the value rules.
  if (spec.target !== "knob" && !isSupportedSetting(spec.setting)) throw new Error(`the value of ${spec.setting} is not one this CLI reads`);
  return Object.freeze(Object.defineProperties({}, {
    ...Object.getOwnPropertyDescriptors(spec),
    path: { value: Object.freeze([...spec.path]), enumerable: true },
  })) as SettingBinding;
};

/** A source pair's binding with the read-only binding of one of its sides or tracks (F07-R-B). */
const paired = (pair: SettingBinding, side: SettingBinding): SettingBinding => Object.freeze(Object.defineProperties({}, {
  ...Object.getOwnPropertyDescriptors(pair),
  sideRead: { value: side, enumerable: true },
})) as SettingBinding;

/**
 * A binding whose `--value` help comes from the shared value rule (its range,
 * step or steps, choices, special value and, for a band setting, each band's),
 * so the help cannot drift from what urx-device takes.
 */
const ruled = (
  path: readonly string[],
  setting: SettingId,
  target: TargetSyntax,
  summary: string,
  writeNote?: string,
  { identifier = false, effects, notes: paragraphs }: { readonly identifier?: boolean; readonly effects?: string; readonly notes?: readonly string[] } = {},
): SettingBinding => {
  let help: ReturnType<typeof settingValueHelp> | undefined;
  const valueHelp = () => (help ??= settingValueHelp(setting));
  // A condition only a write has, and what a write can do, go with --value, which only set takes.
  const notes = [writeNote, prerequisiteNote(setting), effects].filter((note): note is string => note !== undefined);
  return binding({
    path,
    setting,
    target,
    summary: `${summary}${modelsNote(setting)}`,
    get value() {
      const text = valueHelp().value;
      const value = identifier ? `${text}, as ASCII digits only (leading zeros allowed), with no sign or decimal point` : text;
      return notes.length === 0 ? value : `${value}. ${notes.join(". ")}`;
    },
    get placeholder() { return valueHelp().placeholder; },
    ...(identifier ? { identifier } : {}),
    ...(effects === undefined ? {} : { effects }),
    ...(paragraphs === undefined ? {} : { notes: paragraphs }),
  });
};

/**
 * The models a setting is on, in model order: those its shared rule names, or
 * the models of the tracks a track pair is made of (F11-U, F11-H, F16-R); every
 * model where the rule names none, or where there is no setting.
 */
export function modelsOf(setting: SettingId | undefined): readonly Model[] {
  const rule = setting === undefined
    ? undefined
    : (settingDefinitions[setting].rule as { readonly models?: readonly Model[]; readonly tracks?: number | { readonly models?: readonly Model[] } });
  const models = rule?.models ?? (typeof rule?.tracks === "object" ? rule.tracks.models : undefined);
  return models === undefined ? MODELS : MODELS.filter((model) => models.includes(model));
}

/** A setting on some models only: those models, for its summary. */
function modelsNote(setting: SettingId): string {
  const models = modelsOf(setting);
  return models.length === MODELS.length ? "" : ` (${all(models)} only)`;
}

/**
 * The reads a write of a device-wide setting makes first (F11-C-A, S3): each
 * prerequisite by the setting it reads, its allowed value and its models.
 */
function prerequisiteNote(setting: SettingId): string | undefined {
  const prerequisites = (settingDefinitions[setting].rule as {
    readonly writePrerequisites?: readonly { readonly paramId: number; readonly models: readonly Model[]; readonly allowed: readonly string[] }[];
  }).writePrerequisites;
  if (prerequisites === undefined || prerequisites.length === 0) return undefined;
  const reads = prerequisites.map((each) => {
    // The prerequisite's own setting: the device-wide one at that address, shown with its allowed raw value read by that setting's rule.
    const [id, definition] = Object.entries(settingDefinitions).find(([, other]) => {
      const rule = other.rule as { readonly target?: string; readonly address?: { readonly paramId?: number } };
      return rule.target === "device" && rule.address?.paramId === each.paramId;
    }) ?? [undefined, undefined];
    const name = id === undefined ? `parameter ${each.paramId}` : `\`${id.replace(".", " ")}\``;
    const rule = (definition?.rule as { readonly value?: { readonly kind: string; readonly choices?: readonly string[] } } | undefined)?.value;
    const allowed = each.allowed.map((raw) => (rule?.kind === "switch" ? (raw === "1" ? "on" : "off") : rule?.kind === "choice" ? (rule.choices?.[Number(raw)] ?? raw) : raw));
    const models = each.models.length === MODELS.length ? "" : `on ${all(MODELS.filter((model) => each.models.includes(model)))}, `;
    return `${models}${name}, which must be ${alternativesOf(allowed)}`;
  });
  return `A write, and its dry run, first reads ${reads.join("; then ")}; otherwise it is refused (precondition_failed)`;
}

/** What a GEQ write needs (F07-G-A): urx-device reads the bus's EQ type first. */
const GEQ_WRITE =
  "A write, and its dry run, first reads the bus's EQ type and is refused (precondition_failed) unless it is flex12-geq; `bus eq type get --bus <bus>` reads it";

/** The highest rate a bus's Flex12 GEQ has, in kHz, from the shared catalog's limits (F07-G-A). */
const GEQ_KHZ = (settingDefinitions["bus.eq.type"].rule as unknown as { readonly value: { readonly limits: Readonly<Record<string, { readonly maxRateHz: number | null }>> } }).value.limits["flex12-geq"]?.maxRateHz ?? null;

/**
 * What a clock write can do (F11-C-A, F07-G-A): general effects of a rate
 * change, not a prediction from a read; the CLI reads no rate, EQ type or
 * track count to foresee them.
 */
const RATE_CHANGE = [
  "A rate change can interrupt audio and USB, and the processing available depends on the rate",
  ...(GEQ_KHZ === null ? [] : [`: a bus's Flex12 GEQ is available up to ${GEQ_KHZ / 1000} kHz, and a higher rate can revert it to PEQ and clear its GEQ values`]),
  ". On URX44 and URX44V the recorder has at most 16 tracks at 44.1 or 48 kHz, 8 at 88.2 or 96 kHz and 2 at 176.4 or 192 kHz, so a higher rate can lower its track count. A lower rate restores neither",
].join("");
const RATE_EFFECTS = `${RATE_CHANGE}. An accepted write does not show that the rate stays`;
// Follow USB on hands the rate to the host, whose changes have a rate change's effects; the CLI does not predict the rate.
const FOLLOW_USB_EFFECTS = `With it on, the USB host sets the sample rate and can change it, and an accepted write does not show which rate results. ${RATE_CHANGE}`;
/** What a recorder source write can do (F16-R-A). */
const RECORDER_SOURCE_EFFECTS =
  "Changing a track's source can affect what is recorded; an accepted write does not show that audio is recorded, or that the source is kept on a track beyond the track count";

/** What a MIX type write can do on the device (F05-B-A): measured, its sends to the bus were reset. */
const BUS_TYPE_EFFECTS = "A change can reset the sends to the bus on the device";

/**
 * What an EQ type write can do on the device (F07-G-A): measured, the EQ went
 * off and the PEQ 1-knob level was reset; a MIX bus selecting Flex12 GEQ can
 * turn its GEQ link off; a rate change past the catalog's limit reverts it.
 */
const EQ_TYPE_EFFECTS = [
  "Selecting another type can turn the bus's EQ off and reset its PEQ 1-knob level on the device, and selecting flex12-geq on a MIX bus can turn its GEQ link off",
  ...(GEQ_KHZ === null ? [] : ["; a rate above flex12-geq's limit reverts the bus to PEQ and clears its GEQ values"]),
].join("");

/** What a 1-knob base gain write does (F04-E-B, F07-P-B). */
const BASE_GAIN_EFFECTS =
  "A write changes no band's gain: the device computes the bands from the base gains at the next 1-knob level write that changes the level, and a level written as the one it holds leaves them as they are. Turning the 1-knob on, or writing its type as intensity, replaces the base gains on the device";

/** What a panel selection write does (F13-L-A, F13-L-B): it selects, and its acceptance shows nothing of the LCD's page. */
const SELECTION_EFFECTS = "A write changes the LCD's selection only, no audio setting and no other command's target; an accepted write does not show which page the LCD shows";

/**
 * What an Insert-FX parameter is, for its help (F06-P-A, F06-G-A, F06-T-A):
 * the engine the inputs share, the checks a read or write makes first, and
 * what was measured with two holders of one engine at System 1.5.0.1.
 */
const INPUT_INSERT_NOTES: readonly string[] = Object.freeze([
  "The parameter is a value of its effect's engine, which every input whose Insert-FX selects an effect of that engine shares: Guitar (clean, crunch, lead and drive), Pitch Fix, and the Compander (compander-h and compander-s). A read or write first reads the channel's Insert-FX type, which must be the effect, then every other input's; an input holding the engine with another layout, such as another Guitar variant, is refused (precondition_failed). A write changes the value for every input that holds the engine.",
  "Measured at System 1.5.0.1 on URX22 and URX44V with one Compander on two inputs: the unit processed only the input of the channel that selected it last, and sent the result on both channels; the other channel's input was lost. With compander-h on one input and compander-s on another, both worked on URX44V, and both channels were silent after the Insert-FX on URX22.",
  "Guitar's mod-speed and mod-depth act on the vibrato (modulation vib); with modulation cho or off, a write still changes their stored values.",
  "Pitch Fix: midi-enable and midi-realtime each write their own switch. The unit can drive some parameters itself, such as the notes while MIDI Control is on or a scale other than custom is selected; a value written there can be accepted and then changed or ignored, so an accepted write does not show that it is kept or heard. limit-low and limit-high are MIDI note numbers (0 is C-2, 60 is C3 and 127 is G8).",
]);

/** The same for the output engine (F06-P-A, F06-M-A). */
const OUTPUT_INSERT_NOTES: readonly string[] = Object.freeze([
  "The parameter is a value of the output engine, which stereo, mix-1 and mix-2 share. A read or write first reads the bus's Insert-FX type, which must be the effect, then every other bus's; a bus holding the engine with the other layout (a Compander and the Multi-band compressor) is refused (precondition_failed). A write changes the value for every bus that holds the engine: measured at System 1.5.0.1 on URX22 and URX44V, one gain write to the Compander that stereo and mix-1 both selected lowered the output of both.",
  "Multi-band compressor: enabling one-knob-on changes the other parameter values on the device, and one-knob-level controls several bands; disabling one-knob-on does not restore the previous values. The CLI sends writes to other parameters whether one-knob-on is enabled or disabled.",
]);

/** Every bound setting, in the order help lists them (F02-B, F03-G, F03-H to F03-K, F03-R, F04, F05, F06, then F07 and F08). */
export const SETTING_BINDINGS: readonly SettingBinding[] = Object.freeze([
  // The physical MIC/LINE jacks (F02-B): the jack, not a channel routed from it.
  ruled(["input", "gain"], "input.gain", "input", "The gain of a physical input jack; turning HI-Z or Clip Safe on can change it on the device"),
  ruled(["input", "phantom"], "input.phantom", "input", "The +48V phantom power of a physical input jack on or off"),
  ruled(["input", "hi-z"], "input.hi-z", "input", "The HI-Z of a physical input jack on or off, which can change its gain on the device"),
  ruled(["input", "clip-safe"], "input.clip-safe", "input", "The Clip Safe of a physical input jack on or off, which can change its gain on the device"),
  ruled(["input", "clip-safe-active"], "input.clip-safe-active", "input", "Whether Clip Safe of a physical input jack is reducing its gain at the moment it is read"),
  // The gain of a digital input source (F03-G), shared by every channel it feeds.
  ruled(["source", "gain"], "source.gain", "source", "The digital gain of an input source, shared by every channel it feeds"),
  // The four basic channel controls: the `--value` help of these is written here, not taken from the shared rule.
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
  // A mono pair, by its first channel (F03-J-B). Its link is written once, at that channel (F03-G).
  ruled(["channel", "stereo-link"], "channel.stereo-link", "pair", "Whether a mono pair is linked as one stereo channel; a change can change other settings of the pair on the device"),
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
  // The 1-knob's base curve (F04-E-B): one gain per band, written once, with no 1-knob, type or level read or written.
  ruled(["channel", "eq", "one-knob", "base-gain"], "channel.eq.one-knob.base-gain", "channel-band", "The base gain of one band of the channel's EQ 1-knob: the gain its intensity level scales", undefined, { effects: BASE_GAIN_EFFECTS }),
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
  // Sends (F05-S-A): one existing send, by its source and destination; no BUS Type, Pan Link or PAN/BAL is read first.
  ruled(["send", "on"], "send.on", "send", "A send on or off"),
  ruled(["send", "level"], "send.level", "send", "A send's level; while the destination MIX's type is fixed, a level can be stored without changing what is heard"),
  ruled(["send", "pan"], "send.pan", "send", "A send's pan; with Pan Link on, a change can move the source's own pan or balance on the device"),
  ruled(["send", "tap"], "send.tap", "send", "Whether a send is taken before or after the source's fader"),
  // Buses (F05-B-A) and a channel's STEREO assignment.
  ruled(["bus", "on"], "bus.on", "bus", "A bus master on or off, apart from its effect's bypass and its STEREO assignment"),
  ruled(["bus", "fader"], "bus.fader", "bus", "A bus master fader level"),
  ruled(["bus", "balance"], "bus.balance", "bus", "A bus master balance, left to right"),
  ruled(["bus", "type"], "bus.type", "bus", "The type of a MIX bus, vari or fixed", undefined, { effects: BUS_TYPE_EFFECTS }),
  ruled(["bus", "pan-link"], "bus.pan-link", "bus", "Pan Link of a MIX bus on or off; turning it on can move its send pans to the sources' pan or balance on the device"),
  ruled(["bus", "stereo-assign"], "bus.stereo-assign", "bus", "Whether a MIX or FX bus is assigned to STEREO, apart from its master on switch"),
  ruled(["bus", "name"], "bus.name", "bus", "A bus's name, a display value that never renames its --bus token"),
  ruled(["bus", "color"], "bus.color", "bus", "A bus's color"),
  ruled(["channel", "stereo-assign"], "channel.stereo-assign", "channel", "Whether the channel is assigned to STEREO, apart from its on switch, fader and pan"),
  // Insert-FX selection and on (F06-I-A): no rate, link or other holder is read first, and nothing else is changed.
  ruled(["channel", "insert-fx", "type"], "channel.insert-fx.type", "channel", "The Insert-FX effect of a mono channel; selecting one can set its parameters to their defaults and turn it on, on the device"),
  ruled(["channel", "insert-fx", "on"], "channel.insert-fx.on", "channel", "The Insert-FX of a mono channel on (engaged) or off (bypassed)"),
  ruled(["bus", "insert-fx", "type"], "bus.insert-fx.type", "bus", "The Insert-FX effect of a bus; selecting one can set its parameters to their defaults and turn it on, on the device"),
  ruled(["bus", "insert-fx", "on"], "bus.insert-fx.on", "bus", "The Insert-FX of a bus on (engaged) or off (bypassed)"),
  // An Insert-FX effect's parameters (F06-P-A, F06-G-A, F06-T-A, F06-M-A): a value of the engine its holders share,
  // read or written once the target's and every other holder's selectors are read.
  ruled(["channel", "insert-fx", "parameter"], "channel.insert-fx.parameter", "insert-parameter", "A parameter of a mono channel's Insert-FX effect, shared with every input whose effect uses the same engine", undefined, {
    notes: INPUT_INSERT_NOTES,
  }),
  ruled(["bus", "insert-fx", "parameter"], "bus.insert-fx.parameter", "insert-parameter", "A parameter of a bus's Insert-FX effect, shared with every bus whose effect uses the same engine", undefined, {
    notes: OUTPUT_INSERT_NOTES,
  }),
  // An FX return's effect type (F06-F-A): each FX bus has its own menu.
  ruled(["bus", "fx", "type"], "bus.fx.type", "bus", "The effect type of an FX bus; selecting one, the same one included, sets its parameters to the type's defaults on the device"),
  // An FX return's effect parameters (F06-F-A, F06-V-B): the bus's type is read first and must be the expected effect.
  ruled(["bus", "fx", "parameter"], "bus.fx.parameter", "fx-parameter", "A parameter of an FX bus's effect, once one read of the bus's type finds the expected effect"),
  // Output EQ and GEQ (F07-G-A): a GEQ write, and its dry run, reads the bus's EQ type first; nothing else does.
  ruled(["bus", "eq", "type"], "bus.eq.type", "bus", "The type of a bus's output EQ, PEQ or Flex12 GEQ", undefined, { effects: EQ_TYPE_EFFECTS }),
  ruled(["bus", "eq", "on"], "bus.eq.on", "bus", "A bus's output EQ on or off"),
  ruled(["bus", "geq", "on"], "bus.geq.on", "bus-side", "One side's GEQ of a bus on or off", GEQ_WRITE),
  ruled(["bus", "geq", "link"], "bus.geq.link", "bus", "How the two sides of a bus's GEQ are linked; linking can copy one side's settings to the other on the device", GEQ_WRITE),
  ruled(["bus", "geq", "limit"], "bus.geq.limit", "bus-side", "The gain range (Limit) of one side's GEQ of a bus", GEQ_WRITE),
  ruled(["bus", "geq", "gain"], "bus.geq.gain", "bus-side-band", "The gain of one band of one side's GEQ of a bus; a write is checked against that side's Limit"),
  // Output PEQ (F07-P-A): no EQ type, 1-knob or band state is read first.
  ruled(["bus", "peq", "band", "on"], "bus.peq.band.on", "bus-band", "One band of a bus's output PEQ on or off"),
  ruled(["bus", "peq", "band", "type"], "bus.peq.band.type", "bus-band", "The filter type of the low or high band of a bus's output PEQ; the low-mid and high-mid bands are fixed peaking"),
  ruled(["bus", "peq", "band", "q"], "bus.peq.band.q", "bus-band", "The Q of one band of a bus's output PEQ"),
  ruled(["bus", "peq", "band", "frequency"], "bus.peq.band.frequency", "bus-band", "The frequency of one band of a bus's output PEQ"),
  ruled(["bus", "peq", "band", "gain"], "bus.peq.band.gain", "bus-band", "The gain of one band of a bus's output PEQ"),
  ruled(["bus", "peq", "one-knob", "on"], "bus.peq.one-knob.on", "bus", "A bus's PEQ 1-knob on or off; turning it on can reset its type on the device"),
  ruled(["bus", "peq", "one-knob", "type"], "bus.peq.one-knob.type", "bus", "The type of a bus's PEQ 1-knob, which can reset its level on the device"),
  ruled(["bus", "peq", "one-knob", "level"], "bus.peq.one-knob.level", "bus", "The level of a bus's PEQ 1-knob"),
  // The PEQ 1-knob's base curve (F07-P-B): F04-E-B's base gains on stereo, mix-1 and mix-2.
  ruled(["bus", "peq", "one-knob", "base-gain"], "bus.peq.one-knob.base-gain", "bus-band", "The base gain of one band of a bus's PEQ 1-knob: the gain its intensity level scales", undefined, { effects: BASE_GAIN_EFFECTS }),
  // The STREAMING delay (F07-D-A): time in milliseconds only; the frame rate is a separate display setting.
  ruled(["bus", "delay", "on"], "bus.delay.on", "bus", "The STREAMING delay on or off"),
  ruled(["bus", "delay", "time"], "bus.delay.time", "bus", "The STREAMING delay time"),
  ruled(["bus", "delay", "frame-rate"], "bus.delay.frame-rate", "bus", "The frame rate the device shows the STREAMING delay in; a change leaves the delay time as it is"),
  // MONITOR and PHONES (F08-M-A), and CUE (F08-C-A).
  ruled(["bus", "mono"], "bus.mono", "bus", "A MONITOR bus's mono on or off"),
  ruled(["bus", "cue-interrupt"], "bus.cue-interrupt", "bus", "Whether CUE interrupts a MONITOR bus, on or off"),
  ruled(["output", "level"], "output.level", "output", "The level of a PHONES output"),
  // Routing sources (F07-R-B): written as a pair, both sides at once; a read reads the pair, or one side with --side (F07-R-A, F08-M-A).
  paired(
    ruled(["output", "source"], "output.source-pair", "output-pair", "The source that feeds both sides of a physical or USB output"),
    ruled(["output", "source"], "output.source", "output-side", "The source that feeds one side of a physical or USB output"),
  ),
  paired(
    ruled(["bus", "source"], "bus.source-pair", "bus-pair", "The source that feeds both sides of the STREAMING or a MONITOR bus"),
    ruled(["bus", "source"], "bus.source", "bus-side", "The source that feeds one side of the STREAMING or a MONITOR bus"),
  ),
  ruled(["channel", "cue"], "channel.cue", "channel", "The channel's CUE on or off"),
  ruled(["bus", "cue"], "bus.cue", "bus", "A bus's CUE on or off"),
  ruled(["cue", "mode"], "cue.mode", "device", "The device's CUE mode"),
  // The oscillator (F09-O-A): six device-wide settings, and the buses it is assigned to.
  ruled(["oscillator", "on"], "oscillator.on", "device", "The oscillator on or off"),
  ruled(["oscillator", "mode"], "oscillator.mode", "device", "The oscillator's signal"),
  ruled(["oscillator", "frequency"], "oscillator.frequency", "device", "The oscillator's sine frequency"),
  ruled(["oscillator", "level"], "oscillator.level", "device", "The oscillator's level"),
  ruled(["oscillator", "burst-width"], "oscillator.burst-width", "device", "The length of each burst of the oscillator's burst noise"),
  ruled(["oscillator", "burst-interval"], "oscillator.burst-interval", "device", "The time between bursts of the oscillator's burst noise"),
  ruled(["oscillator", "assign"], "oscillator.assign", "bus-side", "Whether the oscillator feeds a bus, or one side of a stereo bus, apart from the oscillator's own on switch"),
  // Device utilities, HDMI and clock (F11-U-A, F11-H-A, F11-C-A), and the Console Lock state (F20-L).
  ruled(["device", "brightness"], "device.brightness", "device", "The display brightness"),
  ruled(["device", "auto-power-off"], "device.auto-power-off", "device", "Auto power off on or off"),
  ruled(["device", "auto-power-off-time"], "device.auto-power-off-time", "device", "The time before auto power off"),
  ruled(["device", "language"], "device.language", "device", "The display language"),
  ruled(["device", "usb-suppression"], "device.usb-suppression", "device", "The USB channel suppression"),
  ruled(["device", "date-format"], "device.date-format", "device", "The date format of the display"),
  ruled(["device", "time-format"], "device.time-format", "device", "The time format of the display"),
  ruled(["device", "time-zone-index"], "device.time-zone-index", "device", "The device's time zone, by its index; the CLI does not name the city or offset it stands for", undefined, { identifier: true }),
  ruled(["device", "hdmi-hdcp"], "device.hdmi-hdcp", "device", "The HDCP of the HDMI input on or off"),
  ruled(["device", "hdmi-input-channels"], "device.hdmi-input-channels", "device", "The channels the HDMI input takes"),
  ruled(["device", "sample-rate"], "device.sample-rate", "device", "The sample rate", undefined, { effects: RATE_EFFECTS }),
  ruled(["device", "follow-usb"], "device.follow-usb", "device", "Whether the sample rate follows the USB host", undefined, { effects: FOLLOW_USB_EFFECTS }),
  ruled(["device", "console-lock"], "device.console-lock", "device", "Whether the Console Lock is on"),
  // The knob bank, DAW integration and the panel's SEND display (F12-K-A, F12-I-A, F13-S-A).
  ruled(["knob", "bank"], "knob.bank", "device", "The knob bank the panel shows"),
  ruled(["integration", "active"], "integration.active", "device", "Whether software integration is active"),
  ruled(["integration", "post-fader-source"], "integration.post-fader-source", "bus", "The MIX bus an FX bus's Post Fader Send takes"),
  ruled(["panel", "sends-target"], "panel.sends-target", "device", "The target of the panel's SEND display, not an audio route"),
  // The LCD's selected channel or bus (F13-L-A, F13-L-B): written from --channel, --channel and --side, or --bus.
  binding({
    path: ["panel", "stereo-selection"],
    setting: "panel.stereo-selection",
    target: "device",
    summary: "The panel LCD's selection of a channel or bus, not an audio route",
    ...settingValueHelp("panel.stereo-selection"),
    effects: SELECTION_EFFECTS,
    selection: true,
  }),
  // Scene and recorder observations (F14-R-A, F16-R-A): reads, and the recorder's source assignments.
  ruled(["scene", "current"], "scene.current", "device", "The current scene"),
  ruled(["scene", "cursor"], "scene.cursor", "device", "The scene the panel's cursor is on"),
  ruled(["recorder", "state"], "recorder.state", "device", "The recorder's transport state"),
  ruled(["recorder", "card-present"], "recorder.card-present", "device", "Whether a card is in the recorder"),
  ruled(["recorder", "track-count"], "recorder.track-count", "device", "The recorder's track count"),
  // A recorder track pair's source (F07-R-B, F16-R-A): written as a pair; a read reads the pair, or one track with --track.
  paired(
    ruled(["recorder", "source"], "recorder.source-pair", "track-pair", "The source a recorder track pair records; a write does not change the track count", undefined, { effects: RECORDER_SOURCE_EFFECTS }),
    ruled(["recorder", "source"], "recorder.source", "track", "The source a recorder track records"),
  ),
  // A knob's assignment (F12-K-A): three strings, read and written in their order.
  binding({
    path: ["knob", "assignment"],
    setting: "knob.assignment",
    target: "knob",
    summary: "The function a panel knob of a bank is assigned, with its two parameters",
    value: knobTriplesHelp(),
    placeholder: "",
  }),
]);

/** Whether a setting can be written: a read-only one has no `set` command. */
export const isWritable = (setting: SettingId): boolean => settingDefinitions[setting].writable;

/** The binding and verb of a command path, if it is a setting command. */
export function settingCommandOf(path: readonly string[]): { readonly binding: SettingBinding; readonly verb: SettingCommandVerb } | undefined {
  const verb = path[path.length - 1];
  if (verb !== "get" && verb !== "set" && verb !== "watch") return undefined;
  const found = SETTING_BINDINGS.find((candidate) => candidate.path.length === path.length - 1 && candidate.path.every((word, i) => word === path[i]));
  if (found === undefined || (verb === "set" && !isWritable(found.setting))) return undefined;
  return { binding: found, verb };
}

/** `a, b and c`. */
function all(words: readonly string[]): string {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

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

/** The buses the LCD selection names (F13-L-B), in the shared rule's order. */
export const SELECTION_BUSES: readonly string[] = settingDefinitions["panel.stereo-selection"].rule.value.buses.map((bus) => bus.token);

/**
 * The help text of a panel selection's `--channel` (F13-L-A, F13-L-B), from
 * the shared channel lists: each model's mono channels by their numbers, its
 * fixed stereo channels by their first numbers, and how another is refused.
 */
export function selectionChannelHelp(): string {
  return `The channel to select. Without --side, a mono channel by its number: ${byModel((model) => MONO_CHANNELS[model])}. With --side, a fixed stereo channel by its first number: ${byModel((model) => STEREO_CHANNELS[model])}. A stereo channel's second number, a channel the model lacks, a mono channel with --side or a fixed stereo channel without it is refused as invalid`;
}

/** The help text of a panel selection's `--bus` (F13-L-B), from the shared rule's buses. */
export function selectionBusHelp(): string {
  return `The bus to select, given without --channel or --side: ${alternativesOf(SELECTION_BUSES)}`;
}

/** What a panel selection's `set` arguments name (F13-L-B): a channel, a fixed stereo channel and side, or a bus. */
export type SelectionArguments = { readonly channel: number; readonly side?: "left" | "right" } | { readonly bus: string };

/** The element's token that `set` arguments name (F13-L-B): `channel-N`, `channel-N-left|right` or the bus. */
export function selectionToken(given: SelectionArguments): string {
  if ("bus" in given) return given.bus;
  return given.side === undefined ? `channel-${given.channel}` : `channel-${given.channel}-${given.side}`;
}

/**
 * The `set` arguments that select an element (F13-L-B): `--channel` for a
 * mono channel, `--channel` and `--side` for a fixed stereo channel, `--bus`
 * for a bus; undefined for a value that names none, such as `unmapped`.
 */
export function selectionArguments(element: string): Readonly<Record<string, string>> | undefined {
  if (SELECTION_BUSES.includes(element)) return { bus: element };
  const match = /^channel-([1-9][0-9]*)(?:-(left|right))?$/.exec(element);
  if (match === null) return undefined;
  return match[2] === undefined ? { channel: match[1] as string } : { channel: match[1] as string, side: match[2] };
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

/**
 * The help text of `--band` (C12, F07): the bands, and where a bus writes
 * only some of them (a GEQ gain, F07-G), the bands each such bus writes.
 */
export function bandHelp(setting: SettingId, bands: readonly string[], verb: SettingVerb): string {
  const address = (settingDefinitions[setting].rule as { readonly address?: Readonly<Record<string, { readonly writableBands?: readonly string[] } | undefined>> }).address ?? {};
  const partial = verb === "get" ? [] : Object.entries(address).flatMap(([bus, entry]) =>
    entry?.writableBands !== undefined && entry.writableBands.length < bands.length ? [`on ${bus}, a write is defined at ${all(entry.writableBands)} only`] : [],
  );
  return `The band: ${bands.slice(0, -1).join(", ")} or ${bands[bands.length - 1]}${partial.length === 0 ? "" : `; ${partial.join("; ")}, another band being refused as unsupported`}`;
}

/** The knob assignment's rule (F12-K): its banks, knobs, components and the triples a write takes. */
interface KnobRule {
  readonly banks: number;
  readonly knobs: readonly string[];
  readonly components: readonly { readonly name: string }[];
  readonly triples: readonly (readonly [string, string, string])[];
}

function knobRule(): KnobRule {
  return settingDefinitions["knob.assignment"].rule as unknown as KnobRule;
}

/** The triples a knob assignment write takes (F12-K-A), each as its three exact strings. */
export function knobTriplesHelp(): string {
  const triples = knobRule().triples.map((triple) => triple.map((each) => JSON.stringify(each)).join(", "));
  return `Exactly one of these function, parameter1 and parameter2 triples, written in that order, an empty parameter given as "": ${triples.join("; ")}`;
}

/** The help text of `--bank` and `--knob` (F12-K-A). */
export function knobTargetHelp(): { readonly bank: string; readonly knob: string } {
  const rule = knobRule();
  return { bank: `The knob bank: 1 to ${rule.banks}, not the bank the panel shows`, knob: `The knob: ${alternativesOf([...rule.knobs])} (panel ${rule.knobs.map((each) => each.toUpperCase()).join(", ")})` };
}

/** The help text of `--track` (F16-R): the recorder's tracks. */
export function trackHelp(setting: SettingId): string {
  const tracks = (settingDefinitions[setting].rule as { readonly tracks?: number }).tracks ?? 0;
  return `The recorder track: 1 to ${tracks}, whatever the track count`;
}

/** A recorder track pair's help (F07-R-B): its numbers and the tracks each one is. */
export function trackPairHelp(setting: SettingId): string {
  const tracks = (settingDefinitions[setting].rule as unknown as { readonly tracks: { readonly tracks: number } }).tracks.tracks;
  return `The recorder track pair: 1 to ${Math.floor(tracks / 2)}, pair p being tracks 2p-1 and 2p, whatever the track count`;
}

/** Whether a side setting has a bus without sides (oscillator.assign's FX buses): its --side is then optional. */
export function sideOptional(setting: SettingId): boolean {
  const address = (settingDefinitions[setting].rule as { readonly address?: Readonly<Record<string, { readonly sideless?: boolean } | undefined>> }).address ?? {};
  return Object.values(address).some((entry) => entry?.sideless === true);
}

/** A send route of the shared rule (F05-S): its source kind, destination kind and write gate. */
interface SendRoute {
  readonly from: "mono" | "stereo" | "fx";
  readonly to: "mix" | "fx";
  readonly write: boolean | readonly Model[];
}

/** A send setting's shared rule: the tokens it reads, and its routes. */
interface SendRule {
  readonly knownSources: readonly string[];
  readonly knownDestinations: readonly string[];
  readonly routes: readonly SendRoute[];
}

const sendRuleOf = (setting: SettingId): SendRule => settingDefinitions[setting].rule as unknown as SendRule;

const FROM: Readonly<Record<SendRoute["from"], string>> = { mono: "a mono channel", stereo: "a stereo channel", fx: "fx-1 or fx-2" };
const TO: Readonly<Record<SendRoute["to"], string>> = { mix: "mix-1 or mix-2", fx: "fx-1 or fx-2" };

/**
 * The help text of a send's `--source`, from the shared channel lists (C12):
 * each model's channels as `channel-N`, and the FX returns.
 */
export function sendSourceHelp(): string {
  const channels = byModel((model) => [...(MONO_CHANNELS[model] as readonly number[]), ...(STEREO_CHANNELS[model] as readonly number[])].sort((a, b) => a - b));
  return `The send's source: channel-N, a channel by its number (a stereo channel by its first): N is ${channels}; or fx-1 or fx-2, an FX return`;
}

/**
 * The help text of a send's `--destination`, from the shared routes (F05-S):
 * the sends the setting has, and for `set` the sends and models a write is
 * defined for; another is refused as unsupported.
 */
export function sendDestinationHelp(setting: SettingId, verb: SettingVerb): string {
  const { routes } = sendRuleOf(setting);
  const has = `The send's destination, mix-1, mix-2, fx-1 or fx-2. This setting has the sends from ${all(routes.map((route) => `${FROM[route.from]} to ${TO[route.to]}`))}; another send is refused as unsupported`;
  if (verb === "get") return has;
  const everywhere: string[] = [];
  const some = new Map<string, string[]>();
  const add = (models: readonly Model[], phrase: string) => {
    if (models.length === MODELS.length) everywhere.push(phrase);
    else {
      const key = all(MODELS.filter((model) => models.includes(model)));
      some.set(key, [...(some.get(key) ?? []), phrase]);
    }
  };
  for (const route of routes) {
    if (route.write === true) add(MODELS, `${FROM[route.from]} to ${TO[route.to]}`);
    else if (route.write !== false) add(route.write, `${FROM[route.from]} to ${TO[route.to]}`);
  }
  const written = [...(everywhere.length === 0 ? [] : [`${all(everywhere)} on every model`]), ...[...some].map(([models, phrases]) => `${all(phrases)} on ${models}`)];
  const writes = written.length === 0 ? "A write is defined for no send" : `A write is defined for ${written.join("; ")}`;
  return `${has}. ${writes}; a write to another send, or on another model, is refused as unsupported`;
}

/** A bus setting's shared rule: the buses it has, each with its write gate. */
type BusAddresses = Readonly<Record<string, { readonly write: boolean | readonly Model[] }>>;

/**
 * The help text of `--bus`, from the shared rule (F05-B): the buses the
 * setting has, and for `set` the buses and models a write is defined for.
 */
export function busHelp(setting: SettingId, verb: SettingVerb): string {
  const address = (settingDefinitions[setting].rule as unknown as { readonly address: BusAddresses }).address;
  const buses = Object.keys(address);
  const has = `The bus, one this setting has: ${alternativesOf(buses)}; another bus is refused as unsupported`;
  if (verb === "get") return has;
  // A band setting's bus holds a gate for each band: the bus is written on a model where one of its bands is.
  const gates = (entry: unknown): readonly (boolean | readonly Model[] | undefined)[] => {
    const own = entry as { readonly write?: boolean | readonly Model[]; readonly writableBands?: readonly string[] } | undefined;
    // A GEQ gain's bus names the bands it writes, on every model.
    if (own?.writableBands !== undefined) return [own.writableBands.length > 0];
    if (own === undefined || Object.hasOwn(own, "write")) return [own?.write];
    return Object.values(own as Readonly<Record<string, { readonly write?: boolean | readonly Model[] }>>).map((band) => band?.write);
  };
  const entries = buses.flatMap((bus) => {
    const models = MODELS.filter((model) => gates(address[bus]).some((write) => write === true || (Array.isArray(write) && write.includes(model))));
    return models.length === 0 ? [] : [[bus, models] as const];
  });
  const writes = entries.length === 0 ? "A write is defined for no bus" : `A write is defined for ${tokensByModels(entries)}`;
  const banded = Object.values(address).some((entry) => entry !== undefined && (!Object.hasOwn(entry, "write") || Object.hasOwn(entry, "writableBands")));
  return `${has}. ${writes}${banded ? " (at one band or more)" : ""}; a write to another bus, or on another model, is refused as unsupported`;
}

/**
 * The help text of `--output`, from the shared rule (F08-M): the outputs the
 * setting has, and for `set` the outputs and models a write is defined for.
 */
export function outputHelp(setting: SettingId, verb: SettingVerb): string {
  const address = (settingDefinitions[setting].rule as unknown as {
    readonly address: Readonly<Record<string, { readonly write?: boolean | readonly Model[]; readonly models?: readonly Model[] }>>;
  }).address;
  const outputs = Object.keys(address);
  // An output an address names models for exists on those models only.
  const present = (output: string): readonly Model[] => address[output]?.models ?? MODELS;
  const has = `The output, one this setting has: ${tokensByModels(outputs.map((output) => [output, present(output)] as const))}; another output is refused as unsupported`;
  if (verb === "get") return has;
  const entries = outputs.flatMap((output) => {
    // An address without a write gate is written on every model it is on.
    const write = address[output]?.write ?? true;
    const gated = write === true ? MODELS : Array.isArray(write) ? (write as readonly Model[]) : [];
    const models = gated.filter((model) => present(output).includes(model));
    return models.length === 0 ? [] : [[output, models] as const];
  });
  const writes = entries.length === 0 ? "A write is defined for no output" : `A write is defined for ${tokensByModels(entries)}`;
  return `${has}. ${writes}; a write to another output, or on another model, is refused as unsupported`;
}

/** `a, b or c`. */
function alternativesOf(words: readonly string[]): string {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`;
}

/**
 * The help of an FX-return parameter's `--bus` (F06-F): the FX buses, with
 * each bus's rate ceiling from the FX type's catalog limits, where its
 * effects share one.
 */
export function fxBusHelp(setting: SettingId): string {
  const buses = Object.keys(fxRuleOfSetting(setting)?.buses ?? {});
  const type = settingDefinitions["bus.fx.type"].rule as unknown as {
    readonly value?: SelectorLimitsHolder;
    readonly address: Readonly<Record<string, { readonly value?: SelectorLimitsHolder }>>;
  };
  const ceilings = buses.flatMap((bus) => {
    const menu = type.address[bus]?.value ?? type.value;
    const rates = [...new Set((menu?.choices ?? []).map((choice) => menu?.limits?.[choice.token]?.maxRateHz ?? null))];
    return rates.length === 1 && rates[0] !== null ? [`${bus} up to ${(rates[0] as number) / 1000} kHz`] : [];
  });
  const limits = ceilings.length === 0 ? "" : `; limits from the definitions, not checked before a read or write: ${ceilings.join("; ")}`;
  return `The FX bus: ${alternativesOf(buses)}; another bus is refused as unsupported${limits}`;
}

/** A selector's choices with their catalog limits, as the FX type holds them. */
interface SelectorLimitsHolder {
  readonly choices: readonly { readonly token: string }[];
  readonly limits?: Readonly<Record<string, { readonly maxRateHz: number | null } | undefined>>;
}

/**
 * The help of an FX-return parameter's `--effect` (F06-F): each bus's
 * effects, and that the bus's type is read and must be this one.
 */
export function fxEffectHelp(setting: SettingId): string {
  const effects = Object.entries(fxRuleOfSetting(setting)?.effects ?? {});
  const groups: { readonly buses: string; readonly effects: string[] }[] = [];
  for (const [effect, entry] of effects) {
    const buses = all(Object.keys(entry?.selector ?? {}));
    const group = groups.find((each) => each.buses === buses);
    if (group === undefined) groups.push({ buses, effects: [effect] });
    else group.effects.push(effect);
  }
  return `The effect the FX bus is expected to have: ${groups.map(({ buses, effects }) => `${all(effects)} on ${buses}`).join("; ")}. The bus's type is read first; another type is refused (precondition_failed), and nothing is read or written at the parameter`;
}

/** The help of an FX-return parameter's `--parameter` (F06-F): each group of effects' parameters. */
export function fxParameterHelp(setting: SettingId): string {
  const effects = Object.entries(fxRuleOfSetting(setting)?.effects ?? {});
  const groups: { readonly names: string; readonly effects: string[] }[] = [];
  for (const [effect, entry] of effects) {
    const names = Object.keys(entry?.parameters ?? {}).join(", ");
    const group = groups.find((each) => each.names === names);
    if (group === undefined) groups.push({ names, effects: [effect] });
    else group.effects.push(effect);
  }
  return `The parameter: ${groups.map(({ names, effects }) => `${names} for ${all(effects)}`).join("; ")}; a parameter that belongs only to another effect is rejected as unsupported`;
}

/** The holder help of an Insert-FX parameter's `--channel` or `--bus` (F06-P-A), from the shared holder lists. */
export function insertHolderHelp(setting: SettingId): string {
  const rule = insertRuleOfSetting(setting);
  if (rule?.holders.kind === "bus") {
    const holders = Object.keys(rule.holders.selectors);
    return `The bus whose Insert-FX holds the effect: ${alternativesOf(holders)}; another bus is refused as unsupported`;
  }
  return `The number of the mono channel whose Insert-FX holds the effect: ${byModel((model) => MONO_CHANNELS[model])}. A stereo channel does not have this setting`;
}

/** The help of an Insert-FX parameter's `--effect` (F06-P-A): the domain's effects, and the selector checks. */
export function insertEffectHelp(setting: SettingId): string {
  const rule = insertRuleOfSetting(setting);
  const effects = Object.keys(rule?.effects ?? {});
  const others = (rule?.knownEffects ?? []).filter((effect) => !effects.includes(effect));
  const refused = others.length === 0 ? "" : `; ${alternativesOf(others)} is refused as unsupported`;
  return `The effect the holder is expected to select: ${alternativesOf(effects)}${refused}. The holder's Insert-FX type is read first; another type is refused (precondition_failed), and nothing is read or written at the parameter`;
}

/** The help of an Insert-FX parameter's `--parameter` (F06-P-A): each group of effects' parameters. */
export function insertParameterHelp(setting: SettingId): string {
  const groups: { readonly names: string; readonly effects: string[] }[] = [];
  for (const [effect, entry] of Object.entries(insertRuleOfSetting(setting)?.effects ?? {})) {
    const names = Object.keys(entry?.parameters ?? {}).join(", ");
    const group = groups.find((each) => each.names === names);
    if (group === undefined) groups.push({ names, effects: [effect] });
    else group.effects.push(effect);
  }
  return `The parameter: ${groups.map(({ names, effects }) => `${names} for ${all(effects)}`).join("; ")}; a parameter that belongs only to another effect is rejected as unsupported`;
}

/**
 * The help of an Insert-FX parameter's `--band` (F06-M-A): the parameters
 * that have bands, for each effect, and that another parameter takes none.
 * Undefined where no effect of the domain has one.
 */
export function insertBandHelp(setting: SettingId): string | undefined {
  const rule = insertRuleOfSetting(setting);
  const banded = Object.entries(rule?.effects ?? {}).flatMap(([effect, entry]) => {
    const names = Object.entries(entry?.parameters ?? {}).filter(([, field]) => field !== undefined && "bands" in field).map(([name]) => name);
    return names.length === 0 ? [] : [`${all(names)} of ${effect}`];
  });
  if (banded.length === 0) return undefined;
  return `The band: ${alternativesOf(rule?.bands ?? [])}, required for ${all(banded)}; another parameter takes none, and a band given to one is refused as invalid`;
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
