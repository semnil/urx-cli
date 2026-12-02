import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { settingsFile } from "../test/urxf-fixture.js";
import { ApplyCommand, fromCommandFile, runApply } from "./apply.js";
import { CommandRun } from "./command-run.js";
import type { Connected } from "./connect.js";
import { Diagnostics } from "./diagnostics.js";
import { CommandInterruption, type InterruptHandler, type Interrupts } from "./interrupts.js";
import type { OutputStream } from "./output.js";

describe("a command file line's settings path (T2)", () => {
  it.each([
    // [command file, the line's path, the path opened from C:\shows\day1]
    ["C:run.urx", "setup.urxf", "C:\\shows\\day1\\setup.urxf"],
    ["C:run.urx", "sub/setup.urxf", "C:\\shows\\day1\\sub\\setup.urxf"],
    ["C:\\shows\\day1\\run.urx", "C:setup.urxf", "C:\\shows\\day1\\setup.urxf"],
    ["D:\\shows\\day2\\run.urx", "/setup.urxf", "D:\\setup.urxf"],
    ["D:\\shows\\day2\\run.urx", "\\setup.urxf", "D:\\setup.urxf"],
    ["run.urx", "setup.urxf", "C:\\shows\\day1\\setup.urxf"],
    ["D:\\shows\\day2\\run.urx", "sub\\..\\setup.urxf", "D:\\shows\\day2\\setup.urxf"],
    ["D:\\shows\\day2\\run.urx", "C:\\other\\setup.urxf", "C:\\other\\setup.urxf"],
    ["\\\\server\\share\\day3\\run.urx", "setup.urxf", "\\\\server\\share\\day3\\setup.urxf"],
  ])("on Windows, take %s's line %s as the folder's working directory would", (commandFile, path, opened) => {
    expect(fromCommandFile(path, commandFile, "win32", "C:\\shows\\day1")).toBe(opened);
  });

  it.each([
    ["run.urx", "setup.urxf", "./setup.urxf"],
    ["/shows/day1/run.urx", "alias/../setup.urxf", "/shows/day1/alias/../setup.urxf"],
    ["shows/run.urx", "/other/setup.urxf", "/other/setup.urxf"],
  ])("elsewhere, join %s's folder and its line %s as text", (commandFile, path, opened) => {
    expect(fromCommandFile(path, commandFile, "darwin", "/unused")).toBe(opened);
  });
});

let folder: string | undefined;
afterEach(() => {
  if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
});

/** The test's own folder, made on first use. */
const own = (): string => (folder ??= mkdtempSync(join(tmpdir(), "urx-apply-unit-")));

/** Writes `bytes` to a file of its own and returns its path. */
function file(bytes: Uint8Array | string): string {
  const path = join(own(), `settings-${Math.random().toString(36).slice(2)}.urxf`);
  writeFileSync(path, bytes);
  return path;
}

const build = { appVersion: "0.1.0", appCommit: "a".repeat(40), commonVersion: "0.1.0", commonCommit: "b".repeat(40) };
const runtime = { version: "26.13.0", platform: "darwin" as const, arch: "arm64" };

/** An application's run and io, and the Ctrl+C `interrupt` sends; the addon cannot be loaded. */
function started() {
  const handlers = new Set<InterruptHandler>();
  let count = 0;
  const interrupts: Interrupts = { subscribe: (handler) => (handlers.add(handler), () => handlers.delete(handler)) };
  const interruption = new CommandInterruption(interrupts);
  const chunks: string[] = [];
  const stdout: OutputStream = { write: (chunk, done) => (chunks.push(chunk), done(null), true) };
  const stderr: OutputStream = { write: (_chunk, done) => (done(null), true) };
  const diagnostics = new Diagnostics({ stderr, verbose: false, build, runtime, now: () => 0, interruption }, "settings apply");
  const io = { stdout, diagnostics, addon: () => ({ ok: false, problem: "missing" }) as const, interruption };
  return {
    io,
    run: new CommandRun(diagnostics, interruption),
    interrupt: () => {
      count += 1;
      for (const handler of [...handlers]) handler(count);
    },
    stdout: () => chunks.join(""),
  };
}

const URX44 = { id: "<id-a>", model: "URX44" };
const missing = () => join(own(), `missing-${Math.random().toString(36).slice(2)}.urxf`);

describe("a settings file's path, refused before it is read (B2, F18-L-A)", () => {
  it("refuse an empty path or one with a NUL character, reading nothing and looking for no device", async () => {
    for (const path of ["", "settings\0.urxf"]) {
      const { io, stdout } = started();
      // The addon cannot be loaded either: that the refusal is the error shows no device was looked for.
      expect(await runApply(io, { file: path, arguments: new Map() }, true)).toBe(2);
      expect(JSON.parse(stdout())).toEqual({
        type: "result",
        command: "settings apply",
        data: { mode: "execute", device: null, steps: [], omissions: null },
        error: { code: "invalid_input", message: "The settings file path is empty or holds a NUL character." },
      });
    }
    expect(new ApplyCommand("settings.urxf", false).refusal).toBeNull();
  });

  it("refuse it on a console's held connection, which it uses for nothing but the device it names", async () => {
    const { io, run, stdout } = started();
    // A held connection with nothing to send over: a request on it would throw.
    const held = { device: URX44, opened: {} } as unknown as Connected;
    expect(await runApply(io, { file: "", arguments: new Map([["dry-run", true]]) }, true, { held, run })).toBe(2);
    expect(JSON.parse(stdout())).toMatchObject({ data: { mode: "dry_run", device: URX44, steps: [], omissions: null, unverified: [] }, error: { code: "invalid_input" } });
  });

  it("report the addon that cannot be loaded once the file is read and checked, whether or not a device is named", async () => {
    for (const named of [[], [["device", "<id-a>"]]] as [string, string][][]) {
      const { io, stdout } = started();
      expect(await runApply(io, { file: file(settingsFile("URX44")), arguments: new Map(named) }, true)).toBe(1);
      expect(JSON.parse(stdout())).toMatchObject({ data: { device: null, steps: [], omissions: null }, error: { code: "internal_error", message: "The native addon could not be loaded." } });
    }
  });
});

