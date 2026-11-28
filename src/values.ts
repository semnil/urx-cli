// Setting values at the CLI boundary, from the shared value rules (K35): how a
// `--value` is read (C6, C8), and how a value is shown in JSON (O6, O10) and
// to a person. The rules' ranges, grids, stops and wire codecs stay in
// urx-device.

import {
  decimalValue,
  isDecimalValue,
  MODELS,
  settingDefinitions,
  type DecimalValue,
  type SettingId,
  type ValueRule,
} from "@urx/device-control/catalog";

/** The O6 state a named special value stands for. */
const SENTINEL_STATES: Readonly<Record<string, string>> = {
  "-inf": "negative_infinity",
  inf: "positive_infinity",
  thru: "thru",
};

/** The rule kinds this CLI reads and shows; others are bound with their settings. */
type Supported = Extract<ValueRule, { kind: "switch" | "choice" | "grid" | "stops" | "text-index" | "port-choice" }>;

const SUPPORTED: ReadonlySet<string> = new Set(["switch", "choice", "grid", "stops", "text-index", "port-choice"]);

export function isSupported(rule: ValueRule | undefined): rule is Supported {
  return rule !== undefined && SUPPORTED.has(rule.kind);
}

/** A setting's value rule as its definition holds it: one rule, or one for each band that has the setting. */
type DefinedRule = ValueRule | { readonly kind: "by-band"; readonly rules: { readonly [band: string]: ValueRule | undefined } };

const definedRuleOf = (setting: SettingId): DefinedRule | undefined => (settingDefinitions[setting].rule as { readonly value?: DefinedRule }).value;

/** The bands a band setting's target names (C12), or undefined for a setting with no band. */
export function bandsOf(setting: SettingId): readonly string[] | undefined {
  return (settingDefinitions[setting].rule as { readonly bands?: readonly string[] }).bands;
}

/**
 * The value rule of a setting at `band`, where its definition has one: a
 * band without the setting has none, and urx-device refuses it as
 * unsupported without device access.
 */
export function valueRuleOf(setting: SettingId, band?: string): ValueRule | undefined {
  const rule = definedRuleOf(setting);
  if (rule?.kind !== "by-band") return rule;
  return band === undefined || !Object.hasOwn(rule.rules, band) ? undefined : rule.rules[band];
}

/** Whether the CLI reads and shows every value a setting takes, at each of its bands. */
export function isSupportedSetting(setting: SettingId): boolean {
  const rule = definedRuleOf(setting);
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
    case "text-index":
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
 * `value` as JSON: a boolean for on/off, a string for a choice or a routing
 * source, O6 numbers otherwise (a preset number with no unit).
 */
export function valueJson(rule: Supported, value: unknown): unknown {
  if (rule.kind === "switch" || rule.kind === "choice" || rule.kind === "port-choice") return value;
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

/** `value` for a person: on/off, the choice or source, or the number with its unit; a special value as its name. */
export function valueText(rule: Supported, value: unknown): string {
  if (rule.kind === "switch") return value === true ? "on" : "off";
  if (rule.kind === "choice" || rule.kind === "port-choice") return String(value);
  // A special value with its unit (-inf dB), but an infinite ratio as inf alone (F04-D-B).
  if (typeof value === "string") return rule.kind === "stops" && rule.unit === "ratio" ? value : withUnit(value, rule.kind === "text-index" ? null : rule.unit);
  return rule.kind === "text-index" ? numberText(value) : withUnit(numberText(value), rule.unit);
}

/** Whether two values are the same: decimal values by their canonical text, others as they are. */
export function sameValue(a: unknown, b: unknown): boolean {
  return isDecimalValue(a) && isDecimalValue(b) ? a.decimal === b.decimal : a === b;
}

/** A number of a rule's public unit, as help writes it: the shortest decimal that is it. */
const decimalText = (value: number): string => String(Number(value.toPrecision(12)));

/** `a, b or c`. */
const alternatives = (words: readonly string[]): string => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`);

/** The help of a value under `rule`: what `--value` takes, and its usage placeholder. */
export function ruleHelp(rule: Supported): { readonly value: string; readonly placeholder: string } {
  const tie = "(a tie goes to the lower value)";
  switch (rule.kind) {
    case "switch":
      return { value: "on or off", placeholder: "on|off" };
    case "choice":
      return { value: alternatives(rule.choices), placeholder: rule.choices.join("|") };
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
    case "port-choice": {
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

/** The help of a setting's value: one rule's, or each band's with the bands that lack it named. */
export function settingValueHelp(setting: SettingId): { readonly value: string; readonly placeholder: string } {
  const rule = definedRuleOf(setting);
  if (rule?.kind !== "by-band") {
    if (!isSupported(rule)) throw new Error(`the value of ${setting} is not one this CLI reads`);
    return ruleHelp(rule);
  }
  const bands = bandsOf(setting) ?? [];
  const helps = bands.map((band) => [band, rule.rules[band]] as const).filter((entry): entry is readonly [string, Supported] => entry[1] !== undefined && isSupported(entry[1]));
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
