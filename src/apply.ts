// `urx settings apply <file>` (F18-M-A, F18-F-A, F18-L-A, F18-U-B, F18-R-A,
// F18-Q-A, F18-Z-A, K36, L2–L5, O11, O13): one settings file's CURRENT chunk,
// planned for the connected device's model and applied by urx-device's
// composition as one write operation under the Console Lock guard. The file
// is read once, its whole structure checked and its plan built before any
// setting write; the result lists every planned write in order with its
// outcome, and every known setting the file's values are not applied to,
// with the reason.

import { posix, win32 } from "node:path";
import { isModel, MODELS, parseUrxf, URXF_MAX_BYTES, UrxfError, type Model, type SettingId, type UrxfFault, type UrxfFile } from "@urx/device-control/catalog";
import {
  applyCurrent,
  ConsoleLockGuard,
  OperationContext,
  operationFailureOf,
  planCurrent,
  PLAN_ITEM_LIMIT,
  type ApplyResult,
  type CurrentPlan,
  type PendingEffects,
  type StepResult,
} from "@urx/device-control/operations";
import { readBounded, type BoundedRead } from "./bounded-file.js";
import { CommandRun, type Outcome } from "./command-run.js";
import { onConnection, type ConsoleCommand, type VerifiedDevice } from "./connect.js";
import { ABANDONED } from "./interrupts.js";
import { failure, laterFailure } from "./messages.js";
import { AddonTransport } from "./native/transport.js";
import { baseExitCode, EXIT, type CauseCode, type ResultError } from "./result.js";
import { settingLabel, type SettingIo, type SharedRun } from "./setting.js";
import { isSupported, sameValue, targetRuleOf, valueJson, valueText } from "./values.js";

/** What a file whose structure is refused shows, by its fault (F18-F-A): never its bytes or offsets. */
const FAULTS: Readonly<Record<UrxfFault, string>> = {
  too_large: `The settings file is larger than ${URXF_MAX_BYTES} bytes.`,
  not_urxf: "The file is not a settings file.",
  truncated: "The settings file's records are cut short or do not end with its terminator.",
  bad_block: "A chunk of the settings file has a block that is not valid.",
  bad_descriptor: "A chunk of the settings file describes a parameter that is not valid.",
  length_mismatch: "A chunk of the settings file declares lengths that do not match its contents.",
  duplicate_parameter: "A chunk of the settings file holds one parameter twice.",
  current_count: "The settings file does not hold exactly one CURRENT chunk.",
};

/** Why a file could not be read, before its structure is checked. */
function readFailure(read: Exclude<BoundedRead, Uint8Array>): ResultError {
  if (read === "too_large") return { code: "invalid_input", message: FAULTS.too_large };
  return { code: "file_error", message: read === "unopened" ? "The settings file could not be opened." : "The settings file could not be read." };
}

/** The explanation of a condition a dry run leaves unverified. */
const UNVERIFIED = "This condition depends on a write that has not been sent.";

/** A value as the result shows it (O6, O10): null where there is none. */
function present(setting: SettingId, target: object, value: unknown): unknown {
  const rule = targetRuleOf(setting, target);
  if (value === null || value === undefined) return null;
  return isSupported(rule) ? valueJson(rule, value) : value;
}

/** A value for a person. */
function shown(setting: SettingId, target: object, value: unknown): string {
  const rule = targetRuleOf(setting, target);
  return isSupported(rule) ? valueText(rule, value) : String(value);
}

/** One settings-file application: its file, captured once; its plan; its result. */
export class ApplyCommand {
  readonly command = "settings apply";
  readonly dryRun: boolean;
  /** A path that cannot name a file, refused before any device is involved (B2). */
  readonly refusal: ResultError | null;
  readonly #path: string;
  device: VerifiedDevice | null = null;
  #file: UrxfFile | null = null;
  #plan: CurrentPlan | null = null;
  #applied: ApplyResult | null = null;

  /**
   * `path` is the file as given; a command file's line takes it from that
   * file's folder (`commandFile`, T2), as `fromCommandFile` does, and a path
   * given alone from the working directory.
   */
  constructor(path: string, dryRun: boolean, commandFile?: string) {
    this.#path = commandFile === undefined ? path : fromCommandFile(path, commandFile);
    this.dryRun = dryRun;
    this.refusal = path === "" || path.includes("\0") ? { code: "invalid_input", message: "The settings file path is empty or holds a NUL character." } : null;
  }

