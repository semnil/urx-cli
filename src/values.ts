// Setting values at the CLI boundary, from the shared value rules (K35): how a
// `--value` is read (C6, C8), and how a value is shown in JSON (O6, O10) and
// to a person. The rules' ranges, grids, stops and wire codecs stay in
// urx-device.

import {
  decimalValue,
  isDecimalValue,
  MODELS,
  settingDefinitions,
  STEREO_CHANNELS,
  type ChannelName,
  type ContextStopsRule,
  type DecimalValue,
  type FxParameterRule,
  type InsertParameterRule,
  type Model,
  type SettingId,
  type SourcePairRule,
  type ValueRule,
} from "@urx/device-control/catalog";
import { previewSetting } from "@urx/device-control/operations";
import { escapeForDisplay } from "./escape.js";

/** The O6 state a named special value stands for. */
const SENTINEL_STATES: Readonly<Record<string, string>> = {
  "-inf": "negative_infinity",
  inf: "positive_infinity",
  thru: "thru",
};

/** A value rule of a setting: one of urx-device's value rules, or a source pair's (F07-R-B). */
export type SettingValueRule = ValueRule | SourcePairRule;

/** The rule kinds this CLI reads and shows; others are bound with their settings. */
type Supported =
  | Extract<ValueRule, { kind: "switch" | "choice" | "grid" | "stops" | "text-index" | "port-choice" | "selector" | "name" | "numeric-set" | "flag" | "stereo-selection" }>
  | ContextStopsRule
  | SourcePairRule;

type Selector = Extract<ValueRule, { kind: "selector" }>;

const SUPPORTED: ReadonlySet<string> = new Set(["switch", "choice", "grid", "stops", "text-index", "port-choice", "selector", "name", "context-stops", "numeric-set", "flag", "stereo-selection", "source-pair"]);

export function isSupported(rule: ValueRule | ContextStopsRule | SourcePairRule | undefined): rule is Supported {
  return rule !== undefined && SUPPORTED.has(rule.kind);
}

/**
 * A setting's value rule as its definition holds it: one rule, one for each
 * band that has the setting, or one for each kind of channel (mono, stereo).
 */
type DefinedRule =
  | ValueRule
  | SourcePairRule
  | { readonly kind: "by-band"; readonly rules: { readonly [band: string]: ValueRule | undefined } }
  | { readonly kind: "by-kind"; readonly rules: { readonly [kind: string]: ValueRule | undefined } };

const definedRuleOf = (setting: SettingId): DefinedRule | undefined => {
  const rule = settingDefinitions[setting].rule as { readonly value?: DefinedRule };
  return rule.value ?? geqGainRuleOf(setting);
};

/** A GEQ band gain's rule (F07-G): its range depends on the side's Limit, and urx-device reads both first. */
interface GeqGainRule {
  readonly unit: "dB";
  readonly scale: number;
  readonly step: number;
  readonly limits: readonly { readonly token: string; readonly min: number; readonly max: number }[];
  readonly eqType: { readonly required: string };
}

const geqRuleOf = (setting: SettingId): GeqGainRule | undefined => {
  const rule = settingDefinitions[setting].rule as Partial<GeqGainRule> & { readonly target?: string };
  return rule.target === "bus-side-band" && rule.limits !== undefined && rule.eqType !== undefined ? (rule as GeqGainRule) : undefined;
};

/**
 * The value rule the CLI reads and shows a GEQ band gain with: dB from the
 * lowest to the highest any Limit takes, on its write step. urx-device checks
 * a value against the side's Limit, which it reads first; this rule is never
 * sent to it.
 */
function geqGainRuleOf(setting: SettingId): ValueRule | undefined {
  const geq = geqRuleOf(setting);
  if (geq === undefined) return undefined;
  const min = Math.min(...geq.limits.map((limit) => limit.min));
  const max = Math.max(...geq.limits.map((limit) => limit.max));
  return { kind: "grid", unit: geq.unit, min, max, scale: geq.scale, step: geq.step } as ValueRule;
}

/**
 * The value rule of a setting at the bus or output its target names, where
 * that address has a rule of its own (F06-F, F07-R, F08-M); otherwise the
 * setting's own.
 */
export function addressRuleOf(setting: SettingId, key: string | undefined): SettingValueRule | undefined {
  const address = (settingDefinitions[setting].rule as { readonly address?: Readonly<Record<string, { readonly value?: ValueRule } | undefined>> }).address ?? {};
  const own = key !== undefined && Object.hasOwn(address, key) ? address[key]?.value : undefined;
  const shared = definedRuleOf(setting);
  return own ?? (shared?.kind === "by-band" || shared?.kind === "by-kind" ? undefined : shared);
}

