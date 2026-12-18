// The command-binding table: every command path, the modes it runs in, and the
// named arguments it accepts. The parser and help read this table and nothing
// else, so a command or argument exists in both or in neither.

import { LEVEL_TAPS, METER_BUSES, METER_PROCESSORS } from "@urx/device-control/catalog";
import { bandsOf } from "../values.js";
import {
  bandHelp,
  busHelp,
  channelHelp,
  fxBusHelp,
  fxEffectHelp,
  fxParameterHelp,
  inputHelp,
  insertBandHelp,
  insertEffectHelp,
  insertHolderHelp,
  insertParameterHelp,
  isWritable,
  knobTargetHelp,
  outputHelp,
  pairHelp,
  sendDestinationHelp,
  sendSourceHelp,
  selectionBusHelp,
  SETTING_BINDINGS,
  selectionChannelHelp,
  sideOptional,
  sourceHelp,
  trackHelp,
  trackPairHelp,
  type SettingBinding,
  type SettingVerb,
} from "./settings.js";

/** Where a command line comes from: the OS shell, the console prompt or a command file. */
export type Mode = "one-shot" | "console" | "command-file";

export const MODES: readonly Mode[] = Object.freeze(["one-shot", "console", "command-file"]);

/** A named argument: a valueless flag (`--json`) or one that takes a value (`--device <id>`). */
export interface ArgumentSpec {
  readonly name: string;
  readonly kind: "flag" | "value";
  /** For a value argument, the placeholder shown in usage lines. */
  readonly placeholder?: string;
  readonly description: string;
  readonly required?: boolean;
  /** The modes the argument is accepted in, when narrower than the command's own. */
  readonly modes?: readonly Mode[];
}

export interface PositionalSpec {
  readonly name: string;
  readonly description: string;
}

export interface CommandSpec {
  readonly path: readonly string[];
  readonly summary: string;
  readonly modes: readonly Mode[];
  readonly arguments: readonly ArgumentSpec[];
  /** A command takes at most one positional argument, and it is then required. */
  readonly positional?: PositionalSpec;
  /** Paragraphs the command's help prints after its summary. */
  readonly notes?: readonly string[];
}

const JSON_FLAG: ArgumentSpec = Object.freeze({
  name: "json",
  kind: "flag",
  description: "Print the result as JSON on standard output",
});

const VERBOSE_FLAG: ArgumentSpec = Object.freeze({
  name: "verbose",
  kind: "flag",
  description: "Print diagnostics on standard error",
  modes: Object.freeze(["one-shot"] as const),
});

const DEVICE_ARGUMENT: ArgumentSpec = Object.freeze({
  name: "device",
  kind: "value",
  placeholder: "<device-id>",
  description: "Use the device with this ID from `device list`. Without it, the only online device is used",
});

const DRY_RUN_FLAG: ArgumentSpec = Object.freeze({
  name: "dry-run",
  kind: "flag",
  description: "Show the operations that would run, without changing the device",
});

const ONE_SHOT_DRY_RUN: ArgumentSpec = Object.freeze({
  ...DRY_RUN_FLAG,
  description: "Show the write that would be sent, without sending it",
  modes: Object.freeze(["one-shot"] as const),
});

/** A setting line selects no device: the console's and the command file's connection is the session's (D13). */
const SETTING_DEVICE: ArgumentSpec = Object.freeze({ ...DEVICE_ARGUMENT, modes: Object.freeze(["one-shot"] as const) });

/** `--json` on a setting line in the console; a command file's output format is the whole file's (O8). */
const SETTING_JSON: ArgumentSpec = Object.freeze({ ...JSON_FLAG, modes: Object.freeze(["one-shot", "console"] as const) });
/** A watch's --json: one record a line (NDJSON), each observation and then the result (O15). */
const WATCH_JSON: ArgumentSpec = Object.freeze({ ...SETTING_JSON, description: "Print each observation, then the result, as one JSON record a line on standard output" });

const command = (spec: CommandSpec): CommandSpec =>
  Object.freeze({
    ...spec,
    path: Object.freeze([...spec.path]),
    modes: Object.freeze([...spec.modes]),
    arguments: Object.freeze([...spec.arguments]),
    ...(spec.notes === undefined ? {} : { notes: Object.freeze([...spec.notes]) }),
  });

