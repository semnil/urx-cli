// Synthetic settings files (.urxf) for the tests: a CURRENT chunk with a
// stored value at every address the shared composition reads for a model,
// encoded in the file's framing. Not a file a unit saved: the values are the
// first candidates each setting decodes and would write.

import {
  FX_RETURN_RULES,
  INSERT_FX_PARAMETER_RULES,
  MONO_CHANNELS,
  settingDefinitions,
  STEREO_CHANNELS,
  type InsertEffectRule,
  type Model,
} from "@urx/device-control/catalog";
import { operationFailureOf, PHASES, settingHandlers, validateSetting } from "@urx/device-control/operations";
// The value codecs are not part of the package's entry points: a test reads them from its build.
import { codecOf } from "../vendor/urx-device/packages/control/dist/operations/rules.js";

/** A stored parameter: one value per y, an x axis flattened onto consecutive IDs. */
export type Stored = Map<number, (number | string)[]>;

const CANDIDATES = [0, 1, 2, 3, 4, 6, 24, 50, 57, 60, 92, 93, 100, 200, 256, 288, 400, 512, 768, 1000, 1024, 1792, 32768, 4294967295, -600, -1000, -5400, 48000];
const SIDES = ["left", "right"] as const;

type Locate = (model: string, target: object) => { at: { paramId: number; x: string; y: string }; text: boolean; decode: (raw: string) => unknown };
type Rule = { readonly target: string } & Record<string, any>;

/** The model's channels by number, with their kind. */
function channels(model: Model): { channel: number; kind: "mono" | "stereo" }[] {
  return [
    ...MONO_CHANNELS[model].map((channel) => ({ channel, kind: "mono" as const })),
    ...STEREO_CHANNELS[model].map((channel) => ({ channel, kind: "stereo" as const })),
  ].sort((a, b) => a.channel - b.channel);
}

/** Every target `rule` has on `model`, as the shared composition enumerates them. */
function targetsOf(rule: Rule, model: Model): object[] {
  const buses = (has: (bus: string) => boolean) => (rule.known as string[]).filter(has);
  switch (rule.target) {
    case "channel":
      return channels(model)
        .filter(({ kind }) => rule.address[kind] !== undefined && (rule.value.kind !== "by-kind" || rule.value.rules[kind] !== undefined))
        .map(({ channel }) => ({ channel }));
    case "channel-band":
      return channels(model).flatMap(({ channel, kind }) => (rule.bands as string[]).filter((band) => rule.address[band]?.[kind] !== undefined).map((band) => ({ channel, band })));
    case "channel-side":
      return channels(model).flatMap(({ channel, kind }) => (kind === "mono" ? [{ channel }] : SIDES.map((side) => ({ channel, side }))));
    case "pair":
      return ((rule.primaries[model] ?? []) as number[]).map((channel) => ({ channel }));
    case "input": {
      const only = rule.only?.[model] as number[] | undefined;
      return ((rule.jacks[model] ?? []) as number[]).filter((input) => only === undefined || only.includes(input)).map((input) => ({ input }));
    }
    case "source":
      return Object.entries(rule.sources as Record<string, { models: string[] } | undefined>)
        .filter(([, entry]) => entry?.models.includes(model) === true)
        .map(([source]) => ({ source }));
    case "send": {
      const sources = [...channels(model).map(({ channel, kind }) => ({ source: `channel-${channel}`, from: kind as string })), { source: "fx-1", from: "fx" }, { source: "fx-2", from: "fx" }];
      const destinations = [
        { destination: "mix-1", to: "mix" },
        { destination: "mix-2", to: "mix" },
        { destination: "fx-1", to: "fx" },
        { destination: "fx-2", to: "fx" },
      ];
      return sources.flatMap(({ source, from }) =>
        destinations.filter(({ to }) => (rule.routes as { from: string; to: string }[]).some((route) => route.from === from && route.to === to)).map(({ destination }) => ({ source, destination })),
      );
    }
    case "bus":
      return buses((bus) => rule.address[bus] !== undefined).map((bus) => ({ bus }));
    case "bus-side":
      return buses((bus) => rule.address[bus] !== undefined).flatMap((bus) => (rule.address[bus]?.sideless === true ? [{ bus }] : SIDES.map((side) => ({ bus, side }))));
    case "bus-band":
      return buses((bus) => rule.address[bus] !== undefined).flatMap((bus) => (rule.bands as string[]).filter((band) => rule.address[bus]?.[band] !== undefined).map((band) => ({ bus, band })));
    case "bus-side-band":
      return buses((bus) => rule.address[bus] !== undefined).flatMap((bus) => SIDES.flatMap((side) => (rule.bands as string[]).map((band) => ({ bus, side, band }))));
    case "output":
      return (rule.known as string[]).filter((output) => rule.address[output] !== undefined).map((output) => ({ output }));
    case "output-side":
      return (rule.known as string[]).filter((output) => rule.address[output]?.models.includes(model) === true).flatMap((output) => SIDES.map((side) => ({ output, side })));
    case "device":
      return rule.models === undefined || rule.models.includes(model) ? [{}] : [];
    case "track":
      return rule.models.includes(model) ? Array.from({ length: rule.tracks as number }, (_, index) => ({ track: index + 1 })) : [];
    case "knob":
      return Array.from({ length: rule.banks as number }, (_, bank) => (rule.knobs as string[]).map((knob) => ({ bank: bank + 1, knob }))).flat();
    default:
      return [];
  }
}