/** The bands a band setting's target names (C12), or undefined for a setting with no band. */
export function bandsOf(setting: SettingId): readonly string[] | undefined {
  return (settingDefinitions[setting].rule as { readonly bands?: readonly string[] }).bands;
}

/**
 * The value rule of a setting at `band`, where its definition has one: a
 * band without the setting has none, and urx-device refuses it as
 * unsupported without device access.
 */
export function valueRuleOf(setting: SettingId, band?: string): SettingValueRule | undefined {
  const rule = definedRuleOf(setting);
  if (rule?.kind === "by-kind") return kindsSelector(rule.rules);
  if (rule?.kind !== "by-band") return rule;
  return band === undefined || !Object.hasOwn(rule.rules, band) ? undefined : rule.rules[band];
}

/**
 * The value rule the CLI reads and shows a by-kind setting's values with: one
 * selector of every token either kind of channel takes, each once, as the
 * channel's kind depends on the model. urx-device takes or refuses a token at
 * the channel itself; this rule is never sent to it. Undefined unless every
 * kind's rule is a selector.
 */
function kindsSelector(rules: { readonly [kind: string]: ValueRule | undefined }): Selector | undefined {
  const selectors = Object.values(rules);
  if (selectors.length === 0 || !selectors.every((each): each is Selector => each?.kind === "selector")) return undefined;
  const known = [...new Set(selectors.flatMap((each) => each.known))];
  const choices = known.map((token) => selectors.flatMap((each) => each.choices).find((choice) => choice.token === token) as Selector["choices"][number]);
  return { kind: "selector", known, choices };
}

/** Whether the CLI reads and shows every value a setting takes, at each of its bands, kinds of channel or FX parameters. */
export function isSupportedSetting(setting: SettingId): boolean {
  const effects = effectsOf(setting);
  if (effects !== undefined) return Object.values(effects.effects).every((fields) => Object.values(fields).every((field) => isSupported(field?.value)));
  const rule = definedRuleOf(setting);
  if (rule?.kind === "by-kind") return Object.values(rule.rules).every(isSupported) && isSupported(kindsSelector(rule.rules));
  if (rule?.kind !== "by-band") return isSupported(rule);
  const rules = Object.values(rule.rules).filter((each) => each !== undefined);
  return rules.length > 0 && rules.every(isSupported);
}

/**
 * The value `text` stands for under `rule`, or undefined when it is not one.
 * A number stays C6 decimal text, in canonical form, so urx-device checks its
 * range and rounds it (W2) on its exact value, not on the binary number
 * nearest to it. A preset number is decimal text too, which urx-device
 * refuses unless it is a whole number of its range; a routing-source token is
 * one some model has, or the rule's none, which urx-device then takes or
 * refuses as one this model lacks.
 */
export function parseValue(rule: Supported, text: string): unknown {
  switch (rule.kind) {
    case "switch":
      return text === "on" ? true : text === "off" ? false : undefined;
    case "choice":
      return rule.choices.includes(text) ? text : undefined;
    case "port-choice":
      // A token some model has, or none: urx-device then tells one this model lacks (unsupported).
      return text === rule.none.value || rule.known.includes(text) ? text : undefined;
    case "selector":
      // A token the rule names on some model or kind of channel: urx-device then refuses one this model or channel lacks.
      return text === rule.none?.value || rule.known.includes(text) ? text : undefined;
    case "name":
      // The exact text, an empty one included: urx-device checks its length and characters and never changes it (F03-K).
      return text;
    case "stereo-selection":
      // A fixed stereo channel and side as its token: urx-device maps it on the model, or refuses it (F13-L).
      return text;
    case "source-pair":
      // A pair some model has (F07-R-B): urx-device then refuses one this model or destination lacks. No write takes split.
      return rule.known.includes(text) ? text : undefined;
    case "flag":
      // A read-only integer flag (F12-I): no command writes it.
      return undefined;
    case "text-index":
    case "numeric-set":
    case "context-stops":
      // Decimal text, which urx-device checks: a preset number against its range, a numeric set's value as an exact
      // member with no rounding (F11-C-A), an FX parameter against its range, then the steps at the Room Size it reads.
      return decimalValue(text);
    case "grid":
    case "stops": {
      if (rule.sentinel !== undefined && text === rule.sentinel.value) return text;
      // C6 text only; its canonical form makes negative zero zero.
      return decimalValue(text);
    }
  }
}

