// The side-effect items of `urx self-test` against the controlled peer (K30,
// ST-2): each round-tripped on its own before the other test writes, the
// items read again after those round trips (ST-35), the CUE flags and the CUE
// Mode (ST-34), HI-Z and Clip Safe (ST-37), SSMCS Morphing and a REV-X Room
// Size (ST-28), what their write backs change natively, and the notifications
// after an item's final read. Needs `pnpm build` and `pnpm build:native`.

import { FX_RETURN_RULES, type FxParameterRule } from "@urx/device-control/catalog";
import { describe, expect, it, vi } from "vitest";
import { SIDE_EFFECT_PARAMETERS, SIDE_EFFECT_SETTINGS, SILENCE_SETTINGS } from "../src/self-test-classes.js";
import type { Peer } from "./device-center-peer.js";
import { fullUnit, keyOf, keysOf, otherRaw } from "./self-test-fixture.js";
import { FULL_RUN_MS, LOCK, commandFile, expectAsRead, interrupts, itemOf, itemsOf, readsOf, result, rewritten, unit, urx, writesOf } from "./self-test-harness.js";

describe("side-effect items (ST-2)", { timeout: FULL_RUN_MS }, () => {
  it("round-trips a side-effect item on its own, and the final write back restores what it changed natively", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    const { peer, state, writes } = await unit("URX22", values, { writeEffects: { [`/vd/parameters/${link}`]: { [pan]: 0 } } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    // The link's own two writes follow each other, before the pan's test write.
    const keys = writes.map((write) => write.key);
    const linkWrites = keys.flatMap((key, index) => (key === link ? [index] : []));
    expect(linkWrites.length).toBe(3);
    expect(linkWrites[1]).toBe((linkWrites[0] as number) + 1);
    expect(keys.indexOf(pan)).toBeGreaterThan(linkWrites[1] as number);
    expect(String(state().get(pan))).toBe("10");
    expect(String(state().get(link))).toBe("0");
  });

  it("reads each item to test again after the side-effect round trips, which can change one with no notification (ST-35)", async () => {
    const values = fullUnit("URX22");
    // STEREO's EQ type round trip turns its EQ on, with no notification, as the unit was measured to do.
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const on = keyOf("URX22", "bus.eq.on", { bus: "stereo" }) as string;
    values[on] = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => {
        if (key === type) (parameters as Map<string, number | string>).set(on, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { timing: { deadlineMs: 300, windowMs: 5 } });
    const record = result(run.stdout);
    // Read On after the round trips, already its test value: its test write is the Off first read, which it changes, then
    // its write back writes Off again.
    expect(itemOf(record, "bus.eq.on", { bus: "stereo" })).toMatchObject({ verdict: "round_tripped", planned: false, test_read: false, restore_read: false });
    expect(writes.filter((write) => write.key === on).map((write) => Number(write.value))).toEqual([0, 0]);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expect(run.exit).toBe(0);
    expectAsRead(state(), values);
    await peer.close();
    // Its read after the round trips refused: unread, not tested, and not known since, so written back with the others.
    const refused = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => {
        if (key === type) (parameters as Map<string, number | string>).set(on, 1);
      },
      readSequences: { [`/vd/parameters/${on}`]: [null, { code: 404 }, null] },
    });
    const again = result((await urx(["self-test", "--json"], refused.peer.listPort, { timing: { deadlineMs: 300, windowMs: 5 } })).stdout);
    expect(itemOf(again, "bus.eq.on", { bus: "stereo" })).toMatchObject({ verdict: "unread", test_read: null, restore_read: false, final_read: false, rewrite_read: null });
    expect(refused.writes.filter((write) => write.key === on).map((write) => Number(write.value))).toEqual([0]);
    expect(again.data).toMatchObject({ restored: true, restore_lines: [] });
  });

  it("round-trips each CUE flag and the CUE Mode on their own, as a CUE turned on clears others (ST-34)", async () => {
    const values = fullUnit("URX22");
    // The unit's CUE rules, with no notification of a cleared flag: a CUE turned on clears the other group's cues, under
    // Last CUE also the others of its own group, and a CUE Mode change clears every cue.
    const input = [...keysOf("URX22", ["channel.cue"]), keyOf("URX22", "bus.cue", { bus: "fx-1" }) as string, keyOf("URX22", "bus.cue", { bus: "fx-2" }) as string];
    const output = ["stereo", "mix-1", "mix-2", "stream"].map((bus) => keyOf("URX22", "bus.cue", { bus }) as string);
    const mode = keyOf("URX22", "cue.mode", {}) as string;
    const { peer, state } = await unit("URX22", values, {
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        if (key === mode) for (const each of [...input, ...output]) held.set(each, 0);
        const group = input.includes(key) ? input : output.includes(key) ? output : undefined;
        if (group === undefined || Number(value) !== 1) return;
        const last = Number(held.get(mode) ?? 0) === 1;
        for (const each of [...(group === input ? output : input), ...(last ? group.filter((other) => other !== key) : [])]) held.set(each, 0);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    const cues = itemsOf(record).filter((item) => ["channel.cue", "bus.cue", "cue.mode"].includes(item.setting));
    expect(cues.length).toBe(input.length + output.length + 1);
    for (const item of cues) expect(item, `${item.setting} ${JSON.stringify(item.target)}`).toMatchObject({ class: "side_effect", verdict: "round_tripped" });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expect(run.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("lists an item whose read after the side-effect round trips was refused when a stop comes then, and tests none at its test value (ST-35)", async () => {
    const values = fullUnit("URX22");
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const on = keyOf("URX22", "bus.eq.on", { bus: "stereo" }) as string;
    values[on] = 0;
    const turningOn = { onWrite: (key: string, _value: unknown, parameters: ReadonlyMap<string, number | string>) => key === type && (parameters as Map<string, number | string>).set(on, 1) };
    // Its read after the round trips refused, and a Console Lock once that read is answered: it holds On, and a line puts Off back.
    let reads = 0;
    const refused = await unit("URX22", values, {
      ...turningOn,
      readSequences: { [`/vd/parameters/${on}`]: [null, { code: 404 }, null] },
      holdIf: (method, key) => {
        if (method === "get" && key === on && ++reads === 2) queueMicrotask(() => refused.peer.notify("<id-a>", LOCK, 1));
        return false;
      },
    });
    const stopped = result((await urx(["self-test", "--json"], refused.peer.listPort)).stdout);
    expect(reads).toBe(2);
    expect(Number(refused.state().get(on))).toBe(1);
    expect((stopped.data.restore_lines as string[]).filter((line) => line.startsWith("bus eq on set --bus=stereo "))).toEqual(["bus eq on set --bus=stereo --value=off"]);
    await refused.peer.close();
    // Read Off after the round trips, then notified On before its test write, which the unit ignores: its test write is the
    // Off first read, not an On that changes nothing.
    let after = 0;
    let onWrites = 0;
    const notified = await unit("URX22", values, {
      storeWrite: (path, value) => (path.endsWith(`/${on}`) && Number(value) === 1 && ++onWrites > 0 ? null : undefined),
      onRead: (key, parameters) => {
        if (key !== on || ++after !== 2) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set(on, 1);
          notified.peer.notify("<id-a>", `/vd/parameters/${on}`, 1);
        });
      },
    });
    const run = await urx(["self-test", "--json"], notified.peer.listPort);
    const record = result(run.stdout);
    expect(itemOf(record, "bus.eq.on", { bus: "stereo" })).toMatchObject({ verdict: "round_tripped", planned: false, test_read: false, restore_read: false });
    expect(notified.writes.filter((write) => write.key === on).map((write) => Number(write.value))).toEqual([0, 0]);
    expect(onWrites).toBe(0);
  });

  it("lists every item not read again yet when a stop comes during the reads after the side-effect round trips (ST-35)", async () => {
    const values = fullUnit("URX22");
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const on = keyOf("URX22", "bus.eq.on", { bus: "stereo" }) as string;
    values[on] = 0;
    // The STEREO EQ type's round trip turns its EQ on with no notification; at the read of the EQ On after the round trips,
    // the Console Lock is notified before that read is answered.
    let reads = 0;
    const box: { peer?: Peer } = {};
    const made = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => key === type && (parameters as Map<string, number | string>).set(on, 1),
      holdIf: (method, key) => {
        if (method !== "get" || key !== on || ++reads !== 2) return false;
        box.peer?.notify("<id-a>", LOCK, 1);
        setTimeout(() => box.peer?.answerHeld(), 150);
        return true;
      },
    });
    box.peer = made.peer;
    const record = result((await urx(["self-test", "--json"], made.peer.listPort)).stdout);
    expect(reads).toBe(2);
    expect(Number(made.state().get(on))).toBe(1);
    expect(record.data.restored).toBe(false);
    const lines = record.data.restore_lines as string[];
    // The item whose read was under way, and every item after it not read again, as first read: none was tested.
    expect(lines).toContain("bus eq on set --bus=stereo --value=off");
    expect(lines).toContain("bus peq band on set --bus=stereo --band=low --value=off");
    expect(writesOf(made.peer.requests).filter((key) => key === keyOf("URX22", "bus.peq.band.on", { bus: "stereo", band: "low" }))).toEqual([]);
  });

  it("lists every item to test when a stop comes during the side-effect round trips, after one wrote anything (ST-35)", async () => {
    const values = fullUnit("URX22");
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const on = keyOf("URX22", "bus.eq.on", { bus: "stereo" }) as string;
    values[on] = 0;
    // The STEREO EQ type's round trip turns its EQ on with no notification.
    const path = `/vd/parameters/${type}`;
    let typeWrites = 0;
    let readsAtWriteBack: number | undefined;
    const { peer, state } = await unit("URX22", values, {
      unnotified: [path],
      onWrite: (key, value, parameters) => {
        if (key !== type) return;
        (parameters as Map<string, number | string>).set(on, 1);
        typeWrites += 1;
        if (typeWrites === 1) peer.notify("<id-a>", path, value);
        if (typeWrites === 2) {
          readsAtWriteBack = readsOf(peer.requests).length;
          vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
        }
      },
    });
    let run: Awaited<ReturnType<typeof urx>>;
    try {
      const pending = urx(["self-test", "--json"], peer.listPort);
      // Keep the write-back deadline frozen until the lock arrives and the type notification wakes the wait.
      await vi.waitUntil(() => vi.isFakeTimers() && vi.getTimerCount() > 0, { interval: 0, timeout: FULL_RUN_MS });
      peer.notify("<id-a>", LOCK, 1);
      peer.notify("<id-a>", path, state().get(type));
      run = await pending;
    } finally {
      vi.useRealTimers();
    }
    const record = result(run.stdout);
    expect(typeWrites).toBe(2);
    expect(readsOf(peer.requests).length).toBe(readsAtWriteBack);
    expect(Number(state().get(on))).toBe(1);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(record.data.restored).toBe(false);
    const lines = record.data.restore_lines as string[];
    expect(lines).toContain("bus eq on set --bus=stereo --value=off");
    expect(lines).toContain("bus peq band on set --bus=stereo --band=low --value=off");
  });

  it("lists an item not read again after a Ctrl+C when a Console Lock stops the write backs, and none when they finish (ST-32, ST-35)", async () => {
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const band = keyOf("URX22", "bus.peq.band.on", { bus: "stereo", band: "low" }) as string;
    const line = "bus peq band on set --bus=stereo --band=low --value=off";
    for (const lock of [true, false]) {
      const values = { ...fullUnit("URX22"), [band]: 0 };
      // The STEREO EQ type's round trip turns its low band on with no notification; Ctrl+C at its write back, and a Console
      // Lock at the next write.
      const signal = interrupts();
      let typeWrites = 0;
      let after = -1;
      const box: { peer?: Peer } = {};
      const made = await unit("URX22", values, {
        onWrite: (key, _value, parameters) => {
          if (after >= 0 && ++after === 2 && lock) queueMicrotask(() => box.peer?.notify("<id-a>", LOCK, 1));
          if (key !== type) return;
          (parameters as Map<string, number | string>).set(band, 1);
          if (++typeWrites === 2) {
            after = 0;
            signal.send();
          }
        },
      });
      box.peer = made.peer;
      const record = result((await urx(["self-test", "--json"], made.peer.listPort, { interrupts: signal })).stdout);
      const lines = record.data.restore_lines as string[];
      // A band neither tested nor changed is never written: the mark of a Ctrl+C asks for no write back.
      const high = keyOf("URX22", "bus.peq.band.on", { bus: "stereo", band: "high" }) as string;
      expect(made.writes.filter((write) => write.key === high), String(lock)).toEqual([]);
      if (lock) {
        expect(Number(made.state().get(band)), "lock").toBe(1);
        expect(lines, "lock").toContain(line);
      } else {
        expect(Number(made.state().get(band)), "no lock").toBe(0);
        expect(lines, "no lock").toEqual([]);
      }
      await made.peer.close();
    }
  });

  it("keeps what it knew of the items to test when the first side-effect write is refused whole and a stop comes then (ST-35)", async () => {
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const values = fullUnit("URX22");
    const box: { peer?: Peer } = {};
    const made = await unit("URX22", values, {
      writeResponses: { [`/vd/parameters/${link}`]: 400 },
      holdIf: (method, key) => {
        if (method === "post" && key === link) box.peer?.notify("<id-a>", LOCK, 1);
        return false;
      },
    });
    box.peer = made.peer;
    const record = result((await urx(["self-test", "--json"], made.peer.listPort)).stdout);
    const lines = record.data.restore_lines as string[];
    // Only the floored levels and gains: nothing the refused write could have changed.
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((each) => /^(output level|bus fader|input gain|source gain) set /.test(each))).toBe(true);
    await made.peer.close();
  });

  it("writes a level at its lowest value though notified there already, and writes it back last (ST-35)", async () => {
    // The phones level reads 5, then, once its notifications are registered, is set to 0 and notified, before the run's
    // silence write.
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    let held: Map<string, number | string> | undefined;
    const { peer, state, writes } = await unit("URX22", values, {
      onRead: (_key, parameters) => {
        held ??= parameters as Map<string, number | string>;
      },
      holdIf: (method, key) => {
        if (method === "regist" && key === "725:0:0") {
          setTimeout(() => {
            held?.set("725:0:0", 0);
            peer?.notify("<id-a>", "/vd/parameters/725:0:0", 0);
          }, 0);
        }
        return false;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    // Its silence write is its lowest value, which it holds, and only its write back is the 5 first read.
    expect(writes.filter((write) => write.key === "725:0:0").map((write) => Number(write.value))).toEqual([0, 50]);
    expect(itemOf(result(run.stdout), "output.level", { output: "phones-1" })).toMatchObject({ verdict: "round_tripped", test_read: { value: 0 } });
    expectAsRead(state(), values);
  });

  it("keeps an item whose reread was refused not known through a write back the unit takes but does not apply", async () => {
    const values = fullUnit("URX22");
    const type = keyOf("URX22", "bus.eq.type", { bus: "stereo" }) as string;
    const on = keyOf("URX22", "bus.eq.on", { bus: "stereo" }) as string;
    values[on] = 0;
    // Its type's round trip turns it On, its reread is refused, its write back of Off is accepted and ignored, and a
    // Console Lock comes at the run's next request.
    let armed = false;
    const { peer, state } = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => {
        if (key === type) (parameters as Map<string, number | string>).set(on, 1);
        if (key === on) armed = true;
      },
      storeWrite: (path) => (path.endsWith(`/${on}`) ? null : undefined),
      readSequences: { [`/vd/parameters/${on}`]: [null, { code: 404 }, null] },
      holdIf: () => {
        if (armed) peer?.notify("<id-a>", LOCK, 1);
        armed = false;
        return false;
      },
    });
    const record = result((await urx(["self-test", "--json"], peer.listPort)).stdout);
    expect(Number(state().get(on))).toBe(1);
    expect(itemOf(record, "bus.eq.on", { bus: "stereo" })?.verdict).toBe("unconfirmed");
    expect((record.data.restore_lines as string[]).filter((line) => line.startsWith("bus eq on set --bus=stereo "))).toEqual(["bus eq on set --bus=stereo --value=off"]);
  });

  it.each([
    ["channel 2 cued, Mix CUE", "channel.cue", { channel: 2 }, 0],
    ["channel 2 cued, Last CUE", "channel.cue", { channel: 2 }, 1],
    ["MIX 1 cued, Mix CUE", "bus.cue", { bus: "mix-1" }, 0],
  ] as const)("reads a CUE setting another CUE write may have cleared again first, and lists every CUE setting not known after a stop, %s (ST-36)", async (label, setting, target, cueMode) => {
    const input = [...keysOf("URX22", ["channel.cue"]), keyOf("URX22", "bus.cue", { bus: "fx-1" }) as string, keyOf("URX22", "bus.cue", { bus: "fx-2" }) as string];
    const output = ["stereo", "mix-1", "mix-2", "stream"].map((bus) => keyOf("URX22", "bus.cue", { bus }) as string);
    const mode = keyOf("URX22", "cue.mode", {}) as string;
    const cued = [keyOf("URX22", setting, target) as string];
    // The unit's CUE rules, with no notification of a cleared flag, as in the test above; a Console Lock at the run's next
    // request once the write `lockAfter` names is answered.
    const scenario = async (cued: readonly string[], cueMode: number, lockAfter?: (key: string, value: number) => boolean) => {
      const values = fullUnit("URX22");
      for (const key of cued) values[key] = 1;
      values[mode] = cueMode;
      let armed = false;
      let locked = false;
      const { peer, state } = await unit("URX22", values, {
        onWrite: (key, value, parameters) => {
          const held = parameters as Map<string, number | string>;
          if (key === mode) for (const each of [...input, ...output]) held.set(each, 0);
          const group = input.includes(key) ? input : output.includes(key) ? output : undefined;
          if (group !== undefined && Number(value) === 1) {
            const last = Number(held.get(mode) ?? 0) === 1;
            for (const each of [...(group === input ? output : input), ...(last ? group.filter((other) => other !== key) : [])]) held.set(each, 0);
          }
          // Once: the restore lines run later are not stopped.
          if (!locked && lockAfter?.(key, Number(value)) === true) armed = locked = true;
        },
        holdIf: () => {
          if (armed) peer?.notify("<id-a>", LOCK, 1);
          armed = false;
          return false;
        },
      });
      return { values, peer, state };
    };
    // Run through: no finding, and the cues as first read.
    const through = await scenario(cued, cueMode);
    const run = await urx(["self-test", "--json"], through.peer.listPort);
    const record = result(run.stdout);
    const cues = itemsOf(record).filter((item) => ["channel.cue", "bus.cue", "cue.mode"].includes(item.setting));
    expect(cues.filter((item) => item.verdict !== "round_tripped").map((item) => `${item.setting} ${JSON.stringify(item.target)} ${item.verdict}`), label).toEqual([]);
    expect(run.exit, label).toBe(0);
    expectAsRead(through.state(), through.values);
    await through.peer.close();
    // Stopped once the CUE Mode's test write is answered, which clears every cue: its lines, run in order once unlocked,
    // put the mode and the cues back.
    const stopped = await scenario(cued, cueMode, (key) => key === mode);
    const locked = result((await urx(["self-test", "--json"], stopped.peer.listPort)).stdout);
    const lines = (locked.data.restore_lines as string[]).filter((line) => line.startsWith("channel cue ") || line.startsWith("bus cue ") || line.startsWith("cue mode "));
    expect(lines[0], label).toMatch(/^cue mode set /);
    expect(lines.length, label).toBe(input.length + output.length + 1);
    (stopped.peer as Peer).notify("<id-a>", LOCK, 0);
    expect((await urx(["run", commandFile(lines)], stopped.peer.listPort)).exit, label).toBe(0);
    for (const key of [...input, ...output, mode]) expect(Number(stopped.state().get(key)), `${label} ${key}`).toBe(Number(stopped.values[key] ?? 0));
    await stopped.peer.close();
    // Stopped once the CUE Mode's write back is answered, before the first switch's read: the mode, read after its write
    // back, gets no line, and every switch, cleared by it, gets one that puts it back.
    const early = await scenario(cued, cueMode, (key, value) => key === mode && value === cueMode);
    const earlyLines = ((result((await urx(["self-test", "--json"], early.peer.listPort)).stdout).data.restore_lines as string[]).filter((line) => line.startsWith("channel cue ") || line.startsWith("bus cue ") || line.startsWith("cue mode ")));
    expect(earlyLines.length, label).toBe(input.length + output.length);
    (early.peer as Peer).notify("<id-a>", LOCK, 0);
    expect((await urx(["run", commandFile(earlyLines)], early.peer.listPort)).exit, label).toBe(0);
    for (const key of [...input, ...output, mode]) expect(Number(early.state().get(key)), `${label} early ${key}`).toBe(Number(early.values[key] ?? 0));
    await early.peer.close();
    // Stopped once a cued switch is written On again: the CUE Mode, written back already, gets no line, and the lines keep
    // that switch On.
    const back = await scenario(cued, cueMode, (key, value) => cued.includes(key) && value === 1);
    const backLines = ((result((await urx(["self-test", "--json"], back.peer.listPort)).stdout).data.restore_lines as string[]).filter((line) => line.startsWith("channel cue ") || line.startsWith("bus cue ") || line.startsWith("cue mode ")));
    expect(backLines.some((line) => line.startsWith("cue mode ")), label).toBe(false);
    (back.peer as Peer).notify("<id-a>", LOCK, 0);
    expect((await urx(["run", commandFile(backLines)], back.peer.listPort)).exit, label).toBe(0);
    for (const key of [...input, ...output, mode]) expect(Number(back.state().get(key)), `${label} back ${key}`).toBe(Number(back.values[key] ?? 0));
    await back.peer.close();
  });

  it("counts in a dry run the reads made before the test writes and before each CUE round trip but the first", async () => {
    const { peer } = await unit("URX22", fullUnit("URX22"));
    const dry = result((await urx(["self-test", "--dry-run", "--json"], peer.listPort)).stdout);
    const wet = result((await urx(["self-test", "--json"], peer.listPort)).stdout);
    const reads = (record: ReturnType<typeof result>, phase: string) => (record.data.phases as { phase: string; reads: number }[]).find((each) => each.phase === phase)?.reads;
    for (const phase of ["side_effects", "test"]) expect(reads(dry, phase), phase).toBe(reads(wet, phase));
  });

  it("round-trips an input's HI-Z and Clip Safe on their own, as each can change the input's gain (ST-37)", async () => {
    const values = fullUnit("URX44V");
    const { peer, state, writes } = await unit("URX44V", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    for (const [setting, target] of [
      ["input.hi-z", { input: 3 }],
      ["input.clip-safe", { input: 1 }],
    ] as const) {
      expect(itemOf(record, setting, target), setting).toMatchObject({ class: "side_effect", verdict: "round_tripped" });
      const key = keyOf("URX44V", setting, target) as string;
      const at = writes.flatMap((write, index) => (write.key === key ? [index] : []));
      // Its test write and its write back follow each other, with no other write between them; the restore writes it
      // back once more, as every written item, before the input gains are written back from their lowest value.
      expect(at, setting).toHaveLength(3);
      expect(at[1], setting).toBe((at[0] as number) + 1);
      const gain = keyOf("URX44V", "input.gain", { input: 1 }) as string;
      expect(at[2], setting).toBeLessThan(writes.map((write) => write.key).lastIndexOf(gain));
    }
    expectAsRead(state(), values);
  });

  it("round-trips SSMCS Morphing and a REV-X Room Size on their own, before the settings they change are tested (ST-28)", async () => {
    const values = fullUnit("URX22");
    const morphing = keyOf("URX22", "channel.ssmcs.morphing", { channel: 1 }) as string;
    const q = keyOf("URX22", "channel.ssmcs.sidechain.q", { channel: 1 }) as string;
    const moved = otherRaw("URX22", "channel.ssmcs.sidechain.q", { channel: 1 }, values[q] as number) as number;
    const fx: FxParameterRule = FX_RETURN_RULES["bus.fx.parameter"];
    const rev = fx.effects["rev-x-hall"];
    const room = `${fx.buses["fx-1"]?.array}:0:${rev?.parameters["room-size"]?.slot}`;
    const time = `${fx.buses["fx-1"]?.array}:0:${rev?.parameters["reverb-time"]?.slot}`;
    // Every Morphing write moves the sidechain Q, as the unit rewrites what Morphing drives.
    const { peer, state, writes } = await unit("URX22", values, { writeEffects: { [`/vd/parameters/${morphing}`]: { [q]: moved } } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(itemsOf(record).filter((item) => !["round_tripped", "excluded", "not_applicable", null].includes(item.verdict)).map((item) => `${item.setting} ${JSON.stringify(item.target)} ${item.verdict}`)).toEqual([]);
    expect(run.exit).toBe(0);
    for (const [key, setting, target] of [
      [morphing, "channel.ssmcs.morphing", { channel: 1 }],
      [room, "bus.fx.parameter", { bus: "fx-1", effect: "rev-x-hall", parameter: "room-size" }],
    ] as const) {
      expect(itemOf(record, setting, target)?.class, setting).toBe("side_effect");
      const at = writes.flatMap((write, index) => (write.key === key ? [index] : []));
      // Its test write and its write back follow each other.
      expect(at[1], setting).toBe((at[0] as number) + 1);
    }
    const keys = writes.map((write) => write.key);
    expect(keys.indexOf(q)).toBeGreaterThan(keys.indexOf(morphing) + 1);
    expect(keys.indexOf(time)).toBeGreaterThan(keys.indexOf(room) + 1);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
    expect(SIDE_EFFECT_SETTINGS.has("channel.ssmcs.morphing")).toBe(true);
    expect(SIDE_EFFECT_PARAMETERS.has("room-size")).toBe(true);
  });

  it("writes back a setting a side-effect write changed natively, when Ctrl+C comes before its test write (ST-32)", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    const signal = interrupts();
    let linkWrites = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      writeEffects: { [`/vd/parameters/${link}`]: { [pan]: 0 } },
      // Ctrl+C once the link has been written and written back, before the pan's own test write.
      onWrite: (key) => {
        if (key === link && ++linkWrites === 2) signal.send();
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect(run.exit).toBe(130);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "interrupted" });
    // No test write after the Ctrl+C; the pan's only write is its write back.
    expect(writes.filter((write) => write.key === pan).map((write) => String(write.value))).toEqual(["10"]);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: null, restore_read: { value: 10 } });
    expectAsRead(state(), values);
  });

  it("writes back once more a setting a later write back changed natively, after the run wrote everything back (ST-31)", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), "725:0:0": 50, [pan]: 10 };
    // Every write of the phones level centres channel 1's pan: its last one comes after the pan's write back.
    const { peer, state, writes } = await unit("URX22", values, { writeEffects: { "/vd/parameters/725:0:0": { [pan]: 0 } } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "round_tripped", rewrite_read: { value: 10 }, final_read: { value: 10 } });
    expect(rewritten(record, writes)).toEqual([pan]);
    expect((record.data.phases as { phase: string; reads: number; writes: number }[]).find((phase) => phase.phase === "rewrite")).toMatchObject({ writes: 1, reads: 1 });
    // Every item is read once more after the second write back, as after the first.
    const verify = (record.data.phases as { phase: string; reads: number }[]).find((phase) => phase.phase === "verify");
    expect(verify?.reads).toBe(2 * itemsOf(record).filter((item) => item.final_read !== null).length);
    expectAsRead(state(), values);
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toContain("\nrewrite: 1 writes, 1 reads\n");
  });

  it("takes a setting notified after its write back but read at the end as it was read as written back", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), "725:0:0": 50, [pan]: 10 };
    let levelWrites = 0;
    const { peer, state } = await unit("URX22", values, {
      // At the phones level's write back, after the pan's: the pan is notified at 0 and then at 10 again.
      onWrite: (key, _value, parameters) => {
        if (key !== "725:0:0" || ++levelWrites !== 2) return;
        const held = parameters as Map<string, number | string>;
        held.set(pan, 0);
        peer?.notify("<id-a>", `/vd/parameters/${pan}`, 0);
        held.set(pan, 10);
        peer?.notify("<id-a>", `/vd/parameters/${pan}`, 10);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(levelWrites).toBe(2);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "round_tripped", final_read: { value: 10, state: "finite" } });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    // One read of every item it can write back, after the last write back.
    const verify = (record.data.phases as { phase: string; reads: number; writes: number }[]).find((phase) => phase.phase === "verify");
    expect(verify).toMatchObject({ writes: 0 });
    expect(verify?.reads).toBe(itemsOf(record).filter((item) => item.final_read !== null).length);
    expectAsRead(state(), values);
  });

  it("takes a notification after an item's final read over that read, and writes the item back once more", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [pan]: 10 };
    // The pan's reads: the capture, after the side-effect round trips, after its test write, after its write back, then its
    // final read; once that read is answered, the unit centres the pan and notifies it.
    let panReads = 0;
    const { peer } = await unit("URX22", values, {
      onRead: (key, parameters) => {
        if (key !== pan || ++panReads !== 5) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set(pan, 0);
          peer?.notify("<id-a>", `/vd/parameters/${pan}`, 0);
        });
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    // The sixth read follows its second write back, and the seventh is the read of every item after it.
    expect(panReads).toBe(7);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "round_tripped", final_read: { value: 10, state: "finite" }, rewrite_read: { value: 10 } });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
  });

  it("stops between two second write backs at a Console Lock, and reports the run not restored", async () => {
    const first = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const second = keyOf("URX22", "channel.pan", { channel: 2 }) as string;
    const values = { ...fullUnit("URX22"), [first]: 10, [second]: 10 };
    // After each pan's final read, the unit centres it and notifies it; a Console Lock once the first pan's second write
    // back is answered, at the run's next request.
    const reads = new Map<string, number>();
    let armed = false;
    let writesBack = 0;
    const { peer } = await unit("URX22", values, {
      onRead: (key, parameters) => {
        if (key !== first && key !== second) return;
        reads.set(key, (reads.get(key) ?? 0) + 1);
        if (reads.get(key) !== 5) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set(key, 0);
          peer?.notify("<id-a>", `/vd/parameters/${key}`, 0);
        });
      },
      onWrite: (key, value) => {
        if ((key === first || key === second) && Number(value) === 10 && ++writesBack === 3) armed = true;
      },
      holdIf: () => {
        if (armed) peer?.notify("<id-a>", LOCK, 1);
        armed = false;
        return false;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(record.data.restored).toBe(false);
    // The first pan is written back once more; the second is not, and keeps its line.
    expect(itemOf(record, "channel.pan", { channel: 1 })?.rewrite_read).toEqual({ value: 10, state: "finite", unit: null });
    expect(record.data.restore_lines).toContain("channel pan set --channel=2 --value=10");
  });

  it("takes a notification back to the value first read after an item's final read as written back", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), "725:0:0": 50, [pan]: 10 };
    // The phones level's write back centres the pan without a notification; after the pan's final read, the unit puts
    // it back to 10 and notifies it.
    let levelWrites = 0;
    let panReads = 0;
    const { peer, state } = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => {
        if (key === "725:0:0" && ++levelWrites === 2) (parameters as Map<string, number | string>).set(pan, 0);
      },
      onRead: (key, parameters) => {
        if (key !== pan || ++panReads !== 5) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set(pan, 10);
          peer?.notify("<id-a>", `/vd/parameters/${pan}`, 10);
        });
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "round_tripped", final_read: { value: 0, state: "finite" } });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("decides an item after a stop by the latest notification of it", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), "725:0:0": 50, [pan]: 10 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    const signal = interrupts();
    const counts = new Map<string, number>();
    let unsilenced = 0;
    const { peer } = await unit("URX22", values, {
      // At the first level's write back, after the pan's: the pan is notified at 0, then at 10; Ctrl+C at the second.
      onWrite: (key, _value, parameters) => {
        counts.set(key, (counts.get(key) ?? 0) + 1);
        if (!silence.has(key) || counts.get(key) !== 2) return;
        unsilenced += 1;
        if (unsilenced === 2) signal.send();
        if (unsilenced !== 1) return;
        const held = parameters as Map<string, number | string>;
        held.set(pan, 0);
        peer?.notify("<id-a>", `/vd/parameters/${pan}`, 0);
        held.set(pan, 10);
        peer?.notify("<id-a>", `/vd/parameters/${pan}`, 10);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect(run.exit).toBe(130);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("round_tripped");
    expect((record.data.restore_lines as string[]).some((line) => line.startsWith("channel pan set "))).toBe(false);
  });

  for (const [label, key, setting, target] of [
    ["an FX-return REV-X time, decoded by its Room Size", "681:0:7", "bus.fx.parameter", { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" }],
    ["an Insert-FX parameter", "697:0:9", "channel.insert-fx.parameter", { channel: 1, effect: "clean", parameter: "bass" }],
  ] as const) {
    it(`decodes a notification of ${label} after its final read`, async () => {
      const values = fullUnit("URX22");
      const captured = values[key] as number;
      expect(captured).toBeDefined();
      for (const back of [true, false]) {
        // After the item's final read, the unit moves it one step and notifies it, then, or not, moves it back and notifies that.
        let reads = 0;
        const { peer } = await unit("URX22", values, {
          onRead: (read, parameters) => {
            if (read !== key || ++reads !== 5) return;
            queueMicrotask(() => {
              const held = parameters as Map<string, number | string>;
              held.set(key, captured + 1);
              peer?.notify("<id-a>", `/vd/parameters/${key}`, captured + 1);
              if (!back) return;
              held.set(key, captured);
              peer?.notify("<id-a>", `/vd/parameters/${key}`, captured);
            });
          },
        });
        const run = await urx(["self-test", "--json"], peer.listPort);
        const record = result(run.stdout);
        // Decoded as changed, the item is written back once more, read a sixth time, and a seventh with every item after it.
        expect(reads, `${label} ${back}`).toBe(back ? 5 : 7);
        expect(itemOf(record, setting, target)?.verdict, `${label} ${back}`).toBe("round_tripped");
        expect(itemOf(record, setting, target)?.rewrite_read === null, `${label} ${back}`).toBe(back);
        expect(run.exit, `${label} ${back}`).toBe(0);
        await peer.close();
      }
    });
  }

  it("tells a name's text from a preset index of the same digits in a notification after its final read", async () => {
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    for (const [notified, again] of [
      ["3", false],
      [3, true],
    ] as const) {
      // The name reads the text "3"; after its final read, the unit notifies the text "3", or the preset index 3.
      let reads = 0;
      const { peer } = await unit("URX22", { ...fullUnit("URX22"), [name]: "3" }, {
        onRead: (read) => {
          if (read !== name || ++reads !== 5) return;
          queueMicrotask(() => peer?.notify("<id-a>", `/vd/parameters/${name}`, notified));
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(reads).toBe(again ? 7 : 5);
      expect(itemOf(result(run.stdout), "channel.name", { channel: 1 })?.rewrite_read === null, `${typeof notified}`).toBe(!again);
      await peer.close();
    }
  });

  it("finds at the end a setting the unit changed without a notification, and writes it back once more", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), "725:0:0": 50, [pan]: 10 };
    let levelWrites = 0;
    const { peer, state } = await unit("URX22", values, {
      // Each run's write back of the phones level centres the pan, with no notification.
      onWrite: (key, _value, parameters) => {
        if (key === "725:0:0" && ++levelWrites % 2 === 0) (parameters as Map<string, number | string>).set(pan, 0);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "round_tripped", rewrite_read: { value: 10 }, final_read: { value: 10, state: "finite" } });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expect(String(state().get(pan))).toBe("10");
  });
});