/** The device-side addresses `put` stored at, `id:x:y`, for a peer that holds the same values: the file flattens x away. */
const ADDRESSES = new WeakMap<Stored, Map<string, number | string>>();

const put = (params: Stored, paramId: number, x: number, y: number, value: number | string) => {
  const values = params.get(paramId + x) ?? [];
  values[y] = value;
  params.set(paramId + x, values);
  const addresses = ADDRESSES.get(params) ?? new Map<string, number | string>();
  addresses.set(`${paramId}:${x}:${y}`, value);
  ADDRESSES.set(params, addresses);
};

/** The values `params` holds, by the device address each was stored for: a unit whose state is the file's. */
export const deviceValuesOf = (params: Stored): Record<string, number | string> => Object.fromEntries(ADDRESSES.get(params) ?? []);

/** The side or track setting whose addresses hold each half of a source pair (F07-R-B). */
const PAIR_SIDES: Readonly<Record<string, string>> = {
  "output.source-pair": "output.source",
  "bus.source-pair": "bus.source",
  "recorder.source-pair": "recorder.source",
};

/**
 * A CURRENT chunk's parameters for `model`: a stored value that decodes and
 * that the setting would write at every included setting's address, the GEQ
 * gains, the FX returns (REV-X Hall on FX 1, Rev.R3 Hall on FX 2) and the
 * sample rate. `overrides` replace stored values: `"id:y"`, or `"id:x:y"`.
 */
export function currentOf(model: Model, overrides: Readonly<Record<string, number | string>> = {}): Stored {
  const params: Stored = new Map();
  for (const { settings } of PHASES) {
    // A source pair's halves are its sides' or tracks' own addresses, stored one value each (F07-R-B).
    for (const setting of settings.map((each) => PAIR_SIDES[each] ?? each)) {
      if (setting === "bus.fx.parameter" || setting === "bus.geq.gain") continue;
      const rule = (settingDefinitions as Record<string, { rule?: Rule }>)[setting]?.rule;
      const locate = (settingHandlers as unknown as Record<string, { locate?: Locate }>)[setting]?.locate;
      if (rule === undefined || locate === undefined) continue;
      for (const target of targetsOf(rule, model)) {
        const { at, text, decode } = locate(model, target);
        const writable = (raw: number | string) => {
          const read = decode(`${raw}`) as { kind?: string; text?: string } | undefined;
          if (read === undefined) return false;
          const decoded = typeof read === "object" && read !== null && read.kind === "text" ? read.text : read;
          try {
            validateSetting(model, ...([setting, target, decoded] as unknown as Parameters<typeof validateSetting> extends [unknown, ...infer R] ? R : never));
            return true;
          } catch (error) {
            return operationFailureOf(error)?.code === "unsupported_operation";
          }
        };
        const value = text ? ["Name", "0001"].find(writable) : CANDIDATES.find(writable);
        if (value === undefined) throw new Error(`no stored value decodes for ${setting} ${JSON.stringify(target)}`);
        put(params, at.paramId, Number(at.x), Number(at.y), value);
      }
    }
  }
  for (let index = 0; index < 31; index += 1) {
    for (const y of [0, 1]) put(params, 545, index, y, 0);
    for (const y of [0, 1, 2, 3]) put(params, 638 + index, 0, y, 0);
  }
  put(params, 679, 0, 0, 0);
  put(params, 683, 0, 0, 768);
  const fx = FX_RETURN_RULES["bus.fx.parameter"];
  for (const [effect, array] of [["rev-x-hall", 681], ["rev-r3-hall", 685]] as const) {
    for (const field of Object.values(fx.effects[effect]?.parameters ?? {})) {
      if (field === undefined) continue;
      const codec = field.value.kind === "context-stops" ? undefined : codecOf(field.value);
      put(params, array, 0, field.slot, codec === undefined ? 0 : (CANDIDATES.find((raw) => codec.decode(`${raw}`) !== undefined) as number));
    }
  }
  // Every engine array an Insert-FX effect can use, at a decodable stored value per slot: Guitar (697) in Clean's
  // layout, Pitch Fix (701), the input Compander (689), and the output dynamics (693) in the Multi-band compressor's.
  for (const [effect, setting] of [
    ["clean", "channel.insert-fx.parameter"],
    ["pitch-fix", "channel.insert-fx.parameter"],
    ["compander-h", "channel.insert-fx.parameter"],
    ["multi-band-comp", "bus.insert-fx.parameter"],
  ] as const) {
    const engine: InsertEffectRule | undefined = (INSERT_FX_PARAMETER_RULES[setting].effects as Readonly<Record<string, InsertEffectRule | undefined>>)[effect];
    for (const field of Object.values(engine?.parameters ?? {})) {
      if (field === undefined) continue;
      const codec = codecOf(field.value);
      const raw = CANDIDATES.find((each) => codec.decode(`${each}`) !== undefined) as number;
      for (const slot of "bands" in field ? Object.values(field.bands) : [field.slot]) put(params, engine?.engine as number, 0, slot as number, raw);
    }
  }
  put(params, 766, 0, 0, 48000);
  for (const [key, value] of Object.entries(overrides)) {
    const parts = key.split(":").map(Number);
    const [paramId, x, y] = (parts.length === 2 ? [parts[0], 0, parts[1]] : parts) as [number, number, number];
    put(params, paramId, x, y, value);
  }
  return params;
}