/** A JSON number written exactly as `text`, through `JSON.stringify` (Node's `JSON.rawJSON`). */
const rawNumber = (text: string): unknown => (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(text);

/**
 * A numeric value in JSON (O6): a number with `state: "finite"`, or null with
 * its special state. A decimal value is the number its canonical text is,
 * written with every digit it has.
 */
export interface NumericJson {
  readonly value: unknown;
  readonly state: string;
  readonly unit: string | null;
}

/**
 * `value` as JSON: a boolean for on/off, a string for a choice, a routing
 * source, an input port or a name given, a name read with its kind (F03-K),
 * O6 numbers otherwise (a preset number with no unit).
 */
export function valueJson(rule: Supported, value: unknown): unknown {
  if (rule.kind === "switch" || rule.kind === "flag" || rule.kind === "choice" || rule.kind === "port-choice" || rule.kind === "selector" || rule.kind === "stereo-selection" || rule.kind === "source-pair") return value;
  if (rule.kind === "name") return typeof value === "string" ? value : nameReadingJson(value as ChannelName);
  if (typeof value === "string") return { value: null, state: SENTINEL_STATES[value] ?? value, unit: rule.unit } satisfies NumericJson;
  if (isDecimalValue(value)) return { value: rawNumber(value.decimal), state: "finite", unit: rule.unit } satisfies NumericJson;
  return { value: value as number, state: "finite", unit: rule.unit } satisfies NumericJson;
}

/** The text of a numeric value: a decimal value's canonical text, or the number as it prints. */
const numberText = (value: unknown): string => (isDecimalValue(value) ? (value as DecimalValue).decimal : String(value));

/** A number with its unit for a person: a ratio as N:1, a percentage without a space. */
function withUnit(number: string, unit: string | null): string {
  if (unit === null) return number;
  if (unit === "ratio") return `${number}:1`;
  if (unit === "%") return `${number}%`;
  return `${number} ${unit}`;
}

/**
 * A name read (F03-K, O10): the text as `value`, or a preset name as its
 * index, whose label is not known; `name_kind` tells the two apart.
 */
const nameReadingJson = (name: ChannelName): { readonly value: string | null; readonly name_kind: "text" | "preset"; readonly preset_index: string | null } =>
  name.kind === "text" ? { value: name.text, name_kind: "text", preset_index: null } : { value: null, name_kind: "preset", preset_index: name.presetIndex };

/**
 * A name for a person: quoted, so an empty name and its spaces show, with a
 * quote and a backslash escaped and control characters written as `\xHH`.
 */
export const quoted = (text: string): string => `"${escapeForDisplay(text.replace(/["\\]/g, (character) => `\\${character}`))}"`;

/** `value` for a person: on/off, the choice or source, a quoted name, or the number with its unit; a special value as its name. */
export function valueText(rule: Supported, value: unknown): string {
  if (rule.kind === "switch" || rule.kind === "flag") return value === true ? "on" : "off";
  if (rule.kind === "choice" || rule.kind === "port-choice" || rule.kind === "selector" || rule.kind === "stereo-selection" || rule.kind === "source-pair") return String(value);
  if (rule.kind === "name") {
    if (typeof value === "string") return quoted(value);
    const name = value as ChannelName;
    return name.kind === "text" ? quoted(name.text) : `Preset name (index ${name.presetIndex})`;
  }
  // A special value with its unit (-inf dB), but an infinite ratio as inf alone (F04-D-B) and a filter's THRU alone (F06-V-B).
  if (typeof value === "string") return (rule.kind === "stops" && rule.unit === "ratio") || value === "thru" ? value : withUnit(value, rule.kind === "text-index" ? null : rule.unit);
  return rule.kind === "text-index" ? numberText(value) : withUnit(numberText(value), rule.unit);
}

/** Whether two values are the same: decimal values by their canonical text, others as they are. */
export function sameValue(a: unknown, b: unknown): boolean {
  return isDecimalValue(a) && isDecimalValue(b) ? a.decimal === b.decimal : a === b;
}

/** A number of a rule's public unit, as help writes it: the shortest decimal that is it. */
export const decimalText = (value: number): string => String(Number(value.toPrecision(12)));

/** `a, b or c`. */
const alternatives = (words: readonly string[]): string => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`);

/** The help of a value under `rule`: what `--value` takes, and its usage placeholder. */
export function ruleHelp(rule: Supported): { readonly value: string; readonly placeholder: string } {
  const tie = "(a tie goes to the lower value)";
  switch (rule.kind) {
    case "switch":
    case "flag":
      return { value: "on or off", placeholder: "on|off" };
    case "numeric-set": {
      // Consecutive whole numbers read as a range; any other set as its members (F11-C-A: no rounding to a member).
      const values = [...rule.values];
      const consecutive = values.length > 2 && values.every((each, i) => i === 0 || each === (values[i - 1] as number) + 1);
      const text = consecutive
        ? `A whole number from ${withUnit(String(values[0]), rule.unit)} to ${withUnit(String(values[values.length - 1]), rule.unit)}`
        : `Exactly ${alternatives(values.map((each) => withUnit(String(each), rule.unit)))}, with no rounding to the nearest`;
      return { value: text, placeholder: `<${rule.unit ?? "value"}>` };
    }
    case "choice":
      return { value: alternatives(rule.choices), placeholder: tokensPlaceholder(rule.choices) };
    case "grid": {
      const step = rule.step ?? 1 / rule.scale;
      const range = `from ${withUnit(decimalText(rule.min), rule.unit === "ratio" ? null : rule.unit)} to ${withUnit(decimalText(rule.max), rule.unit === "ratio" ? null : rule.unit)}`;
      const special = rule.sentinel === undefined ? "" : `, or ${rule.sentinel.value}`;
      return {
        value: `A value ${range}, set to the nearest ${withUnit(decimalText(step), rule.unit === "ratio" ? null : rule.unit)} ${tie}${special}`,
        placeholder: `<${rule.unit === null || rule.unit === "%" ? "value" : rule.unit}>${rule.sentinel === undefined ? "" : `|${rule.sentinel.value}`}`,
      };
    }
    case "stops": {
      const first = (rule.stops[0] as number) / rule.scale;
      const last = (rule.stops[rule.stops.length - 1] as number) / rule.scale;
      const min = rule.write?.min ?? first;
      const max = rule.write?.max ?? last;
      const unit = rule.unit === "ratio" ? null : rule.unit;
      const what = rule.unit === "ratio" ? "A ratio (the N of N:1)" : "A value";
      const special = rule.sentinel === undefined ? "" : `, or ${rule.sentinel.value}`;
      return {
        value: `${what} from ${withUnit(decimalText(min), unit)} to ${withUnit(decimalText(max), unit)}, set to the nearest of its ${rule.stops.length} steps ${tie}${special}`,
        placeholder: `<${rule.unit === null ? "value" : rule.unit === "ratio" ? "N" : rule.unit}>${rule.sentinel === undefined ? "" : `|${rule.sentinel.value}`}`,
      };
    }
    case "text-index":
      return {
        value: `A preset number from ${rule.min} to ${rule.max}: ${rule.labels.map((label, i) => `${rule.min + i} ${label}`).join(", ")}`,
        placeholder: `<${rule.min}-${rule.max}>`,
      };
    case "selector":
      return { value: selectorHelp(rule), placeholder: tokensPlaceholder(selectorTokens(rule)) };
    case "source-pair": {
      const named = rule.known.filter((token) => !token.startsWith("channel-"));
      return {
        value: `One source for both sides: ${alternatives([...named, "channel-N", "channel-N-M"])}, where channel-N is a mono channel, or a fixed stereo channel by its first number, and channel-N-M a mono pair in order; a read gives ${rule.split} where the two sides form no source in order`,
        placeholder: "<source>",
      };
    }
    case "stereo-selection": {
      const byModel = MODELS.map((model) => `${STEREO_CHANNELS[model].join(", ")} on ${model}`);
      return {
        value: `channel-N-left or channel-N-right, where N is a fixed stereo channel by its first number: ${byModel.join("; ")}; or ${rule.unmapped}, for any other selection, which this command does not name`,
        placeholder: "channel-<n>-left|right",
      };
    }
    case "name":
      return {
        value: `A name of up to ${rule.maxCodePoints} characters (Unicode code points), sent exactly as given, its spaces included; an empty value sets an empty name, and a control character is refused`,
        placeholder: "<name>",
      };
    case "context-stops": {
      const ranges = Object.entries(rule.envelope).map(([effect, range]) => `${withUnit(decimalText(range?.min ?? 0), rule.unit)} to ${withUnit(decimalText(range?.max ?? 0), rule.unit)} on ${effect}`);
      return {
        value: `A value from ${all(ranges)}, set to the nearest of the steps at the Room Size read just before (a tie goes to the lower value); a value within that range can still be outside the steps at the current Room Size`,
        placeholder: `<${rule.unit ?? "value"}>`,
      };
    }
    case "port-choice": {
      if (rule.writes !== undefined) return { value: routingHelp(rule), placeholder: "<source>" };
      const named = rule.known.filter((token) => !/^channel-[0-9]+$/.test(token));
      const byModel = MODELS.map((model) => {
        const channels = (rule.byModel[model] ?? []).map((each) => each.token).filter((token) => token.startsWith("channel-")).map((token) => token.slice("channel-".length));
        return `${channels.join(", ")} on ${model}`;
      });
      return {
        value: `${alternatives([rule.none.value, ...named, "channel-N"])}, where N is a channel: ${byModel.join("; ")}`,
        placeholder: `${rule.none.value}|${named.join("|")}|channel-<n>`,
      };
    }
  }
}

/** A usage placeholder of tokens: `a|b|c`, or `<value>` where that is too long for a usage line. */
const tokensPlaceholder = (tokens: readonly string[]): string => (tokens.join("|").length <= 32 ? tokens.join("|") : "<value>");

/** `a, b and c`. */
const all = (words: readonly string[]): string => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`);

