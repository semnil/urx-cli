// A unit for `urx self-test` against the controlled peer (K30): a value at
// every parameter the run reads, each one its own write gives back, so a run
// reads every setting it lists, tests every one the model writes and refuses
// none.

import {
  FX_RETURN_RULES,
  INSERT_FX_PARAMETER_RULES,
  INSERT_FX_RULES,
  KNOB_RULES,
  settingDefinitions,
  type ContextStopsRule,
  type FxParameterRule,
  type InsertParameterRule,
  type Model,
  type SettingId,
  type ValueRule,
} from "@urx/device-control/catalog";
import { operationFailureOf, previewSetting, settingHandlers, targetsOf, validateSetting, writeComponentsOf, writeAddressesOf } from "@urx/device-control/operations";

/** The parameter key (`paramId:x:y`) of a setting at a target, by its handler's locate. */
export function keyOf(model: Model, setting: string, target: object): string | undefined {
  const handler = settingHandlers[setting as SettingId] as { locate?: (model: string, target: unknown) => { at: { paramId: number; x: string; y: string } } };
  try {
    const at = handler.locate?.(model, target)?.at;
    return at === undefined ? undefined : `${at.paramId}:${at.x}:${at.y}`;
  } catch {
    return undefined;
  }
}

/** The parameter keys of every target of `settings` on `model`. */
export const keysOf = (model: Model, settings: Iterable<string>) =>
  new Set([...settings].flatMap((setting) => (targetsOf(settingDefinitions[setting as SettingId].rule, model) as object[]).map((target) => keyOf(model, setting, target)).filter((key): key is string => key !== undefined)));

/** Stored values to try, in order, for a numeric parameter. */
const CANDIDATES = [0, 1, 2, 3, 4, 6, 24, 50, 57, 60, 92, 93, 100, 200, 256, 288, 400, 512, 768, 1000, 1024, 1792, 32768, 4294967295, -600, -1000, -5400, 48000];
/** Stored values to try, in order, for a text parameter. */
const TEXTS = ["Name", "0001", "001", "01", "1", ""];

/** The stored value of a rule's lowest value, as the unit holds it: its codec's raw for that value. */
function rawOf(rule: ValueRule | ContextStopsRule): number | string {
  switch (rule.kind) {
    case "grid":
      return Math.round(rule.min * rule.scale + (rule.offset ?? 0));
    case "stops":
      return rule.ordinal ?? (rule.stops[0] as number);
    case "selector":
      return Number(rule.none?.raw ?? rule.choices[0]?.raw);
    case "numeric-set":
      return rule.values[0] as number;
    case "text-index":
      return String(rule.min).padStart(rule.digits, "0");
    case "name":
      return "Name";
    case "port-choice":
      return Number(rule.none.raw);
    case "stereo-selection":
      return rule.base;
    default:
      // A switch, a choice, a flag and a stop index (a REV-X time at Room Size 0) store 0 for their first value.
      return 0;
  }
}

/** The FX-return effects the unit holds by default: REV-X Hall on FX 1, Rev.R3 Hall on FX 2. */
const DEFAULT_FX: Readonly<Record<string, string>> = { "fx-1": "rev-x-hall", "fx-2": "rev-r3-hall" };

export interface UnitOptions {
  /** The FX-return effect each FX bus holds, in place of DEFAULT_FX. */
  readonly fx?: Readonly<Record<string, string>>;
  /**
   * The Insert-FX effect a holder holds, by its domain and holder: a domain
   * named holds none at every other holder; one not named holds its first
   * effect at its first holder, so every holder has another value to take.
   */
  readonly inserts?: readonly { readonly setting: "channel.insert-fx.parameter" | "bus.insert-fx.parameter"; readonly holder: Readonly<Record<string, string | number>>; readonly effect: string }[];
}

/**
 * The parameters of a unit whose every value its own write gives back, with
 * the peer's `defaultValue: 0` for every parameter it does not name: at each
 * located target the first stored value that decodes and that its write
 * plans back to the same value; each source pair at STEREO, left lane
 * left and right lane right, which every destination's write gives back
 * whatever the channels' links (F07-R-B); each FX
 * bus's effect and its parameters at their lowest values; each Insert-FX
 * holder's none, or its effect with its engine's parameters at their lowest
 * values; every knob unassigned; every instance of a write of more than one
 * holding its representative's value.
 */
