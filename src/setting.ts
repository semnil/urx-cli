// One-shot `get` and `set` of one setting (Q1, W1–W3, W6, O10, O13): the
// target and value read from the arguments, one connection to the selected
// device, urx-device's operation for the setting, and one result. A write runs
// under the Console Lock guard (F20-L-A); a dry run sends no write.

import { channelIndex, MODELS, settingDefinitions, type Model } from "@urx/device-control/catalog";
import {
  ConsoleLockGuard,
  dryRunSetting,
  dryRunSettingAfter,
  OperationContext,
  operationFailureOf,
  previewSetting,
  readSetting,
  settingHandlers,
  validateSetting,
  writeSetting,
  type AffectedConditions,
  type CompositeReadProgress,
  type CompositeStep,
  type OperationFailure,
  type PendingEffects,
  type Reading,
  type VerifiedPlan,
  type WritePlan,
  type WriteProgress,
  type WriteResult,
} from "@urx/device-control/operations";
import { SELECTION_BUSES, selectionToken, SETTING_BINDINGS, sideOptional, type SelectionArguments, type SettingBinding, type SettingCommandVerb, type SettingVerb } from "./cli/settings.js";
import { CommandRun, type Outcome } from "./command-run.js";
import { onConnection, type ConsoleCommand, type VerifiedDevice } from "./connect.js";
import type { Diagnostics } from "./diagnostics.js";
import { ABANDONED, type CommandInterruption } from "./interrupts.js";
import { failure, laterFailure, operationFailure } from "./messages.js";
import type { AddonCheck } from "./native/addon.js";
import type { ConnectionEnd } from "./native/end.js";
import { AddonTransport } from "./native/transport.js";
import type { OutputFailure, OutputStream } from "./output.js";
import { baseExitCode, EXIT, jsonLine, type CauseCode, type ResultError } from "./result.js";
import {
  bandsOf,
  effectCandidateRules,
  effectValueRuleOf,
  fxRuleOfSetting,
  insertRuleOfSetting,
  isSupported,
  pairRuleOf,
  parseValue,
  quoted,
  sameValue,
  targetRuleOf,
  valueJson,
  valueRuleOf,
  valueText,
} from "./values.js";
import { Pause, WATCH_INTERVAL_MS, WatchOutput } from "./watch.js";

export interface SettingIo {
  readonly stdout: OutputStream;
  readonly diagnostics: Diagnostics;
  readonly addon: () => AddonCheck;
  readonly interruption: CommandInterruption;
  readonly listPort?: number;
  /** The wait between a watch's reads, for tests; M4's 1 second otherwise. */
  readonly watchIntervalMs?: number;
}

export interface SettingRequest {
  readonly binding: SettingBinding;
  readonly verb: SettingCommandVerb;
  /** The parsed named arguments: flags map to `true`. */
  readonly arguments: ReadonlyMap<string, string | true>;
}

/** The knob assignment's shared rule (F12-K-A): its banks, knobs and the triples it takes, the same on every model. */
const KNOB_RULE = settingDefinitions["knob.assignment"].rule as unknown as {
  readonly banks: number;
  readonly knobs: readonly string[];
  readonly triples: readonly (readonly [string, string, string])[];
};

/** A setting's target as urx-device takes it: a jack, an input source, a channel with its side or band, a send or a bus. */
type Target =
  | { readonly input: number }
  | { readonly source: string }
  | { readonly channel: number; readonly side?: "left" | "right"; readonly band?: string }
  | { readonly source: string; readonly destination: string }
  | { readonly bus: string }
  | { readonly bus: string; readonly side: "left" | "right" }
  | { readonly bus: string; readonly band: string }
  | { readonly bus: string; readonly effect: string; readonly parameter: string }
  | { readonly bus: string; readonly effect: string; readonly parameter: string; readonly band: string }
  | { readonly channel: number; readonly effect: string; readonly parameter: string }
  | { readonly bus: string; readonly side: "left" | "right"; readonly band: string }
  | { readonly output: string }
  | { readonly output: string; readonly side: "left" | "right" }
  | { readonly track: number }
  | { readonly pair: number }
  | { readonly bank: number; readonly knob: string }
  | { readonly channel: number; readonly item: string }
  | { readonly bus: string; readonly item: string }
  | Readonly<Record<string, never>>;

/**
 * A channel or jack number: ASCII digits, leading zeros allowed (C6, C12),
 * that is exactly a safe integer, so the target a result shows is the number
 * given; the model's list decides the rest. Undefined for any other text.
 */