/**
 * A selector's tokens for help: `a, b or c`, or where a token is on some
 * models only, the tokens of each set of models: `One of a and b on every
 * model; c on URX44 and URX44V`.
 */
function selectorHelp(rule: Selector): string {
  const tokens = selectorTokens(rule);
  const modelsOf = (token: string): readonly Model[] => (rule.choices.find((choice) => choice.token === token)?.models ?? MODELS) as readonly Model[];
  if (tokens.every((token) => modelsOf(token).length === MODELS.length)) return `${alternatives(tokens)}${limitsHelp(rule)}`;
  const groups: { readonly models: readonly Model[]; readonly tokens: string[] }[] = [];
  for (const token of tokens) {
    const models = modelsOf(token);
    const group = groups.find((each) => each.models.length === models.length && each.models.every((model) => models.includes(model)));
    if (group === undefined) groups.push({ models, tokens: [token] });
    else group.tokens.push(token);
  }
  return `One of ${groups.map(({ models, tokens }) => `${all(tokens)} on ${models.length === MODELS.length ? "every model" : all(MODELS.filter((model) => models.includes(model)))}`).join("; ")}${limitsHelp(rule)}`;
}

/**
 * The tokens a selector takes at its target, in its order: its none, then its
 * choices. A known token outside them is another target's (unsupported).
 */
