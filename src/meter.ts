// Meter watches (F10-M-A, M6–M8, O15): one meter point, its readings
// received by subscription only. A row goes out once every side of the point
// has a reading, then at most every 100 ms and only once every side has a new
// one; a reading replaced before its row is out is an omission of its side. A
// point that sends nothing for 3 seconds, at the start or for any side later,
// ends the watch. No setting is read or written.

import {
  busLevelPoint,
  channelLevelPoint,
  channelReductionPoint,
  decodeMeterLevel,
  decodeMeterReduction,
  engineReductionPoint,
  LEVEL_TAPS,
  METER_BUSES,
  METER_PROCESSORS,
  MODELS,
  pointLevel,
  type MeterAddress,
  type MeterPoint,
  type MeterRefusal,
} from "@urx/device-control/catalog";
import { cleanupFailureOf, operationFailureOf, type OperationFailure } from "@urx/device-control/operations";
import { CommandRun } from "./command-run.js";
import { onConnection, type ConsoleCommand, type VerifiedDevice } from "./connect.js";
import type { Diagnostics } from "./diagnostics.js";
import { ABANDONED, type CommandInterruption } from "./interrupts.js";
import { failure, laterFailure, operationFailure } from "./messages.js";
import type { AddonCheck } from "./native/addon.js";
import type { ConnectionEnd } from "./native/end.js";
import { monotonicMs, type RoutedNotification } from "./native/notifications.js";
import { AddonTransport } from "./native/transport.js";
import { writeWithDeadline, type OutputStream } from "./output.js";
import { jsonLine, type CauseCode, type ResultError } from "./result.js";
import { alternatives, numberOf } from "./setting.js";

/** The fixed least time between two rows (M7). */
export const METER_INTERVAL_MS = 100;
/** The longest a point's first readings, or any side's next, may take (M8). */
export const METER_DEADLINE_MS = 3000;

export interface MeterIo {
  readonly stdout: OutputStream;
  readonly diagnostics: Diagnostics;
  readonly addon: () => AddonCheck;
  readonly interruption: CommandInterruption;
  readonly listPort?: number;
  /** The row interval and reception deadline, for tests; M7's and M8's otherwise. */
  readonly meterTiming?: MeterTiming;
}

/**
 * The clock of the reception deadlines (M8): the time a registration ends, a reading's receipt and the moment a
 * deadline's timer runs, all on one time base, and those timers. The connection's monotonic clock, which a change
 * of the system time does not move, or a test's that sets the time and runs the timers when it chooses.
 */
export interface MeterClock {
  now(): number;
  /** The time on this clock of a reading the connection received at `connectionMs` on its monotonic clock. */
  receipt(connectionMs: number): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The row interval and reception deadline for tests, with the deadlines' clock; M7's and M8's with the connection's otherwise. */
export interface MeterTiming {
  readonly intervalMs: number;
  readonly deadlineMs: number;
  readonly clock?: MeterClock;
}

/**
 * The deadlines' clock on the connection's monotonic clock, which its readings' receipt times are on (M8). A time
 * the addon cannot give is `invalid`'s to report; the clock then stays at the last time it gave.
 */
export function connectionClock(monotonicNow: () => unknown, invalid: () => void): MeterClock {
  let last = 0;
  return {
    now: () => {
      let ms: number | undefined;
      try {
        ms = monotonicMs(monotonicNow());
      } catch {
        ms = undefined;
      }
      if (ms === undefined) invalid();
      else last = ms;
      return last;
    },
    receipt: (connectionMs) => connectionMs,
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout> | undefined),
  };
}

export type MeterKind = "level" | "reduction";

export interface MeterRequest {
  readonly kind: MeterKind;
  /** The parsed named arguments: flags map to `true`. */
  readonly arguments: ReadonlyMap<string, string | true>;
}

/** The point a command names, as its result shows it (F10-M-A). */
type Target =
  | { readonly channel: number; readonly tap: string }
  | { readonly bus: string; readonly tap: string }
  | { readonly point: string }
  | { readonly channel: number; readonly processor: string }
  | { readonly engine: string }
  | { readonly engine: string; readonly band: number };

