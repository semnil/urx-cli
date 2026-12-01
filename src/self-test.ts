// `urx self-test` (F22-T-A): an operator-run round trip against the connected
// unit. Each included setting is read once, written to another valid value,
// read back, written back to the value read and read again. Output levels,
// bus masters and input gains are written to their lowest value first and
// written back last; a setting whose write changes other settings natively is
// round-tripped on its own before the rest. A value its own write cannot give
// back is written back as the unit stored it; once everything is written
// back, each item still other than it was read is written back once more,
// alone; the first Ctrl+C ends the test writes and writes everything back. A
// round trip shows that an address keeps and returns a value; it is not
// support evidence (D01/D12).

import {
  decimalValue,
  FX_RETURN_RULES,
  INSERT_FX_PARAMETER_RULES,
  isDecimalValue,
  KNOB_RULES,
  settingDefinitions,
  STEREO_CHANNELS,
  type FxParameterRule,
  type InsertParameterRule,
  type KnobAssignmentRule,
  type Model,
  type SettingId,
} from "@urx/device-control/catalog";
import {
  ConsoleLockGuard,
  deviceDriven,
  dryRunSetting,
  fxParameterOrder,
  insertParameterOrder,
  k36Order,
  OperationContext,
  operationFailureOf,
  readSetting,
  readStoredValues,
  settingHandlers,
  storedValueDecoder,
  targetsOf,
  validateSetting,
  writeAddressesOf,
  writeComponentsOf,
  writeSetting,
  writeStoredValues,
  type OperationFailure,
  type ParameterAddress,
  type StoredValue,
  type TransportNotification,
  type TransportSubscription,
  type WriteGuard,
  type WriteProgress,
} from "@urx/device-control/operations";
import { COMMANDS } from "./cli/commands.js";
import { isWritable, SETTING_BINDINGS, type SettingBinding } from "./cli/settings.js";
import { argumentText } from "./command-file.js";
import { CommandRun, type Outcome } from "./command-run.js";
import { onConnection, type ConsoleCommand, type VerifiedDevice } from "./connect.js";
import { ABANDONED } from "./interrupts.js";
import { AddonTransport } from "./native/transport.js";
import { baseExitCode, EXIT, type ResultError } from "./result.js";
import { settingLabel, type SettingIo } from "./setting.js";
import { decimalText, isSupported, pairRuleOf, quoted, sameValue, targetRuleOf, valueJson, valueText } from "./values.js";
import { CUE_SETTINGS, CUE_SWITCHES, EXCLUDED_SETTINGS, SIDE_EFFECT_PARAMETERS, SIDE_EFFECT_SETTINGS, SILENCE_SETTINGS } from "./self-test-classes.js";


/** How many times the controls of one item are read again before its write while their notifications keep coming. */
const MANUAL_ROUNDS = 4;

/** How long the reads after a phase's writes wait for those writes' own notifications: the transport's response bound. */
const SETTLE_DEADLINE_MS = 5000;
/** How long the reads wait after a write that changed nothing, which no notification follows. */
const SETTLE_WINDOW_MS = 600;
/** The longest single wait while settling, so a stop is seen without a notification. */
const SETTLE_TICK_MS = 250;

/** The input address entries one subscription takes (K11-A). */
const SUBSCRIPTION_ENTRIES = 8192;

/** The names a name is written to for its round trip: the first that differs from the name read. */
const TEST_NAMES = ["urx-test", "urx-test-2"];

/**
 * The causes a failure is the item's own with, which leave the run going: a
 * refusal by the unit, a prerequisite, a target or value the model refuses,
 * an answer that is not a value. Any other cause stops the run (ST-5).
 */
const OWN_CAUSES: ReadonlySet<string> = new Set(["device_rejected", "precondition_failed", "invalid_input", "unsupported_operation", "invalid_response"]);

/** The verdicts that fail the run once every written item is written back (F22-T-A). */
const FINDINGS: ReadonlySet<string> = new Set(["mismatch", "restore_mismatch", "rejected", "unsettled"]);

type Verdict =
  | "round_tripped"
  | "mismatch"
  | "restore_mismatch"
  | "rejected"
  | "uncertain"
  | "unsettled"
  | "unread"
  | "not_applicable"
  | "unrestorable"
  | "unrestorable_effect"
  | "excluded"
  | "not_restored"
  | "unconfirmed";

type Class = "excluded" | "silence" | "side_effect" | "plain";

/**
 * A value as the unit stores it at each address the setting's write sends to
 * (ST-29): what the run writes back where the setting's own write cannot
 * give back the value read.
 */
interface Stored {
  readonly stored: readonly StoredValue[];
}

const isStored = (value: unknown): value is Stored => typeof value === "object" && value !== null && "stored" in value;

type Target = Readonly<Record<string, string | number>>;

/** A knob assignment's three strings (F12-K-A). */
interface Triple {
  readonly function: unknown;
  readonly parameter1: unknown;
  readonly parameter2: unknown;
}

/** One setting at one target, through the run. */
interface Item {
  readonly binding: SettingBinding;
  readonly setting: SettingId;
  readonly target: Target;
  readonly cls: Class;
  /** The rule its values are read and shown with; undefined for the knob assignment. */
  readonly rule: ReturnType<typeof targetRuleOf>;
  captured?: unknown;
  /** The value read, in the form a write takes; undefined where no write gives it. */
  restoreValue?: unknown;
  /** The value the unit is taken to hold, in the form a write takes: the last read, or the last accepted write's plan. */
  current?: unknown;
  test?: { readonly requested: unknown; readonly planned: unknown };
  testRead?: unknown;
  restoreRead?: unknown;
  /** The keys of the addresses its writes change, for the notifications its reads wait for. */
  keys?: readonly string[];
  /** A source pair's lanes by its value, left then right, on the connected model (F07-R-B): what each of its two addresses holds. */
  lanes?: ReadonlyMap<string, readonly [string, string]>;
  /** The count of writes the run had sent when an item it never writes was read at the end: a read before a later write is stale. */
  finalAt?: number;
  /** A source pair's two sides as stored when first read, the observation its value first read was decoded from (ST-39). */
  sides?: readonly StoredValue[];
  /** Whether a test write was sent, so a write back is owed. */
  written: boolean;
  /** The value the run last read it hold, with the event count when that read was sent (the capture's at 0). */
  observation?: { readonly at: number; readonly value: unknown };
  /**
   * The writes the unit accepted, in whole or in part, since its last read,
   * each with the event count when it was sent: until a later read, or a
   * notification of each address they change, confirms them, what the item
   * holds is not known.
   */
  writes?: readonly { readonly at: number; readonly value: unknown }[];
  /** The notification count when its last read after the subscriptions was sent: a later notification of its address changed it. */
  readAt?: number;
  /** Whether its last read after a write or a notification failed, so the value the unit holds is not known. */
  unknown?: boolean;
  /** The event count at which a Ctrl+C ended the reads after the side-effect round trips before this item was read again (ST-32, ST-35). */
  skippedSince?: number;
  /** Whether it is a write of more than one required instance not every instance of which was read at the start: never written, and not confirmed at the end (ST-38). */
  unconfirmable?: boolean;
  /** The count of writes the run had sent when it was last read. */
  readSent?: number;
  /** The read at the end of a run that wrote everything back (ST-19). */
  finalRead?: unknown;
  /** The values stored at its addresses when first read, where its own write cannot give back the value read (ST-29). */
  stored?: readonly StoredValue[];
  /** The read after its second write back (ST-31). */
  rewriteRead?: unknown;
  /** Whether its last read at the end failed: what it holds since the run's last write is then not known, whatever was notified. */
  finalUnread?: boolean;
  /**
   * The event count since which what the item holds is not known, until it is read or notified: for a CUE switch, the last
   * write of another CUE setting, which may have cleared it with no notification (ST-36); for an item whose read before its
   * test write failed, that read (ST-35).
   */
  unknownSince?: number;
  /**
   * Whether the run never writes it and reads it again at the end: a name the unit held as a preset (ST-30), or a source
   * pair whose value read its own write cannot give back, split or not taken at its destination (ST-39).
   */
  untouched?: boolean;
  /**
   * Whether its own write cannot give back the value first read (ST-29): it is written back only as stored, never where its
   * stored values are not known, and no line writes it back.
   */
  unwritable?: boolean;
  /**
   * For a side-effect item, the notification count before its own round
   * trip, the items notified during it (ST-20), and those notified during
   * its write back, which writing the value read is known to change.
   */
  roundTripFrom?: number;
  affects?: readonly Item[];
  affectsBack?: readonly Item[];
  /** Whether a read after one of its writes found no notification of that write by the deadline. */
  unsettled: boolean;
  verdict: Verdict | null;
}

/** The arguments of one `self-test` command: its items are fixed, so nothing narrows them. */
interface SelfTestRequest {
  readonly arguments: ReadonlyMap<string, string | true>;
}

/** The settle timing, for tests; `SETTLE_DEADLINE_MS` and `SETTLE_WINDOW_MS` otherwise. */
interface Timing {
  readonly deadlineMs: number;
  readonly windowMs: number;
}

/** The writes of a phase not yet read: the notification count at each write, the addresses each change waits for, the items sent. */
interface Pending {
  readonly marks: Map<Item, number>;
  readonly owed: Map<Item, readonly string[]>;
  readonly sent: Item[];
}

/** What a phase sent, or in a dry run would send: setting reads and setting writes, a composite one counted once. */
interface Traffic {
  reads: number;
  writes: number;
}

const PHASE_NAMES = ["capture", "silence", "side_effects", "test", "restore", "unsilence", "verify", "rewrite"] as const;
type PhaseName = (typeof PHASE_NAMES)[number];

const FX: FxParameterRule = FX_RETURN_RULES["bus.fx.parameter"];
const KNOB: KnobAssignmentRule = KNOB_RULES["knob.assignment"];
const insertRule = (setting: "channel.insert-fx.parameter" | "bus.insert-fx.parameter"): InsertParameterRule => INSERT_FX_PARAMETER_RULES[setting];

const keyOf = (at: ParameterAddress) => `${at.paramId}:${at.x}:${at.y}`;

/** A failure that is the item's own and leaves the run going; undefined for one that stops it. */
function ownFailureOf(context: OperationContext, error: unknown): OperationFailure | undefined {
  const failure = operationFailureOf(error);
  return failure !== undefined && OWN_CAUSES.has(failure.code) && context.stopping === undefined ? failure : undefined;
}

/** The addresses a write of the item sends to, as urx-device names them; none where it refuses the target. */
function addressesOf(model: Model, item: Item): readonly ParameterAddress[] {
  return writeAddressesOf(model, item.setting, item.target);
}

/** A number in the form a write takes: decimal text, so a plan rounds its exact value. */
const asDecimal = (value: unknown): unknown => (typeof value === "number" && Number.isFinite(value) ? (decimalValue(String(value)) ?? value) : value);

/** A value read, in the form a write takes: a knob's three strings, a name read as text, a number as decimal text; undefined for a preset name. */
function writeValueOf(item: Item, read: unknown): unknown {
  if (isStored(read)) return read;
  if (item.setting === "knob.assignment") {
    const components = read as Readonly<Record<string, { readonly value?: unknown } | string | undefined>>;
    const of = (name: string) => {
      const component = components[name];
      return typeof component === "object" && component !== null ? component.value : component;
    };
    return { function: of("function"), parameter1: of("parameter1"), parameter2: of("parameter2") };
  }
  if (item.rule?.kind === "name" && typeof read === "object" && read !== null) {
    const name = read as { readonly kind?: string; readonly text?: string };
    return name.kind === "text" ? name.text : undefined;
  }
  return asDecimal(read);
}