const selectorTokens = (rule: Selector): readonly string[] => [...(rule.none === undefined ? [] : [rule.none.value]), ...rule.choices.map((choice) => choice.token)];

/** A choice's catalog limits (F06-I-A): metadata for help, which nothing checks before a write. */
interface Limit {
  readonly maxRateHz: number | null;
  readonly monoOnly: boolean;
  readonly slot: string | null;
}

/**
 * A selector's catalog limits for help, tokens with the same limits together:
 * `; limits from the definitions, not checked before a write: a and b up to 96
 * kHz, not on a stereo-linked pair, sharing the device-wide input amp slot`.
 * Empty where no choice has one.
 */
function limitsHelp(rule: Selector): string {
  const limits = (rule as { readonly limits?: Readonly<Record<string, Limit>> }).limits ?? {};
  const text = (limit: Limit) =>
    [
      ...(limit.maxRateHz === null ? [] : [`up to ${decimalText(limit.maxRateHz / 1000)} kHz`]),
      ...(limit.monoOnly ? ["not on a stereo-linked pair"] : []),
      ...(limit.slot === null ? [] : [`sharing the device-wide ${limit.slot.replace(/-/g, " ")} slot`]),
    ].join(", ");
  const groups: { readonly text: string; readonly tokens: string[] }[] = [];
  for (const token of rule.choices.map((choice) => choice.token)) {
    const limit = limits[token];
    const each = limit === undefined ? "" : text(limit);
    if (each === "") continue;
    const group = groups.find((entry) => entry.text === each);
    if (group === undefined) groups.push({ text: each, tokens: [token] });
    else group.tokens.push(token);
  }
  return groups.length === 0 ? "" : `; limits from the definitions, not checked before a write: ${groups.map(({ text, tokens }) => `${all(tokens)} ${text}`).join("; ")}`;
}

/** A source pair setting's rule (F07-R-B): its destinations, an output's or a bus's sides or the recorder's tracks, and its pairs. */
interface PairSettingRule {
  readonly target: "output-pair" | "bus-pair" | "track-pair";
  readonly sides?: { readonly address: Readonly<Record<string, { readonly models?: readonly Model[] } | undefined>> };
  readonly tracks?: { readonly tracks: number; readonly models?: readonly Model[] };
  readonly value: SourcePairRule;
}

/** A source pair setting's rule, or undefined for another setting. */
export function pairRuleOf(setting: SettingId): PairSettingRule | undefined {
  const rule = settingDefinitions[setting].rule as { readonly target: string; readonly value?: { readonly kind?: string } };
  return rule.value?.kind === "source-pair" ? (rule as unknown as PairSettingRule) : undefined;
}

/**
 * The destinations of a source pair setting (F07-R-B), each with its target
 * and the models it is on: an output or a bus by its token, a recorder track
 * pair by its number.
 */
export function pairDestinations(rule: PairSettingRule): readonly { readonly key: string; readonly target: object; readonly models: readonly Model[] }[] {
  if (rule.target === "track-pair") {
    const tracks = rule.tracks as NonNullable<PairSettingRule["tracks"]>;
    return Array.from({ length: Math.floor(tracks.tracks / 2) }, (_, index) => ({ key: String(index + 1), target: { pair: index + 1 }, models: tracks.models ?? MODELS }));
  }
  const field = rule.target === "output-pair" ? "output" : "bus";
  return Object.entries(rule.sides?.address ?? {}).map(([key, entry]) => ({ key, target: { [field]: key }, models: entry?.models ?? MODELS }));
}