/** One reading as decoded: a level's finite dBFS or over, a reduction's finite dB. */
type Decoded = { readonly state: "finite"; readonly value: number } | { readonly state: "over" };

interface Side {
  readonly name: "left" | "right" | null;
  readonly address: MeterAddress;
  latest: { readonly reading: Decoded; readonly observedAt: string } | null;
  /** Whether `latest` came after the reading the last row showed. */
  fresh: boolean;
  omitted: number;
  timer: unknown;
  /**
   * When the side last received a reading, or the registration completed, in ms on the deadlines' clock (M8); null
   * before either. The connection's clock starts at 0, so 0 is a time like any other.
   */
  since: number | null;
}

const TAPS: ReadonlySet<string> = new Set(Object.values(LEVEL_TAPS).flatMap((taps) => Object.keys(taps)));
const POINTS = ["cue", "oscillator"] as const;
const ENGINES = ["input-insert", "output-insert"] as const;
const BANDS = ["1", "2", "3"] as const;

const refused = (message: string): ResultError => ({ code: "invalid_input", message });

/** The selection the arguments make, checked before discovery: one target, its tokens from the closed lists. */
function targetOf(request: MeterRequest): Target | ResultError {
  const given = (name: string) => request.arguments.get(name);
  const text = (name: string) => (typeof given(name) === "string" ? (given(name) as string) : undefined);
  const channelText = text("channel");
  const channel = numberOf(channelText);
  if (channelText !== undefined && channel === undefined) return refused("--channel takes a channel number.");
  if (request.kind === "level") {
    const named = ["channel", "bus", "point"].filter((name) => given(name) !== undefined);
    if (named.length !== 1) return refused("Give exactly one of --channel, --bus or --point.");
    const tap = text("tap");
    if (named[0] === "point") {
      if (tap !== undefined) return refused("--point takes no --tap.");
      const point = text("point") as string;
      if (!(POINTS as readonly string[]).includes(point)) return refused(`--point takes ${alternatives(POINTS)}.`);
      return { point };
    }
    if (tap === undefined) return refused(`--${named[0]} needs --tap.`);
    if (!TAPS.has(tap)) return refused(`--tap takes ${alternatives([...TAPS])}.`);
    if (named[0] === "channel") return { channel: channel as number, tap };
    const bus = text("bus") as string;
    if (!(METER_BUSES as readonly string[]).includes(bus)) return refused(`--bus takes ${alternatives(METER_BUSES)}.`);
    return { bus, tap };
  }
  const named = ["channel", "engine"].filter((name) => given(name) !== undefined);
  if (named.length !== 1) return refused("Give exactly one of --channel or --engine.");
  const band = text("band");
  if (named[0] === "channel") {
    if (band !== undefined) return refused("--channel takes no --band.");
    const processor = text("processor");
    if (processor === undefined) return refused("--channel needs --processor.");
    if (!(METER_PROCESSORS as readonly string[]).includes(processor)) return refused(`--processor takes ${alternatives(METER_PROCESSORS)}.`);
    return { channel: channel as number, processor };
  }
  if (given("processor") !== undefined) return refused("--engine takes no --processor.");
  const engine = text("engine") as string;
  if (!(ENGINES as readonly string[]).includes(engine)) return refused(`--engine takes ${alternatives(ENGINES)}.`);
  if (engine === "input-insert") return band === undefined ? { engine } : refused("--engine input-insert takes no --band.");
  if (band === undefined || !(BANDS as readonly string[]).includes(band)) return refused(`--engine output-insert needs --band ${BANDS.join("|")}.`);
  return { engine, band: Number(band) };
}