export function numberOf(text: string | true | undefined): number | undefined {
  if (typeof text !== "string" || !/^[0-9]+$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : undefined;
}

/** `a, b or c`. */
export const alternatives = (words: readonly string[]): string => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`);

/** The target the arguments name, or the refusal of the argument that names none. */
function targetOf(request: SettingRequest): Target | ResultError {
  const { binding } = request;
  // A source pair's destination (F07-R-B): an output or a bus its sides have, or a recorder track pair.
  if (binding.target === "output-pair" || binding.target === "bus-pair") {
    const name = binding.target === "output-pair" ? "output" : "bus";
    const known = (settingDefinitions[binding.setting].rule as unknown as { readonly sides: { readonly known: readonly string[] } }).sides.known;
    // The argument is required: the parser gave it.
    const key = request.arguments.get(name) as string;
    if (!known.includes(key)) return { code: "invalid_input", message: `--${name} takes ${alternatives(known)}.` };
    return name === "output" ? { output: key } : { bus: key };
  }
  if (binding.target === "track-pair") {
    // A read names a pair or, read alone, one track; both is neither.
    if (request.arguments.has("track")) return { code: "invalid_input", message: `\`${[...binding.path, request.verb].join(" ")}\` takes --pair or --track, not both.` };
    const pair = numberOf(request.arguments.get("pair"));
    if (pair === undefined) return { code: "invalid_input", message: request.verb === "set" ? "--pair takes a recorder track pair number." : "--pair takes a recorder track pair number, or --track a track's." };
    return { pair };
  }
  if (binding.target === "input") {
    const input = numberOf(request.arguments.get("input"));
    if (input === undefined) return { code: "invalid_input", message: "--input takes an input jack number." };
    return { input };
  }
  if (binding.target === "send") {
    // Closed lists of tokens (F05-S): one no rule names is refused here; a pair without a send, by urx-device.
    const rule = settingDefinitions[binding.setting].rule as { readonly knownSources?: readonly string[]; readonly knownDestinations?: readonly string[] };
    const source = request.arguments.get("source");
    const destination = request.arguments.get("destination");
    if (typeof source !== "string" || !(rule.knownSources ?? []).includes(source)) return { code: "invalid_input", message: "--source takes channel-N, fx-1 or fx-2." };
    if (typeof destination !== "string" || !(rule.knownDestinations ?? []).includes(destination)) return { code: "invalid_input", message: "--destination takes mix-1, mix-2, fx-1 or fx-2." };
    return { source, destination };
  }
  if (binding.target === "fx-parameter") {
    // Closed lists of tokens (F06-F): one no rule names is refused here; a combination the effect lacks, by urx-device.
    const rule = fxRuleOfSetting(binding.setting);
    const buses = rule?.knownBuses ?? [];
    const effects = Object.keys(rule?.effects ?? {});
    const parameters = rule?.knownParameters ?? [];
    const bus = request.arguments.get("bus");
    const effect = request.arguments.get("effect");
    const parameter = request.arguments.get("parameter");
    if (typeof bus !== "string" || !buses.includes(bus)) return { code: "invalid_input", message: `--bus takes ${alternatives(buses)}.` };
    if (typeof effect !== "string" || !effects.includes(effect)) return { code: "invalid_input", message: `--effect takes ${alternatives(effects)}.` };
    if (typeof parameter !== "string" || !parameters.includes(parameter)) return { code: "invalid_input", message: `--parameter takes ${alternatives(parameters)}.` };
    return { bus, effect, parameter };
  }
  if (binding.target === "insert-parameter") {
    // Closed lists of tokens (F06-P-A): one no rule names is refused here; a holder, effect, parameter or band the
    // domain or the model lacks, by urx-device.
    const rule = insertRuleOfSetting(binding.setting);
    const effects = rule?.knownEffects ?? [];
    const parameters = rule?.knownParameters ?? [];
    const bands = rule?.bands ?? [];
    const effect = request.arguments.get("effect");
    const parameter = request.arguments.get("parameter");
    const band = request.arguments.get("band");
    let holder: { readonly channel: number } | { readonly bus: string };
    if (rule?.holders.kind === "bus") {
      const bus = request.arguments.get("bus");
      if (typeof bus !== "string" || !rule.holders.known.includes(bus)) return { code: "invalid_input", message: `--bus takes ${alternatives(rule.holders.known)}.` };
      holder = { bus };
    } else {
      const channel = numberOf(request.arguments.get("channel"));
      if (channel === undefined) return { code: "invalid_input", message: "--channel takes a channel number." };
      holder = { channel };
    }
    if (typeof effect !== "string" || !effects.includes(effect)) return { code: "invalid_input", message: `--effect takes ${alternatives(effects)}.` };
    if (typeof parameter !== "string" || !parameters.includes(parameter)) return { code: "invalid_input", message: `--parameter takes ${alternatives(parameters)}.` };
    if (band !== undefined && (typeof band !== "string" || !bands.includes(band))) return { code: "invalid_input", message: `--band takes ${alternatives(bands)}.` };
    if ("channel" in holder) return { channel: holder.channel, effect, parameter };
    return band === undefined ? { bus: holder.bus, effect, parameter } : { bus: holder.bus, effect, parameter, band };
  }
  if (binding.target === "device") return {};
  if (binding.target === "knob") {
    // The banks and knobs every model has (F12-K-A): one outside them is refused before discovery.
    const bank = numberOf(request.arguments.get("bank"));
    const knob = request.arguments.get("knob");
    if (bank === undefined || bank < 1 || bank > KNOB_RULE.banks) return { code: "invalid_input", message: `--bank takes 1 to ${KNOB_RULE.banks}.` };
    if (typeof knob !== "string" || !KNOB_RULE.knobs.includes(knob)) return { code: "invalid_input", message: `--knob takes ${alternatives(KNOB_RULE.knobs)}.` };
    return { bank, knob };
  }
  if (binding.target === "track") {
    const track = numberOf(request.arguments.get("track"));
    if (track === undefined) return { code: "invalid_input", message: "--track takes a recorder track number." };
    return { track };
  }
  if (binding.target === "output" || binding.target === "output-side") {
    // A closed list of tokens (F08-M): one no rule names is refused here; an output without the setting, by urx-device.
    const known = (settingDefinitions[binding.setting].rule as { readonly known?: readonly string[] }).known ?? [];
    const output = request.arguments.get("output");
    if (typeof output !== "string" || !known.includes(output)) return { code: "invalid_input", message: `--output takes ${alternatives(known)}.` };
    if (binding.target === "output") return { output };
    const side = request.arguments.get("side");
    if (side !== "left" && side !== "right") return { code: "invalid_input", message: "--side takes left or right." };
    return { output, side };
  }
  if (binding.target === "bus" || binding.target === "bus-side" || binding.target === "bus-band" || binding.target === "bus-side-band") {
    // A closed list of tokens (F05-B): one no rule names is refused here; a bus without the setting, by urx-device.
    const known = (settingDefinitions[binding.setting].rule as { readonly known?: readonly string[] }).known ?? [];
    const bus = request.arguments.get("bus");
    if (typeof bus !== "string" || !known.includes(bus)) return { code: "invalid_input", message: `--bus takes ${alternatives(known)}.` };
    if (binding.target === "bus-side" || binding.target === "bus-side-band") {
      const side = request.arguments.get("side");
      // A bus without sides (oscillator.assign's FX) takes none; urx-device tells which bus takes one.
      if (side === undefined && binding.target === "bus-side" && sideOptional(binding.setting)) return { bus };
      if (side !== "left" && side !== "right") return { code: "invalid_input", message: "--side takes left or right." };
      if (binding.target === "bus-side") return { bus, side };
      const bands = bandsOf(binding.setting) ?? [];
      const band = request.arguments.get("band");
      if (typeof band !== "string" || !bands.includes(band)) return { code: "invalid_input", message: `--band takes ${alternatives(bands)}.` };
      return { bus, side, band };
    }
    if (binding.target === "bus-band") {
      const bands = bandsOf(binding.setting) ?? [];
      const band = request.arguments.get("band");
      if (typeof band !== "string" || !bands.includes(band)) return { code: "invalid_input", message: `--band takes ${alternatives(bands)}.` };
      return { bus, band };
    }
    return { bus };
  }
  if (binding.target === "source") {
    // A closed list of tokens (F03-G): one no model has is refused here; one the model lacks, by urx-device.
    const tokens = sourceTokensOf(binding.setting);
    const source = request.arguments.get("source");
    if (typeof source !== "string" || !tokens.includes(source)) return { code: "invalid_input", message: `--source takes ${alternatives(tokens)}.` };
    return { source };
  }
  const channel = numberOf(request.arguments.get("channel"));
  if (channel === undefined) return { code: "invalid_input", message: "--channel takes a channel number." };
  // A band setting names exactly one of its bands (C12); the command accepts --band only then.
  const bands = bandsOf(binding.setting);
  if (bands !== undefined) {
    const band = request.arguments.get("band");
    if (typeof band !== "string" || !bands.includes(band)) return { code: "invalid_input", message: `--band takes ${alternatives(bands)}.` };
    return { channel, band };
  }
  const side = request.arguments.get("side");
  if (side === undefined) return { channel };
  if (side !== "left" && side !== "right") return { code: "invalid_input", message: "--side takes left or right." };
  return { channel, side };
}

/** The source tokens of a source setting's shared rule, in its order (F03-G). */
const sourceTokensOf = (setting: SettingBinding["setting"]): readonly string[] =>
  Object.keys((settingDefinitions[setting].rule as { readonly sources?: Readonly<Record<string, unknown>> }).sources ?? {});