/** The pairs a write of `setting` takes at `target` on `model`, in the model's order: those urx-device plans without traffic. */
export function writablePairs(setting: SettingId, model: Model, target: object): readonly string[] {
  const rule = pairRuleOf(setting);
  return (rule?.value.byModel[model] ?? [])
    .map((pair) => pair.token)
    .filter((token) => {
      try {
        previewSetting(model, setting as never, target as never, token as never);
        return true;
      } catch {
        return false;
      }
    });
}

/**
 * A source pair setting's value help (F07-R-B): one source for both sides,
 * the pairs a write takes at each destination by model, destinations alike
 * named together, and what a read gives besides.
 */
function pairValueHelp(setting: SettingId, rule: PairSettingRule): { readonly value: string; readonly placeholder: string } {
  const groups: { readonly text: string; readonly keys: string[] }[] = [];
  for (const { key, target, models } of pairDestinations(rule)) {
    const byModel: { readonly models: Model[]; readonly tokens: readonly string[] }[] = [];
    for (const model of models) {
      const tokens = writablePairs(setting, model, target);
      const same = byModel.find((each) => each.tokens.length === tokens.length && each.tokens.every((token, index) => token === tokens[index]));
      if (same === undefined) byModel.push({ models: [model], tokens });
      else same.models.push(model);
    }
    const text = byModel.map(({ models: on, tokens }) => `${all(tokens)} on ${on.length === MODELS.length ? "every model" : all(on)}`).join("; ");
    const group = groups.find((each) => each.text === text);
    if (group === undefined) groups.push({ text, keys: [key] });
    else group.keys.push(key);
  }
  const where = (keys: readonly string[]) => (rule.target === "track-pair" ? (keys.length === 1 ? `pair ${keys[0]}` : "every pair") : all(keys));
  return {
    value: `One source for both sides, written left then right: a bus's left and right, a mono channel on both sides, a fixed stereo channel by its first number, or a mono pair in order (channel-N-M). A write takes ${groups.map(({ text, keys }) => `on ${where(keys)}: ${text}`).join("; ")}; another source is refused as unsupported. A read gives ${rule.value.split} where the two sides form no source in order`,
    placeholder: "<source>",
  };
}