/** The point of `target` on `model`, or why there is none: urx-device's catalog decides (F10-M-A). */
function pointOf(model: string, target: Target): MeterPoint | MeterRefusal {
  if ("tap" in target) return "channel" in target ? channelLevelPoint(model, target.channel, target.tap) : busLevelPoint(model, target.bus, target.tap);
  if ("point" in target) return pointLevel(target.point);
  if ("processor" in target) return channelReductionPoint(model, target.channel, target.processor);
  return engineReductionPoint(target.engine, "band" in target ? target.band : undefined);
}

/** The point as people read it. */
function whereOf(target: Target): string {
  if ("tap" in target) return "channel" in target ? `channel ${target.channel} ${target.tap}` : `bus ${target.bus} ${target.tap}`;
  if ("point" in target) return `point ${target.point}`;
  if ("processor" in target) return `channel ${target.channel} ${target.processor} reduction`;
  return "band" in target ? `engine ${target.engine} band ${target.band}` : `engine ${target.engine}`;
}

/** A receipt time in milliseconds since the epoch, as O5's UTC ISO 8601. */
const isoOf = (receivedAtMs: string): string => new Date(Number(receivedAtMs)).toISOString();

/** Runs one meter watch and returns its exit code: on its own connection, or the console's (`within`). */
export async function runMeter(io: MeterIo, request: MeterRequest, json: boolean, within: ConsoleCommand = {}): Promise<number> {
  const command = `meter ${request.kind} watch`;
  const { held } = within;
  const run = within.run ?? new CommandRun(io.diagnostics, io.interruption);
  const { intervalMs, deadlineMs } = io.meterTiming ?? { intervalMs: METER_INTERVAL_MS, deadlineMs: METER_DEADLINE_MS };
  const unit = request.kind === "level" ? "dBFS" : "dB";
  const decode = (raw: string): Decoded | undefined => {
    if (request.kind === "level") return decodeMeterLevel(raw);
    const value = decodeMeterReduction(raw);
    return value === undefined ? undefined : { state: "finite", value };
  };

  const parsed = targetOf(request);
  const target = "code" in parsed ? null : parsed;
  const where = target === null ? command : whereOf(target);
  if ("code" in parsed) run.stop(parsed);
  // A point every model's catalog refuses as invalid, such as a channel no model has, is refused before discovery (C12).
  else if (MODELS.every((model) => pointOf(model, parsed) === "invalid_input")) run.stop(refused(`${where} is no meter point.`));

  // Set inside the connection callback, which TypeScript cannot follow.
  let device = null as VerifiedDevice | null;
  let sides: Side[] = [];
  let watching = false;

  const deviceId = request.arguments.get("device");
  if (target !== null) {
    await onConnection(run, { ...io, ...(held === undefined ? {} : { held }) }, typeof deviceId === "string" ? deviceId : undefined, async (connected) => {
      device = connected.device;
      if (run.first() !== null) return;
      const point = pointOf(connected.device.model, target);
      // Some model has the point, or it would have been refused before discovery: the connected model lacks it.
      if (typeof point === "string") {
        run.stop({ code: "unsupported_operation", message: `This ${connected.device.model} has no ${where} meter.` });
        return;
      }
      const { connection, notifications } = connected.opened;
      const transport = new AddonTransport(connection, notifications);
      const operation = transport.createOperation();
      await run.note("execution", "started");
      const executing = run.mark();
      // A stop while the stage was noted, a Ctrl+C or a failed standard error, leaves `watch` to start no subscription.
      sides = point.shape === "mono" ? [side(null, point.address)] : [side("left", point.left), side("right", point.right)];
      const stopped = (error: unknown, registering = false) => {
        const failed = operationFailureOf(error);
        if (failed === undefined) {
          run.stop({ code: "internal_error", message: "An internal error occurred." });
          return;
        }
        if (failed.code !== run.interruption.stopped) run.stop(operationFailure(failed as OperationFailure));
        if (failed.later !== undefined) run.stop(laterFailure(failed.later));
        // What a failed registration's own cleanup could not undo is reported beside it once (K10, E3); a release's
        // own failure is that release's, which its progress repeats.
        const cleanup = registering ? cleanupFailureOf(failed.progress) : undefined;
        if (cleanup !== undefined && (cleanup.code !== failed.later?.code || cleanup.phase !== failed.later?.phase)) run.stop(laterFailure(cleanup));
      };
      await watch(run, io, json, command, { id: connected.device.id, model: connected.device.model }, target, where, unit, sides, decode, intervalMs, deadlineMs, transport, connected.opened.ended, () => connection.monotonicNowMs(), operation, stopped, () => {
        watching = true;
      });
      operation.finish();
      await run.ended("execution", executing);
    });
  }

  const deviceJson = device === null ? null : { id: device.id, model: device.model };
  const counts = countsOf(sides);
  return run.finish(io.stdout, json, command, () => ({
    data: { mode: "execute", device: deviceJson, target, reading: null, omitted_total: counts },
    human: watching ? `${where}: watch ended; omitted in total: ${countsText(sides)}\n` : null,
  }));
}