const isTriple = (value: unknown): value is Triple => typeof value === "object" && value !== null && "function" in value;

/** Whether two values in the form a write takes are the same: numbers by their decimal text, a knob's strings one by one. */
function same(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return false;
  // Values as stored, address by address, of the same kind.
  if (isStored(a) || isStored(b)) {
    return isStored(a) && isStored(b) && a.stored.length === b.stored.length && a.stored.every((each, index) => each.kind === b.stored[index]?.kind && each.value === b.stored[index]?.value);
  }
  if (isTriple(a) || isTriple(b)) return isTriple(a) && isTriple(b) && a.function === b.function && a.parameter1 === b.parameter1 && a.parameter2 === b.parameter2;
  return sameValue(asDecimal(a), asDecimal(b));
}

/** A number of a public unit, written without binary noise. */
const asValue = (value: number) => decimalValue(decimalText(value));
const numberOf = (value: unknown): number | undefined => (isDecimalValue(value) ? Number(value.decimal) : typeof value === "number" ? value : undefined);

/** `values` from the one after `own`, wrapping, without `own`; all of them where `own` is not among them. */
function rotation<T>(values: readonly T[], own: unknown): T[] {
  const at = values.indexOf(own as T);
  return at < 0 ? [...values] : [...values.slice(at + 1), ...values.slice(0, at)];
}

/** The nearest of `stops` above `number`, then the nearest below it; the first stop where there is no number. */
function neighbours(stops: readonly number[], number: number | undefined): unknown[] {
  if (number === undefined) return stops.slice(0, 1).map(asValue);
  const above = stops.find((stop) => stop > number + 1e-9);
  const below = [...stops].reverse().find((stop) => stop < number - 1e-9);
  return [above, below].filter((stop) => stop !== undefined).map((stop) => asValue(stop as number));
}

/** `number` one `step` up, then down, within `min` … `max`; `min` where there is no number. */
function steps(number: number | undefined, step: number, min: number, max: number): unknown[] {
  if (number === undefined) return [asValue(min)];
  return [number + step, number - step].filter((value) => value >= min - 1e-9 && value <= max + 1e-9).map(asValue);
}

/**
 * The values a plain item's test write may take (ST-8), in the order tried:
 * the first one its planner takes to another value than the one read is its
 * test value. A switch's other state; the next choice, token, selection or
 * numeric-set member, wrapping; the next grid step or stop up, then down,
 * a REV-X Reverb Time's among the stops of the Room Size read (`context`); a
 * fixed test name; the next listed knob triple.
 */
function candidates(model: Model, item: Item, context?: number): unknown[] {
  const own = readValueOf(item);
  if (item.setting === "knob.assignment") {
    const triple = own as Triple;
    const at = KNOB.triples.findIndex(([name, first, second]) => name === triple.function && first === triple.parameter1 && second === triple.parameter2);
    return rotation(KNOB.triples, KNOB.triples[at]).map(([name, first, second]) => ({ function: name, parameter1: first, parameter2: second }));
  }
  // Every item but the knob assignment has a value rule.
  const rule = item.rule as NonNullable<Item["rule"]>;
  const number = numberOf(own);
  switch (rule.kind) {
    case "switch":
      return typeof own === "boolean" ? [!own] : [true, false];
    case "flag":
      return [];
    case "choice":
      return rotation(rule.choices, own);
    case "selector":
      return rotation([...(rule.none === undefined ? [] : [rule.none.value]), ...rule.choices.filter((choice) => choice.models === undefined || choice.models.includes(model)).map((choice) => choice.token)], own);
    case "port-choice": {
      const present = (rule.byModel[model] as NonNullable<(typeof rule.byModel)[string]>).map((each) => each.token);
      return rotation((rule.writes ?? [rule.none.value, ...present]).filter((token) => token === rule.none.value || present.includes(token)), own);
    }
    case "source-pair":
      // The model's pairs: the planner then refuses one the destination's write does not take (F07-R-B).
      return rotation((rule.byModel[model] ?? []).map((pair) => pair.token), own);
    case "stereo-selection":
      return rotation(
        STEREO_CHANNELS[model].flatMap((channel) => [`channel-${channel}-left`, `channel-${channel}-right`]),
        own,
      );
    case "name":
      return TEST_NAMES.map((name) => [...name].slice(0, rule.maxCodePoints).join("")).filter((name) => name !== own);
    case "numeric-set":
      return rotation(rule.values, number).map(asValue);
    case "text-index":
      return steps(number, 1, rule.min, rule.max);
    case "grid":
      return steps(number, rule.step ?? 1 / rule.scale, rule.min, rule.max);
    case "stops":
      return neighbours(
        rule.stops.map((stop) => stop / rule.scale),
        number,
      );
    case "context-stops": {
      // The stops at the Room Size the run read, or at every Room Size where it read none; the write plans them at the one it reads.
      const tables = rule.contexts[item.target.effect as string] as NonNullable<(typeof rule.contexts)[string]>;
      const table = context === undefined ? undefined : tables[context];
      return neighbours(
        [...new Set(table ?? tables.flat())].sort((a, b) => a - b).map((stop) => stop / rule.scale),
        number,
      );
    }
  }
}

/** The value first read, in the form a write takes, also for an item written back as stored (ST-29). */
function readValueOf(item: Item): unknown {
  return isStored(item.restoreValue) ? writeValueOf(item, item.captured) : item.restoreValue;
}

/** The Room Size the run read for a REV-X Reverb Time item (F06-F): the value of its effect's context slot at its bus, where it read one. */
function contextOf(item: Item, items: readonly Item[]): number | undefined {
  const rule = item.rule;
  if (rule?.kind !== "context-stops" || item.setting !== "bus.fx.parameter") return undefined;
  const parameter = Object.entries((FX.effects[item.target.effect as string] as NonNullable<(typeof FX.effects)[string]>).parameters).find(([, field]) => field?.slot === rule.contextSlot)?.[0];
  const sibling = items.find((other) => other.setting === item.setting && other.target.bus === item.target.bus && other.target.effect === item.target.effect && other.target.parameter === parameter);
  return numberOf(sibling?.restoreValue);
}

/** The value a silence item is written to: its rule's -inf where it has one, its lowest value otherwise. */
function silenceValue(item: Item): unknown {
  // Every level and gain the run floors is on a grid (the tests check it).
  const rule = item.rule as Extract<NonNullable<Item["rule"]>, { readonly kind: "grid" }>;
  return rule.sentinel?.value ?? asValue(rule.min);
}

/** The text a `--value` takes for a value: on or off, a token or a name as it is, a number's decimal text. */
function valueArgument(value: unknown): string {
  if (value === true) return "on";
  if (value === false) return "off";
  if (isDecimalValue(value)) return value.decimal;
  return String(value);
}

/** The `set` line that writes `value` at a target, in the command-file syntax (ST-6): the set command's arguments in its own order. */
function setLine(binding: SettingBinding, target: Target, value: unknown): string {
  const given: Record<string, string | number> = { ...target };
  if (binding.target === "knob") Object.assign(given, value as Triple);
  else if (binding.selection === true) {
    const match = /^channel-([0-9]+)-(left|right)$/.exec(String(value));
    if (match !== null) Object.assign(given, { channel: match[1], side: match[2] });
  } else given["value"] = valueArgument(value);
  // Every bound writable setting has its set command.
  const set = COMMANDS.find((command) => command.path.join(" ") === [...binding.path, "set"].join(" ")) as (typeof COMMANDS)[number];
  const args = set.arguments.filter((spec) => given[spec.name] !== undefined).map((spec) => `--${spec.name}=${argumentText(String(given[spec.name]))}`);
  return [...binding.path, "set", ...args].join(" ");
}

/** A value's strings address by address: a knob's three components, a value as stored, or a source pair's lanes (`lanes`); undefined for any other. */
function componentsOf(value: unknown, lanes?: ReadonlyMap<string, readonly [string, string]>): readonly unknown[] | undefined {
  if (isStored(value)) return value.stored.map((each) => each.value);
  if (lanes !== undefined && typeof value === "string") return lanes.get(value);
  if (isTriple(value)) return KNOB.components.map((component) => value[component.name as keyof Triple]);
  return undefined;
}

/**
 * The keys of the addresses a write from `from` to `to` changes: a knob's
 * components that take another string (from its strings or as stored), the
 * instances of a write of more than one (O11) whose value as stored, read
 * through `instance`, is not the other side's value (ST-38), or every
 * address of the item.
 */
function changedKeys(item: Item, from: unknown, to: unknown, instance?: (stored: StoredValue) => unknown): readonly string[] {
  const keys = item.keys as readonly string[];
  const before = componentsOf(from, item.lanes);
  const after = componentsOf(to, item.lanes);
  if (instance !== undefined && keys.length > 1 && isStored(from) !== isStored(to)) {
    const [stored, plain] = isStored(from) ? [from, to] : [to as Stored, from];
    if (stored.stored.length === keys.length) return keys.filter((_, index) => !same(instance(stored.stored[index] as StoredValue), plain));
  }
  if (before === undefined || after === undefined || before.length !== keys.length || after.length !== keys.length) return keys;
  return keys.filter((_, index) => before[index] !== after[index]);
}

/** The class of a setting: never written, written to its lowest value first, round-tripped on its own first, or tested with the rest. */
const classOf = (setting: SettingId): Class =>
  !isWritable(setting) || EXCLUDED_SETTINGS.has(setting) ? "excluded" : SILENCE_SETTINGS.has(setting) ? "silence" : SIDE_EFFECT_SETTINGS.has(setting) ? "side_effect" : "plain";

/** A setting read's value or its failure of its own; null once the run has stopped. */
type ReadOutcome = { readonly value: unknown } | { readonly failure: OperationFailure } | null;

/** One self-test, from its arguments to its result. */
class SelfTestCommand {
  readonly command = "self-test";
  readonly dryRun: boolean;
  device: VerifiedDevice | null = null;
  readonly #timing: Timing;
  #model: Model = "URX22";
  #items: Item[] = [];
  #ran = false;
  /** Whether an unrestorable capture refused the run before any write. */
  #refused = false;
  readonly #traffic = Object.fromEntries(PHASE_NAMES.map((name) => [name, { reads: 0, writes: 0 }])) as Record<PhaseName, Traffic>;
  #subscribed = 0;
  /** The notification count once the run's subscriptions were active: a later notification of an address is a change. */
  #baseline = 0;
  /** Each item by its setting and target, for the values that decide which settings the unit drives. */
  #byKey = new Map<string, Item>();
  /** The levels and gains the run writes to their lowest value first. */
  #silence: readonly Item[] = [];
  /** Whether the floor guard watches the writes (the round trips and test writes), and whether it has latched its stop. */
  #floorArmed = false;
  #floorLatched = false;
  /** Whether the recorder has read other than `stopped` since the capture. */
  #recording = false;
  /**
   * Whether the writes are under way, whether the first Ctrl+C since has
   * ended the test writes (ST-32), whether a later stop (the console's input
   * or output ending) has stopped the write backs too, and whether the phase
   * under way writes test values.
   */
  #writing = false;
  #winding = false;
  #ended = false;
  #testing = false;
  /** Whether the run ended its reads at the end, the read of every item after the second write backs included, with no stop. */
  #confirmed = false;
  /** Each setting write sent, with the event count when it was sent, for what made an item's last change. */
  readonly #sentLog: { readonly at: number; readonly item: Item; readonly back: boolean }[] = [];
  /** The count of setting writes sent, for the controls read again before a setting they may drive is written. */
  #sent = 0;
  /** The count of the run's events after the subscriptions: each read or write sent, and each notification received. */
  #clock = 0;
  /** Per address key, the event count of its latest notification and the value it carried, with its kind. */
  readonly #heard = new Map<string, { readonly at: number; readonly stored: StoredValue }>();
  /** Per address key, the count of notifications when its latest arrived. */
  readonly #seen = new Map<string, number>();
  #notified = 0;
  #wake: (() => void) | null = null;