/** The help of a setting's value: one rule's, each band's with the bands that lack it named, or each kind of channel's. */
export function settingValueHelp(setting: SettingId): { readonly value: string; readonly placeholder: string } {
  if (effectsOf(setting) !== undefined) return effectValueHelp(setting);
  const pair = pairRuleOf(setting);
  if (pair !== undefined) return pairValueHelp(setting, pair);
  const rule = definedRuleOf(setting);
  const geq = geqRuleOf(setting);
  if (geq !== undefined) {
    const limits = geq.limits.map((limit) => `${withUnit(decimalText(limit.min), geq.unit)} to ${withUnit(decimalText(limit.max), geq.unit)} under ${limit.token}`);
    return {
      value: `A gain in steps of ${withUnit(decimalText(geq.step), geq.unit)} within the side's Limit: ${all(limits)}. A write, and its dry run, first reads the bus's EQ type, refused (precondition_failed) unless it is ${geq.eqType.required}, then the side's Limit, a value outside it being invalid; \`bus geq limit get\` reads the Limit`,
      placeholder: "<dB>",
    };
  }
  // A setting whose buses or outputs have rules of their own (F06-F, F07-R, F08-M): each one's, keys whose help
  // reads alike together, with one placeholder for them all.
  const keys = (settingDefinitions[setting].rule as { readonly address?: Readonly<Record<string, { readonly value?: ValueRule }>> }).address ?? {};
  const single = rule?.kind === "by-band" || rule?.kind === "by-kind" ? undefined : rule;
  if (Object.values(keys).some((entry) => entry?.value !== undefined)) {
    const groups: { readonly text: string; readonly keys: string[]; readonly placeholder: string }[] = [];
    for (const [key, entry] of Object.entries(keys)) {
      const own = entry.value ?? single;
      if (!isSupported(own)) throw new Error(`the value of ${setting} at ${key} is not one this CLI reads`);
      // A routing source's tokens on the models the output or bus is on (F07-R-A).
      const on = (entry as { readonly models?: readonly Model[] }).models ?? MODELS;
      const help = own.kind === "port-choice" && own.writes !== undefined ? { value: routingHelp(own, on), placeholder: "<source>" } : ruleHelp(own);
      const group = groups.find((each) => each.text === help.value);
      if (group === undefined) groups.push({ text: help.value, keys: [key], placeholder: help.placeholder });
      else group.keys.push(key);
    }
    const placeholders = [...new Set(groups.map((group) => group.placeholder))];
    return {
      value: upperFirst(groups.map(({ text, keys }) => `on ${all(keys)}, ${lowerFirst(text)}`).join("; ")),
      placeholder: isSupported(single) ? ruleHelp(single).placeholder : placeholders.length === 1 ? (placeholders[0] as string) : "<value>",
    };
  }
  if (rule?.kind === "by-kind") {
    const kinds = Object.entries(rule.rules).filter((entry): entry is [string, Supported & ValueRule] => isSupported(entry[1]));
    const merged = kindsSelector(rule.rules);
    if (kinds.length !== Object.keys(rule.rules).length || merged === undefined) throw new Error(`the value of ${setting} is not one this CLI reads`);
    return {
      value: upperFirst(kinds.map(([kind, kindRule]) => `on a ${kind} channel, ${lowerFirst(ruleHelp(kindRule).value)}`).join("; ")),
      placeholder: ruleHelp(merged).placeholder,
    };
  }
  if (rule?.kind !== "by-band") {
    if (!isSupported(rule)) throw new Error(`the value of ${setting} is not one this CLI reads`);
    // A routing source of a setting some models only have (the recorder's, F16-R): its tokens on those models.
    const models = (settingDefinitions[setting].rule as { readonly models?: readonly Model[] }).models;
    if (rule.kind === "port-choice" && rule.writes !== undefined && models !== undefined) return { value: routingHelp(rule, models), placeholder: "<source>" };
    return ruleHelp(rule);
  }
  const bands = bandsOf(setting) ?? [];
  const helps = bands.map((band) => [band, rule.rules[band]] as const).filter((entry): entry is readonly [string, Supported & ValueRule] => entry[1] !== undefined && isSupported(entry[1]));
  const lacking = bands.filter((band) => rule.rules[band] === undefined);
  const each = helps.map(([band, bandRule]) => `on the ${band} band, ${lowerFirst(ruleHelp(bandRule).value)}`).join("; ");
  const placeholders = [...new Set(helps.map(([, bandRule]) => ruleHelp(bandRule).placeholder))];
  // Choices on each band: every choice any band takes, each once.
  const choices = helps.every(([, bandRule]) => bandRule.kind === "choice") ? [...new Set(helps.flatMap(([, bandRule]) => (bandRule.kind === "choice" ? bandRule.choices : [])))] : undefined;
  const both = (words: readonly string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`);
  return {
    value: `${upperFirst(each)}${lacking.length === 0 ? "" : `. The ${both(lacking)} band${lacking.length === 1 ? " has" : "s have"} none`}`,
    placeholder: choices !== undefined ? choices.join("|") : placeholders.length === 1 ? (placeholders[0] as string) : "<value>",
  };
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const upperFirst = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** An FX-return parameter setting's shared rule (F06-F), or undefined for another setting. */
export function fxRuleOfSetting(setting: SettingId): FxParameterRule | undefined {
  const rule = settingDefinitions[setting].rule as { readonly target?: string };
  return rule.target === "fx-parameter" ? (rule as unknown as FxParameterRule) : undefined;
}

/** An Insert-FX parameter setting's shared rule (F06-P-A), or undefined for another setting. */
export function insertRuleOfSetting(setting: SettingId): InsertParameterRule | undefined {
  const rule = settingDefinitions[setting].rule as { readonly target?: string };
  return rule.target === "insert-parameter" ? (rule as unknown as InsertParameterRule) : undefined;
}

/**
 * The value rule a value at `target` is read and shown with: its effect
 * parameter's (Insert-FX or FX return), its band's, its bus's or output's, or
 * the setting's.
 */
export function targetRuleOf(setting: SettingId, target: object): Supported | SettingValueRule | undefined {
  const named = target as { readonly band?: string; readonly bus?: string; readonly output?: string; readonly effect?: string; readonly parameter?: string };
  if (named.parameter !== undefined) return effectValueRuleOf(setting, named.effect, named.parameter);
  if (named.band !== undefined) return valueRuleOf(setting, named.band);
  return addressRuleOf(setting, named.bus ?? named.output) ?? valueRuleOf(setting);
}

/** An effect's parameters by name, each with its value rule: an FX return's (F06-F) or an Insert-FX effect's (F06-P-A). */
type EffectFields = Readonly<Record<string, { readonly value: ValueRule | ContextStopsRule } | undefined>>;

/**
 * An effect parameter setting's effects and the parameter names it knows: an
 * FX return's or an Insert-FX domain's, alike in what a value is read and
 * shown with. Undefined for another setting.
 */
function effectsOf(setting: SettingId): { readonly effects: Readonly<Record<string, EffectFields>>; readonly knownParameters: readonly string[] } | undefined {
  const rule = fxRuleOfSetting(setting) ?? insertRuleOfSetting(setting);
  if (rule === undefined) return undefined;
  const effects = Object.fromEntries(Object.entries(rule.effects as Readonly<Record<string, { readonly parameters: EffectFields } | undefined>>).map(([effect, entry]) => [effect, entry?.parameters ?? {}]));
  return { effects, knownParameters: rule.knownParameters };
}

/** The value rule of an effect parameter at `effect`, where that effect has it: an FX return's (F06-F, F06-V) or an Insert-FX effect's (F06-P-A). */
export function effectValueRuleOf(setting: SettingId, effect: string | undefined, parameter: string | undefined): Supported | undefined {
  const rule = effectsOf(setting);
  if (rule === undefined || effect === undefined || parameter === undefined || !Object.hasOwn(rule.effects, effect)) return undefined;
  const fields = rule.effects[effect] ?? {};
  const field = Object.hasOwn(fields, parameter) ? fields[parameter] : undefined;
  return isSupported(field?.value) ? field?.value : undefined;
}

/**
 * The value rules an effect parameter's arguments could name: the named
 * effect's or every effect's, at the named parameter or every parameter, as
 * each is one of the rule's or not. For a requested value shown where the
 * target is refused.
 */
export function effectCandidateRules(setting: SettingId, effect: string | undefined, parameter: string | undefined): readonly Supported[] {
  const rule = effectsOf(setting);
  if (rule === undefined) return [];
  const effects = effect !== undefined && Object.hasOwn(rule.effects, effect) ? [effect] : Object.keys(rule.effects);
  return effects.flatMap((each) => {
    const fields = rule.effects[each] ?? {};
    const names = parameter !== undefined && rule.knownParameters.includes(parameter) ? [parameter] : Object.keys(fields);
    return names.flatMap((name) => {
      const value = Object.hasOwn(fields, name) ? fields[name]?.value : undefined;
      return isSupported(value) ? [value] : [];
    });
  });
}

/**
 * The help of an effect parameter's value: each parameter's own, for each
 * group of effects whose parameters read alike, in the shared order.
 */
export function effectValueHelp(setting: SettingId): { readonly value: string; readonly placeholder: string } {
  const rule = effectsOf(setting);
  if (rule === undefined) throw new Error(`${setting} is not an effect parameter`);
  const groups: { readonly text: string; readonly effects: string[] }[] = [];
  for (const [effect, fields] of Object.entries(rule.effects)) {
    const text = Object.entries(fields)
      .map(([name, field]) => {
        if (!isSupported(field?.value)) throw new Error(`the value of ${setting} ${effect} ${name} is not one this CLI reads`);
        return `${name}, ${lowerFirst(ruleHelp(field.value).value)}`;
      })
      .join("; ");
    const group = groups.find((each) => each.text === text);
    if (group === undefined) groups.push({ text, effects: [effect] });
    else group.effects.push(effect);
  }
  return { value: `The parameter's value. ${groups.map(({ text, effects }) => `For ${all(effects)}: ${text}`).join(". ")}`, placeholder: "<value>" };
}

/**
 * A routing source's help (F07-R-A, F08-M-A): the tokens it reads on each
 * model, and the ones a write takes; another known one is refused as
 * unsupported.
 */
export function routingHelp(rule: Extract<ValueRule, { kind: "port-choice" }>, on: readonly Model[] = MODELS): string {
  // A token's models: the models whose sources include it, of the models the output or bus is on.
  const modelsOf = (token: string): readonly Model[] =>
    on.filter((model) => token === rule.none.value || (rule.byModel[model] ?? []).some((each) => each.token === token));
  const grouped = (tokens: readonly string[]): string => {
    const groups: { readonly models: readonly Model[]; readonly tokens: string[] }[] = [];
    for (const token of tokens) {
      const models = modelsOf(token);
      if (models.length === 0) continue;
      const group = groups.find((each) => each.models.length === models.length && each.models.every((model) => models.includes(model)));
      if (group === undefined) groups.push({ models, tokens: [token] });
      else group.tokens.push(token);
    }
    return groups.map(({ models, tokens }) => `${all(tokens)} on ${models.length === MODELS.length ? "every model" : all(MODELS.filter((model) => models.includes(model)))}`).join("; ");
  };
  const reads = grouped([rule.none.value, ...rule.known.filter((token) => token !== rule.none.value)]);
  return `One of ${reads}. A write takes only ${grouped(rule.writes ?? [])}; another of these is refused as unsupported`;
}