function side(name: Side["name"], address: MeterAddress): Side {
  return { name, address, latest: null, fresh: false, omitted: 0, timer: undefined, since: null };
}

/** The omissions so far (O15): `{value}` for a mono point, `{left, right}` for a stereo one; zeros before any reading. */
function countsOf(sides: readonly Side[]): Record<string, number> {
  if (sides.length === 2) return { left: sides[0]?.omitted ?? 0, right: sides[1]?.omitted ?? 0 };
  return { value: sides[0]?.omitted ?? 0 };
}

const countsText = (sides: readonly Side[]): string => (sides.length === 2 ? `left ${sides[0]?.omitted ?? 0}, right ${sides[1]?.omitted ?? 0}` : `${sides[0]?.omitted ?? 0}`);

/** A reading's O6 fields with its time (O5, O10). */
function readingJson(unit: string, latest: NonNullable<Side["latest"]>): Record<string, unknown> {
  const { reading, observedAt } = latest;
  return { value: reading.state === "finite" ? reading.value : null, state: reading.state, unit, observed_at: observedAt };
}

const readingText = (unit: string, latest: NonNullable<Side["latest"]>): string =>
  `${latest.reading.state === "over" ? "over" : `${latest.reading.value} ${unit}`} (observed ${latest.observedAt})`;

/**
 * Subscribes to the point, writes its rows until Ctrl+C, a reception gap, an
 * invalid reading, an output failure or the connection's own end stops it,
 * then writes the last row every side has a new reading for, and releases the
 * subscription while the connection lasts.
 */