/** How a person reads a target: `input 1`, `source aux`, `channel 5 left`, `channel 1 band low`, `send channel-1 to mix-1`, `bus fx-1`, `bus stereo multi-band-comp attack band low`, `channel 1 item ch-level`. */
export function targetText(target: Target): string {
  if ("input" in target) return `input ${target.input}`;
  if ("pair" in target) return `track pair ${target.pair}`;
  if ("destination" in target) return `send ${target.source} to ${target.destination}`;
  // An effect parameter's holder, an FX return's or an Insert-FX holder's, then its band where it names one.
  if ("parameter" in target) {
    if ("channel" in target) return `channel ${target.channel} ${target.effect} ${target.parameter}`;
    return `bus ${target.bus} ${target.effect} ${target.parameter}${"band" in target ? ` band ${target.band}` : ""}`;
  }
  // A Recall Safe column names its row and its item.
  if ("item" in target) return `${"bus" in target ? `bus ${target.bus}` : `channel ${target.channel}`} item ${target.item}`;
  if ("bus" in target) return `bus ${target.bus}${"side" in target ? ` ${target.side}` : ""}${"band" in target ? ` band ${target.band}` : ""}`;
  if ("output" in target) return `output ${target.output}${"side" in target ? ` ${target.side}` : ""}`;
  if ("track" in target) return `track ${target.track}`;
  if ("knob" in target) return `bank ${target.bank} knob ${target.knob}`;
  if ("source" in target) return `source ${target.source}`;
  return `channel ${target.channel}${target.side === undefined ? "" : ` ${target.side}`}${target.band === undefined ? "" : ` band ${target.band}`}`;
}

/** A setting's command path for a person: the bound command's path, or the result-only identity (F18-R-A). */
const LABELS: ReadonlyMap<string, string> = new Map(
  SETTING_BINDINGS.flatMap((binding) => [binding, ...(binding.sideRead === undefined ? [] : [binding.sideRead])]).map((binding) => [binding.setting, binding.path.join(" ")]),
);

/** How a person reads a setting at a target in a list: `channel fader (channel 1)`, or the path alone for a device-wide setting. */
export function settingLabel(setting: string, target: object): string {
  const name = LABELS.get(setting) ?? setting;
  return Object.keys(target).length === 0 ? name : `${name} (${targetText(target as Target)})`;
}

/** The explanation of a condition a dry run leaves unverified. */
const UNVERIFIED = "This condition depends on a write that has not been sent.";

const isError = (value: unknown): value is ResultError => typeof value === "object" && value !== null && "code" in value && "message" in value;

/** Runs one setting command and returns its exit code: on its own connection, or the console's (`within`). */
export async function runSetting(io: SettingIo, request: SettingRequest, json: boolean, within: ConsoleCommand = {}): Promise<number> {
  const { held } = within;
  const run = within.run ?? new CommandRun(io.diagnostics, io.interruption);
  const setting = new SettingCommand(request);
  // The arguments are read before anything else: a refusal sends nothing.
  if (setting.refusal !== null) run.stop(setting.refusal);
  const deviceId = request.arguments.get("device");
  await onConnection(run, { ...io, ...(held === undefined ? {} : { held }) }, typeof deviceId === "string" ? deviceId : undefined, async (connected) => {
    setting.device = connected.device;
    if (run.first() !== null) return;
    const { connection, notifications } = connected.opened;
    const transport = new AddonTransport(connection, notifications);
    await run.note("execution", "started");
    const executing = run.mark();
    await setting.execute(run, io, json, transport, null, connected.opened.ended);
    await run.ended("execution", executing);
  });
  return run.finish(io.stdout, json, setting.command, (error) => setting.outcome(error), (error) => setting.exit(error));
}

/**
 * What a run shares across its lines (F20-L-A, O13): the Console Lock guard
 * its write lines run under, opened before the first and released after the
 * last, and the conditions earlier unsent writes of a dry run can change.
 */
export interface SharedRun {
  guard(): Promise<ConsoleLockGuard | null>;
  readonly affected?: AffectedConditions;
  /** A dry run's earlier unsent writes, for a settings application to read and add its own steps to (O13). */
  readonly pending?: PendingEffects;
}

/**
 * One setting command: what its arguments name and ask, read before anything
 * is sent (B2), its run on a connection, and its result. A command file runs
 * one for each of its lines.
 */
export class SettingCommand {
  readonly binding: SettingBinding;
  readonly verb: SettingCommandVerb;
  readonly command: string;
  readonly dryRun: boolean;
  readonly knob: boolean;
  readonly target: Target | null;
  /** The first refusal the arguments give, before any device is involved. */
  readonly refusal: ResultError | null;
  readonly where: string;
  readonly #request: SettingRequest;
  readonly #fx: boolean;
  readonly #effect: string | undefined;
  readonly #parameter: string | undefined;
  readonly #rule: ReturnType<typeof valueRuleOf> | ReturnType<typeof effectValueRuleOf>;
  readonly #requested: unknown;
  /** Whether the value goes to urx-device as given, unread: for a target no model has. */
  readonly #unread: boolean;
  /** The target the result shows (O10): a panel selection's write shows the arguments that name what it selects (F13-L-A, F13-L-B). */
  readonly #shown: Target | null;

  device: VerifiedDevice | null = null;
  #reading: Reading<unknown> | null = null;
  #plan: VerifiedPlan<unknown> | WriteResult<unknown> | null = null;
  #progress: WriteProgress<unknown> | null = null;
  #intended: WritePlan<unknown> | null = null;
  /** A composite read's failed component (O12): null on success and where no component is to blame. */
  #failedComponent: string | null = null;
  /** A watch's output, once its first read has started (M1). */
  #watching: WatchOutput<Reading<unknown>> | null = null;
  /** The cause of a cancellation the watch asked for itself. */
  #cancelled: OutputFailure | null = null;
  /** A composite write's own failure, for the step it stopped at (O11): kept apart from the command's first stop. */
  #stepError: ResultError | null = null;