  /**
   * Reads the file's bytes once, to at most one byte past the bound, and
   * checks the structure of every chunk (F18-F-A, F18-L-A). Nothing reads the
   * file again: the plan comes from these bytes.
   */
  async capture(run: CommandRun): Promise<void> {
    const read = await run.interruption.race(readBounded(this.#path, URXF_MAX_BYTES));
    if (read === ABANDONED) return;
    if (!(read instanceof Uint8Array)) {
      run.stop(readFailure(read));
      return;
    }
    try {
      this.#file = parseUrxf(read);
    } catch (error) {
      run.stop(error instanceof UrxfError ? { code: "invalid_input", message: FAULTS[error.fault] } : failure("internal_error"));
    }
  }

  /**
   * Stops `run` when no model's plan can be built from the captured file, as
   * when its CURRENT chunk holds a value no model takes: refused before any
   * device is looked for (C12). A file one model plans waits for the connected one.
   */
  refuseWhereNoModelPlans(run: CommandRun): void {
    const file = this.#file;
    if (file === null || run.first() !== null) return;
    const refused = (model: Model) => {
      try {
        planCurrent(file, model);
        return false;
      } catch (error) {
        return operationFailureOf(error)?.code === "invalid_input";
      }
    };
    if (MODELS.every(refused)) run.stop({ code: "invalid_input", message: `The settings file's CURRENT chunk fits no model: on each, it lacks a value the model needs, holds one the model does not take, or needs more than ${PLAN_ITEM_LIMIT} planned writes and omissions.` });
  }

  /**
   * The plan for `model`, the connected device's (F18-M-A, K36): every value
   * the model's coverage needs, decoded from CURRENT and checked, before any
   * setting write. The file's data is not kept once planned.
   */
  plan(run: CommandRun, model: string): void {
    const file = this.#file;
    this.#file = null;
    // A model this CLI does not support has already stopped the connection.
    if (file === null || run.first() !== null || !isModel(model)) return;
    try {
      this.#plan = planCurrent(file, model);
    } catch (error) {
      const operation = operationFailureOf(error);
      run.stop(
        operation?.code === "invalid_input"
          ? {
              code: "invalid_input",
              message: `The settings file's CURRENT chunk lacks a value the ${model} needs, holds one it does not take, or needs more than ${PLAN_ITEM_LIMIT} planned writes and omissions.`,
            }
          : failure("internal_error"),
      );
    }
  }

  /**
   * Applies the plan on `transport`'s connection, or previews it: one
   * context, under the Console Lock guard (the run's own for a command file's
   * line), and nothing once the command has stopped.
   */
  async execute(run: CommandRun, transport: AddonTransport, shared: SharedRun | null): Promise<void> {
    const plan = this.#plan;
    const device = this.device as VerifiedDevice;
    if (plan === null || run.first() !== null) return;
    const context = new OperationContext(transport, device.model);
    const since = run.mark();
    // A Ctrl+C reaches every operation on the connection, the lock guard's registration included (U5), while this
    // application runs; a command file's later Ctrl+C is its later line's.
    const unsubscribe = run.interruption.onInterrupt((cause) => {
      context.cancel(cause);
      transport.cancelAll(cause);
    });
    try {
      if (shared !== null) {
        const guard = await run.interruption.race(shared.guard());
        if (guard === ABANDONED || guard === null || run.first() !== null) return;
        await this.#apply(run, context, plan, guard, shared.pending);
        return;
      }
      const guard = await run.interruption.race(ConsoleLockGuard.open(context));
      if (guard === ABANDONED) return;
      if (run.first() === null) await this.#apply(run, context, plan, guard);
      // A release that fails is reported beside the application's outcome; it changes no step.
      const released = await run.interruption.race(guard.release().then(() => null, (error: unknown) => error));
      if (released !== ABANDONED && released !== null) run.stopWith(released);
    } catch (error) {
      // The guard's opening, which releases itself before it reports a failure of its own.
      run.stopWith(error, since);
    } finally {
      unsubscribe();
      context.finish();
    }
  }

  async #apply(run: CommandRun, context: OperationContext, plan: CurrentPlan, guard: ConsoleLockGuard, pending?: PendingEffects): Promise<void> {
    const since = run.mark();
    const applied = await run.interruption.race(applyCurrent(context, plan, { guard, dryRun: this.dryRun, ...(pending === undefined ? {} : { pending }) }));
    if (applied === ABANDONED) return;
    this.#applied = applied;
    // The cancellation a Ctrl+C or the console's ended input asked for is already the stop.
    const asked = (code: string) => code === run.interruption.stopped;
    // The import's own stop, a cause found after it, then the rate observation's failed release, each once (E3):
    // the release is told apart from the stop by where it failed, not by its code. The import returns once it has
    // released its rate observation, after a Ctrl+C that came meanwhile: what it met before that Ctrl+C
    // (`beforeCancel`) goes before the stops found since it started, the rest after them.
    const found = [applied.stop === null ? null : failure(applied.stop as CauseCode), applied.later === null ? null : laterFailure(applied.later)];
    run.stopInOrder(found, applied.beforeCancel, since, asked);
    if (applied.cleanup !== null) run.stop(failure(applied.cleanup as CauseCode));
  }

  /** Lets go of the plan and the outcomes once the result is written (F18-U-B): a command file's later lines do not keep them. */
  release(): void {
    this.#plan = null;
    this.#applied = null;
  }

  /** The steps as they stand: the applied ones, the plan's not sent where nothing was applied, or none without a plan (O11). */
  get steps(): readonly StepResult[] {
    return this.#applied?.steps ?? this.#plan?.steps.map((step) => ({ ...step, outcome: "not_sent" as const, error: null, unverified: [] })) ?? [];
  }

  /** The result's data and human text for the decided `error` (O9, O11, O13, F18-R-A). */
  outcome(error: ResultError | null): Outcome {
    const { device, dryRun } = this;
    const plan = this.#plan;
    const steps = this.steps;
    const data = {
      mode: dryRun ? "dry_run" : "execute",
      device: device === null ? null : { id: device.id, model: device.model },
      steps: steps.map((step) => ({
        setting: step.setting,
        target: step.target,
        component: step.component,
        requested: present(step.setting, step.target, step.requested),
        planned: present(step.setting, step.target, step.planned),
        outcome: step.outcome,
        error: step.error === null ? null : failure(step.error as CauseCode),
        // A source pair's two halves, each as sent or not and accepted or not (F07-R-B, O11).
        ...(step.steps === undefined ? {} : { steps: step.steps.map(({ component, requested, planned, outcome }) => ({ component, requested, planned, outcome: dryRun ? "not_sent" : outcome })) }),
      })),
      // Null where no complete plan was built; the whole list otherwise, kept whatever happened after.
      omissions: plan === null ? null : plan.omissions.map(({ setting, target, component, reason }) => ({ setting, target, component, reason })),
      ...(dryRun ? { unverified: steps.flatMap((step, index) => step.unverified.map((code) => ({ code, message: UNVERIFIED, step: index + 1 }))) } : {}),
    };
    return { data, human: plan === null ? null : this.#human(plan, steps, error) };
  }

  *#human(plan: CurrentPlan, steps: readonly StepResult[], error: ResultError | null): Generator<string> {
    // What became of a write of `value` (O11), a whole step's or a source pair's half's.
    const said = (value: string, outcome: string, asked: string) =>
      outcome === "accepted"
        ? `${value} accepted${asked}`
        : outcome === "rejected"
          ? `${value} rejected by the device${asked}`
          : outcome === "uncertain"
            ? `whether the device received and accepted ${value} is unknown${asked}`
            : `${value} not sent${asked}`;
    const model = (this.device as VerifiedDevice).model;
    // The steps the application began, in plan order; a dry run previewed each one before them that has no error.
    const reached = this.#applied?.reached ?? 0;
    // The file does not record the model it came from (F18-M-A).
    yield `settings apply: ${steps.length} writes planned from the file's CURRENT values, read for the connected ${model}; the file does not record which model saved it\n`;
    for (const [index, step] of steps.entries()) {
      // A step of a write of more than one required instance names its component (O11): a MIX 1/2 name's or color's instance.
      const label = step.component === null ? settingLabel(step.setting, step.target) : `${settingLabel(step.setting, step.target)} ${step.component}`;
      const asked = step.planned === null || sameValue(step.requested, step.planned) ? "" : ` (requested ${shown(step.setting, step.target, step.requested)})`;
      const value = shown(step.setting, step.target, step.planned ?? step.requested);
      // A source pair's halves, each its own line, as a write of it on its own shows them (F07-R-B, O11).
      const halves = step.steps;
      if (halves !== undefined && !(this.dryRun && (step.error !== null || index >= reached))) {
        for (const half of halves) yield this.dryRun ? `${label} ${half.component}: would send ${half.planned}\n` : `${label} ${half.component}: ${said(half.planned, half.outcome, "")}\n`;
        continue;
      }
      if (this.dryRun && step.error !== null) yield `${label}: the preview of ${value} failed (${step.error})${asked}\n`;
      else if (this.dryRun && index >= reached) yield `${label}: ${value} not checked; the preview stopped before it${asked}\n`;
      else if (this.dryRun) {
        // A value whose conversion waits on an earlier unsent write is shown as requested (O13).
        yield `${label}: would send ${value}${asked}${step.planned === null ? "; the value to send depends on a write not sent" : ""}\n`;
        for (const code of step.unverified) yield `${label}: unverified (${code}, step ${index + 1}): ${UNVERIFIED}\n`;
      } else yield `${label}: ${said(value, step.outcome, asked)}\n`;
    }
    for (const omission of plan.omissions) yield `${settingLabel(omission.setting, omission.target)}${omission.component === null ? "" : ` ${omission.component}`}: not applied (${omission.reason})\n`;
    const count = (outcome: string) => steps.filter((step) => step.outcome === outcome).length;
    const checked = steps.filter((step, index) => index < reached && step.error === null).length;
    yield this.dryRun
      ? `settings apply: ${steps.length} writes, ${checked} checked, ${plan.omissions.length} not applied; nothing was sent (dry run)${error === null ? "" : "; the preview stopped"}\n`
      : `settings apply: ${count("accepted")} accepted, ${count("rejected")} rejected, ${count("uncertain")} uncertain, ${count("not_sent")} not sent, ${plan.omissions.length} not applied\n`;
  }

  /**
   * The exit code of a failed result (E1, O11): a write accepted before the
   * failure is a partial success, a step whose acceptance is unknown is
   * uncertain, and an interruption keeps its own code.
   */
  exit(error: ResultError): number {
    const steps = this.#applied?.steps ?? [];
    // Every step accepted is no partial success: a later failure, such as a release, keeps its own code. A source pair's
    // half the unit accepted is an accepted write, though its other half failed (F07-R-B, O11).
    const accepted = steps.some((step) => step.outcome === "accepted" || (step.steps ?? []).some((half) => half.outcome === "accepted"));
    if (error.code !== "interrupted" && accepted && steps.some((step) => step.outcome !== "accepted")) return EXIT.partial;
    if (steps.some((step) => step.outcome === "uncertain")) return error.code === "interrupted" ? EXIT.interrupted : EXIT.uncertain;
    return baseExitCode(error.code);
  }
}

/**
 * The path a command file's line names, from the command file's folder (T2),
 * as the system opens that path given alone from the folder. On Windows, whose
 * paths Node resolves before opening them (`..` taken off as text), it is
 * resolved with Windows' rules against the folder of the command file as Node
 * resolves that file (`C:run.urx` from drive C's current folder): a
 * drive-relative path such as `C:setup.urxf` is taken from the folder when it
 * is on drive C, and one from the root such as `\setup.urxf` from the root of
 * the folder's drive. Elsewhere a relative path is joined to the folder as
 * text, its `..` and links left to the system to follow.
 */
export function fromCommandFile(path: string, commandFile: string, platform: string = process.platform, cwd: string = process.cwd()): string {
  if (platform === "win32") return win32.resolve(win32.dirname(win32.resolve(cwd, commandFile)), path);
  return posix.isAbsolute(path) ? path : `${posix.dirname(commandFile)}/${path}`;
}

export interface ApplyRequest {
  /** The settings file, as given: a relative path is the working directory's. */
  readonly file: string;
  /** The parsed named arguments: `--device`, `--json`, `--dry-run`, `--verbose`. */
  readonly arguments: ReadonlyMap<string, string | true>;
}

/** Runs one `settings apply` and returns its exit code: on its own connection, or the console's (`within`). */
export async function runApply(io: SettingIo, request: ApplyRequest, json: boolean, within: ConsoleCommand = {}): Promise<number> {
  const { held } = within;
  const run = within.run ?? new CommandRun(io.diagnostics, io.interruption);
  const apply = new ApplyCommand(request.file, request.arguments.has("dry-run"));
  if (apply.refusal !== null) run.stop(apply.refusal);
  // The file is read, its structure checked and its plan tried on every model before any device is involved.
  if (run.first() === null) await apply.capture(run);
  apply.refuseWhereNoModelPlans(run);
  const deviceId = request.arguments.get("device");
  await onConnection(run, { ...io, ...(held === undefined ? {} : { held }) }, typeof deviceId === "string" ? deviceId : undefined, async (connected) => {
    apply.device = connected.device;
    if (run.first() !== null) return;
    const { connection, notifications } = connected.opened;
    await run.note("execution", "started");
    const executing = run.mark();
    // The plan is the execution's first part: built for the connected model, before any request of its own.
    apply.plan(run, connected.device.model);
    await apply.execute(run, new AddonTransport(connection, notifications), null);
    await run.ended("execution", executing);
  });
  return run.finish(io.stdout, json, apply.command, (error) => apply.outcome(error), (error) => apply.exit(error));
}