// The file's framing: record headers and descriptors big-endian, block headers and values little-endian.
const ascii = (text: string, width: number) => {
  const out = new Uint8Array(width);
  out.set(new TextEncoder().encode(text).subarray(0, width));
  return out;
};
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const be = (value: number, bytes: number) => {
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i += 1) out[i] = (value >>> (8 * (bytes - 1 - i))) & 0xff;
  return out;
};
const le32 = (value: number) => {
  const out = new Uint8Array(4);
  const view = new DataView(out.buffer);
  if (value < 0) view.setInt32(0, value, true);
  else view.setUint32(0, value, true);
  return out;
};
const pad4 = (bytes: Uint8Array) => concat(bytes, new Uint8Array((4 - (bytes.length % 4)) % 4));
const record = (tag: Uint8Array, extra: Uint8Array, data: Uint8Array) => pad4(concat(tag, be(extra.length, 4), be(data.length, 4), be(0, 4), extra, data));

/** One chunk record: every parameter an array, numbers 4 bytes wide (signed where negative), names 64 bytes. */
export function chunkBytes(name: string, params: Stored, remainder: Uint8Array = new Uint8Array(0)): Uint8Array {
  const descriptors: Uint8Array[] = [];
  const values: Uint8Array[] = [];
  for (const [id, stored] of [...params.entries()].sort(([a], [b]) => a - b)) {
    const text = stored.some((value) => typeof value === "string");
    // A y the file does not need still holds an element: an empty name or zero.
    const filled = Array.from({ length: stored.length }, (_, y) => stored[y] ?? (text ? "" : 0));
    const signed = !text && filled.some((value) => (value as number) < 0);
    const size = text ? 64 : 4;
    descriptors.push(concat(be(id, 2), Uint8Array.of(0x40, text ? 4 : signed ? 2 : 1), be(size, 2), be(filled.length, 2)));
    for (const value of filled) values.push(text ? ascii(value as string, size) : le32(value as number));
  }
  const block = (blockName: string, payload: Uint8Array) => {
    const header = new Uint8Array(8);
    new DataView(header.buffer).setUint32(0, 10000, true);
    new DataView(header.buffer).setUint32(4, payload.length, true);
    return concat(ascii(blockName, 24), header, payload);
  };
  const tag = concat(ascii("#ChunkData", 12), ascii(name, 12));
  return record(tag, concat(be(0, 4), ascii(name === "CURRENT" ? "" : "Scene 1", 64)), concat(block("F_PARAM", concat(...descriptors)), block("D_PARAM", concat(...values)), remainder));
}

/** A whole file: the header, the chunks in order, the terminator. */
export function fileBytes(...chunks: Uint8Array[]): Uint8Array {
  const header = record(ascii("#YAMAHA MBDFProjectFile", 24), ascii("URX", 16), new Uint8Array(0));
  return concat(header, ...chunks, record(ascii("#END", 24), new Uint8Array(0), new Uint8Array(0)));
}

/** A complete file for `model`: one CURRENT chunk from `currentOf`. */
export const settingsFile = (model: Model, overrides: Readonly<Record<string, number | string>> = {}): Uint8Array => fileBytes(chunkBytes("CURRENT", currentOf(model, overrides)));