  /** `dryRun` is the command's own `--dry-run`, or a whole run's. */
  constructor(request: SettingRequest, dryRun = request.arguments.has("dry-run")) {
    // A source pair's read of one side or track reads that alone (F07-R-B).
    request = sideReadOf(request);
    const { binding, verb } = request;
    this.#request = request;
    this.binding = binding;
    this.verb = verb;
    this.command = [...binding.path, verb].join(" ");
    this.dryRun = dryRun;
    const command = this.command;
    let refusal: ResultError | null = null;
    const refuse = (error: ResultError) => {
      refusal ??= error;
    };
    const parsedTarget = targetOf(request);
    const target = isError(parsedTarget) ? null : parsedTarget;
    if (isError(parsedTarget)) refuse(parsedTarget);
    this.target = target;
    // The rule of the band the arguments name, for a band setting: a band without the setting has
    // none. It comes from --band itself, so the value is read whether or not the target is: a refused
    // target still shows the value it was asked to take.
    // An effect parameter's rule, an FX return's or an Insert-FX effect's, is its effect's, from --effect and
    // --parameter themselves, likewise; an Insert-FX band names the parameter's slot, not a rule of its own.
    const fx = binding.target === "fx-parameter" || binding.target === "insert-parameter";
    const named = request.arguments.get("band");
    const band = !fx && typeof named === "string" && (bandsOf(binding.setting) ?? []).includes(named) ? named : undefined;
    const effectText = request.arguments.get("effect");
    const parameterText = request.arguments.get("parameter");
    const effect = typeof effectText === "string" ? effectText : undefined;
    const parameter = typeof parameterText === "string" ? parameterText : undefined;
    this.#fx = fx;
    this.#effect = effect;
    this.#parameter = parameter;
    // A bus or output with a rule of its own (a routing source, an FX bus's menu) reads its value with that rule.
    const keyText = request.arguments.get(binding.target.startsWith("output") ? "output" : "bus");
    const rule = targetRuleOf(binding.setting, fx ? { effect, parameter } : { ...(band === undefined ? {} : { band }), ...(typeof keyText === "string" ? { bus: keyText } : {}) });
    this.#rule = rule;
    // A device-wide setting has no target to name: its command path names it.
    this.where = target === null ? command : Object.keys(target).length === 0 ? binding.path.join(" ") : targetText(target);
    let requested: unknown = undefined;
    let unread = false;
    let shown: Target | null = target;
    // A knob assignment's three strings, as given (F12-K-A): urx-device takes or refuses the triple.
    const knob = binding.target === "knob";
    this.knob = knob;
    if (verb === "set" && knob) {
      requested = { function: request.arguments.get("function"), parameter1: request.arguments.get("parameter1"), parameter2: request.arguments.get("parameter2") };
      // Only a triple the catalog lists is an assignment, on every model alike: another is refused before discovery.
      const given = requested as Readonly<Record<string, unknown>>;
      const listed = KNOB_RULE.triples.some(([name, first, second]) => given.function === name && given.parameter1 === first && given.parameter2 === second);
      if (!listed) refuse({ code: "invalid_input", message: `--function, --parameter1 and --parameter2 are not one of the assignments \`${command}\` takes.` });
    } else if (verb === "set" && binding.selection === true) {
      // The element to select, as its token (F13-L-A, F13-L-B): --channel alone, --channel and --side, or --bus alone.
      // urx-device maps it on the model, or refuses it; the result shows the arguments given (O10).
      const channelText = request.arguments.get("channel");
      const side = request.arguments.get("side");
      const bus = request.arguments.get("bus");
      // A bus is checked here, since a token urx-device would take as a channel must not pass as --bus.
      const channel = numberOf(channelText);
      let given: SelectionArguments | null = null;
      if (bus !== undefined && (channelText !== undefined || side !== undefined)) refuse({ code: "invalid_input", message: "--bus takes no --channel or --side." });
      else if (bus !== undefined) {
        if (typeof bus === "string" && SELECTION_BUSES.includes(bus)) given = { bus };
        else refuse({ code: "invalid_input", message: `--bus takes ${alternatives(SELECTION_BUSES)}.` });
      } else if (channelText === undefined) refuse({ code: "invalid_input", message: `\`${command}\` takes --channel, --channel and --side, or --bus.` });
      else if (channel === undefined) refuse({ code: "invalid_input", message: "--channel takes a channel number." });
      else if (side === undefined) given = { channel };
      else if (side === "left" || side === "right") given = { channel, side };
      else refuse({ code: "invalid_input", message: "--side takes left or right." });
      requested = given === null ? undefined : selectionToken(given);
      shown = given;
    } else if (verb === "set") {
      const text = request.arguments.get("value") as string;
      // An identifier is ASCII digits only (F11-U-A): `139.0`, `-0` and `+1` are no index, though decimal text reads them.
      const token = binding.identifier !== true || /^[0-9]+$/.test(text);
      requested = isSupported(rule) && token ? parseValue(rule, text) : undefined;
      // A value another band takes, or any value at a band without the setting, goes to urx-device as
      // read there, so it tells a setting or value this band lacks (unsupported) from one no band takes.
      if (requested === undefined && band !== undefined) requested = otherBandValue(binding, band, text);
      // Likewise an effect parameter the named effect lacks, which urx-device refuses as unsupported.
      if (requested === undefined && fx && !isSupported(rule)) requested = effectOtherValue(binding, effect, parameter, text);
      // A target the shared rule has on no model takes any value to urx-device as given, which refuses the
      // target as unsupported before it reads the value: the refusal does not depend on the value.
      if (requested === undefined && target !== null && (lacksEverywhere(binding, target) || writesNowhere(binding, target))) {
        requested = text;
        unread = true;
      }
      if (requested === undefined) refuse({ code: "invalid_input", message: `--value is not one of the values \`${command}\` takes.` });
    }
    this.#requested = requested;
    this.#unread = unread;
    this.#shown = shown;
    // A target or value that every model's check refuses as invalid, such as a channel number no model has, is refused
    // before any device is looked for (C12). One a model takes, or refuses as unsupported, waits for the connected model.
    if (refusal === null && MODELS.every((model) => this.check(model)?.code === "invalid_input")) {
      refuse({ code: "invalid_input", message: "The target or value is not valid on any model." });
    }
    this.refusal = refusal;
  }