export function fullUnit(model: Model, options: UnitOptions = {}): Record<string, number | string> {
  const values: Record<string, number | string> = {};
  for (const [setting, definition] of Object.entries(settingDefinitions) as unknown as [SettingId, { readonly writable: boolean; readonly rule: never }][]) {
    const locate = (settingHandlers[setting] as { locate?: (model: string, target: unknown) => { at: { paramId: number; x: string; y: string }; text: boolean; decode: (raw: string) => unknown } }).locate;
    if (locate === undefined) continue;
    for (const target of targetsOf(definition.rule, model) as object[]) {
      const { at, text, decode } = locate(model, target);
      const fits = (raw: number | string) => {
        const read = decode(`${raw}`);
        if (read === undefined) return false;
        const value = typeof read === "object" && read !== null && (read as { kind?: string }).kind === "text" ? (read as { text: string }).text : read;
        if (!definition.writable) return true;
        const request = typeof value === "number" ? { decimal: String(value) } : value;
        try {
          const planned = previewSetting(model, setting as never, target as never, request as never).planned;
          return JSON.stringify(typeof planned === "number" ? { decimal: String(planned) } : planned) === JSON.stringify(request);
        } catch (error) {
          const code = operationFailureOf(error)?.code;
          // A target the model writes nothing to takes any stored value; a plan that needs device state, one its static checks take.
          if (code === "unsupported_operation") return true;
          if (code !== "invalid_input") return false;
          try {
            validateSetting(model, setting as never, target as never, request as never);
            return true;
          } catch {
            return false;
          }
        }
      };
      const raw = (text ? TEXTS : CANDIDATES).find(fits);
      if (raw === undefined) continue;
      values[`${at.paramId}:${at.x}:${at.y}`] = raw;
      // A write of more than one required instance (O11): every instance holds the representative's value.
      if (definition.writable && instancesOf(model, setting, target) > 1) for (const each of writeAddressesOf(model, setting, target)) values[`${each.paramId}:${each.x}:${each.y}`] = raw;
    }
  }
  // Every source pair at STEREO, its left lane on the left half and its right on the right, which every destination's
  // write takes and gives back (F07-R-B): a recorder track pair's odd track is its left half.
  for (const setting of ["output.source", "bus.source", "recorder.source"] as const) {
    const sources = (settingDefinitions[setting].rule as unknown as { value: { byModel: Record<string, readonly { token: string; id: number }[]> } }).value.byModel[model] ?? [];
    for (const target of targetsOf(settingDefinitions[setting].rule as never, model) as { readonly side?: string; readonly track?: number }[]) {
      const side = target.side ?? (target.track !== undefined && target.track % 2 === 0 ? "right" : "left");
      const lane = sources.find((source) => source.token === `stereo-${side}`)?.id;
      const key = keyOf(model, setting, target);
      if (lane !== undefined && key !== undefined) values[key] = lane;
    }
  }
  const fx: FxParameterRule = FX_RETURN_RULES["bus.fx.parameter"];
  for (const [bus, effect] of Object.entries({ ...DEFAULT_FX, ...options.fx })) {
    const at = fx.buses[bus];
    const rule = fx.effects[effect];
    const type = keyOf(model, "bus.fx.type", { bus });
    if (at === undefined || rule === undefined || type === undefined) continue;
    values[type] = Number(rule.selector[bus]);
    for (const field of Object.values(rule.parameters)) if (field !== undefined) values[`${at.array}:0:${field.slot}`] = rawOf(field.value);
  }
  for (const [setting, type] of [
    ["channel.insert-fx.parameter", "channel.insert-fx.type"],
    ["bus.insert-fx.parameter", "bus.insert-fx.type"],
  ] as const) {
    const rule: InsertParameterRule = INSERT_FX_PARAMETER_RULES[setting];
    const selector = INSERT_FX_RULES[type].value as unknown as { none: { raw: string }; choices: readonly { token: string; raw: string }[] };
    const holders = targetsOf(settingDefinitions[type].rule, model) as Record<string, string | number>[];
    const first = selector.choices.find((choice) => rule.effects[choice.token] !== undefined)?.token;
    const named = options.inserts?.filter((each) => each.setting === setting) ?? [];
    const inserts = named.length > 0 ? named : holders[0] === undefined || first === undefined ? [] : [{ setting, holder: holders[0], effect: first }];
    for (const holder of holders) {
      const key = keyOf(model, type, holder) as string;
      const held = inserts.find((each) => each.setting === setting && Object.entries(each.holder).every(([name, value]) => holder[name] === value));
      const effect = held === undefined ? undefined : rule.effects[held.effect];
      if (held === undefined || effect === undefined) {
        values[key] = Number(selector.none.raw);
        continue;
      }
      values[key] = Number(selector.choices.find((choice) => choice.token === held.effect)?.raw);
      for (const field of Object.values(effect.parameters)) {
        if (field === undefined) continue;
        for (const slot of "bands" in field ? Object.values(field.bands) : [field.slot]) if (slot !== undefined) values[`${effect.engine}:0:${slot}`] = rawOf(field.value);
      }
    }
  }
  // Three strings, the last two empty (F12-K-A).
  const knob = KNOB_RULES["knob.assignment"];
  for (let y = 0; y < knob.banks * knob.knobs.length; y += 1) for (const [index, component] of knob.components.entries()) values[`${component.paramId}:0:${y}`] = index === 0 ? "No Assign" : "";
  return values;
}

/** The number of required instances a write of `setting` at `target` sends to (O11); 0 where the model writes none. */
function instancesOf(model: Model, setting: SettingId, target: object): number {
  try {
    return writeComponentsOf(model, setting, target).length;
  } catch {
    return 0;
  }
}

/** A stored value the setting's read does not decode at the target, so the item is read as unread. */
export function undecodable(model: Model, setting: string, target: object): number {
  const locate = (settingHandlers[setting as SettingId] as { locate: (model: string, target: unknown) => { decode: (raw: string) => unknown } }).locate;
  const { decode } = locate(model, target);
  const raw = [99999, -99999, 2 ** 30].find((each) => decode(`${each}`) === undefined);
  if (raw === undefined) throw new Error(`every value tried decodes for ${setting}`);
  return raw;
}

/** Another stored value than `raw` the setting's read decodes at the target: a value the unit can be changed to natively. */
export function otherRaw(model: Model, setting: string, target: object, raw: number | string): number | string {
  const locate = (settingHandlers[setting as SettingId] as { locate: (model: string, target: unknown) => { text: boolean; decode: (raw: string) => unknown } }).locate;
  const { text, decode } = locate(model, target);
  const other = (text ? [...TEXTS, "0002", "002", "02", "2"] : CANDIDATES).find((each) => `${each}` !== `${raw}` && decode(`${each}`) !== undefined);
  if (other === undefined) throw new Error(`no other value decodes for ${setting}`);
  return other;
}