async function watch(
  run: CommandRun,
  io: MeterIo,
  json: boolean,
  command: string,
  device: { readonly id: string; readonly model: string },
  target: Target,
  where: string,
  unit: string,
  sides: Side[],
  decode: (raw: string) => Decoded | undefined,
  intervalMs: number,
  deadlineMs: number,
  transport: AddonTransport,
  connectionEnd: ConnectionEnd,
  monotonicNow: () => unknown,
  operation: ReturnType<AddonTransport["createOperation"]>,
  stopped: (error: unknown, registering?: boolean) => void,
  started: () => void,
): Promise<void> {
  // A time the connection's clock cannot give ends the watch: no deadline can be judged without one (K33).
  const clock = io.meterTiming?.clock ?? connectionClock(monotonicNow, () => stop({ code: "internal_error", message: "An internal error occurred." }));
  let ending = false;
  let end: () => void = () => {};
  const ended = new Promise<void>((resolve) => (end = resolve));
  let writing: Promise<void> | null = null;
  let lastRowAt: number | null = null;
  let rowTimer: ReturnType<typeof setTimeout> | undefined;
  let broken = false;
  const stop = (error: ResultError | null) => {
    if (error !== null) run.stop(error);
    if (ending) return;
    ending = true;
    for (const each of sides) clock.clearTimeout(each.timer);
    clearTimeout(rowTimer);
    end();
  };
  run.interruption.onInterrupt((cause) => {
    operation.cancel(cause);
    stop(null);
  });
  // A connection that ends of itself ends the watch with its cause at once: meter silence is no proof of a lost
  // connection, and an actual loss keeps its own cause (M8, E2).
  // While the registration is unanswered its own outcome reports an end, such as one its cleanup's failure made, and
  // once the watch is ending for another cause the release does: neither is a stop of the end's own.
  let lostWith: CauseCode | null = null;
  let registering = false;
  const lose = (cause: CauseCode) => {
    if (ending || registering) return;
    lostWith = cause;
    stop(failure(cause));
  };
  const unwatch = connectionEnd.onEnded(lose);

  const row = (): string => {
    const shown = sides.map((each) => each.latest as NonNullable<Side["latest"]>);
    if (json) {
      const reading = sides.length === 2 ? { components: { left: readingJson(unit, shown[0] as NonNullable<Side["latest"]>), right: readingJson(unit, shown[1] as NonNullable<Side["latest"]>) } } : readingJson(unit, shown[0] as NonNullable<Side["latest"]>);
      return jsonLine({ type: "observation", command, data: { mode: "execute", device, target, reading, omitted_total: countsOf(sides) }, error: null });
    }
    if (sides.length === 2) return `${where}: left ${readingText(unit, shown[0] as NonNullable<Side["latest"]>)}, right ${readingText(unit, shown[1] as NonNullable<Side["latest"]>)}; omitted so far: ${countsText(sides)}\n`;
    const only = shown[0] as NonNullable<Side["latest"]>;
    return `${where}: ${only.reading.state === "over" ? "over" : `${only.reading.value} ${unit}`} (observed ${only.observedAt}; omitted so far: ${countsText(sides)})\n`;
  };

  // A row goes out when output is free, every side has a reading newer than the last row's, and the interval has passed.
  const emit = () => {
    if (writing !== null || broken || !sides.every((each) => each.fresh)) return;
    const wait = lastRowAt === null ? 0 : lastRowAt + intervalMs - performance.now();
    if (wait > 0) {
      if (rowTimer === undefined && !ending) rowTimer = setTimeout(() => ((rowTimer = undefined), emit()), wait);
      return;
    }
    // The row's counts are those at the start of its output (O15).
    const text = row();
    for (const each of sides) each.fresh = false;
    lastRowAt = performance.now();
    writing = (async () => {
      const written = await run.interruption.race(writeWithDeadline(io.stdout, text));
      writing = null;
      if (written === ABANDONED) return;
      if (written !== null) {
        broken = true;
        run.outputFailed(written);
        stop(null);
        return;
      }
      if (!ending) emit();
    })();
  };

  const gap = () => stop({ code: "meter_timeout", message: sides.some((each) => each.latest === null) ? "The meter's first readings did not arrive within 3 seconds." : "A meter side received nothing for 3 seconds." });
  // A side's deadline is 3 seconds from its last receipt (or the registration's end), whenever JavaScript handled it.
  // When its timer runs, every reading the connection received before that moment is handed over first, whatever
  // batches it comes in (K12); the verdict then compares the side's last receipt with the moment the timer ran, and a
  // side that received one in time is rescheduled.
  const arm = (each: Side) => {
    clock.clearTimeout(each.timer);
    if (each.since === null) return;
    each.timer = clock.setTimeout(due, Math.max(0, each.since + deadlineMs - clock.now()));
  };
  const due = () => {
    if (ending) return;
    const ran = clock.now();
    void transport.notificationsAdopted().then(() => {
      if (ending) return;
      if (sides.some((each) => each.since !== null && ran - each.since >= deadlineMs)) gap();
      else for (const each of sides) arm(each);
    });
  };
  const deliver = (routed: RoutedNotification) => {
    if (ending) return;
    const { notification } = routed;
    if (notification.kind !== "meter") return;
    // Another point's reading is not this watch's and refreshes no deadline.
    const at = sides.find((each) => each.address.meterId === notification.meterId && each.address.x === notification.x);
    if (at === undefined) return;
    // A reading that arrives after a side's deadline passed is not adopted: that side's gap ended the watch, even
    // where its timer has not run yet (M8).
    const received = clock.receipt(routed.receivedMonotonicMs);
    if (sides.some((each) => each.since !== null && received - each.since >= deadlineMs)) {
      gap();
      return;
    }
    const reading = decode(notification.value);
    if (reading === undefined) {
      stop({ code: "invalid_response", message: `The device sent a ${where} reading outside the meter's range.` });
      return;
    }
    if (at.fresh) at.omitted += 1;
    at.latest = { reading, observedAt: isoOf(routed.receivedAtMs) };
    at.fresh = true;
    at.since = received;
    arm(at);
    emit();
  };

  let subscription: ReturnType<AddonTransport["prepareMeterSubscription"]> | null = null;
  try {
    // No subscription starts once the command has stopped, as after a Ctrl+C or a failed standard error (U5).
    if (run.first() === null && !ending) {
      subscription = transport.prepareMeterSubscription(
        sides.map((each) => each.address),
        operation,
        deliver,
      );
      const activating = subscription;
      // A failed activation has released what it registered (K10); its own cleanup's failure goes beside it. Its
      // release, which sends nothing then, ends its route and frees its token's name; its outcome is not this watch's.
      registering = true;
      const activated = await run.interruption
        .race(
          activating.activate().catch((error: unknown) => {
            subscription = null;
            void activating.release().catch(() => {});
            throw error;
          }),
        )
        .finally(() => (registering = false));
      // A connection that ended while the registration that succeeded was answered ends the watch now.
      if (connectionEnd.cause !== null) lose(connectionEnd.cause);
      if (activated !== ABANDONED && run.first() === null && !ending) {
        started();
        // The first readings have 3 seconds from the end of the registration (M8).
        // A side that already has a reading counts from that reading.
        const registered = clock.now();
        for (const each of sides) {
          if (each.latest !== null) continue;
          each.since = registered;
          arm(each);
        }
        await run.interruption.race(ended);
      }
    }
  } catch (error) {
    // A registration the connection's end left unsent is refused for want of the connection: that end is the cause,
    // read as the connection recorded it when its notice has not come yet.
    // Reading the recorded end tells it, which stops the watch: whether it was ending already is read before.
    const endingBefore = ending;
    const end = operationFailureOf(error)?.code === "not_connected" ? connectionEnd.known() : null;
    if (end === null) stopped(error, true);
    else if (endingBefore) run.stop(failure(end));
    else lose(end);
  }
  stop(null);
  // On the way out: the row being written, then one every side has a new reading for; a lone new side is omitted.
  if (writing !== null) await run.interruption.race(writing);
  if (!broken && !run.interruption.abandoned && sides.every((each) => each.fresh && each.latest !== null)) {
    const wait = lastRowAt === null ? 0 : lastRowAt + intervalMs - performance.now();
    if (wait > 0) await run.interruption.race(new Promise((resolve) => setTimeout(resolve, wait)));
    const text = row();
    for (const each of sides) each.fresh = false;
    const written = run.interruption.abandoned ? ABANDONED : await run.interruption.race(writeWithDeadline(io.stdout, text));
    if (written !== ABANDONED && written !== null) run.outputFailed(written);
  }
  for (const each of sides) {
    if (each.fresh) each.omitted += 1;
    each.fresh = false;
  }
  unwatch();
  // A watch the connection's end stopped has no subscription left to release.
  if (subscription !== null && !run.interruption.abandoned && lostWith === null) {
    const released = await run.interruption.race(subscription.release().then(() => null, (error: unknown) => error));
    // A release refused for want of the connection, which ended while the watch was ending, reports that end, as
    // the connection recorded it when its notice has not come yet.
    if (released !== ABANDONED && released !== null) {
      const end = operationFailureOf(released)?.code === "not_connected" ? connectionEnd.known() : null;
      if (end !== null) run.stop(failure(end));
      else stopped(released);
    }
  }
}