  #present(value: unknown): unknown {
    const rule = this.#rule;
    return value === undefined || value === null || !isSupported(rule) ? null : valueJson(rule, value);
  }

  /**
   * The checks of the target and value against `model` that need no traffic
   * (B2): a write's urx-device validation, and a read's target check where
   * its setting has one. A command file runs them for every line before the
   * first line runs.
   */
  check(model: string): ResultError | null {
    const { binding, target } = this;
    try {
      if (this.verb === "set") validateSetting(model, binding.setting as never, target as never, this.#requested as never);
      else {
        const handler = settingHandlers[binding.setting] as { check?: (model: string, target: unknown) => void; locate?: (model: string, target: unknown) => unknown };
        if (handler.check !== undefined) handler.check(model, target);
        else handler.locate?.(model, target);
      }
    } catch (error) {
      const operation = operationFailureOf(error);
      return operation === undefined ? { code: "internal_error", message: "An internal error occurred." } : operationFailure(operation as OperationFailure);
    }
    return null;
  }

  /**
   * Runs the command on `transport`'s connection: one context, its read,
   * watch, write or dry run, and nothing once the run has stopped. `shared`
   * is a command file's, whose write lines take its one guard. `ended` is the
   * connection's own end, which a watch ends with (E2).
   */
  async execute(run: CommandRun, io: SettingIo, json: boolean, transport: AddonTransport, shared: SharedRun | null, ended: ConnectionEnd | null = null): Promise<void> {
    const device = this.device as VerifiedDevice;
    const { binding, verb, target, knob, command, where } = this;
    const context = new OperationContext(transport, device.model);
    // A Ctrl+C reaches every operation on the connection, the lock guard's registration included (U5), while this
    // command runs; a command file's later Ctrl+C is its later line's.
    const unsubscribe = run.interruption.onInterrupt((cause) => {
      context.cancel(cause);
      transport.cancelAll(cause);
    });
    const since = run.mark();
    const stopped = (error: unknown) => this.#stopped(run, error, since);
    try {
      // No request starts once the command has stopped, as after a failed standard error (U5).
      if (run.first() !== null) {
        // Nothing to run.
      } else if (verb === "get") {
        const read = await run.interruption.race(readSetting(context, binding.setting as never, target as never));
        if (read !== ABANDONED) this.#reading = read;
      } else if (verb === "watch") {
        const deviceShown = { id: device.id, model: device.model };
        const present = (value: unknown) => this.#present(value);
        // An observation's record or lines, with the omissions counted when its output starts (O15).
        const row = (observation: Reading<unknown>, omitted: number) =>
          json
            ? jsonLine({
                type: "observation",
                command,
                data: { mode: "execute", device: deviceShown, target, reading: readingJson(knob, present, observation), omitted_total: { value: omitted } },
                error: null,
              })
            : readingLines(knob, this.#rule, where, observation, `; omitted so far: ${omitted}`);
        // A row that cannot be written ends the watch (U5): its read in flight is cancelled with that cause.
        const pause = new Pause();
        run.interruption.onInterrupt(() => pause.wake());
        const output = new WatchOutput<Reading<unknown>>(io.stdout, run.interruption, row, (failure) => {
          this.#cancelled = failure;
          run.outputFailed(failure);
          context.cancel(failure);
          transport.cancelAll(failure);
          pause.wake();
        });
        this.#watching = output;
        // A connection that ends of itself ends the watch with its own cause (E2): the pause ends, no read follows,
        // and a read refused for want of the connection is that end. A read the end failed in flight keeps its own.
        const unwatch = ended?.onEnded(() => pause.wake());
        // The end is read as the connection recorded it, which it is before its notice comes.
        const lost = (): boolean => {
          const cause = ended?.known() ?? null;
          if (cause !== null) run.stop(failure(cause));
          return cause !== null;
        };
        try {
          // The first read is the initial observation; later ones are output only when their value
          // changed from the previous read's, whatever their observation times (M1, M4).
          let previous: string | undefined;
          while (run.first() === null && !lost()) {
            const read = await run.interruption.race(readSetting(context, binding.setting as never, target as never));
            // A read that completes once the watch is ending is not adopted.
            if (read === ABANDONED || run.first() !== null) break;
            const key = valueKey(knob, present, read);
            if (key !== previous) output.offer(read);
            previous = key;
            await run.interruption.race(pause.for(io.watchIntervalMs ?? WATCH_INTERVAL_MS));
          }
        } catch (error) {
          const cause = operationFailureOf(error)?.code === "not_connected" ? (ended?.known() ?? null) : null;
          if (cause !== null) run.stop(failure(cause));
          else stopped(error);
        } finally {
          unwatch?.();
        }
        // On the way out: the row being written, then the one held for output (O7).
        await output.drain();
      } else {
        const requested = this.#requested;
        const affected = shared?.affected;
        // A dry run takes the same guard as the write it previews and sends no setting (F20-L-A, O13); after earlier
        // unsent writes of a dry run, the conditions they can change are unverified rather than refused.
        const operate = (): Promise<VerifiedPlan<unknown> | WriteResult<unknown>> =>
          this.dryRun
            ? ((affected === undefined
                ? dryRunSetting(context, binding.setting as never, target as never, requested as never)
                : dryRunSettingAfter(context, affected, binding.setting as never, target as never, requested as never)) as Promise<VerifiedPlan<unknown>>)
            : (writeSetting(context, binding.setting as never, target as never, requested as never) as Promise<WriteResult<unknown>>);
        // The plan without traffic, so a write that is never sent still shows what it would have sent.
        try {
          this.#intended = previewSetting(device.model, binding.setting as never, target as never, requested as never) as WritePlan<unknown>;
        } catch {
          // The guarded path's own validation reports the refusal.
        }
        this.#plan = await guarded(run, context, binding, target, requested, operate, stopped, shared);
      }
    } catch (error) {
      stopped(error);
    } finally {
      unsubscribe();
      context.finish();
    }
  }

  #stopped(run: CommandRun, error: unknown, since: number): void {
    const operation = operationFailureOf(error);
    if (operation === undefined) {
      run.stop({ code: "internal_error", message: "An internal error occurred." });
      return;
    }
    // Only a write's own failure carries write evidence.
    const evidence = operation.progress as (WriteProgress<unknown> & { cleanup?: unknown }) | null;
    if (this.verb === "set" && this.#progress === null && evidence !== null && typeof evidence === "object" && "outcome" in evidence) {
      this.#progress = evidence;
      if ("steps" in evidence) this.#stepError = operationFailure(operation as OperationFailure);
    }
    const read = operation.progress as CompositeReadProgress | null;
    if (this.verb !== "set" && read !== null && typeof read === "object" && typeof read.failedComponent === "string") this.#failedComponent ??= read.failedComponent;
    // The cancellation a Ctrl+C or the console's ended input asked for is already the stop, as a watch's failed output is.
    const asked = (code: string) => code === run.interruption.stopped || code === this.#cancelled;
    // A cause found after the first stop, such as a sent lock read's own failure after a Ctrl+C, is reported beside
    // it once (E3), even with the stop's own code. Those the guard met before the Ctrl+C reached it, though it
    // reported them after (`beforeCancel`), go before the stops found since the command started.
    const later = operation.later;
    run.stopInOrder([operationFailure(operation as OperationFailure), later === undefined ? null : laterFailure(later)], operation.beforeCancel ?? 0, since, asked);
    // A guard that could not release its own resources after failing reports that cause too.
    if (typeof evidence?.cleanup === "string") run.stop(failure(evidence.cleanup as CauseCode));
  }

  /** The result's data and human text for the decided `error` (O10–O13, O15). */
  outcome(error: ResultError | null): Outcome {
    const { binding, verb, knob, where, dryRun } = this;
    const rule = this.#rule;
    const reading = this.#reading;
    const plan = this.#plan;
    const present = (value: unknown) => this.#present(value);
    const device = this.device;
    const base = { mode: dryRun ? "dry_run" : "execute", device: device === null ? null : { id: device.id, model: device.model }, target: this.#shown };
    // A source pair's read is a composite one, its sides read left then right (F07-R-B, O12).
    const pair = pairRuleOf(binding.setting) !== undefined;
    if (verb === "watch") {
      // The terminal result carries the counts and no value (O15); a composite setting, the component a failed read stopped at (O12).
      const omitted = this.#watching?.omitted ?? 0;
      const data = { ...base, reading: null, omitted_total: { value: omitted }, ...(knob || pair ? { failed_component: this.#failedComponent } : {}) };
      return { data, human: this.#watching === null ? null : `${where}: watch ended; omitted in total: ${omitted}\n` };
    }
    if (knob) {
      const written = (plan ?? this.#progress ?? this.#intended) as { steps?: readonly CompositeStep[] } | null;
      // A dry run whose guard or prerequisites passed has its verified plan; one that did not stopped before any step.
      return knobResult(base, verb, dryRun, error, reading, this.#failedComponent, written, this.#stepError, plan !== null, (plan as VerifiedPlan<unknown> | null)?.unverified ?? [], where);
    }
    const unverified = (plan as VerifiedPlan<unknown> | null)?.unverified ?? [];
    const written = (plan ?? this.#progress ?? this.#intended) as { requested: unknown; planned: unknown; outcome?: string; steps?: readonly CompositeStep[] } | null;
    // A write of more than one required instance, as a MIX 1/2 name or color, is its steps in order (O11).
    if (verb === "set" && written?.steps !== undefined) {
      const shown = { json: present, text: (value: unknown) => valueText(rule as Parameters<typeof valueText>[0], value) };
      return compositeWrite(base, binding.setting, dryRun, error, written.steps, this.#stepError, plan !== null, unverified, where, shown, binding.effects);
    }
    if (verb === "get") {
      // A value read before a later failure, such as a failed close, is still the result's.
      const data = { ...base, reading: reading === null ? null : readingJson(false, present, reading), ...(pair ? { failed_component: this.#failedComponent } : {}) };
      const human = reading === null || !isSupported(rule) ? null : readingLines(false, rule, where, reading, "");
      return { data, human };
    }
    // A requested value shown even where the named band gives no rule: as every band rule that reads it shows it.
    const givenValue = this.#request.arguments.get("value") as string;
    const shownRequested = (value: unknown) =>
      isSupported(rule) && !this.#unread
        ? present(value)
        : ((this.#fx ? agreedJson(effectCandidateRules(binding.setting, this.#effect, this.#parameter), givenValue) : isSupported(rule) ? agreedJson([rule], givenValue) : bandRequestedJson(binding, givenValue)) ?? null);
    const outcome = dryRun ? "not_sent" : (written?.outcome ?? "not_sent");
    const data = {
      ...base,
      requested: shownRequested(written?.requested ?? this.#requested),
      planned: present(written?.planned),
      outcome,
      // A single setting has no steps, so each unverified condition has none (O13).
      ...(dryRun ? { unverified: unverified.map((code) => ({ code, message: UNVERIFIED, step: null })) } : {}),
    };
    // The write's own outcome is shown whatever else failed, so acceptance, rejection and uncertainty stay apart (O2).
    let human: string | null = null;
    if (written !== null && written.planned !== null && written.planned !== undefined && isSupported(rule)) {
      const asked = sameValue(written.requested, written.planned) ? "" : ` (requested ${valueText(rule, written.requested)})`;
      const value = valueText(rule, written.planned);
      // A preview names what the write can do beyond its value (F11-C-A, F16-R-A), and the conditions it could not verify (W4).
      const conditions = unverified.map((code) => `${where}: unverified (${code}): ${UNVERIFIED}\n`).join("");
      if (dryRun) human = error === null ? `${where}: would send ${value}${asked}; nothing was sent (dry run)\n${conditions}${binding.effects === undefined ? "" : `${binding.effects}.\n`}` : null;
      else if (outcome === "accepted") human = `${where}: ${value} accepted${asked}\n`;
      else if (outcome === "rejected") human = `${where}: ${value} rejected by the device${asked}\n`;
      // Uncertain covers a send that may not have finished as well as an answer that never came (K34).
      else if (outcome === "uncertain") human = `${where}: whether the device received and accepted ${value} is unknown${asked}\n`;
      else human = `${where}: ${value} not sent${asked}\n`;
    }
    return { data, human };
  }

  /**
   * The exit code of a failed result: a write sent without a confirmed answer is uncertain acceptance (E1); a
   * composite write (a knob assignment, or a write of more than one required instance) with an accepted step
   * before its failure is a partial success (O11), apart from an interruption, which keeps its own code.
   */
  exit(error: ResultError): number {
    const progress = this.#progress;
    // Only a composite write has steps.
    const steps = ((progress ?? this.#plan) as { steps?: readonly CompositeStep[] } | null)?.steps ?? [];
    // Every step accepted is no partial success: a later failure, such as the lock's release, keeps its own code.
    if (error.code !== "interrupted" && steps.some((step) => step.outcome === "accepted") && steps.some((step) => step.outcome !== "accepted")) return EXIT.partial;
    if (steps.some((step) => step.outcome === "uncertain")) return error.code === "interrupted" ? baseExitCode(error.code) : EXIT.uncertain;
    return (progress as WriteProgress<unknown> | null)?.outcome === "uncertain" ? EXIT.uncertain : baseExitCode(error.code);
  }

  /** Whether the command is a write, previewed or sent, which runs under the Console Lock guard. */
  get writes(): boolean {
    return this.verb === "set";
  }

  /** The write the command would make, for a dry run's later lines (O13): its setting and target. */
  /** The write this line plans: its setting, its target and the value it requests (a dry run's effects, O13). */
  get step(): { readonly setting: string; readonly target: Target | null; readonly requested: unknown } {
    return { setting: this.binding.setting, target: this.target, requested: this.#requested };
  }
}

/** A knob assignment's components as read (O12): each with its own value and time. */
type Components = Readonly<Record<string, { readonly value: string; readonly observedAt: string }>>;

/** A read's `reading` (O10): the value's fields and its time, or a composite setting's components, each with its own (O12). */
function readingJson(composite: boolean, present: (value: unknown) => unknown, reading: Reading<unknown>): Record<string, unknown> {
  if (!composite) return { ...asReading(present(reading.value)), observed_at: reading.observedAt };
  return { components: Object.fromEntries(Object.entries(reading.value as Components).map(([name, each]) => [name, { value: each.value, observed_at: each.observedAt }])) };
}

/** A read for a person: one line, or one line a component, with `note` after each time. */
function readingLines(composite: boolean, rule: Parameters<typeof valueText>[0] | undefined, where: string, reading: Reading<unknown>, note: string): string {
  if (!composite) return `${where}: ${valueText(rule as Parameters<typeof valueText>[0], reading.value)} (observed ${reading.observedAt}${note})\n`;
  return Object.entries(reading.value as Components).map(([name, each]) => `${where} ${name}: ${quoted(each.value)} (observed ${each.observedAt}${note})\n`).join("");
}

/** What a watch compares between reads (M1): the values as shown, without their times. */
function valueKey(composite: boolean, present: (value: unknown) => unknown, reading: Reading<unknown>): string {
  if (!composite) return JSON.stringify(present(reading.value));
  return JSON.stringify(Object.entries(reading.value as Components).map(([name, each]) => [name, each.value]));
}

/**
 * A knob assignment's result (F12-K-A): a read as its three components, each
 * with its own observation time (O12); a write, or its dry run, as its three
 * steps in order (O11), the failure on the step it stopped at. Strings from
 * the device are quoted and escaped for a person.
 */
export function knobResult(
  base: Record<string, unknown>,
  verb: SettingVerb,
  dryRun: boolean,
  error: ResultError | null,
  reading: Reading<unknown> | null,
  failedComponent: string | null,
  written: { steps?: readonly CompositeStep[] } | null,
  stepError: ResultError | null,
  verified: boolean,
  unverified: readonly string[],
  where: string,
): { data: Readonly<Record<string, unknown>>; human: string | null } {
  if (verb === "get") {
    const shown = reading === null ? null : readingJson(true, () => null, reading);
    const human = reading === null ? null : readingLines(true, undefined, where, reading, "");
    return { data: { ...base, reading: shown, failed_component: failedComponent }, human };
  }
  const shown = { json: (value: unknown) => value, text: (value: unknown) => quoted(String(value)) };
  return compositeWrite(base, "knob.assignment", dryRun, error, written?.steps ?? [], stepError, verified, unverified, where, shown);
}

/**
 * A composite write's result (O11): a knob assignment's three steps, or each
 * required instance of a write of more than one, in order, the failure on
 * the step it stopped at. `shown` gives a step's value for JSON and for a
 * person.
 */
function compositeWrite(
  base: Record<string, unknown>,
  setting: string,
  dryRun: boolean,
  error: ResultError | null,
  steps: readonly CompositeStep[],
  stepError: ResultError | null,
  verified: boolean,
  unverified: readonly string[],
  where: string,
  shown: { readonly json: (value: unknown) => unknown; readonly text: (value: unknown) => string },
  effects?: string,
): { data: Readonly<Record<string, unknown>>; human: string | null } {
  // A dry run that stopped before its verified plan, as at a locked Console Lock, could not have started a step.
  const previewed = dryRun && (error === null || verified);
  // The step the failure stopped at: one the device refused or left uncertain, or one whose write failed of its own before
  // it was sent, such as at a lost connection, each with that write's own failure, even after a Ctrl+C; or else, for a
  // failure that kept the first unsent step from starting and is no interruption, that step (O11). A write a Ctrl+C
  // cancelled, a failure once every step is accepted, and one once a dry run's prerequisites passed, are no step's.
  const sent = error === null || dryRun ? -1 : steps.findIndex((step) => step.outcome === "rejected" || step.outcome === "uncertain");
  const unsent = sent < 0 && error !== null && !dryRun && stepError !== null && stepError.code !== "interrupted";
  const failed = unsent ? steps.findIndex((step) => step.outcome === "not_sent") : sent;
  const stopped = failed >= 0 || error === null || previewed || error.code === "interrupted" ? failed : steps.findIndex((step) => step.outcome === "not_sent");
  const items = steps.map((step, i) => ({
    setting,
    target: base.target,
    component: step.component,
    requested: shown.json(step.requested),
    planned: shown.json(step.planned),
    outcome: dryRun ? "not_sent" : step.outcome,
    error: i === stopped && error !== null ? (i === failed ? (stepError ?? error) : error) : null,
  }));
  const data = { ...base, steps: items, ...(dryRun ? { unverified: unverified.map((code) => ({ code, message: UNVERIFIED, step: null })) } : {}) };
  const said = (outcome: string) =>
    previewed ? "would be sent; nothing was sent (dry run)" : outcome === "accepted" ? "accepted" : outcome === "rejected" ? "rejected by the device" : outcome === "uncertain" ? "whether the device received and accepted it is unknown" : "not sent";
  // What the write can do beyond its value, as a single write's preview says it (F16-R-A).
  const human = items.length === 0 ? null : `${steps.map((step, i) => `${where} ${step.component}: ${shown.text(step.planned)} ${said(items[i]?.outcome as string)}\n`).join("")}${previewed && effects !== undefined ? `${effects}.\n` : ""}`;
  return { data, human };
}

/**
 * `text` as another band of a band setting reads it, where one does; the
 * text itself where the target's band has no rule. Undefined when no band
 * reads it.
 */
function otherBandValue(binding: SettingBinding, band: string, text: string): unknown {
  if (valueRuleOf(binding.setting, band) === undefined) return text;
  for (const other of bandsOf(binding.setting) ?? []) {
    const rule = valueRuleOf(binding.setting, other);
    const value = other === band || !isSupported(rule) ? undefined : parseValue(rule, text);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * The JSON of `text` as the setting's band rules read it, where every one that
 * reads it shows it the same: a band setting's requested value when the band
 * the arguments name, or the band itself, gives no rule. For the result only;
 * no target is checked and nothing is planned with it. Undefined when no
 * band reads it, or two show it apart.
 */
function bandRequestedJson(binding: SettingBinding, text: string): unknown {
  const rules = (bandsOf(binding.setting) ?? []).flatMap((band) => {
    const rule = valueRuleOf(binding.setting, band);
    return isSupported(rule) ? [rule] : [];
  });
  return agreedJson(rules, text);
}

/**
 * `text` for an effect parameter whose named effect has no rule for it:
 * the text itself where the effect and the parameter are both the rule's
 * (urx-device refuses the combination as unsupported), otherwise as the
 * first candidate rule reads it. Undefined when none reads it.
 */
function effectOtherValue(binding: SettingBinding, effect: string | undefined, parameter: string | undefined, text: string): unknown {
  for (const candidate of effectCandidateRules(binding.setting, effect, parameter)) {
    const value = parseValue(candidate, text);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** A send's source and destination as the shared rule names them (F05-S). */
const SEND_SOURCE = /^(channel|fx)-[1-9][0-9]*$/;
const SEND_DESTINATION = /^(mix|fx)-[12]$/;

/**
 * The request a source pair's read with `--side` or `--track` stands for
 * (F07-R-B): a read of that one side or track, by its read-only setting. A
 * write, a read of the pair, and a recorder read naming both a pair and a
 * track (which the pair's target refuses) stay as given.
 */
function sideReadOf(request: SettingRequest): SettingRequest {
  const side = request.binding.sideRead;
  if (side === undefined || request.verb === "set") return request;
  const named = request.binding.target === "track-pair" ? request.arguments.has("track") && !request.arguments.has("pair") : request.arguments.has("side");
  return named ? { ...request, binding: side } : request;
}

/**
 * Whether the shared rule has the target on no model, whatever its value: a
 * bus without the setting's address, a send with no route for the setting
 * from either kind of channel, an FX bus without the effect or an effect
 * without the parameter, an Insert-FX holder, effect or parameter its domain
 * lacks, or a channel number no model has as a channel of the setting. A
 * target only some model lacks is not one.
 */
function lacksEverywhere(binding: SettingBinding, target: Target): boolean {
  const rule = settingDefinitions[binding.setting].rule as {
    readonly address?: Readonly<Record<string, unknown>>;
    readonly routes?: readonly { readonly from: string; readonly to: string }[];
  };
  if ((binding.target === "bus" || binding.target === "bus-side") && "bus" in target) return !Object.hasOwn(rule.address ?? {}, target.bus);
  if (binding.target === "bus-band" && "bus" in target && "band" in target) {
    const bands = Object.hasOwn(rule.address ?? {}, target.bus) ? (rule.address?.[target.bus] as Readonly<Record<string, unknown>>) : undefined;
    return bands === undefined || !Object.hasOwn(bands, target.band);
  }
  if ((binding.target === "output" || binding.target === "output-side") && "output" in target) return !Object.hasOwn(rule.address ?? {}, target.output);
  // A source pair's output or bus that its sides have no address for (F07-R-B).
  if (binding.target === "output-pair" || binding.target === "bus-pair") {
    const sides = (settingDefinitions[binding.setting].rule as unknown as { readonly sides: { readonly address: object } }).sides.address;
    return !Object.hasOwn(sides, (target as { readonly output?: string; readonly bus?: string }).output ?? (target as { readonly bus: string }).bus);
  }
  if (binding.target === "bus-side-band" && "bus" in target) return !Object.hasOwn(rule.address ?? {}, target.bus);
  if (binding.target === "send" && "destination" in target) {
    if (!SEND_SOURCE.test(target.source) || !SEND_DESTINATION.test(target.destination)) return true;
    const from = target.source.startsWith("fx-") ? ["fx"] : ["mono", "stereo"];
    const to = target.destination.startsWith("fx-") ? "fx" : "mix";
    return !(rule.routes ?? []).some((route) => from.includes(route.from) && route.to === to);
  }
  if (binding.target === "insert-parameter" && "parameter" in target) {
    // An effect the domain does not take, a parameter its effect lacks, or a bus that holds no Insert-FX.
    const insert = insertRuleOfSetting(binding.setting);
    const effect = insert !== undefined && Object.hasOwn(insert.effects, target.effect) ? insert.effects[target.effect] : undefined;
    const holds = !("bus" in target) || (insert?.holders.kind === "bus" && insert.holders.selectors[target.bus] !== undefined);
    if (effect === undefined || !Object.hasOwn(effect.parameters, target.parameter) || !holds) return true;
  }
  // A channel number that no model has as a channel of the setting: a pair's second channel or a stereo channel, a
  // stereo channel where the setting is a mono channel's, a mono one where it is a stereo channel's, or no channel.
  if ((CHANNEL_TARGETS.has(binding.target) || binding.target === "insert-parameter") && "channel" in target) {
    const band = "band" in target ? target.band : undefined;
    return MODELS.every((model) => !hasChannel(binding, model, target.channel, band));
  }
  if (binding.target === "fx-parameter" && "parameter" in target && "bus" in target) {
    const fx = fxRuleOfSetting(binding.setting);
    const effect = fx !== undefined && Object.hasOwn(fx.effects, target.effect) ? fx.effects[target.effect] : undefined;
    return (
      fx === undefined ||
      !Object.hasOwn(fx.buses, target.bus) ||
      effect === undefined ||
      !Object.hasOwn(effect.selector, target.bus) ||
      !Object.hasOwn(effect.parameters, target.parameter)
    );
  }
  return false;
}

/** A write gate of the shared rule: every model, none, or some models. */
type WriteGate = boolean | readonly string[];

/** Whether `gate` defines a write on `model`. */
function writesOn(gate: WriteGate | null | undefined, model: Model): boolean {
  if (gate === true) return true;
  if (gate === false || gate === null || gate === undefined) return false;
  return gate.includes(model);
}

/** The target syntaxes that name a channel by its number (C12). */
const CHANNEL_TARGETS: ReadonlySet<string> = new Set(["pair", "channel", "channel-side", "channel-band"]);

/**
 * Whether `model` has `channel` as a channel of the setting: a mono pair's
 * first channel for a pair setting, a mono channel for an Insert-FX
 * parameter, and otherwise a channel of a kind the setting (at `band`, for a
 * band setting) has an address for.
 */
function hasChannel(binding: SettingBinding, model: Model, channel: number, band: string | undefined): boolean {
  const rule = settingDefinitions[binding.setting].rule as {
    readonly primaries?: Readonly<Record<string, readonly number[]>>;
    readonly address?: Readonly<Record<string, unknown>>;
    readonly bands?: readonly string[];
  };
  if (binding.target === "pair") return (rule.primaries?.[model] ?? []).includes(channel);
  const kind = channelIndex(model, channel)?.kind;
  if (kind === undefined) return false;
  if (binding.target === "insert-parameter") return kind === "mono";
  const addresses = (band !== undefined ? [rule.address?.[band]] : rule.bands === undefined ? [rule.address] : rule.bands.map((each) => rule.address?.[each])).map(
    (each) => (each ?? {}) as Readonly<Record<string, unknown>>,
  );
  // A stereo channel's address is one for the channel, or one for each side.
  const keys = kind === "mono" ? ["mono"] : ["stereo", "left", "right"];
  return addresses.some((each) => keys.some((key) => Object.hasOwn(each, key)));
}

/**
 * Whether the shared rule defines a write of the target on no model, though
 * it has the target: a bus whose address has no write, or a send no model's
 * route writes (F03-G), which urx-device refuses before it reads the value.
 * A write any model has is not one; nor is a source gain's, whose value
 * urx-device checks before its unbound write.
 */
function writesNowhere(binding: SettingBinding, target: Target): boolean {
  const rule = settingDefinitions[binding.setting].rule as {
    readonly address?: Readonly<Record<string, { readonly write?: WriteGate } | undefined>>;
    readonly routes?: readonly { readonly from: string; readonly to: string; readonly write: WriteGate }[];
  };
  if ((binding.target === "bus" || binding.target === "bus-side") && "bus" in target) {
    const gate = rule.address?.[target.bus]?.write;
    return MODELS.every((model) => !writesOn(gate, model));
  }
  if (binding.target === "bus-band" && "bus" in target && "band" in target) {
    const gate = (rule.address?.[target.bus] as Readonly<Record<string, { readonly write?: WriteGate } | undefined>> | undefined)?.[target.band]?.write;
    return MODELS.every((model) => !writesOn(gate, model));
  }
  if (binding.target === "bus-side-band" && "bus" in target && "band" in target) {
    // A GEQ gain's bus names the bands it writes, on every model (F07-G).
    const bands = (rule.address?.[target.bus] as { readonly writableBands?: readonly string[] } | undefined)?.writableBands;
    return bands !== undefined && !bands.includes(target.band);
  }
  if ((binding.target === "output" || binding.target === "output-side") && "output" in target) {
    // An output address without a gate is written on every model.
    const entry = rule.address?.[target.output];
    return entry !== undefined && Object.hasOwn(entry, "write") && MODELS.every((model) => !writesOn(entry.write, model));
  }
  if (binding.target === "send" && "destination" in target) {
    const to = target.destination.startsWith("fx-") ? "fx" : "mix";
    return MODELS.every((model) => {
      // The source's kind on this model: a channel by its list, an FX return by its number.
      const channel = target.source.startsWith("channel-") ? channelIndex(model, Number(target.source.slice("channel-".length))) : undefined;
      const from = target.source.startsWith("fx-") ? "fx" : channel?.kind;
      const route = (rule.routes ?? []).find((each) => each.from === from && each.to === to);
      return route === undefined || !writesOn(route.write, model);
    });
  }
  return false;
}

/** The JSON of `text` as `rules` read it, where every one that reads it shows it the same; undefined otherwise. */
function agreedJson(rules: readonly Parameters<typeof parseValue>[0][], text: string): unknown {
  const shown = new Map<string, unknown>();
  for (const each of rules) {
    const value = parseValue(each, text);
    if (value !== undefined) {
      const json = valueJson(each, value);
      shown.set(JSON.stringify(json), json);
    }
  }
  return shown.size === 1 ? [...shown.values()][0] : undefined;
}

/** A reading's value fields: O6 numbers keep their fields, other values become `value`. */
function asReading(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : { value };
}

/**
 * A write, or its dry run, under the Console Lock guard (F20-L-A): the shared
 * validation first, so a refused value sends nothing, then the guard's
 * registration and fresh lock read, then `operate`. Nothing starts once the
 * command has stopped. The guard is released whatever happened, after the
 * operation's own failure is recorded, so that failure stays the first (E3).
 */
async function guarded<T>(
  run: CommandRun,
  context: OperationContext,
  binding: SettingBinding,
  target: Target | null,
  requested: unknown,
  operate: () => Promise<T>,
  stopped: (error: unknown) => void,
  shared: SharedRun | null,
): Promise<T | null> {
  validateSetting(context.model, binding.setting as never, target as never, requested as never);
  if (run.first() !== null) return null;
  // A command file's write lines share its guard, which the run opens before its first and releases after its last.
  if (shared !== null) {
    const guard = await run.interruption.race(shared.guard());
    if (guard === ABANDONED || guard === null || run.first() !== null) return null;
    let result: T | null = null;
    try {
      const detach = await run.interruption.race(guard.begin(context));
      if (detach !== ABANDONED) {
        try {
          if (run.first() === null) {
            const done = await run.interruption.race(operate());
            if (done !== ABANDONED) result = done;
          }
        } finally {
          detach();
        }
      }
    } catch (error) {
      stopped(error);
    }
    return result;
  }
  const opened = await run.interruption.race(ConsoleLockGuard.open(context));
  if (opened === ABANDONED) return null;
  let result: T | null = null;
  try {
    const detach = run.first() === null ? await run.interruption.race(opened.begin(context)) : null;
    if (detach !== null && detach !== ABANDONED) {
      try {
        if (run.first() === null) {
          const done = await run.interruption.race(operate());
          if (done !== ABANDONED) result = done;
        }
      } finally {
        detach();
      }
    }
  } catch (error) {
    stopped(error);
  }
  // A release that fails is reported beside the operation's outcome; it changes no write evidence.
  const released = await run.interruption.race(opened.release().then(() => null, (error: unknown) => error));
  if (released !== ABANDONED && released !== null) {
    const operation = operationFailureOf(released);
    run.stop(operation === undefined ? { code: "internal_error", message: "An internal error occurred." } : operationFailure(operation));
  }
  return result;
}
