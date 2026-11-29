// A unit for `urx self-test` against the controlled peer (K30): a value at
// every parameter the run reads, each one its own write gives back, so a run
// tests every setting the model writes and refuses none.

import { KNOB_RULES, settingDefinitions, type Model, type SettingId } from "@urx/device-control/catalog";
import { settingHandlers, targetsOf } from "@urx/device-control/operations";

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

/**
 * The parameters of a unit whose every value its own write gives back, with
 * the peer's `defaultValue: 0` for every parameter it does not name: a
 * routing source and a name a write takes, the panel's first stereo
 * selection, and every knob unassigned.
 */
export function fullUnit(model: Model): Record<string, number | string> {
  const values: Record<string, number | string> = {};
  const put = (setting: string, raw: number | string) => {
    for (const key of keysOf(model, [setting])) values[key] = raw;
  };
  const rule = (setting: SettingId) => (settingDefinitions[setting].rule as unknown as { value: Record<string, any> }).value;
  const stereoLeft = (setting: SettingId) => (rule(setting)["byModel"][model] as { token: string; id: number }[]).find((each) => each.token === "stereo-left")?.id as number;
  put("output.source", stereoLeft("output.source"));
  put("bus.source", stereoLeft("bus.source"));
  put("channel.name", "Ch");
  put("bus.name", "Bus");
  put("panel.stereo-selection", rule("panel.stereo-selection")["base"] as number);
  // Three strings, the last two empty (F12-K-A).
  const knob = KNOB_RULES["knob.assignment"];
  for (let y = 0; y < knob.banks * knob.knobs.length; y += 1) for (const [index, component] of knob.components.entries()) values[`${component.paramId}:0:${y}`] = index === 0 ? "No Assign" : "";
  return values;
}