/** The target arguments of one bound setting's command, by its target syntax. */
function targetArguments(setting: SettingBinding, verb: SettingVerb): ArgumentSpec[] {
  if (setting.target === "input") return [{ name: "input", kind: "value", placeholder: "<n>", description: inputHelp(setting.setting), required: true }];
  if (setting.target === "source") return [{ name: "source", kind: "value", placeholder: "<source>", description: sourceHelp(setting.setting, verb), required: true }];
  if (setting.target === "pair") return [{ name: "channel", kind: "value", placeholder: "<n>", description: pairHelp(setting.setting), required: true }];
  if (setting.target === "send") {
    return [
      { name: "source", kind: "value", placeholder: "channel-<n>|fx-1|fx-2", description: sendSourceHelp(), required: true },
      { name: "destination", kind: "value", placeholder: "mix-1|mix-2|fx-1|fx-2", description: sendDestinationHelp(setting.setting, verb), required: true },
    ];
  }
  if (setting.target === "bus") return [{ name: "bus", kind: "value", placeholder: "<bus>", description: busHelp(setting.setting, verb), required: true }];
  if (setting.target === "device") return [];
  if (setting.target === "knob") {
    const help = knobTargetHelp();
    return [
      { name: "bank", kind: "value", placeholder: "<n>", description: help.bank, required: true },
      { name: "knob", kind: "value", placeholder: "a|b|c|d", description: help.knob, required: true },
    ];
  }
  if (setting.target === "track") return [{ name: "track", kind: "value", placeholder: "<n>", description: trackHelp(setting.setting), required: true }];
  // A source pair (F07-R-B): its destination; a read may name one side or track instead, which it then reads alone.
  if (setting.target === "output-pair" || setting.target === "bus-pair") {
    const side = setting.sideRead as SettingBinding;
    const target: ArgumentSpec[] =
      setting.target === "output-pair"
        ? [{ name: "output", kind: "value", placeholder: "<output>", description: outputHelp(side.setting, verb), required: true }]
        : [{ name: "bus", kind: "value", placeholder: "<bus>", description: busHelp(side.setting, verb), required: true }];
    if (verb === "get") target.push({ name: "side", kind: "value", placeholder: "left|right", description: "Read this side's source alone instead of the pair; a write takes no side" });
    return target;
  }
  if (setting.target === "track-pair") {
    const side = setting.sideRead as SettingBinding;
    const pair: ArgumentSpec = { name: "pair", kind: "value", placeholder: "<n>", description: trackPairHelp(setting.setting), required: verb !== "get" };
    if (verb !== "get") return [pair];
    return [pair, { name: "track", kind: "value", placeholder: "<n>", description: `Read this track's source alone instead of a pair: ${lowerFirst(trackHelp(side.setting))}; give --pair or --track` }];
  }
  if (setting.target === "output" || setting.target === "output-side") {
    const target: ArgumentSpec[] = [{ name: "output", kind: "value", placeholder: "<output>", description: outputHelp(setting.setting, verb), required: true }];
    if (setting.target === "output-side") target.push({ name: "side", kind: "value", placeholder: "left|right", description: "The side of the output", required: true });
    return target;
  }
  if (setting.target === "bus-side" || setting.target === "bus-band" || setting.target === "bus-side-band") {
    const target: ArgumentSpec[] = [{ name: "bus", kind: "value", placeholder: "<bus>", description: busHelp(setting.setting, verb), required: true }];
    if (setting.target !== "bus-band") {
      const optional = sideOptional(setting.setting);
      target.push({ name: "side", kind: "value", placeholder: "left|right", description: optional ? "The side of a stereo bus; a bus without sides takes none" : "The side of the bus", required: !optional });
    }
    if (setting.target !== "bus-side") {
      const bands = bandsOf(setting.setting) ?? [];
      const placeholder = bands.join("|").length <= 32 ? bands.join("|") : "<band>";
      target.push({ name: "band", kind: "value", placeholder, description: bandHelp(setting.setting, bands, verb), required: true });
    }
    return target;
  }
  if (setting.target === "insert-parameter") {
    // A mono channel or an output bus, the expected effect, the parameter and, for a band parameter, its band (F06-P-A, F06-M-A).
    const band = insertBandHelp(setting.setting);
    const holder: ArgumentSpec = setting.setting.startsWith("bus.")
      ? { name: "bus", kind: "value", placeholder: "<bus>", description: insertHolderHelp(setting.setting), required: true }
      : { name: "channel", kind: "value", placeholder: "<n>", description: insertHolderHelp(setting.setting), required: true };
    return [
      holder,
      { name: "effect", kind: "value", placeholder: "<effect>", description: insertEffectHelp(setting.setting), required: true },
      { name: "parameter", kind: "value", placeholder: "<parameter>", description: insertParameterHelp(setting.setting), required: true },
      ...(band === undefined ? [] : [{ name: "band", kind: "value", placeholder: "low|mid|high", description: band } as const]),
    ];
  }
  if (setting.target === "fx-parameter") {
    return [
      { name: "bus", kind: "value", placeholder: "fx-1|fx-2", description: fxBusHelp(setting.setting), required: true },
      { name: "effect", kind: "value", placeholder: "<effect>", description: fxEffectHelp(setting.setting), required: true },
      { name: "parameter", kind: "value", placeholder: "<parameter>", description: fxParameterHelp(setting.setting), required: true },
    ];
  }
  const target: ArgumentSpec[] = [{ name: "channel", kind: "value", placeholder: "<n>", description: channelHelp(setting.setting), required: true }];
  if (setting.target === "channel-side") {
    target.push({ name: "side", kind: "value", placeholder: "left|right", description: "The side of a stereo channel: required for a stereo channel, refused for a mono one" });
  }
  if (setting.target === "channel-band") {
    const bands = bandsOf(setting.setting) ?? [];
    target.push({ name: "band", kind: "value", placeholder: bands.join("|"), description: `The band: ${bands.slice(0, -1).join(", ")} or ${bands[bands.length - 1]}`, required: true });
  }
  return target;
}