describe("a settings file read once (F18-F-A, F18-L-A)", () => {
  it("stop with why a file could not be opened, read or taken as a settings file", async () => {
    const cases: [string, object][] = [
      [missing(), { code: "file_error", message: "The settings file could not be opened." }],
      [file("not a settings file"), { code: "invalid_input", message: "The file is not a settings file." }],
    ];
    // A folder opens on macOS and Linux but cannot be read; Windows does not open it.
    if (process.platform !== "win32") cases.push([mkdtempSync(join(own(), "folder-")), { code: "file_error", message: "The settings file could not be read." }]);
    for (const [path, error] of cases) {
      const { run } = started();
      await new ApplyCommand(path, false).capture(run);
      expect(run.stops(), path).toEqual([error]);
    }
  });

  it("read nothing once a second Ctrl+C has stopped every wait, the first being the only stop", async () => {
    const { run, interrupt } = started();
    interrupt();
    interrupt();
    // The path names no file: had it been opened, its failure would be a stop too.
    await new ApplyCommand(missing(), false).capture(run);
    expect(run.stops().map((stop) => stop.code)).toEqual(["interrupted"]);
  });
});

describe("a planned application's result before any write (O11, O13)", () => {
  /** An application of a URX44 file (`overrides` its stored values), planned for URX44 and not yet run. */
  async function planned(dryRun: boolean, overrides: Readonly<Record<string, number>> = {}) {
    const { run } = started();
    const apply = new ApplyCommand(file(settingsFile("URX44", overrides)), dryRun);
    await apply.capture(run);
    apply.device = URX44;
    apply.plan(run, "URX44");
    expect(run.stops()).toEqual([]);
    return apply;
  }

  it("say for a person that each planned write was not sent, with the counts, where nothing was applied", async () => {
    const apply = await planned(false);
    const interrupted = { code: "interrupted", message: "Interrupted." } as const;
    const { data, human } = apply.outcome(interrupted);
    const lines = [...(human as Iterable<string>)];
    const { steps, omissions } = data as { steps: { outcome: string }[]; omissions: unknown[] };
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.every((step) => step.outcome === "not_sent")).toBe(true);
    expect(lines[0]).toBe(`settings apply: ${steps.length} writes planned from the file's CURRENT values, read for the connected URX44; the file does not record which model saved it\n`);
    expect(lines.slice(1, steps.length + 1).every((line) => line.endsWith(" not sent\n"))).toBe(true);
    expect(lines[lines.length - 1]).toBe(`settings apply: 0 accepted, 0 rejected, 0 uncertain, ${steps.length} not sent, ${omissions.length} not applied\n`);
    // Nothing was applied: a Ctrl+C keeps its own code, and another failure its cause's.
    expect([apply.exit(interrupted), apply.exit({ code: "device_rejected", message: "x" })]).toEqual([130, 4]);
  });

  it("say for a person that a dry run's preview checked none of its writes where it never started", async () => {
    const apply = await planned(true);
    const { data, human } = apply.outcome({ code: "precondition_failed", message: "The Console Lock is on." });
    const lines = [...(human as Iterable<string>)];
    const { steps, omissions } = data as { steps: unknown[]; omissions: unknown[] };
    expect(data).toMatchObject({ mode: "dry_run", unverified: [] });
    expect(lines.slice(1, steps.length + 1).every((line) => line.endsWith(" not checked; the preview stopped before it\n"))).toBe(true);
    expect(lines[lines.length - 1]).toBe(`settings apply: ${steps.length} writes, 0 checked, ${omissions.length} not applied; nothing was sent (dry run); the preview stopped\n`);
  });

  it("plan a stored value between two steps at the nearer step, and tell a person what the file requested (O10)", async () => {
    // Channel 1's compressor ratio stored as 1.02:1, between the 1:1 and 1.05:1 steps.
    const apply = await planned(false, { "36:0": 102 });
    const { data, human } = apply.outcome({ code: "interrupted", message: "Interrupted." });
    const ratio = (data as { steps: Record<string, unknown>[] }).steps.find((step) => step.setting === "channel.comp.ratio" && JSON.stringify(step.target) === '{"channel":1}');
    expect(ratio).toMatchObject({ requested: { value: 1.02, state: "finite", unit: "ratio" }, planned: { value: 1, state: "finite", unit: "ratio" }, outcome: "not_sent" });
    expect([...(human as Iterable<string>)]).toContain("channel comp ratio (channel 1): 1:1 not sent (requested 1.02:1)\n");
  });
});
