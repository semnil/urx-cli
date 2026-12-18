// The harness the `urx self-test` tests share (test/cli-self-test.test.ts and
// the test/cli-self-test-*.test.ts files beside it): the built CLI run in
// process, through the addon and the production Rust transport, against a
// controlled local peer that stores each accepted write and notifies it as a
// unit does (K30); the peers a test starts and the command files it writes,
// each removed when the test finishes; and the readers of the run's records
// and of the requests the peer received. vitest runs each file on one worker,
// so the cases are spread over files that run side by side. Needs
// `pnpm build` and `pnpm build:native`.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@urx/device-control/catalog";
import { expect, onTestFinished } from "vitest";
import { startPeer, type Peer, type PeerUnit } from "./device-center-peer.js";

const dist = new URL("../dist/", import.meta.url);

/**
 * How a helper has what it made removed when the test finishes: vitest's
 * `onTestFinished`, or a concurrent test's own from its context, since vitest
 * cannot tell which of the tests running at once calls the global one.
 */
type Finished = typeof onTestFinished;

/** The peer the test running started last, until the test finishes. */
export let peer: Peer | undefined;

/** Starts a peer of `units`, closed when the test finishes. */
export async function start(units: readonly PeerUnit[], finished: Finished = onTestFinished): Promise<Peer> {
  const started = await startPeer(units);
  finished(async () => {
    if (peer === started) peer = undefined;
    await started.close();
  });
  peer = started;
  return started;
}

export function interrupts() {
  const handlers = new Set<(count: number) => void>();
  let count = 0;
  return {
    value: { subscribe: (handler: (count: number) => void) => (handlers.add(handler), () => handlers.delete(handler)) },
    send: () => {
      count += 1;
      for (const handler of [...handlers]) handler(count);
    },
  };
}

/** How long one test may take: a run over every setting of a unit takes about a second here, and several on a loaded machine. */
export const FULL_RUN_MS = 30_000;

/** The settle timing the tests run with: the peer notifies at once, so only a write it never notifies waits for the deadline. */
const TIMING = { deadlineMs: 400, windowMs: 5 };

export async function urx(args: string[], listPort: number, options: { readonly interrupts?: ReturnType<typeof interrupts>; readonly timing?: typeof TIMING } = {}) {
  const { main } = (await import(new URL("main.js", dist).href)) as typeof import("../src/main.js");
  const { BUILD_INFO } = (await import(new URL("build-info.js", dist).href)) as typeof import("../src/build-info.js");
  const chunks = { stdout: [] as string[], stderr: [] as string[] };
  const stream = (name: "stdout" | "stderr") => ({ write: (chunk: string, done: (error?: Error | null) => void) => (chunks[name].push(chunk), done(null), true) });
  const exit = await main(args, {
    stdout: stream("stdout"),
    stderr: stream("stderr"),
    build: BUILD_INFO,
    runtime: { version: process.versions.node, platform: process.platform, arch: process.arch },
    device: { interrupts: options.interrupts?.value ?? { subscribe: () => () => {} }, now: () => performance.now(), listPort, selfTestTiming: options.timing ?? TIMING },
  });
  return { exit, stdout: chunks.stdout.join(""), stderr: chunks.stderr.join("") };
}

export const LOCK = "/vd/parameters/895:0:0";
const records = (text: string) => text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, any>);
export const result = (text: string) => records(text).at(-1) as Record<string, any>;
/** The parameters written, in order, by `paramId:x:y`. */
export const writesOf = (requests: readonly string[]) => requests.filter((request) => request.endsWith("?operation=value")).map((request) => (/parameters\/([0-9]+:[0-9]+:[0-9]+)/.exec(request) as RegExpExecArray)[1] as string);
export const readsOf = (requests: readonly string[]) => requests.filter((request) => / get \/vd\/parameters\//.test(request)).map((request) => (/parameters\/([0-9]+:[0-9]+:[0-9]+)/.exec(request) as RegExpExecArray)[1] as string);

/** The keys the run's second write back (ST-31) wrote, in order: its last writes, the rewrite phase's count of them. */
export function rewritten(record: Record<string, any>, writes: readonly { readonly key: string }[]): string[] {
  const count = (record.data.phases as { phase: string; writes: number }[]).find((phase) => phase.phase === "rewrite")?.writes ?? 0;
  return count === 0 ? [] : writes.slice(-count).map((write) => write.key);
}

interface ItemRecord {
  readonly setting: string;
  readonly target: Record<string, string | number>;
  readonly class: string;
  readonly captured: unknown;
  readonly planned: unknown;
  readonly test_read: unknown;
  readonly restore_read: unknown;
  readonly final_read: unknown;
  readonly rewrite_read: unknown;
  readonly stored: unknown;
  readonly verdict: string | null;
}
export const itemsOf = (record: Record<string, any>) => record.data.items as ItemRecord[];
export const itemOf = (record: Record<string, any>, setting: string, target: Record<string, string | number>) =>
  itemsOf(record).find((item) => item.setting === setting && JSON.stringify(item.target) === JSON.stringify(target));

/** Starts a peer of one unit of `model` that stores and notifies each accepted write, with the Console Lock off, closed when the test finishes. */
export async function unit(model: Model, parameters: Record<string, number | string>, settings: Partial<PeerUnit> = {}, finished: Finished = onTestFinished) {
  const writes: { key: string; value: number | string | undefined }[] = [];
  // The peer's own map of what the unit holds, live.
  let state: ReadonlyMap<string, number | string> = new Map();
  const peer = await start(
    [
      {
        id: "<id-a>",
        model,
        firmware: "1.5.0.1",
        notifyWrites: true,
        defaultValue: 0,
        ...settings,
        parameters: { ...parameters, "895:0:0": 0, ...settings.parameters },
        onWrite: (key, value, parameters) => {
          writes.push({ key, value });
          state = parameters;
          settings.onWrite?.(key, value, parameters);
        },
      },
    ],
    finished,
  );
  return { peer, writes, state: () => state };
}

/** Whether every value the unit holds is the one it held before the run; a routing source is written tagged, which a read takes untagged. */
export function expectAsRead(state: ReadonlyMap<string, number | string>, values: Readonly<Record<string, number | string>>) {
  const untagged = (value: number | string) => (Number(value) >= 2 ** 31 && Number(value) < 2 ** 32 - 1 ? Number(value) - 2 ** 31 : Number(value));
  for (const [key, value] of state) expect(typeof value === "string" ? value : untagged(value), key).toBe(typeof value === "string" ? values[key] : Number(values[key] ?? 0));
}

/** Writes `lines` to a command file in a folder of its own, removed when the test finishes, and returns its path. */
export function commandFile(lines: readonly string[], finished: Finished = onTestFinished): string {
  const folder = mkdtempSync(join(tmpdir(), "urx-self-test-"));
  finished(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "restore.urx");
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}