/**
 * The value arguments of a setting's set: `--value`, a knob assignment's
 * three strings (F12-K-A), each required, an empty one given as "", or a
 * panel selection's channel, side or bus, the run checking which of them
 * were given together (F13-L-A, F13-L-B).
 */
function valueArguments(setting: SettingBinding): ArgumentSpec[] {
  if (setting.selection === true) {
    return [
      { name: "channel", kind: "value", placeholder: "<n>", description: selectionChannelHelp(), required: false },
      { name: "side", kind: "value", placeholder: "left|right", description: "With --channel, the side of the fixed stereo channel to select", required: false },
      { name: "bus", kind: "value", placeholder: "<bus>", description: selectionBusHelp(), required: false },
    ];
  }
  if (setting.target !== "knob") return [{ name: "value", kind: "value", get placeholder() { return setting.placeholder; }, get description() { return setting.value; }, required: true }];
  return [
    { name: "function", kind: "value", placeholder: "<function>", description: `The function. ${setting.value}`, required: true },
    { name: "parameter1", kind: "value", placeholder: "<parameter1>", description: "The first parameter, as the triple names it", required: true },
    { name: "parameter2", kind: "value", placeholder: "<parameter2>", description: "The second parameter, as the triple names it", required: true },
  ];
}

/**
 * The `get` and `watch` commands of one bound setting, and its `set` command
 * where the setting can be written (K35). A watch runs one-shot or in the
 * console only, never in a command file (M2).
 */
function settingCommands(setting: SettingBinding): CommandSpec[] {
  const modes: Mode[] = ["one-shot", "console", "command-file"];
  const target = targetArguments(setting, "get");
  // A panel selection's read is its token (F13-L-A), which no --value describes; its write's effects, likewise.
  const shared = setting.notes ?? [];
  const read = setting.selection === true ? { notes: [...shared, `A read gives ${setting.value}.`] } : shared.length === 0 ? {} : { notes: shared };
  const written = setting.selection === true && setting.effects !== undefined ? { notes: [...shared, `${setting.effects}.`] } : shared.length === 0 ? {} : { notes: shared };
  const get = command({ path: [...setting.path, "get"], summary: `Read ${lowerFirst(setting.summary)}`, modes, arguments: [...target, SETTING_DEVICE, SETTING_JSON, VERBOSE_FLAG], ...read });
  const watch = command({
    path: [...setting.path, "watch"],
    summary: `Watch ${lowerFirst(setting.summary)}: its value, then each change, read again 1 second after each read, until Ctrl+C`,
    modes: ["one-shot", "console"],
    arguments: [...target, SETTING_DEVICE, WATCH_JSON, VERBOSE_FLAG],
    ...read,
  });
  if (!isWritable(setting.setting)) return [get, watch];
  return [
    get,
    watch,
    command({
      path: [...setting.path, "set"],
      summary: `Write ${lowerFirst(setting.summary)}`,
      modes,
      ...written,
      arguments: [
        ...targetArguments(setting, "set"),
        ...valueArguments(setting),
        SETTING_DEVICE,
        SETTING_JSON,
        VERBOSE_FLAG,
        ONE_SHOT_DRY_RUN,
      ],
    }),
  ];
}

