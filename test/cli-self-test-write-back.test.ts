// The write backs at the end of `urx self-test` against the controlled peer
// (K30): the second write back of what the final read finds changed (ST-31),
// a final read the unit refuses, a run stopped before it reads every item
// back, a write back read as another value twice, and the levels floored
// first and written back last. Needs `pnpm build` and `pnpm build:native`.

import { describe, expect, it } from "vitest";
import { SIDE_EFFECT_SETTINGS, SILENCE_SETTINGS } from "../src/self-test-classes.js";
import { fullUnit, keyOf, keysOf, undecodable } from "./self-test-fixture.js";
import { FULL_RUN_MS, LOCK, commandFile, expectAsRead, itemOf, itemsOf, readsOf, result, rewritten, unit, urx, writesOf } from "./self-test-harness.js";

describe("the verdicts of a self-test", { timeout: FULL_RUN_MS }, () => {
  it("writes a write back read as another value back once more, alone, and reports it as restore_mismatch (ST-31)", async () => {
    const values = fullUnit("URX22");
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    // The pan takes its test write; its write back stores 5; its second write back is taken.
    let panWrites = 0;
    const storeWrite = (path: string) => (path.endsWith(`/${pan}`) && ++panWrites === 2 ? 5 : undefined);
    const { peer, state, writes } = await unit("URX22", values, { storeWrite });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toBeNull();
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    // Its final read follows its second write back: every item is read once more after the second write backs.
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "restore_mismatch", restore_read: { value: 5 }, rewrite_read: { value: 10 }, final_read: { value: 10 } });
    expect(rewritten(record, writes)).toEqual([pan]);
    expectAsRead(state(), values);
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toContain("\nrewrite: 0 writes, 0 reads\n");
  });

  it("finds, reading everything once more, an item a second write back changed without a notification, and lists it", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    // The link's write back stores On; its second write back is taken, and centres the pan with no notification.
    let linkWrites = 0;
    const { peer, writes } = await unit("URX22", values, {
      storeWrite: (path) => (path.endsWith(`/${link}`) && ++linkWrites === 3 ? 1 : undefined),
      onWrite: (key, _value, parameters) => {
        if (key === link && linkWrites === 4) (parameters as Map<string, number | string>).set(pan, 0);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(rewritten(record, writes)).toEqual([link]);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "not_restored", final_read: { value: 0 } });
    expect(record.data).toMatchObject({ restored: false, restore_lines: ["channel pan set --channel=1 --value=10"] });
  });

  it("takes an item whose read at the end the unit refuses as not known, writes it back once more, and lists it", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    for (const [label, model, key, setting, target, value, from, line, again] of [
      // Its capture, read after the side-effect round trips, test read and read after its write back, then every read refused:
      // at the end, after its second write back, and after that.
      ["a pan", "URX22", pan, "channel.pan", { channel: 1 }, 10, 4, "channel pan set --channel=1 --value=10", 1],
      // A name held as a preset, never written: its capture, then its read at the end refused.
      ["a name held as a preset", "URX22", name, "channel.name", { channel: 1 }, 3, 1, null, 0],
      // A selection written back as stored: its capture, its read as stored, its read after the side-effect round trips, its
      // test read and its read after its write back.
      ["a value written back as stored", "URX22", "762:0:0", "panel.stereo-selection", {}, 512, 5, null, 1],
    ] as const) {
      const sequence = [...Array.from({ length: from }, () => null), { code: 404 }];
      const { peer } = await unit(model, { ...fullUnit(model), [key]: value }, { readSequences: { [`/vd/parameters/${key}`]: sequence } });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit, label).toBe(6);
      const record = result(run.stdout);
      expect(itemOf(record, setting, target), label).toMatchObject({ verdict: "unconfirmed", final_read: null });
      expect(record.data.restored, label).toBe(false);
      const listed = (record.data.left_without_line as { setting: string }[]).map((item) => item.setting);
      if (line === null) expect(listed, label).toEqual([setting]);
      else expect([record.data.restore_lines, listed], label).toEqual([[line], []]);
      expect((record.data.phases as { phase: string; writes: number }[]).find((phase) => phase.phase === "rewrite")?.writes, label).toBe(again);
      await peer.close();
    }
    // The human output says the item was not read at the end.
    const sequence = [null, null, null, null, { code: 404 }];
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [pan]: 10 }, { readSequences: { [`/vd/parameters/${pan}`]: sequence } });
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toMatch(/\nchannel pan \(channel 1\): unconfirmed, read [^\n]*, not read at the end\n/);
  });

  it("takes an item whose read at the end the unit refuses as unconfirmed, though its first write back read as another value", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    for (const [label, key, setting, target, value, stored, reads] of [
      // Its capture, read after the side-effect round trips, test read, read after its write back (5), read at the end (5), and
      // read after its second write back (10), then refused; or refused from its read after its second write back on.
      ["a pan read back after its second write back", pan, "channel.pan", { channel: 1 }, 10, 5, 6],
      ["a pan refused after its second write back", pan, "channel.pan", { channel: 1 }, 10, 5, 5],
      // A selection written back as stored, its first write back stored as raw 257 (a stereo channel's right side): its
      // capture, its read as stored and its read after the side-effect round trips come first.
      ["a value written back as stored", "762:0:0", "panel.stereo-selection", {}, 512, 257, 7],
    ] as const) {
      // Its first write back stores another value; its second is taken as written.
      let writes = 0;
      const { peer } = await unit("URX22", { ...fullUnit("URX22"), [key]: value }, {
        storeWrite: (path) => (path.endsWith(`/${key}`) && ++writes === 2 ? stored : undefined),
        readSequences: { [`/vd/parameters/${key}`]: [...Array.from({ length: reads }, () => null), { code: 404 }] },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit, label).toBe(6);
      const record = result(run.stdout);
      const item = itemOf(record, setting, target);
      expect(item, label).toMatchObject({ verdict: "unconfirmed", final_read: null });
      // The first write back's other value stays in its read after it.
      expect(JSON.stringify(item?.restore_read), label).not.toBe(JSON.stringify(item?.captured));
      expect((record.data.counts as Record<string, number>).unconfirmed, label).toBe(1);
      expect(record.data.restored, label).toBe(false);
      await peer.close();
    }
  });

  it("takes an item whose read at the end the unit refuses as not known, even where the unit notified its value first read after that", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    // Its capture, read after the side-effect round trips, test read and read after its write back; its read at the end
    // refused, as the unit notifies its value first read.
    let reads = 0;
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [pan]: 10 }, {
      readSequences: { [`/vd/parameters/${pan}`]: [null, null, null, null, { code: 404 }] },
      onRead: (key) => {
        if (key === pan && ++reads === 5) queueMicrotask(() => peer?.notify("<id-a>", `/vd/parameters/${pan}`, 10));
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "unconfirmed", final_read: null });
    expect(record.data).toMatchObject({ restored: false, restore_lines: ["channel pan set --channel=1 --value=10"] });
  });

  it("takes a notification during the prerequisite read of a second write back as not standing for a read the unit refuses", async () => {
    // The REV-X Hall Reverb Time of FX 1: its writes not notified, its reads after its test read refused, and its second
    // write back stored as another value. Its value first read is notified while the effect selection read before that
    // second write back is held, the first pass finding which read that is.
    const time = "681:0:7";
    const type = keyOf("URX22", "bus.fx.type", { bus: "fx-1" }) as string;
    const values = fullUnit("URX22");
    const captured = values[time] as number;
    const scenario = async (holdAt: number) => {
      let typeReads = 0;
      let timeWrites = 0;
      let before = -1;
      const { peer, state } = await unit("URX22", values, {
        unnotified: [`/vd/parameters/${time}`],
        readSequences: { [`/vd/parameters/${time}`]: [null, null, null, { code: 404 }] },
        storeWrite: (path) => (path.endsWith(`/${time}`) && ++timeWrites === 3 ? captured + 1 : undefined),
        onWrite: (key) => {
          if (key === time && timeWrites === 3) before = typeReads;
        },
        holdIf: (method, key) => {
          if (method !== "get" || key !== type || ++typeReads !== holdAt) return false;
          setTimeout(() => {
            peer?.notify("<id-a>", `/vd/parameters/${time}`, captured);
            setTimeout(() => peer?.answerHeld(), 100);
          }, 0);
          return true;
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      const held = state().get(time);
      await peer.close();
      return { before, timeWrites, held, run };
    };
    const first = await scenario(-1);
    expect(first.timeWrites).toBe(3);
    const second = await scenario(first.before);
    expect([second.before, second.timeWrites, second.held]).toEqual([first.before, 3, captured + 1]);
    expect(second.run.exit).toBe(6);
    const record = result(second.run.stdout);
    expect(itemOf(record, "bus.fx.parameter", { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" })?.verdict).toBe("unconfirmed");
    expect(record.data).toMatchObject({ restored: false, restore_lines: ["bus fx parameter set --bus=fx-1 --effect=rev-x-hall --parameter=reverb-time --value=0.103"] });
  }, 60_000);

  it("reports a run that stops before it reads every item back at the end as not restored, in the result and the human output", async () => {
    // The link's second write back centres the pan with no notification and the unit locks: no item is read after it.
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const scenario = async (args: string[]) => {
      const values = fullUnit("URX22");
      values[pan] = 10;
      let linkWrites = 0;
      // The lock comes at the run's next request after that write back, which it sends only once it has its answer.
      let armed = false;
      const { peer } = await unit("URX22", values, {
        storeWrite: (path) => (path.endsWith(`/${link}`) && ++linkWrites === 3 ? 1 : undefined),
        onWrite: (key, _value, parameters) => {
          if (key !== link || linkWrites !== 4) return;
          (parameters as Map<string, number | string>).set(pan, 0);
          armed = true;
        },
        holdIf: () => {
          if (armed) peer?.notify("<id-a>", LOCK, 1);
          armed = false;
          return false;
        },
      });
      const run = await urx(args, peer.listPort);
      await peer.close();
      return run;
    };
    const run = await scenario(["self-test", "--json"]);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(record.data).toMatchObject({ restored: false });
    const human = await scenario(["self-test"]);
    expect(human.stdout).toMatch(/; it stopped before it read every item back at the end; the run stopped\n$/);
    // The unit locks while the pan is read at the end, before the second write backs: the items after it are not read.
    let reads = 0;
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [pan]: 10 }, {
      holdIf: (method, key) => {
        if (method !== "get" || key !== pan || ++reads !== 5) return false;
        setTimeout(() => {
          peer?.notify("<id-a>", LOCK, 1);
          setTimeout(() => peer?.answerHeld(), 100);
        }, 0);
        return true;
      },
    });
    const locked = await urx(["self-test", "--json"], peer.listPort);
    expect(reads).toBe(5);
    expect(locked.exit).toBe(1);
    expect(result(locked.stdout).data).toMatchObject({ restored: false, restore_lines: [] });
  });

  it("stops at a Console Lock while the levels are written back, with nothing more written", async () => {
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    const posts = new Map<string, number>();
    let held = "";
    const { peer } = await unit("URX22", fullUnit("URX22"), {
      // The first level's write back (its second write) is held; the unit locks meanwhile.
      holdIf: (method, key) => {
        if (method !== "post" || !silence.has(key)) return false;
        posts.set(key, (posts.get(key) ?? 0) + 1);
        if (held !== "" || posts.get(key) !== 2) return false;
        held = key;
        setTimeout(() => {
          peer?.notify("<id-a>", LOCK, 1);
          setTimeout(() => peer?.answerHeld(), 100);
        }, 0);
        return true;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(held).not.toBe("");
    // Writes were accepted before the lock stopped the run: a partial success (E1).
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(record.error?.code).toBe("precondition_failed");
    expect(record.data).toMatchObject({ restored: false });
    // No other level was written back after the held one.
    expect([...posts.entries()].filter(([key, count]) => key !== held && count > 1)).toEqual([]);
  });

  it("takes an item a second write back changed without a notification as not known where its read after that is refused", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    // As above, the link's second write back centres the pan with no notification; the pan's read after it is refused.
    let linkWrites = 0;
    const { peer } = await unit("URX22", values, {
      storeWrite: (path) => (path.endsWith(`/${link}`) && ++linkWrites === 3 ? 1 : undefined),
      onWrite: (key, _value, parameters) => {
        if (key === link && linkWrites === 4) (parameters as Map<string, number | string>).set(pan, 0);
      },
      readSequences: { [`/vd/parameters/${pan}`]: [null, null, null, null, null, { code: 404 }] },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "unconfirmed", final_read: null });
    expect(record.data).toMatchObject({ restored: false, restore_lines: ["channel pan set --channel=1 --value=10"] });
  });

  it("lists the restore line of a write back read as another value twice, and exits 6", async () => {
    const values = fullUnit("URX22");
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    // The pan's write back and its second write back store 5; a later write is taken.
    let panWrites = 0;
    const storeWrite = (path: string) => (path.endsWith(`/${pan}`) && [2, 3].includes(++panWrites) ? 5 : undefined);
    const { peer, state } = await unit("URX22", values, { storeWrite });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(record.data).toMatchObject({ restored: false, restore_lines: ["channel pan set --channel=1 --value=10"] });
    expect(itemOf(record, "channel.pan", { channel: 1 })).toMatchObject({ verdict: "restore_mismatch", rewrite_read: { value: 5 } });
    expect(itemsOf(record).filter((item) => item.verdict === "restore_mismatch" || item.verdict === "not_restored")).toHaveLength(1);
    const replay = await urx(["run", commandFile(record.data.restore_lines as string[])], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
    // The same, from a unit as first read, in the human output.
    await peer.close();
    panWrites = 0;
    const again = await unit("URX22", values, { storeWrite });
    const human = await urx(["self-test"], again.peer.listPort);
    expect(human.stdout).toMatch(/\nchannel pan \(channel 1\): restore_mismatch, read [^,]+, wrote [^,]+, read back [^,]+, after the write back [^,]+, at the end [^,]+, after writing it back again [^,\n]+\n/);
  });

  it("refuses a run whose output level, bus master or input gain cannot be read, before any write", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": undecodable("URX22", "output.level", { output: "phones-1" }) };
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(record.data).toMatchObject({ refused: true, restored: true, restore_lines: [] });
    expect(itemOf(record, "output.level", { output: "phones-1" })?.verdict).toBe("unread");
    expect(writesOf(peer.requests)).toEqual([]);
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toContain("\ncheck: an output level, a bus master or an input gain could not be read; nothing was written\n");
  });

  it("writes the levels back and nothing else when one does not read back at its lowest value", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    // The phones level keeps 5 whatever is written.
    const { peer, state } = await unit("URX22", values, { storeWrite: (path) => (path.endsWith("/725:0:0") ? 50 : undefined) });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    // The levels are written back and read back, but the run stops with no read of every item at the end: not reported restored.
    expect(record.data).toMatchObject({ refused: false, restored: false, restore_lines: [] });
    // No notification follows a write the unit does not take, so the mismatch reads as unsettled (ST-10).
    expect(itemOf(record, "output.level", { output: "phones-1" })).toMatchObject({ verdict: "unsettled", test_read: { value: 5, state: "finite" } });
    // Each level written to its lowest value and back, and no other setting written.
    const writes = writesOf(peer.requests);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((key) => silence.has(key))).toBe(true);
    for (const key of new Set(writes)) expect(writes.filter((each) => each === key), key).toHaveLength(2);
    expectAsRead(state(), values);
  });

  it("writes the levels back and nothing else when one is notified above its lowest value after its read", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    // The phones level's read after its floor write is answered at its lowest value; the unit then raises it to 3 and notifies it.
    let levelReads = 0;
    const { peer } = await unit("URX22", values, {
      onRead: (key, parameters) => {
        if (key !== "725:0:0" || ++levelReads !== 2) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set("725:0:0", 30);
          peer?.notify("<id-a>", "/vd/parameters/725:0:0", 30);
        });
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(levelReads).toBeGreaterThanOrEqual(2);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    const writes = writesOf(peer.requests);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((key) => silence.has(key))).toBe(true);
  });

  for (const [label, model, read, count] of [
    ["a control's read before the Threshold's test write", "URX22", "comp-one-knob", 4],
    ["the recorder state's read before a source's test write", "URX44V", "recorder", 2],
  ] as const) {
    it(`sends no write once a floored level is notified above its lowest value during ${label}`, async () => {
      const values = { ...fullUnit(model), "725:0:0": 50 };
      const key = read === "recorder" ? ([...keysOf(model, ["recorder.state"])][0] as string) : (keyOf(model, "channel.comp.one-knob.on", { channel: 1 }) as string);
      // That read is held while the unit raises the phones level to 3 and notifies it, and answered once the notification is in.
      let reads = 0;
      let before = -1;
      const { peer, writes } = await unit(model, values, {
        holdIf: (method, at) => {
          if (method !== "get" || at !== key || ++reads !== count) return false;
          before = writes.length;
          setTimeout(() => {
            peer?.notify("<id-a>", "/vd/parameters/725:0:0", 30);
            setTimeout(() => peer?.answerHeld(), 100);
          }, 0);
          return true;
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      const record = result(run.stdout);
      expect(before, label).toBeGreaterThan(0);
      expect(record.error, label).toMatchObject({ code: "precondition_failed" });
      expect(writes.slice(before).map((write) => write.key), label).toEqual([]);
      expect(run.exit, label).toBe(6);
      expect((record.data.restore_lines as string[]).length, label).toBeGreaterThan(0);
    });
  }

  it("writes no setting whose write changes others when any setting could not be read", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [pan]: undecodable("URX22", "channel.pan", { channel: 1 }) };
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("unread");
    const sideEffects = itemsOf(record).filter((item) => item.class === "side_effect");
    expect(sideEffects.some((item) => item.verdict === "unrestorable_effect")).toBe(true);
    expect(sideEffects.every((item) => ["unrestorable_effect", "not_applicable", "excluded"].includes(item.verdict as string))).toBe(true);
    const writes = writesOf(peer.requests);
    for (const key of keysOf("URX22", SIDE_EFFECT_SETTINGS)) expect(writes, key).not.toContain(key);
    // The other settings are still tested.
    expect(itemOf(record, "channel.pan", { channel: 2 })?.verdict).toBe("round_tripped");
  });

  it("reads the recorder state before each recorder source pair write, writes none once it is not stopped, and lists the written one's restore line", async () => {
    // A pair's two tracks are written as one operation, the state read before it (F07-R-B, ST-3).
    const source = keysOf("URX44V", ["recorder.source"]);
    const recorder = [...keysOf("URX44V", ["recorder.state"])][0] as string;
    const values = { ...fullUnit("URX44V"), [recorder]: 0 };
    let started = false;
    const { peer, writes } = await unit("URX44V", values, {
      // Recording starts at the first recorder source pair's test write, with no notification.
      onWrite: (key, _value, parameters) => {
        if (started || !source.has(key)) return;
        started = true;
        (parameters as Map<string, number | string>).set(recorder, 3);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    // The first pair is written once, both its tracks, and never written back; no other is written.
    const written = writes.filter((write) => source.has(write.key)).map((write) => write.key);
    expect(written).toEqual(["736:0:0", "736:0:1"]);
    const items = itemsOf(record).filter((item) => item.setting === "recorder.source-pair");
    expect(items.filter((item) => item.verdict === "not_restored")).toHaveLength(1);
    expect(items.filter((item) => item.verdict !== "not_restored").every((item) => item.verdict === "not_applicable")).toBe(true);
    expect((record.data.restore_lines as string[]).filter((line) => line.startsWith("recorder source set "))).toHaveLength(1);
    // The capture's read, the one before the first source's test write, and the one before the second's, which reads it recording.
    expect(readsOf(peer.requests).filter((key) => key === recorder)).toHaveLength(3);
  });
});