  constructor(request: SelfTestRequest, timing: Timing = { deadlineMs: SETTLE_DEADLINE_MS, windowMs: SETTLE_WINDOW_MS }) {
    this.#timing = timing;
    this.dryRun = request.arguments.has("dry-run");
  }

  #item(binding: SettingBinding, target: Target, cls: Class): Item {
    const setting = binding.setting;
    const rule = setting === "knob.assignment" ? undefined : targetRuleOf(setting, target);
    // A source pair's two lanes for each pair the model has, so a write's wait counts only the side it changes (F07-R-B).
    const lanes = rule?.kind === "source-pair" ? new Map((rule.byModel[this.#model] ?? []).map((pair) => [pair.token, [pair.left, pair.right] as const])) : undefined;
    return { binding, setting, target, cls, rule, ...(lanes === undefined ? {} : { lanes }), written: false, unsettled: false, verdict: cls === "excluded" ? "excluded" : null };
  }

  /** Every target of every bound setting the catalog enumerates on the model, the excluded ones with their verdict. */
  #enumerate(): Item[] {
    return SETTING_BINDINGS.flatMap((binding) =>
      (targetsOf(settingDefinitions[binding.setting].rule, this.#model) as Target[]).map((target) => this.#item(binding, target, classOf(binding.setting))),
    );
  }

  #count(phase: PhaseName, kind: keyof Traffic, count = 1): void {
    this.#traffic[phase][kind] += count;
  }

  /** Waits for `work`, a release or an activation; a failure of it is a stop. False when it failed or a second Ctrl+C abandoned it. */
  async #settled(run: CommandRun, work: Promise<void>): Promise<boolean> {
    const failed = await run.interruption.race(work.then(() => null, (error: unknown) => error));
    if (failed === ABANDONED) return false;
    if (failed !== null) run.stopWith(failed);
    return failed === null;
  }

  /**
   * Whether the run has stopped: any stop, but the first Ctrl+C once the
   * writes are under way, after which the run writes everything back
   * (ST-32); a second Ctrl+C stops it.
   */
  #halted(run: CommandRun): boolean {
    const first = run.first();
    return first !== null && !(this.#winding && !this.#ended && first.code === "interrupted" && !run.interruption.abandoned);
  }

  /** One setting read: its value, or a failure of its own that does not stop the run; null once the run has stopped. */
  async #read(run: CommandRun, context: OperationContext, phase: PhaseName, setting: SettingId, target: Target): Promise<ReadOutcome> {
    if (this.#halted(run)) return null;
    this.#count(phase, "reads");
    const read = await run.interruption.race(
      readSetting(context, setting as never, target as never).then(
        (reading) => ({ value: (reading as { value: unknown }).value }),
        (error: unknown) => ({ error }),
      ),
    );
    if (read === ABANDONED) return null;
    if ("value" in read) return read;
    const failure = ownFailureOf(context, read.error);
    if (failure === undefined) {
      run.stopWith(read.error);
      return null;
    }
    return { failure };
  }

  /**
   * One read of an item as the unit stores it (ST-29), through urx-device's
   * `readStoredValues` (its read's own prerequisites, then each address):
   * the values in the form its write back takes, or a failure of its own;
   * null once the run has stopped.
   */
  async #readStored(run: CommandRun, context: OperationContext, phase: PhaseName, item: Item): Promise<ReadOutcome> {
    if (this.#halted(run)) return null;
    this.#count(phase, "reads");
    const read = await run.interruption.race(
      readStoredValues(context, item.setting, item.target).then(
        (stored): { readonly value: Stored } => ({ value: { stored } }),
        (error: unknown) => ({ error }),
      ),
    );
    if (read === ABANDONED) return null;
    if ("value" in read) return read;
    const failure = ownFailureOf(context, read.error);
    if (failure === undefined) {
      run.stopWith(read.error);
      return null;
    }
    return { failure };
  }

  /**
   * An item's read after a write: every instance of a write of more than one, as stored (ST-38); as stored where it is
   * written back so (ST-29); through its setting's read otherwise.
   */
  async #readBackOf(run: CommandRun, context: OperationContext, phase: PhaseName, item: Item): Promise<ReadOutcome> {
    if (this.#instances(item) > 1) {
      const read = await this.#readStored(run, context, phase, item);
      return read === null || !("value" in read) ? read : { value: this.#instancesValue(item, read.value as Stored) };
    }
    return isStored(item.restoreValue) ? this.#readStored(run, context, phase, item) : this.#read(run, context, phase, item.setting, item.target);
  }

  /**
   * The instances of a write of more than one as read (ST-38): the value they all hold, as its setting's read reads it, or
   * where they differ, or one does not decode, the values as stored, which no single value equals.
   */
  #instancesValue(item: Item, stored: Stored): unknown {
    const values = stored.stored.map((each) => this.#decode(item, each));
    const first = values[0];
    const agree = first !== undefined && values.every((each) => each !== undefined && same(writeValueOf(item, each), writeValueOf(item, first)));
    return agree ? first : stored;
  }

  /**
   * The effect-parameter items of the effects the unit holds (F18-X-A): each
   * Insert-FX engine's parameters at the first holder holding it, in K36
   * order, and each FX bus's effect's parameters, from the selectors the run
   * read.
   */
  #effectItems(items: readonly Item[]): Item[] {
    const found: Item[] = [];
    const add = (setting: SettingId, target: Target) => {
      const binding = SETTING_BINDINGS.find((each) => each.setting === setting) as SettingBinding;
      found.push(this.#item(binding, target, SIDE_EFFECT_PARAMETERS.has(target.parameter as string) ? "side_effect" : "plain"));
    };
    // Every selector is an item of its own, read at capture: the effect it read, or none where it read nothing.
    const selected = (setting: SettingId, target: Target): string | undefined => {
      const own = items.find((item) => item.setting === setting && Object.entries(target).every(([key, value]) => item.target[key] === value));
      return typeof own?.captured === "string" ? own.captured : undefined;
    };
    for (const [setting, type] of [
      ["channel.insert-fx.parameter", "channel.insert-fx.type"],
      ["bus.insert-fx.parameter", "bus.insert-fx.type"],
    ] as const) {
      const effects = insertRule(setting).effects;
      const engines = new Set<number>();
      // The holders the model has, in K36 order.
      for (const holder of targetsOf(settingDefinitions[type].rule, this.#model) as Target[]) {
        const effect = selected(type, holder);
        const entry = effect === undefined ? undefined : effects[effect];
        if (effect === undefined || entry === undefined || engines.has(entry.engine)) continue;
        engines.add(entry.engine);
        for (const { parameter, band } of insertParameterOrder(setting, effect)) add(setting, { ...holder, effect, parameter, ...(band === undefined ? {} : { band }) });
      }
    }
    for (const bus of FX.knownBuses) {
      if (FX.buses[bus] === undefined) continue;
      const effect = selected("bus.fx.type", { bus });
      const entry = effect === undefined ? undefined : FX.effects[effect];
      if (effect === undefined || entry === undefined) continue;
      for (const parameter of fxParameterOrder(effect)) add("bus.fx.parameter", { bus, effect, parameter });
    }
    return found;
  }

  /** Reads each item once; a failed prerequisite makes it `not_applicable`, another failure of its own `unread`. */
  async #capture(run: CommandRun, context: OperationContext, items: readonly Item[]): Promise<boolean> {
    for (const item of items) {
      if (item.verdict !== null) continue;
      // A source pair is read as its two sides as stored, once: its value is the pair they form, as its read decodes it, so
      // what it held at the start is one observation of both sides (ST-39).
      if (item.lanes !== undefined) {
        const read = await this.#readStored(run, context, "capture", item);
        if (read === null) return false;
        const value = "failure" in read ? undefined : this.#shown(item, read.value as Stored);
        if ("failure" in read || value === undefined) {
          const code = "failure" in read ? read.failure.code : "invalid_response";
          item.verdict = code === "precondition_failed" ? "not_applicable" : code === "unsupported_operation" ? "excluded" : "unread";
          // A pair not read at the start is never written, and not confirmed at the end.
          if (item.verdict === "unread") Object.assign(item, { unknown: true, unconfirmable: true, untouched: true });
          continue;
        }
        item.sides = (read.value as Stored).stored;
        item.captured = value;
        item.restoreValue = value;
        item.current = value;
        item.observation = { at: 0, value };
        continue;
      }
      const read = await this.#read(run, context, "capture", item.setting, item.target);
      if (read === null) return false;
      if ("failure" in read) {
        item.verdict = read.failure.code === "precondition_failed" ? "not_applicable" : read.failure.code === "unsupported_operation" ? "excluded" : "unread";
        item.unknown = item.verdict === "unread";
        item.unconfirmable = item.verdict === "unread" && this.#instances(item) > 1;
        continue;
      }
      item.captured = read.value;
      item.restoreValue = writeValueOf(item, read.value);
      item.current = item.restoreValue;
      item.observation = { at: 0, value: item.restoreValue };
    }
    return true;
  }

  /**
   * What a write of `value` plans, by the setting's own planner: its static
   * checks first, so a value they refuse costs no device read, then its dry
   * run, which reads what the plan needs of the device. The planned value, or
   * the code of the refusal.
   */
  async #plan(context: OperationContext, item: Item, value: unknown): Promise<{ readonly planned: unknown } | { readonly code: string }> {
    try {
      validateSetting(this.#model, item.setting as never, item.target as never, value as never);
      return { planned: (await dryRunSetting(context, item.setting as never, item.target as never, value as never)).planned };
    } catch (error) {
      const failure = ownFailureOf(context, error);
      if (failure === undefined) throw error;
      return { code: failure.code };
    }
  }

  /**
   * The checks before any write. A setting the unit drives by what another
   * setting reads (F18-O, F18-D-A, F18-X-A) is `not_applicable` and never
   * written. A name read as a preset is `unrestorable` and never written, no
   * write giving it back (ST-30). The write back of the value read is planned next: a target whose write a prerequisite refuses, such as a
   * GEQ gain of a bus whose EQ Type is not the GEQ, is `not_applicable`; a
   * target the model writes no value to is `excluded`; and a value read that
   * its own write does not plan to exactly is read again as the unit stores
   * it, and written back so (ST-29), `unread` where that read fails. Each
   * other item gets its test value: a silence item its lowest value; a
   * side-effect item the first value whose effects fall only on what the run
   * read, `unrestorable_effect` where it has none; any other item the first
   * candidate its planner takes to another value, `excluded` where none does.
   * False where the run stopped.
   */
  async #check(run: CommandRun, context: OperationContext, items: readonly Item[]): Promise<boolean> {
    this.#byKey = new Map(items.map((item) => [`${item.setting} ${JSON.stringify(item.target)}`, item]));
    const unwritable: Item[] = [];
    // Source pairs read as a value their own write does not give back (ST-39).
    const pairs: Item[] = [];
    // Those read as stored only for their instances: their own write gives back the value read (ST-38).
    const exact = new Set<Item>();
    for (const item of items) {
      if (item.verdict !== null) continue;
      if (this.#held(item)) {
        item.verdict = "not_applicable";
        continue;
      }
      if (item.rule?.kind === "name" && (item.captured as { readonly kind?: string } | undefined)?.kind === "preset") {
        // A write of more than one required instance: every instance is read as stored below, kept to compare at the end (ST-38).
        if (this.#instances(item) > 1) {
          exact.add(item);
          unwritable.push(item);
          continue;
        }
        item.verdict = "unrestorable";
        item.untouched = true;
        continue;
      }
      const back = await this.#plan(context, item, item.restoreValue);
      // A source pair its own write cannot give back, split or a source its destination's write does not take, is never
      // written: no write puts it back (ST-39). Its two sides are read as stored to compare at the end.
      if (pairRuleOf(item.setting) !== undefined && !("planned" in back && same(back.planned, item.restoreValue))) {
        pairs.push(item);
        continue;
      }
      if ("planned" in back) {
        // A write of more than one required instance (a MIX 1/2 name or color, O11) sends the value read at the
        // representative to every instance: the others are read as stored too, as one may hold another value (ST-38).
        if (!same(back.planned, item.restoreValue)) unwritable.push(item);
        else if (this.#instances(item) > 1) {
          exact.add(item);
          unwritable.push(item);
        }
      } else if (back.code === "precondition_failed") item.verdict = "not_applicable";
      else if (back.code === "unsupported_operation" && !(await this.#writable(context, item))) item.verdict = "excluded";
      else unwritable.push(item);
    }
    // Never written, no write giving the value first read back, and compared at the end by the sides it was read from (ST-39).
    for (const item of pairs) {
      item.untouched = true;
      item.verdict = "unrestorable";
      item.stored = item.sides;
    }
    for (const item of unwritable) {
      item.unwritable = true;
      const read = await this.#readStored(run, context, "capture", item);
      if (read === null) return false;
      if ("failure" in read) {
        item.verdict = "unread";
        item.unknown = true;
        item.unconfirmable = exact.has(item);
        continue;
      }
      const stored = read.value as Stored;
      // A name an instance holds as a preset, which no write gives back, is never written, as one read so (ST-30, ST-38).
      if (exact.has(item) && item.rule?.kind === "name" && stored.stored.some((each) => (this.#decode(item, each) as { readonly kind?: string } | undefined)?.kind !== "text")) {
        item.unwritable = false;
        item.verdict = "unrestorable";
        item.untouched = true;
        item.stored = stored.stored;
        continue;
      }
      // Every instance holding the value first read, which its own write gives back to each: an item like any other (ST-38).
      if (exact.has(item) && stored.stored.every((each) => same(writeValueOf(item, this.#decode(item, each)), readValueOf(item)))) {
        item.unwritable = false;
        continue;
      }
      // The value as stored is the value first read only where the setting's own read reads it so: one that changed between
      // the two reads, or that no write back takes (a name held as a preset), is not known (ST-29).
      if (!same(writeValueOf(item, this.#shown(item, stored)), readValueOf(item))) {
        item.verdict = "unread";
        item.unknown = true;
        continue;
      }
      item.stored = stored.stored;
      item.restoreValue = stored;
      item.current = stored;
      item.observation = { at: 0, value: stored };
    }
    // A side-effect write changes settings natively: where any setting could not be read, they might fall on one the run cannot put back (ST-2).
    const unread = items.some((item) => item.verdict === "unread");
    for (const item of items) {
      if (item.verdict !== null) continue;
      if (item.cls === "silence") {
        const value = silenceValue(item);
        const planned = await this.#plan(context, item, value);
        if ("planned" in planned) item.test = { requested: value, planned: planned.planned };
        else item.verdict = "excluded";
        continue;
      }
      if (item.cls === "side_effect" && unread) {
        item.verdict = "unrestorable_effect";
        continue;
      }
      for (const value of item.cls === "side_effect" ? this.#effectCandidates(item, items) : candidates(this.#model, item, contextOf(item, items))) {
        const planned = await this.#plan(context, item, value);
        if ("planned" in planned && !same(planned.planned, item.restoreValue) && !same(planned.planned, readValueOf(item))) {
          item.test = { requested: value, planned: planned.planned };
          break;
        }
      }
      if (item.test === undefined) item.verdict = item.cls === "side_effect" ? "unrestorable_effect" : "excluded";
    }
    return true;
  }

  /**
   * Whether the unit drives the item by another setting's value (F18-O,
   * F18-D-A, F18-X-A, F18-N-A), as settings apply leaves such a setting
   * unwritten, by the values the run takes the unit to hold now, or may,
   * a control it depends on not having been read (ST-18).
   */
  #held(item: Item): boolean {
    const { driven, controls } = this.#rule(item);
    return driven || controls.some((control) => control.unknown === true);
  }

  /**
   * Whether the run can read the item at the end and write it back with a
   * restore line: a value read that its write gives back, of a setting the
   * run writes, that the unit does not drive.
   */
  #restorable(item: Item): boolean {
    return item.restoreValue !== undefined && item.cls !== "excluded" && item.verdict !== "excluded" && item.verdict !== "unrestorable" && !this.#held(item);
  }

  /**
   * Whether the recorder still reads stopped, read again before each
   * recorder source write, test or write back: once it reads otherwise, or
   * cannot be read, no recorder source is written (ST-3). Null where the run
   * stopped.
   */
  async #recorderStopped(run: CommandRun, context: OperationContext, phase: PhaseName): Promise<boolean | null> {
    if (this.#recording) return false;
    const state = await this.#read(run, context, phase, "recorder.state", {});
    if (state === null) return null;
    if (!("value" in state) || state.value !== "stopped") this.#recording = true;
    return !this.#recording;
  }

  /** Whether the unit drives the item by the values the run takes its controls to hold, and the controls the rule read on them. */
  #rule(item: Item): { readonly driven: boolean; readonly controls: readonly Item[] } {
    const controls = new Set<Item>();
    const driven = deviceDriven((setting, target) => {
      const control = this.#byKey.get(`${setting} ${JSON.stringify(target)}`);
      if (control !== undefined) controls.add(control);
      return control?.current;
    })(item.setting, item.target);
    return { driven, controls: [...controls] };
  }

  /** Whether a notification of one of the item's addresses came after its last read. */
  #stale(item: Item): boolean {
    const since = item.readAt ?? this.#baseline;
    return item.keys !== undefined && item.keys.some((key) => (this.#seen.get(key) ?? 0) > since);
  }

  /**
   * Whether the item may be written, the unit not driving it by the values
   * of its controls (F18-O, F18-D-A, F18-X-A, F18-N-A) as it holds them
   * now: a control read before the run's latest write, or notified since
   * its last read, is read again before the rule is applied to the values,
   * since any write may change it natively and its notification may come
   * after the next write; each control the rule reads on those values is
   * decided so. A control whose last read after a write or a notification
   * failed leaves the item unwritten. Every control is a side-effect item,
   * written and read in a phase before any setting it drives. Null where
   * the run stopped.
   */
  async #manual(run: CommandRun, context: OperationContext, phase: PhaseName, item: Item): Promise<boolean | null> {
    for (let round = 0; round < MANUAL_ROUNDS; round += 1) {
      const { controls } = this.#rule(item);
      const outdated = controls.filter((control) => (control.readSent ?? 0) < this.#sent || this.#stale(control));
      if (outdated.length === 0) return !this.#held(item);
      for (const control of outdated) {
        // A notification that arrives while the read is answered is newer than the read: it keeps the control to be read again.
        const before = this.#notified;
        const at = ++this.#clock;
        const read = await this.#read(run, context, phase, control.setting, control.target);
        if (read === null) return null;
        control.readAt = before;
        control.readSent = this.#sent;
        control.unknown = "failure" in read;
        if ("value" in read) this.#observe(control, at, read.value);
      }
    }
    // Controls that keep changing while the run reads them are not known.
    return false;
  }

  /**
   * Each item to test read once more before its test write (ST-35, ST-36): one it cannot read is `unread`, not tested,
   * and not known since. False where the run stopped: then the item whose read was under way and every item not read
   * yet are not known either, as a side-effect write may have changed them with no notification, and are listed.
   */
  async #reread(run: CommandRun, context: OperationContext, items: readonly Item[], phase: PhaseName): Promise<boolean> {
    for (const [index, item] of items.entries()) {
      // After the first Ctrl+C the reads stop and the run writes everything back: the items not read again are marked, and
      // taken as not known at the end unless the final read or a notification after the mark tells what they hold
      // (ST-32, ST-35). The mark leaves the write backs as they were: it asks for no write.
      if (this.#winding) {
        const at = ++this.#clock;
        for (const each of items.slice(index)) each.skippedSince = at;
        break;
      }
      // A notification that arrives while the read is answered is newer than the read.
      const before = this.#notified;
      const at = ++this.#clock;
      const read = await this.#readBackOf(run, context, phase, item);
      if (read === null) {
        this.#notKnown(items.slice(index), at);
        return false;
      }
      item.readAt = before;
      item.readSent = this.#sent;
      if (!("value" in read)) {
        // What it holds is not known since: a native change the run did not see is written back, or listed after a stop.
        item.verdict = "unread";
        item.unknown = true;
        item.unknownSince = at;
        continue;
      }
      this.#observe(item, at, read.value);
    }
    return true;
  }

  /**
   * `items` not known since `at` (ST-35): a side-effect write may have changed each with no notification, and the run
   * stopped before reading it again, so each is listed after the stop.
   */
  #notKnown(items: readonly Item[], at: number): void {
    for (const item of items) {
      item.verdict ??= "unread";
      item.unknown = true;
      item.unknownSince = at;
    }
  }

  /**
   * The guard of the writes between the silence phase and the write backs
   * (F20-L-A's send boundary): it latches its stop once a floored level or
   * gain is known to have left its lowest value, and the latch never clears.
   */
  #floorGuard(): WriteGuard {
    const watch = () => {
      if (!this.#floorLatched && this.#floorArmed && !this.#floored()) this.#floorLatched = true;
      return this.#floorLatched ? ("precondition_failed" as const) : undefined;
    };
    return {
      get stop() {
        return watch();
      },
    };
  }

  /** The guard of the test writes after the first Ctrl+C (ST-32): it refuses each at its send boundary, a knob's component included. */
  #testWriteGuard(): WriteGuard {
    const stop = () => (this.#winding && this.#testing ? ("interrupted" as const) : undefined);
    return {
      get stop() {
        return stop();
      },
    };
  }

  /** Whether every level and gain the run floors holds its lowest value by the newest the run saw of it: a read, or a later notification. */
  #floored(): boolean {
    return this.#silence.every((item) => {
      const latest = this.#latest(item);
      return latest.known && same(latest.value, item.test?.planned);
    });
  }

  /** Takes a read sent at event `at` as what the item holds: its value in the form a write takes. */
  #observe(item: Item, at: number, read: unknown): void {
    item.current = writeValueOf(item, read);
    item.observation = { at, value: item.current };
    item.writes = item.writes?.filter((each) => each.at > at);
  }

  /**
   * The value the item holds as the run last saw it (ST-19, ST-22): its
   * latest read, or a later notification of its address read with the
   * setting's own decoder, a knob assignment's component by component.
   * Where a write accepted since that read changes the value, what it holds
   * is not known until a notification of each address the writes change
   * comes after the last of them; a later notification that cannot be read
   * so leaves the value unknown.
   */
  #latest(item: Item): { readonly known: boolean; readonly value?: unknown } {
    const observation = item.observation;
    if (observation === undefined) return { known: false };
    const since = (item.writes ?? []).filter((each) => each.at > observation.at);
    const changing = since.filter((each) => !same(each.value, observation.value));
    const write = changing.length > 0 ? (since.at(-1) as { readonly at: number; readonly value: unknown }) : undefined;
    const base = write ?? observation;
    // A write of another CUE setting since the item's last read may have cleared it with no notification, and a read before
    // its test write may have failed: it is not known until it is read again or notified after that, whatever it was sent
    // since, as an accepted write is not a value read (ST-35, ST-36).
    const cleared = item.unknownSince;
    if (cleared !== undefined && cleared > observation.at && !(item.keys ?? []).every((key) => (this.#heard.get(key)?.at ?? 0) > cleared)) {
      return { known: false };
    }
    const newer = (item.keys ?? [])
      .flatMap((key, index) => {
        const heard = this.#heard.get(key);
        return heard !== undefined && heard.at > base.at ? [{ key, index, ...heard }] : [];
      })
      .sort((a, b) => a.at - b.at);
    if (isStored(base.value)) {
      // A value as stored, address by address: each notification replaces its own address's value.
      const stored = [...base.value.stored];
      for (const heard of newer) {
        if (heard.index >= stored.length) return { known: false };
        stored[heard.index] = heard.stored;
      }
      const changed = new Set(changing.flatMap((each) => changedKeys(item, observation.value, each.value, this.#instanceValue(item))));
      const confirmed = write === undefined || [...changed].every((key) => newer.some((heard) => heard.key === key));
      return confirmed ? { known: true, value: { stored } } : { known: false };
    }
    if (item.setting === "knob.assignment" && isTriple(base.value)) {
      const triple: Record<string, unknown> = { ...base.value };
      for (const heard of newer) {
        const name = KNOB.components[heard.index]?.name;
        if (name === undefined) return { known: false };
        // A component is a string: a numeric notification of it is not one.
        if (heard.stored.kind !== "text") return { known: false };
        triple[name] = heard.stored.value;
      }
      // Each component the writes change is confirmed by a notification of it after the last of them.
      const changed = new Set(changing.flatMap((each) => changedKeys(item, observation.value, each.value, this.#instanceValue(item))));
      const confirmed = write === undefined || [...changed].every((key) => newer.some((heard) => heard.key === key));
      return confirmed ? { known: true, value: triple } : { known: false };
    }
    if (newer.length === 0) return write === undefined ? { known: true, value: observation.value } : { known: false };
    if (item.keys?.length !== 1) return { known: false };
    const decoded = this.#decode(item, (newer.at(-1) as { readonly stored: StoredValue }).stored);
    return decoded === undefined ? { known: false } : { known: true, value: writeValueOf(item, decoded) };
  }

  /**
   * A stored value of the item's address read as the setting's own read
   * reads it (urx-device's `storedValueDecoder`), an effect parameter as the
   * effect its target names and a REV-X time by its Room Size as the run
   * last saw it; undefined where it does not decode.
   */
  #decode(item: Item, stored: StoredValue): unknown {
    const held = (setting: string, target: object) => {
      const other = this.#byKey.get(`${setting} ${JSON.stringify(target)}`);
      const latest = other === undefined || other === item ? undefined : this.#latest(other);
      return latest?.known === true ? latest.value : undefined;
    };
    try {
      return storedValueDecoder(this.#model, item.setting, item.target, held)?.(stored);
    } catch {
      return undefined;
    }
  }

  /** Whether the model writes any value at the item's target: one of its candidates passes the static checks. */
  async #writable(context: OperationContext, item: Item): Promise<boolean> {
    for (const value of item.cls === "silence" ? [silenceValue(item)] : candidates(this.#model, item)) {
      const planned = await this.#plan(context, item, value);
      if ("planned" in planned || planned.code !== "unsupported_operation") return true;
    }
    return false;
  }

  /**
   * A side-effect item's test values (ST-2): an Insert-FX selector's `none`,
   * or, for a holder that holds none, a type another holder of its domain
   * held when read, whose engine's parameters the run read; any other
   * side-effect setting's next values.
   */
  #effectCandidates(item: Item, items: readonly Item[]): unknown[] {
    if (item.setting === "channel.insert-fx.type" || item.setting === "bus.insert-fx.type") {
      if (item.restoreValue !== "none") return ["none"];
      const held = items.filter((other) => other.setting === item.setting && other !== item && typeof other.restoreValue === "string" && other.restoreValue !== "none");
      return [...new Set(held.map((other) => other.restoreValue as string))];
    }
    return candidates(this.#model, item);
  }

  #deliver(notification: TransportNotification): void {
    if (notification.kind !== "numeric" && notification.kind !== "text") return;
    this.#notified += 1;
    const key = keyOf(notification.address);
    this.#seen.set(key, this.#notified);
    this.#heard.set(key, { at: ++this.#clock, stored: { kind: notification.kind, value: notification.value } });
    this.#wake?.();
  }

  /** Subscribes `addresses`, every address the run writes, before its first write: one subscription per K11-A acquisition. */
  async #subscribe(run: CommandRun, context: OperationContext, addresses: readonly ParameterAddress[], subscriptions: TransportSubscription[]): Promise<boolean> {
    for (let start = 0; start < addresses.length; start += SUBSCRIPTION_ENTRIES) {
      if (this.#halted(run)) return false;
      const subscription = context.transport.prepareSubscription(addresses.slice(start, start + SUBSCRIPTION_ENTRIES), context.transport.createOperation(), (notification) => this.#deliver(notification));
      subscriptions.push(subscription);
      if (!(await this.#settled(run, subscription.activate()))) return false;
    }
    return true;
  }

  /**
   * One phase's writes, then their reads (`#readBack`): each item's test
   * value (`test`), or the value read (`back`), is written in turn; a test
   * write owes a write back once sent. A rejected write
   * is the item's own finding, and a write a prerequisite refuses makes it
   * `not_applicable`; any other failure stops the run, as a lock or Ctrl+C
   * does.
   */
  async #phase(run: CommandRun, context: OperationContext, phase: PhaseName, batch: readonly Item[], kind: "test" | "back"): Promise<boolean> {
    const testing = kind === "test";
    this.#testing = testing;
    const pending: Pending = { marks: new Map(), owed: new Map(), sent: [] };
    for (const item of batch) {
      // After a lock or a second Ctrl+C the next write is refused, and its refusal is the run's stop.
      if (this.#halted(run)) return false;
      // An item its read before the test writes could not read is not tested (ST-35).
      if (testing && item.verdict !== null) continue;
      // After the first Ctrl+C no test write is sent; what was sent is read, and everything is written back (ST-32).
      if (testing && this.#winding) break;
      // Nothing is written that the unit drives, nor a recorder source once the recorder has left stopped: a test write is
      // then not made, and a write back is left owed.
      const stopped = item.setting === "recorder.source-pair" ? await this.#recorderStopped(run, context, phase) : true;
      if (stopped === null) return false;
      const manual = stopped ? await this.#manual(run, context, phase, item) : false;
      if (manual === null) return false;
      if (!manual) {
        if (testing) item.verdict ??= "not_applicable";
        continue;
      }
      pending.marks.set(item, this.#notified);
      // What the item holds before the write, taken before it is sent: the newest the run saw of it, a notification since
      // its last read included, so a write of the value a native change already left plans no change and waits for no
      // notification; its own notification, which can come before its answer, is not taken for what it held.
      const held = this.#latest(item);
      const before = held.known ? held.value : item.current;
      // An item already at its test value, which another write left there, is written back to the value first read as its
      // test write, so its round trip still sees its own write change it (ST-35); never a level or gain, whose write is its
      // lowest value whatever it holds.
      if (testing && item.cls !== "silence" && item.test !== undefined && held.known && same(item.test.planned, held.value) && !same(held.value, item.restoreValue)) {
        item.test = { requested: item.restoreValue, planned: item.restoreValue };
      }
      this.#count(phase, "writes");
      this.#sent += 1;
      const sentAt = ++this.#clock;
      // A CUE write can clear the CUE switches but its own with no notification; none changes the CUE Mode (ST-36).
      if (CUE_SETTINGS.has(item.setting)) for (const other of this.#items) if (other !== item && CUE_SWITCHES.has(other.setting)) other.unknownSince = sentAt;
      this.#sentLog.push({ at: sentAt, item, back: !testing });
      const value = testing ? item.test?.requested : item.restoreValue;
      // A value read that its own write cannot give back is written back as the unit stored it (ST-29).
      const sending = isStored(value) ? writeStoredValues(context, item.setting, item.target, value.stored) : writeSetting(context, item.setting as never, item.target as never, value as never);
      const write = await run.interruption.race(
        sending.then(
          (result) => ({ planned: isStored(value) ? value : (result as { planned: unknown }).planned }),
          (error: unknown) => ({ error }),
        ),
      );
      // A write the run stopped waiting for may still be taken: it owes a write back, and what the item holds is not known.
      if (write === ABANDONED) {
        if (testing) item.written = true;
        item.writes = [...(item.writes ?? []), { at: sentAt, value }];
        return false;
      }
      if ("planned" in write) {
        if (testing) item.written = true;
        if (!same(write.planned, before)) {
          const keys = changedKeys(item, before, write.planned, this.#instanceValue(item));
          // A write back as stored that changes none of the strings the item holds changes nothing to hear from.
          if (keys.length > 0 || componentsOf(before) === undefined) pending.owed.set(item, keys);
        }
        item.current = write.planned;
        item.writes = [...(item.writes ?? []), { at: sentAt, value: write.planned }];
        pending.sent.push(item);
        continue;
      }
      const failure = ownFailureOf(context, write.error);
      const progress = operationFailureOf(write.error)?.progress as Partial<WriteProgress<unknown>> | null | undefined;
      const outcome = progress?.outcome ?? "not_sent";
      // A write the unit may have taken, or of which it took a component, owes a write back, and leaves what the item
      // holds unknown until it is confirmed; one it refused whole does not. This holds whatever stopped the write.
      if (outcome === "uncertain" || progress?.steps?.some((step) => step.outcome === "accepted") === true) {
        if (testing) item.written = true;
        item.writes = [...(item.writes ?? []), { at: sentAt, value }];
      }
      // The floor guard refused the write, or a component of it, before it was sent: the run stops there, nothing written back (ST-25).
      if (this.#floorLatched) {
        run.stop({ code: "precondition_failed", message: "An output level, a bus master or an input gain was notified above its lowest value, so the run stopped before its next write; nothing was written back." });
        return false;
      }
      if (failure !== undefined && outcome === "rejected") {
        item.verdict ??= "rejected";
        continue;
      }
      if (failure?.code === "precondition_failed" && outcome === "not_sent") {
        item.verdict ??= "not_applicable";
        continue;
      }
      // The first Ctrl+C refused this test write at its send boundary, or a component of it (ST-32): what it sent is kept to
      // be written back, and no test write follows.
      if (testing && this.#winding && operationFailureOf(write.error)?.code === "interrupted") break;
      if (outcome === "uncertain") item.verdict = "uncertain";
      run.stopWith(write.error);
      return false;
    }
    return this.#readBack(run, context, phase, testing, pending);
  }

  /**
   * The reads after the writes `pending` holds: they wait until every write
   * that changed a value has its own notification, or the deadline, and for
   * the no-change window where a write changed nothing; then each item
   * written is read once and compared with what its write planned when it
   * was sent, so a value whose steps depend on another setting (a REV-X
   * Reverb Time on its Room Size) is compared with its plan then.
   */
  async #readBack(run: CommandRun, context: OperationContext, phase: PhaseName, testing: boolean, pending: Pending): Promise<boolean> {
    const { marks, owed, sent } = pending;
    // A change with no address to hear from is never settled: it waits out the deadline and is reported.
    const arrived = (item: Item, keys: readonly string[]) => keys.length > 0 && keys.every((key) => (this.#seen.get(key) ?? 0) > (marks.get(item) ?? 0));
    const start = Date.now();
    const deadline = start + this.#timing.deadlineMs;
    const window = sent.length > owed.size ? start + this.#timing.windowMs : start;
    for (;;) {
      if (this.#halted(run) || context.stopping !== undefined) break;
      for (const [item, keys] of owed) if (arrived(item, keys)) owed.delete(item);
      const now = Date.now();
      if ((owed.size === 0 && now >= window) || now >= deadline) break;
      const until = Math.min(owed.size > 0 ? deadline : window, now + SETTLE_TICK_MS);
      const waited = await run.interruption.race(
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.max(0, until - now));
          this.#wake = () => {
            clearTimeout(timer);
            resolve();
          };
        }),
      );
      this.#wake = null;
      if (waited === ABANDONED) return false;
    }
    for (const item of owed.keys()) item.unsettled = true;
    for (const item of sent) {
      const before = this.#notified;
      const at = ++this.#clock;
      // A test write is read through its setting's read, but every instance of a write of more than one (ST-38).
      const read = testing && this.#instances(item) < 2 ? await this.#read(run, context, phase, item.setting, item.target) : await this.#readBackOf(run, context, phase, item);
      if (read === null) return false;
      item.readAt = before;
      item.readSent = this.#sent;
      item.unknown = "failure" in read;
      if ("failure" in read) {
        item.verdict ??= "unread";
        continue;
      }
      const planned = item.current;
      this.#observe(item, at, read.value);
      if (testing) {
        item.testRead = read.value;
        item.test = { requested: item.test?.requested, planned };
        if (!same(item.current, planned)) item.verdict ??= "mismatch";
      } else {
        if (phase === "rewrite") item.rewriteRead = read.value;
        else item.restoreRead = read.value;
        if (!same(item.current, planned) || !same(planned, item.restoreValue)) item.verdict ??= "restore_mismatch";
      }
    }
    return true;
  }

  /** Runs the self-test on `transport`'s connection under one Console Lock guard (F20-L-A), a Ctrl+C reaching every operation. */
  async execute(run: CommandRun, transport: AddonTransport): Promise<void> {
    this.#model = (this.device as VerifiedDevice).model as Model;
    const context = new OperationContext(transport, this.#model);
    const since = run.mark();
    const unsubscribe = run.interruption.onInterrupt((cause) => {
      // The first Ctrl+C once the writes are under way ends the test writes, and the run writes everything back (ST-32).
      if (cause === "interrupted" && this.#writing) {
        this.#winding = true;
        this.#wake?.();
        return;
      }
      context.cancel(cause);
      transport.cancelAll(cause);
      this.#wake?.();
    });
    // A later stop while the run writes everything back (the console's input or output ending) stops it there.
    const unsubscribeLater = run.interruption.onLaterStop((cause) => {
      if (!this.#winding || this.#ended) return;
      this.#ended = true;
      context.cancel(cause);
      transport.cancelAll(cause);
      this.#wake?.();
    });
    // After the first Ctrl+C, no test write, or component of one, is handed over: the send boundary of every write refuses it.
    context.guardWrites(this.#testWriteGuard());
    const subscriptions: TransportSubscription[] = [];
    try {
      const guard = await run.interruption.race(ConsoleLockGuard.open(context));
      if (guard === ABANDONED) return;
      try {
        // The guard's registration and its one fresh lock read come before the run's first setting read.
        const detach = run.first() === null ? await run.interruption.race(guard.begin(context)) : null;
        if (detach !== null && detach !== ABANDONED) {
          try {
            await this.#run(run, context, subscriptions);
          } finally {
            detach();
          }
        }
      } catch (error) {
        run.stopWith(error, since);
      }
      // A release that fails is reported beside the run's outcome; it changes no item.
      for (const subscription of subscriptions) await this.#settled(run, subscription.release());
      await this.#settled(run, guard.release());
    } catch (error) {
      // The guard's opening, which releases itself before it reports a failure of its own.
      run.stopWith(error, since);
    } finally {
      unsubscribe();
      unsubscribeLater();
      // A second Ctrl+C while the run wrote everything back: what it still awaits is cancelled.
      if (run.interruption.abandoned && this.#winding) {
        context.cancel("interrupted");
        transport.cancelAll("interrupted");
      }
      context.finish();
    }
  }

  async #run(run: CommandRun, context: OperationContext, subscriptions: TransportSubscription[]): Promise<void> {
    this.#ran = true;
    const items = this.#enumerate();
    this.#items = items;
    // A recorder source is tested only while the recorder is stopped (ST-3): one more read.
    if (items.some((item) => item.setting === "recorder.source-pair" && item.verdict === null)) {
      const state = await this.#read(run, context, "capture", "recorder.state", {});
      if (state === null) return;
      if (!("value" in state) || state.value !== "stopped") for (const item of items) if (item.setting === "recorder.source-pair") item.verdict = "not_applicable";
    }
    if (!(await this.#capture(run, context, items))) return;
    const effects = this.#effectItems(items);
    if (!(await this.#capture(run, context, effects))) return;
    const ordered = k36Order([...items, ...effects]);
    this.#items = ordered;
    if (!(await this.#check(run, context, ordered))) return;
    // A level or gain the run cannot read, which it could neither floor safely nor put back, refuses the run before any write.
    if (ordered.some((item) => item.cls === "silence" && item.verdict === "unread")) {
      this.#refused = true;
      run.stop({ code: "precondition_failed", message: "An output level, a bus master or an input gain could not be read, so nothing was written; the result lists it as unread." });
      return;
    }
    const testing = ordered.filter((item) => item.test !== undefined);
    const silence = testing.filter((item) => item.cls === "silence");
    const sideEffects = testing.filter((item) => item.cls === "side_effect");
    const plain = testing.filter((item) => item.cls === "plain");
    const addresses = new Map<string, ParameterAddress>();
    for (const item of testing) {
      const own = addressesOf(this.#model, item);
      item.keys = own.map(keyOf);
      for (const at of own) addresses.set(keyOf(at), at);
    }
    this.#subscribed = addresses.size;
    if (this.dryRun) {
      const would = (phase: PhaseName, count: number) => {
        this.#count(phase, "writes", count);
        this.#count(phase, "reads", count);
      };
      would("silence", silence.length);
      would("side_effects", 2 * sideEffects.length);
      would("test", plain.length);
      would("restore", sideEffects.length + plain.length);
      would("unsilence", silence.length);
      // The recorder state read before each recorder source write, and the controls read before each write of a setting
      // they may drive.
      const before = plain.reduce((count, item) => count + (item.setting === "recorder.source-pair" ? 1 : this.#rule(item).controls.length), 0);
      this.#count("test", "reads", before);
      this.#count("restore", "reads", before);
      // Once a side-effect item is written, each item to test is read again (ST-35), and each CUE round trip after the
      // first reads its item again first (ST-36).
      if (sideEffects.length > 0) this.#count("test", "reads", plain.length);
      this.#count("side_effects", "reads", Math.max(0, sideEffects.filter((item) => CUE_SETTINGS.has(item.setting)).length - 1));
      this.#count("verify", "reads", ordered.filter((item) => this.#restorable(item)).length);
      return;
    }
    if (!(await this.#subscribe(run, context, [...addresses.values()], subscriptions))) return;
    this.#baseline = this.#notified;
    // From the first write on, the first Ctrl+C ends the test writes and the run writes everything back (ST-32).
    this.#writing = true;
    // Silence first, each level or gain read back at its lowest value before anything that can make a sound is written.
    if (!(await this.#phase(run, context, "silence", silence, "test"))) return;
    // A write of more than one required instance not all read at the start is never written, its instances not known (ST-38).
    // Nor is one the run never writes, a name held as a preset or a source pair, whatever it holds (ST-30, ST-39).
    const owedBack = (item: Item) => item.unconfirmable !== true && item.untouched !== true && (item.written || this.#unrestored(item));
    this.#silence = silence;
    if (!this.#winding && (!silence.every((item) => item.written && item.verdict === null) || !this.#floored())) {
      if (!(await this.#phase(run, context, "unsilence", silence.filter(owedBack), "back"))) return;
      run.stop({ code: "precondition_failed", message: "An output level, a bus master or an input gain did not read back at its lowest value, so no other setting was written; the levels were written back." });
      return;
    }
    if (!this.#winding) {
      // From here to the write backs, a floored level or gain known to have left its lowest value stops the next write at
      // its send boundary, after any read its write makes first.
      context.guardWrites(this.#floorGuard());
      this.#floorArmed = true;
      // Then each side-effect item's own round trip; then every other test write. A stop once a round trip wrote anything
      // leaves every item to test not known, as the reads after the round trips would have read it again (ST-35).
      const stopped = () => {
        if (sideEffects.some((each) => each.written)) this.#notKnown(plain, ++this.#clock);
      };
      for (const item of sideEffects) {
        if (this.#winding) break;
        // A CUE setting another CUE write may have cleared is read again first, so its round trip plans from what it holds (ST-36).
        if (item.unknownSince !== undefined && !this.#latest(item).known && !(await this.#reread(run, context, [item], "side_effects"))) return stopped();
        item.roundTripFrom = this.#notified;
        if (!(await this.#phase(run, context, "side_effects", [item], "test"))) return stopped();
        // A test write the unit refused changed nothing to write back; one sent writes its item back even after a Ctrl+C.
        const back = this.#notified;
        if (item.written && !(await this.#phase(run, context, "side_effects", [item], "back"))) return stopped();
        item.affects = this.#notifiedSince(item);
        item.affectsBack = item.written ? this.#notifiedSince(item, back) : [];
      }
      // A side-effect round trip can change another item natively with no notification (ST-35): once one wrote anything,
      // each item to test is read again, so its test write plans from what it holds.
      if (sideEffects.some((each) => each.written) && !(await this.#reread(run, context, plain, "test"))) return;
      if (!(await this.#phase(run, context, "test", plain, "test"))) return;
      this.#floorArmed = false;
    }
    // Every written item back, and every item a write changed natively though the run never wrote it back: the
    // side-effect items first, so the others are written back after what those change and after their controls are
    // read, each in K36 order; silence last.
    if (!(await this.#phase(run, context, "restore", ordered.filter((item) => item.cls === "side_effect" && owedBack(item)), "back"))) return;
    if (!(await this.#phase(run, context, "restore", ordered.filter((item) => item.cls === "plain" && owedBack(item)), "back"))) return;
    if (!(await this.#phase(run, context, "unsilence", silence.filter(owedBack), "back"))) return;
    this.#confirmed = await this.#verify(run, context);
    // Each item the final read found other than it was read, written back once more, alone, in the order of the restore
    // lines (ST-31): its own notification awaited and read before the next.
    for (const item of this.#restoring().filter((each) => this.#backable(each))) {
      if (!(await this.#phase(run, context, "rewrite", [item], "back"))) {
        this.#confirmed = false;
        return;
      }
    }
    // What those writes changed of the other items, a change the unit makes without a notification included, is found by
    // reading every item once more after them.
    if (this.#traffic.rewrite.writes > 0) this.#confirmed = await this.#verify(run, context);
  }

  /**
   * Reads each item the run can write back once more after everything was
   * written back, as what it holds unless a notification of it comes later
   * (ST-19): a change the unit makes without a notification is found, and
   * one it made and undid is not counted. A read that fails leaves the item
   * to what the run saw before.
   */
  /** Each item read once more at the end; false where the run stopped before it read them all. */
  async #verify(run: CommandRun, context: OperationContext): Promise<boolean> {
    for (const item of this.#items) {
      // A name held as a preset is read again as it is, never written: a change another write made is found (ST-30).
      if (item.untouched === true) {
        // Every instance of a write of more than one, as stored (ST-38).
        const read = item.stored === undefined ? await this.#read(run, context, "verify", item.setting, item.target) : await this.#readStored(run, context, "verify", item);
        if (read === null) return false;
        item.finalRead = "value" in read ? read.value : undefined;
        item.finalUnread = !("value" in read);
        item.finalAt = this.#sent;
        continue;
      }
      if (!this.#restorable(item)) continue;
      const at = ++this.#clock;
      const read = await this.#readBackOf(run, context, "verify", item);
      if (read === null) return false;
      // A read refused at the end leaves what the item holds since the last write not known: an earlier read does not stand for it.
      item.finalUnread = "failure" in read;
      if ("failure" in read) {
        item.finalRead = undefined;
        continue;
      }
      item.finalRead = read.value;
      this.#observe(item, at, read.value);
    }
    return true;
  }

  /** The other items with an address notified since `from`, by default since a side-effect item's round trip began: what its writes were seen to change. */
  #notifiedSince(effect: Item, from = effect.roundTripFrom ?? Number.POSITIVE_INFINITY): Item[] {
    return this.#items.filter((item) => item !== effect && item.keys !== undefined && item.keys.some((key) => (this.#seen.get(key) ?? 0) > from));
  }

  /**
   * Whether the run left the item as it was read (ST-13, ST-19, ST-22): the
   * value it holds as the run last saw it is the value first read (`kept`),
   * another (`changed`), or not known (`unknown`), as after a write whose
   * acceptance is unknown or an accepted write not yet confirmed.
   */
  #state(item: Item): "kept" | "changed" | "unknown" {
    if (item.verdict === "uncertain") return "unknown";
    // A read the unit refused at the end leaves the item not known: a notification may have come before the write it follows.
    if (item.finalUnread === true) return "unknown";
    // Every instance of a write of more than one, or a source pair's two sides, not read at the start as the value first
    // read: what it holds at the end cannot be compared (ST-38, ST-39).
    if (item.unconfirmable === true) return "unknown";
    if (item.untouched === true) {
      const kept = (read: unknown) => JSON.stringify(read) === JSON.stringify(item.stored === undefined ? item.captured : { stored: item.stored });
      // Its read at the end stands only where no write followed it: one a second write back came after is not one (ST-31).
      if (item.finalRead !== undefined && (item.finalAt ?? 0) >= this.#sent) return kept(item.finalRead) ? "kept" : "changed";
      // A source pair never written and not read at the end since the run's last write, by a run that wrote anything, is not
      // known (ST-39); nor is a name a read at the end found other than read, until it is read again (ST-30).
      if (item.lanes !== undefined && this.#sent > 0) return "unknown";
      return item.finalRead !== undefined && !kept(item.finalRead) ? "unknown" : "kept";
    }
    if (item.restoreValue === undefined || item.observation === undefined) return "kept";
    const latest = this.#latest(item);
    return !latest.known ? "unknown" : same(latest.value, item.restoreValue) ? "kept" : "changed";
  }

  /** Whether the run left the item other than it was read, or does not know that it did not. */
  #unrestored(item: Item): boolean {
    return this.#state(item) !== "kept";
  }

  /** The items the run left other than they were read: K36 order, the silence items last (ST-6). */
  #left(): Item[] {
    return this.#lastly(this.#items.filter((item) => this.#unrestored(item)));
  }

  /**
   * The items the restore lines write back, in the order they run (ST-20):
   * each item left other than it was read and, after the line of a
   * side-effect item, each item its own round trip was seen to change,
   * which its line changes again, with what those change in turn. A line
   * runs after every line that changes its item, in K36 order otherwise. A
   * cycle is taken first at an item whose last change no other item in it
   * caused (`#cause`), then at its first item in K36 order; the silence
   * items last. A
   * line is left out where the unit would drive its setting once the lines
   * before it have run, or where a control it depends on is not known.
   */
  #restoring(): Item[] {
    const effects = (item: Item) => (item.cls === "side_effect" ? this.#affected(item).filter((affected) => this.#lineable(affected)) : []);
    const lines = new Set(this.#left().filter((item) => this.#lineable(item)));
    for (const item of lines) for (const affected of effects(item)) lines.add(affected);
    const rank = (item: Item) => this.#items.indexOf(item);
    const edges = (item: Item) => effects(item).filter((affected) => lines.has(affected) && affected !== item);
    // Writing the value read is known to change the other item: in the round trip's write back, or as its last change.
    const known = (cause: Item, affected: Item) => cause.affectsBack?.includes(affected) === true || (this.#cause(affected)?.item === cause && this.#cause(affected)?.back === true);
    const left = new Set(this.#left());
    const ordered = this.#groups([...lines], edges)
      .map((group) =>
        this.#ordered(
          group,
          (item) => edges(item).filter((affected) => group.includes(affected) && known(item, affected)),
          // An item whose last change another member's write made, test or write back, comes after that member.
          (item) => this.#cause(item)?.item,
          (item) => left.has(item),
          rank,
        ),
      )
      .flat();
    const written = new Set<Item>();
    return this.#lastly(ordered).filter((item) => {
      let unknown = false;
      const driven = deviceDriven((setting, target) => {
        const control = this.#byKey.get(`${setting} ${JSON.stringify(target)}`);
        if (control === undefined) return undefined;
        if (written.has(control)) return control.restoreValue;
        const latest = this.#latest(control);
        if (!latest.known || control.unknown === true) unknown = true;
        return latest.value;
      })(item.setting, item.target);
      if (driven || unknown) return false;
      written.add(item);
      return true;
    });
  }

  /**
   * `items` in groups, each a set of items that change one another in a
   * cycle (a strongly connected component of `edges`), or one item; a group
   * comes after every group with an item that changes one of its own, and
   * otherwise in the K36 order of its first item.
   */
  #groups(items: readonly Item[], edges: (item: Item) => readonly Item[]): Item[][] {
    const rank = (item: Item) => this.#items.indexOf(item);
    const number = new Map<Item, number>();
    const low = new Map<Item, number>();
    const stack: Item[] = [];
    const groups: Item[][] = [];
    const groupOf = new Map<Item, number>();
    const visit = (item: Item) => {
      number.set(item, number.size);
      low.set(item, number.get(item) as number);
      stack.push(item);
      for (const next of edges(item)) {
        if (!number.has(next)) {
          visit(next);
          low.set(item, Math.min(low.get(item) as number, low.get(next) as number));
        } else if (stack.includes(next)) low.set(item, Math.min(low.get(item) as number, number.get(next) as number));
      }
      if (low.get(item) !== number.get(item)) return;
      const group: Item[] = [];
      for (;;) {
        const member = stack.pop() as Item;
        groupOf.set(member, groups.length);
        group.push(member);
        if (member === item) break;
      }
      groups.push(group);
    };
    for (const item of [...items].sort((a, b) => rank(a) - rank(b))) if (!number.has(item)) visit(item);
    // The groups in the order of what changes what, the K36 order of their first items otherwise.
    const first = (group: readonly Item[]) => Math.min(...group.map(rank));
    const incoming = groups.map(() => new Set<number>());
    groups.forEach((group, index) => {
      for (const item of group) for (const next of edges(item)) if (groupOf.get(next) !== index) incoming[groupOf.get(next) as number]?.add(index);
    });
    const ordered: Item[][] = [];
    const remaining = new Set(groups.map((_, index) => index));
    while (remaining.size > 0) {
      const ready = [...remaining].filter((index) => [...(incoming[index] ?? [])].every((other) => !remaining.has(other)));
      const next = ready.reduce((a, b) => (first(groups[a] as Item[]) <= first(groups[b] as Item[]) ? a : b));
      remaining.delete(next);
      ordered.push(groups[next] as Item[]);
    }
    return ordered;
  }

  /**
   * The items of a group in the order of `edges` within it, each after
   * every item known to change it; where that leaves the order open, an
   * item after the member that made its last change (`cause`), then an
   * item left other than it was read (`left`) before one back at the value
   * read, then K36 order (`rank`).
   */
  #ordered(group: readonly Item[], edges: (item: Item) => readonly Item[], cause: (item: Item) => Item | undefined, left: (item: Item) => boolean, rank: (item: Item) => number): Item[] {
    const remaining = new Set(group);
    const ordered: Item[] = [];
    const pick = (items: readonly Item[], prefer: (item: Item) => boolean) => (items.some(prefer) ? items.filter(prefer) : items);
    while (remaining.size > 0) {
      const ready = [...remaining].filter((item) => ![...remaining].some((other) => other !== item && edges(other).includes(item)));
      const open = ready.length > 0 ? ready : [...remaining];
      const uncaused = pick(open, (item) => !remaining.has(cause(item) as Item));
      const next = pick(uncaused, left).reduce((a, b) => (rank(a) <= rank(b) ? a : b));
      remaining.delete(next);
      ordered.push(next);
    }
    return ordered;
  }

  /** What a side-effect item's round trip was seen to change. */
  #affected(item: Item): readonly Item[] {
    return item.affects ?? this.#notifiedSince(item);
  }

  /**
   * The write that most likely made the item's last change: the last write
   * sent before the item's latest notification, back to the item's own
   * write, of a side-effect item whose round trip was seen to change it;
   * undefined where the item's own write came last, or where its own write
   * was sent after that notification and read after it, which shows what
   * it holds since.
   */
  #cause(item: Item): { readonly item: Item; readonly back: boolean } | undefined {
    const latest = Math.max(...(item.keys ?? []).map((key) => this.#heard.get(key)?.at ?? 0), 0);
    const own = this.#sentLog.find((entry) => entry.item === item && entry.at > latest);
    if (own !== undefined && (item.observation?.at ?? 0) > own.at) return undefined;
    for (let index = this.#sentLog.length - 1; index >= 0; index -= 1) {
      const entry = this.#sentLog[index] as { readonly at: number; readonly item: Item; readonly back: boolean };
      if (entry.at > latest) continue;
      if (entry.item === item) return undefined;
      if (entry.item.cls === "side_effect" && this.#affected(entry.item).includes(item)) return entry;
    }
    return undefined;
  }

  /** Whether the run checked what it left: it sent no write, or it read every item at the end with no stop. */
  #checked(): boolean {
    return this.#sent === 0 || this.#confirmed;
  }

  /** Whether the run can write the item back: its own write gives back the value first read, or its stored values are known. */
  #backable(item: Item): boolean {
    return item.unwritable !== true || isStored(item.restoreValue);
  }

  /** Whether a restore line can write the item: a value read that its write gives back, of a setting the run writes. */
  #lineable(item: Item): boolean {
    // A name any instance holds as a preset has no line, whatever its verdict became: no write gives a preset back (ST-30, ST-38).
    return item.restoreValue !== undefined && item.untouched !== true && item.unconfirmable !== true && item.cls !== "excluded" && item.verdict !== "excluded" && item.verdict !== "unrestorable";
  }

  /** `items` with the silence items moved last. */
  #lastly(items: readonly Item[]): Item[] {
    return [...items.filter((item) => item.cls !== "silence"), ...items.filter((item) => item.cls === "silence")];
  }

  /**
   * Each verdict once the run has ended: an item a stop left other than it
   * was read is `not_restored`, unless the unit's acceptance of one of its
   * writes is unknown (`uncertain`); a written item whose write was never
   * notified by the deadline is `unsettled`, whatever its reads gave; a
   * written item written back is otherwise `round_tripped`.
   */
  #settle(): void {
    for (const item of this.#items) {
      // An item a Ctrl+C left not read again is not known from the mark on, unless something later tells it (ST-35). It has
      // no other mark: only the reads after the side-effect round trips mark one, an item to test, never a CUE setting.
      if (item.skippedSince !== undefined) item.unknownSince = item.skippedSince;
      if (item.verdict === "uncertain") continue;
      // An item the unit refused to read at the end is unconfirmed, whatever it was found before (ST-33); otherwise a write
      // back read as another value keeps that finding, any other item left changed is not restored, and one whose value is
      // not known since its last accepted write is unconfirmed.
      const state = this.#state(item);
      if (state !== "kept") item.verdict = item.finalUnread === true ? "unconfirmed" : item.verdict === "restore_mismatch" ? "restore_mismatch" : state === "unknown" ? "unconfirmed" : "not_restored";
      else if (item.written && item.unsettled && (item.verdict === null || item.verdict === "mismatch" || item.verdict === "restore_mismatch")) item.verdict = "unsettled";
      else if (item.written && item.verdict === null) item.verdict = "round_tripped";
    }
  }

  /**
   * A value as the setting reads it, for the result: a value as stored read
   * with the setting's own decoder (a knob assignment's strings as its
   * three components); undefined where it does not decode.
   */
  #shown(item: Item, value: unknown): unknown {
    if (!isStored(value)) return value;
    // A source pair's two sides as stored name the pair they form, as its read does (F07-R-B).
    if (item.lanes !== undefined) {
      const handler = settingHandlers[item.setting] as { locateAll?: (model: string, target: unknown) => { decode: (raws: readonly string[]) => unknown } };
      try {
        return handler.locateAll?.(this.#model, item.target).decode(value.stored.map((each) => String(each.value)));
      } catch {
        return undefined;
      }
    }
    if (item.setting === "knob.assignment") return Object.fromEntries(KNOB.components.map((component, index) => [component.name, value.stored[index]?.value]));
    // A write of more than one required instance shows the representative's value, the one its read reads (ST-38).
    const first = value.stored[0];
    return first !== undefined && (value.stored.length === 1 || this.#instances(item) === value.stored.length) ? this.#decode(item, first) : undefined;
  }

  /** An instance's value as stored, in the form its write takes, for a write of more than one required instance (ST-38). */
  #instanceValue(item: Item): ((stored: StoredValue) => unknown) | undefined {
    return this.#instances(item) > 1 ? (stored) => writeValueOf(item, this.#decode(item, stored)) : undefined;
  }

  /** The number of required instances an item's write sends to (O11): 0 for one write, or where the model writes none. */
  #instances(item: Item): number {
    try {
      return writeComponentsOf(this.#model, item.setting, item.target).length;
    } catch {
      return 0;
    }
  }

  /** A value in the result's JSON (O6, O10); null where there is none. */
  #json(item: Item, given: unknown): unknown {
    const value = this.#shown(item, given);
    if (value === undefined) return null;
    if (item.setting === "knob.assignment") return writeValueOf(item, value);
    return isSupported(item.rule) ? valueJson(item.rule, value) : null;
  }

  #text(item: Item, given: unknown): string {
    const value = this.#shown(item, given);
    if (value === undefined) return "a value this CLI does not show";
    if (item.setting === "knob.assignment") {
      const triple = writeValueOf(item, value) as Triple;
      return [triple.function, triple.parameter1, triple.parameter2].map((text) => quoted(String(text))).join(" / ");
    }
    return isSupported(item.rule) ? valueText(item.rule, value) : "a value this CLI does not show";
  }

  outcome(error: ResultError | null): Outcome {
    this.#settle();
    const device = this.device;
    const items = this.#items;
    const counts: Record<string, number> = {};
    for (const item of items) counts[item.verdict ?? "untested"] = (counts[item.verdict ?? "untested"] ?? 0) + 1;
    const left = this.#left();
    const restoring = this.#restoring();
    const data = {
      mode: this.dryRun ? "dry_run" : "execute",
      device: device === null ? null : { id: device.id, model: device.model },
      items: items.map((item) => ({
        setting: item.setting,
        target: item.target,
        class: item.cls,
        captured: this.#json(item, item.captured),
        planned: item.test === undefined ? null : this.#json(item, item.test.planned),
        test_read: this.#json(item, item.testRead),
        restore_read: this.#json(item, item.restoreRead),
        final_read: this.#json(item, item.finalRead),
        rewrite_read: this.#json(item, item.rewriteRead),
        stored: item.stored ?? null,
        verdict: item.verdict,
      })),
      counts,
      phases: PHASE_NAMES.map((name) => ({ phase: name, ...this.#traffic[name] })),
      subscribed_addresses: this.#subscribed,
      refused: this.#refused,
      // Restored only where nothing was written, or where every item was read at the end with no stop after the last write.
      restored: left.length === 0 && this.#checked(),
      // A value its own write cannot give back has no line: no command writes a value as the unit stored it (ST-29).
      restore_lines: restoring.filter((item) => item.unwritable !== true).map((item) => setLine(item.binding, item.target, item.restoreValue)),
      left_without_line: [] as unknown[],
    };
    // No line writes back a value its own write cannot give back, nor a name held as a preset.
    const unlined = [...restoring.filter((item) => item.unwritable === true), ...left.filter((item) => item.untouched === true || item.unconfirmable === true)];
    data.left_without_line = unlined.map((item) => ({ setting: item.setting, target: item.target, captured: this.#json(item, item.captured), stored: item.stored ?? null }));
    return { data, human: device === null || !this.#ran ? null : this.#human(device, counts, data.restore_lines, unlined, error) };
  }

  *#human(device: VerifiedDevice, counts: Readonly<Record<string, number>>, restoreLines: readonly string[], unlined: readonly Item[], error: ResultError | null): Generator<string> {
    const items = this.#items;
    const count = (verdict: string) => counts[verdict] ?? 0;
    const label = (item: Item) => settingLabel(item.setting, item.target);
    yield `self-test: ${items.length} items on the ${device.model}${this.dryRun ? "; nothing is written (dry run)" : ""}\n`;
    yield `capture: ${this.#traffic.capture.reads} reads; ${count("excluded")} excluded, ${count("not_applicable")} not applicable, ${count("unread")} unread\n`;
    const asStored = items.filter((item) => item.test !== undefined && isStored(item.restoreValue)).length;
    yield this.#refused
      ? `check: an output level, a bus master or an input gain could not be read; nothing ${this.dryRun ? "would be" : "was"} written\n`
      : `check: ${items.filter((item) => item.test !== undefined).length} items to write, ${asStored} of them to write back as the unit stores them, ${count("unrestorable_effect")} with side effects not to write, ${count("unrestorable")} not to write: names held as presets and source pairs their own write cannot give back\n`;
    if (!this.#refused) {
      for (const name of PHASE_NAMES.slice(1)) yield `${name.replace("_", " ")}: ${this.dryRun ? "would send " : ""}${this.#traffic[name].writes} writes, ${this.#traffic[name].reads} reads\n`;
    }
    for (const item of items) {
      if (this.dryRun && item.test !== undefined) {
        yield `${label(item)}: would write ${this.#text(item, item.test.planned)}, read ${this.#text(item, item.captured)}\n`;
        continue;
      }
      if (item.verdict === "round_tripped" || item.verdict === null) continue;
      const parts: string[] = [item.verdict];
      if (item.captured !== undefined) parts.push(`read ${this.#text(item, item.captured)}`);
      if (item.test !== undefined && item.written) parts.push(`wrote ${this.#text(item, item.test.planned)}`);
      if (item.testRead !== undefined) parts.push(`read back ${this.#text(item, item.testRead)}`);
      if (item.restoreRead !== undefined) parts.push(`after the write back ${this.#text(item, item.restoreRead)}`);
      if (item.finalRead !== undefined && !same(writeValueOf(item, item.finalRead), item.restoreValue)) parts.push(`at the end ${this.#text(item, item.finalRead)}`);
      if (item.rewriteRead !== undefined) parts.push(`after writing it back again ${this.#text(item, item.rewriteRead)}`);
      if (item.finalUnread === true) parts.push("not read at the end");
      yield `${label(item)}: ${parts.join(", ")}\n`;
    }
    if (restoreLines.length > 0) {
      yield "self-test: these lines write back what was not restored, and after a setting whose write changes others what its writes were seen to change; save them to a file and run it with `urx run <file>` once the unit is unlocked or connected again:\n";
      for (const line of restoreLines) yield `${line}\n`;
    }
    if (unlined.length > 0) {
      yield "self-test: these were not restored, or are not known to be, and no command writes back their value first read; each is shown as first read:\n";
      for (const item of unlined) yield `${label(item)}: read ${this.#text(item, item.captured)}\n`;
    }
    if (!this.dryRun && !this.#refused) {
      const verdicts = Object.entries(counts).map(([verdict, number]) => `${number} ${verdict}`).join(", ");
      const written = restoreLines.length === 0 && unlined.length === 0;
      const checked = this.#checked();
      const state = !written ? "some written items were not written back" : checked ? "every written item was written back" : "it stopped before it read every item back at the end";
      yield `self-test: ${verdicts}; ${state}${error === null ? "" : error.code === "interrupted" && written && checked ? "; the run was interrupted after writing everything back" : "; the run stopped"}\n`;
    }
  }

  /**
   * The exit code (F22-T-A, E1): 130 for an interruption and 5 for a write
   * whose acceptance is unknown keep their precedence; 6 for an item not
   * written back; 1 for a refusal before any write, a finding, or a written
   * item that did not round-trip; 0 when every written item round-tripped
   * and was written back; otherwise the stop's own code.
   */
  exit(error: ResultError | null): number {
    this.#settle();
    const items = this.#items;
    if (error?.code === "interrupted") return EXIT.interrupted;
    if (items.some((item) => item.verdict === "uncertain")) return EXIT.uncertain;
    if (this.#left().length > 0) return EXIT.partial;
    if (this.#refused) return EXIT.failure;
    if (error !== null) return baseExitCode(error.code);
    const finding = items.some((item) => FINDINGS.has(item.verdict as string) || (item.written && item.verdict !== "round_tripped"));
    return finding ? EXIT.failure : EXIT.success;
  }
}

/** Runs one `self-test` and returns its exit code: on its own connection, or the console's (`within`). */
export async function runSelfTest(io: SettingIo & { readonly selfTestTiming?: Timing }, request: SelfTestRequest, json: boolean, within: ConsoleCommand = {}): Promise<number> {
  const { held } = within;
  const run = within.run ?? new CommandRun(io.diagnostics, io.interruption);
  const test = new SelfTestCommand(request, io.selfTestTiming);
  const deviceId = request.arguments.get("device");
  await onConnection(run, { ...io, ...(held === undefined ? {} : { held }) }, typeof deviceId === "string" ? deviceId : undefined, async (connected) => {
    test.device = connected.device;
    if (run.first() !== null) return;
    const { connection, notifications } = connected.opened;
    await run.note("execution", "started");
    const executing = run.mark();
    await test.execute(run, new AddonTransport(connection, notifications));
    await run.ended("execution", executing);
  });
  return run.finish(
    io.stdout,
    json,
    test.command,
    (error) => test.outcome(error),
    (error) => test.exit(error),
    () => test.exit(null),
  );
}