/**
 * The meter watches (F10-M-A, M6): one point each, in the shell and the console
 * only. Which arguments go together is checked when the command runs; the
 * tokens come from urx-device's meter catalog.
 */
function meterCommands(): CommandSpec[] {
  const modes: Mode[] = ["one-shot", "console"];
  const tail = [SETTING_DEVICE, WATCH_JSON, VERBOSE_FLAG];
  const channel: ArgumentSpec = {
    name: "channel",
    kind: "value",
    placeholder: "<n>",
    description: "A channel, numbered as the setting commands number it: a stereo channel by its first number",
  };
  const taps = (family: keyof typeof LEVEL_TAPS) => Object.keys(LEVEL_TAPS[family]).join(", ");
  return [
    command({
      path: ["meter", "level", "watch"],
      summary: "Watch the level at one meter point: each reading the device sends, at most 10 rows a second, until Ctrl+C",
      modes,
      arguments: [
        { ...channel, description: `${channel.description}; with --tap` },
        { name: "bus", kind: "value", placeholder: "<bus>", description: `A bus, with --tap: ${METER_BUSES.join(", ")}` },
        {
          name: "tap",
          kind: "value",
          placeholder: "<tap>",
          description: `Where on the channel or bus: a mono channel's ${taps("mono")}; a stereo channel's ${taps("stereo")}; stereo's ${taps("stereoBus")}; a MIX bus's ${taps("mix")}; an FX bus's ${taps("fx")}; stream's ${taps("stream")}; a MONITOR's ${taps("monitor")}`,
        },
        { name: "point", kind: "value", placeholder: "cue|oscillator", description: "A point with no channel, bus or tap" },
        ...tail,
      ],
    }),
    command({
      path: ["meter", "reduction", "watch"],
      summary: "Watch the gain reduction at one meter point: each reading the device sends, at most 10 rows a second, until Ctrl+C",
      modes,
      arguments: [
        { ...channel, description: `${channel.description}; with --processor` },
        { name: "processor", kind: "value", placeholder: METER_PROCESSORS.join("|"), description: "The channel's processor: gate or comp on a mono channel, ducker on a stereo one" },
        {
          name: "engine",
          kind: "value",
          placeholder: "input-insert|output-insert",
          description: "A shared Insert-FX engine, whichever channel or bus holds it: input-insert, or output-insert with --band",
        },
        { name: "band", kind: "value", placeholder: "1|2|3", description: "The output engine's measurement position: 1 for a single-band effect; 1, 2 and 3 for Multi-band Comp's low, mid and high" },
        ...tail,
      ],
    }),
  ];
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** Every command, in the order help lists them. */
export const COMMANDS: readonly CommandSpec[] = Object.freeze([
  command({
    path: ["console"],
    summary: "Start an interactive session connected to one device",
    modes: ["one-shot"],
    arguments: [DEVICE_ARGUMENT, VERBOSE_FLAG],
  }),
  command({
    path: ["device", "list"],
    summary: "List the online devices and their IDs",
    modes: ["one-shot", "console"],
    arguments: [JSON_FLAG, VERBOSE_FLAG],
  }),
  command({
    path: ["device", "current"],
    summary: "Show the selected device, or that none is connected",
    modes: ["console"],
    arguments: [JSON_FLAG],
  }),
  command({
    path: ["device", "use"],
    summary: "Close the current connection and connect to another device",
    modes: ["console"],
    arguments: [
      {
        name: "id",
        kind: "value",
        placeholder: "<device-id>",
        description: "The ID of the device to connect to, from `device list`",
        required: true,
      },
      JSON_FLAG,
    ],
  }),
  command({
    path: ["exit"],
    summary: "End the console session",
    modes: ["console"],
    arguments: [],
  }),
  command({
    path: ["run"],
    summary: "Run the commands in a command file against one device",
    modes: ["one-shot"],
    arguments: [DEVICE_ARGUMENT, JSON_FLAG, VERBOSE_FLAG, DRY_RUN_FLAG],
    positional: {
      name: "<file>",
      description: "The command file. A relative path is resolved against the working directory",
    },
  }),
  command({
    path: ["settings", "apply"],
    summary: "Apply the CURRENT settings of a settings file (.urxf) to the connected device",
    modes: ["one-shot", "console", "command-file"],
    arguments: [SETTING_DEVICE, SETTING_JSON, VERBOSE_FLAG, { ...ONE_SHOT_DRY_RUN, description: "Show the writes that would be sent, in order, without sending any" }],
    positional: {
      name: "<file>",
      description: "The settings file. A relative path is resolved against the working directory; on a command-file line, against the command file's folder",
    },
    notes: [
      "The file is read once and every chunk's structure is checked; only its CURRENT chunk is applied. Its values are read for the connected device's model: the file does not record which model saved it, and nothing is converted from another model's channel numbering.",
      "Each setting the model's coverage includes needs a valid value in the file, or nothing is sent. The sample rate and Follow USB are not changed: the device's sample rate must be the file's, and a change to it while the file is applied stops the writes not yet sent. The writes are sent one at a time in a fixed order, each with its own checks, and stop at the first failure; writes already accepted are kept, and nothing is undone or read back.",
      "Values are rounded as each setting's `set` rounds them, and sent in the setting's own encoding. The result lists every planned write with its outcome, then each known setting the file is not applied to, with its reason: excluded_by_scope, not_writable, inactive_bank or device_controlled. Effect parameters an effect selector does not select, and file data no setting reads, are not listed.",
    ],
  }),
  ...SETTING_BINDINGS.flatMap(settingCommands),
  ...meterCommands(),
  command({
    path: ["self-test"],
    summary: "Write each setting of the connected device to another value and back, and report what was read",
    modes: ["one-shot", "console"],
    arguments: [
      SETTING_DEVICE,
      SETTING_JSON,
      VERBOSE_FLAG,
      { ...ONE_SHOT_DRY_RUN, description: "Read every setting and show the value each would be written to, without writing any" },
    ],
    notes: [
      "Every writable setting at every target the model has is read once, written to another valid value, read back, written back to the value first read and read again; once everything is written back, each is read once more, and one read other than it was first read, or that the device refuses to read then, is written back once more, on its own, and read again, after which every setting is read once more. Output levels, bus masters and input gains are first written to their lowest value and are written back last; if one does not read back at its lowest value, they are written back and nothing else is written, and one notified above it later stops the run before its next test write. No oscillator setting, +48V, the sample rate, Follow USB or Auto Power OFF is ever written, nor a recorder source once the recorder is not stopped, nor a setting the device sets itself while another says so, as `settings apply` leaves it (the manual compressor values under 1-knob or Auto Makeup, for example), or while that other setting cannot be read.",
      "A setting whose write changes other settings (a stereo link, a processing mode, an effect type, a 1-knob control, SSMCS Morphing, a REV-X Room Size, a CUE switch, the CUE Mode, a HI-Z or Clip Safe switch) is written and written back on its own before the others, and only when every setting was read; once one of them was written, every other setting is read again before the test writes, as such a write can change one with no notification. A value first read that its own write cannot give back (an LCD selection that names no element, a value between the write's steps, a knob assignment the command does not list) is written back as the device stored it, and is not written where the value stored does not read as the value first read; a name the device holds as a preset is not written, and is read again at the end. A level or gain that cannot be read stops the run before any write.",
      "The first Ctrl+C ends the test writes: none is sent after it, and the run writes everything back, as when it completes, and ends as interrupted. A second Ctrl+C, a Console Lock, a lost connection or the console's input ending stops the run at once, and nothing more is written back. The result lists one `set` line for each setting the run left other than it was first read, after such a stop or as read at the end, and after the line of a setting whose write changes others, one for each setting its writes were seen to change, which that line changes again; saved to a file, they run with `urx run <file>`. A setting the device refuses to read at the end is not taken as written back, nor is the device after a stop that comes once anything was written and before every setting is read at the end. A setting whose value first read its own write cannot give back gets no line, nor does a name held as a preset: it is listed with the value first read.",
      "A setting that reads back what was written shows that its address keeps a value; it does not show what the setting does on the device.",
    ],
  }),
]);

/** Whether an argument is accepted in a mode: the command's modes, narrowed by the argument's own. */
export function acceptsArgument(argument: ArgumentSpec, mode: Mode): boolean {
  return argument.modes === undefined || argument.modes.includes(mode);
}
