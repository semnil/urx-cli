// The verdicts of `urx self-test` against the controlled peer (K30): a
// clamped, ignored, rejected or unnotified write, the reads after each
// write's own notification, every instance of a MIX 1/2 name and color
// (ST-38), an LCD selection, a value its write cannot give back written back
// as stored (ST-29), a name held as a preset left unwritten (ST-30), the
// source pairs (ST-39), the recorder source and a setting the unit drives by
// what another reads. Needs `pnpm build` and `pnpm build:native`.

import { FX_RETURN_RULES, KNOB_RULES, settingDefinitions, type FxParameterRule } from "@urx/device-control/catalog";
import { targetsOf } from "@urx/device-control/operations";
import { describe, expect, it, vi } from "vitest";
import { SILENCE_SETTINGS } from "../src/self-test-classes.js";
import type { PeerUnit } from "./device-center-peer.js";
import { fullUnit, keyOf, keysOf } from "./self-test-fixture.js";
import { FULL_RUN_MS, LOCK, expectAsRead, itemOf, itemsOf, peer, readsOf, result, rewritten, unit, urx, writesOf } from "./self-test-harness.js";

describe("the verdicts of a self-test", { timeout: FULL_RUN_MS }, () => {
  it("reports a clamped write as a mismatch and an ignored one, which no notification follows, as unsettled; both are written back", async () => {
    const values = { ...fullUnit("URX22"), "140:0:0": 1, "139:0:0": 0 };
    // The switch ignores every write; the fader stores -5 dB for any write but 0 dB.
    const storeWrite = (path: string, value: number | string) => (path.endsWith("/140:0:0") ? null : path.endsWith("/139:0:0") && Number(value) !== 0 ? -500 : undefined);
    const { peer, state } = await unit("URX22", values, { storeWrite });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toBeNull();
    expect(itemOf(record, "channel.on", { channel: 1 })).toMatchObject({ verdict: "unsettled", test_read: true, restore_read: true });
    expect(itemOf(record, "channel.fader", { channel: 1 })).toMatchObject({ verdict: "mismatch", test_read: { value: -5, state: "finite", unit: "dB" } });
    expect(itemsOf(record).filter((item) => item.verdict === "mismatch" || item.verdict === "unsettled")).toHaveLength(2);
    expectAsRead(state(), values);
    expect(writesOf(peer.requests).filter((key) => key === "140:0:0" || key === "139:0:0")).toHaveLength(4);
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toContain("channel on (channel 1): unsettled, read on, wrote off, read back on, after the write back on");
  });

  it("reports a write the unit rejects, sends no write back for it, and exits 1", async () => {
    const { peer } = await unit("URX22", fullUnit("URX22"), { writeResponses: { "/vd/parameters/140:0:1": 404 } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.on", { channel: 2 })?.verdict).toBe("rejected");
    expect(itemOf(record, "channel.on", { channel: 1 })?.verdict).toBe("round_tripped");
    expect(writesOf(peer.requests).filter((key) => key === "140:0:1")).toEqual(["140:0:1"]);
  });

  it("reports a write whose notification never arrives as unsettled, read anyway after the deadline", async () => {
    const { peer } = await unit("URX22", fullUnit("URX22"), { unnotified: ["/vd/parameters/140:0:1"] });
    const started = performance.now();
    const run = await urx(["self-test", "--json"], peer.listPort, { timing: { deadlineMs: 150, windowMs: 5 } });
    // The test write's and the write back's reads each wait for the deadline.
    expect(performance.now() - started).toBeGreaterThanOrEqual(300);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.on", { channel: 2 })).toMatchObject({ verdict: "unsettled", test_read: true, restore_read: false });
    expect(itemsOf(record).filter((item) => item.verdict === "unsettled")).toHaveLength(1);
  });

  it("waits out a notification's deadline on a clock the system time does not move", async () => {
    const { peer } = await unit("URX22", fullUnit("URX22"), { unnotified: ["/vd/parameters/140:0:1"] });
    // The system time stands still, as when it is set back again and again; the wait still ends at its deadline.
    const stopped = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => stopped);
    let run: Awaited<ReturnType<typeof urx>> | null;
    try {
      const running = urx(["self-test", "--json"], peer.listPort, { timing: { deadlineMs: 150, windowMs: 5 } });
      run = await Promise.race([running, new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000))]);
    } finally {
      clock.mockRestore();
    }
    expect(run).not.toBeNull();
    const record = result((run as NonNullable<typeof run>).stdout);
    expect(itemOf(record, "channel.on", { channel: 2 })).toMatchObject({ verdict: "unsettled" });
  });

  it("writes a value read between its write's steps back as the unit stored it (ST-29)", async () => {
    // 0.01 dB: the input gain's write plans 0 dB for it.
    const gain = keyOf("URX22", "input.gain", { input: 1 }) as string;
    const values = { ...fullUnit("URX22"), [gain]: 1 };
    const { peer, state, writes } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(record.data).toMatchObject({ refused: false, restored: true, restore_lines: [], left_without_line: [] });
    expect(itemOf(record, "input.gain", { input: 1 })).toMatchObject({ verdict: "round_tripped", stored: [{ kind: "numeric", value: "1" }] });
    // Floored first, then written back last with the raw value read.
    expect(writes.filter((write) => write.key === gain).map((write) => String(write.value)).at(-1)).toBe("1");
    expectAsRead(state(), values);
  });

  it("reads every instance of a MIX 1/2 name and color, and writes one whose partner holds another value back as the unit stored it (ST-38)", async () => {
    // The partner of MIX 1's name and of MIX 2's color hold another value than their representative.
    const values: Record<string, number | string> = { ...fullUnit("URX22"), "584:0:1": "Partner", "586:0:3": 1 };
    const { peer, state, writes } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(run.exit).toBe(0);
    expect(record.data).toMatchObject({ refused: false, restored: true, restore_lines: [], left_without_line: [] });
    expect(itemOf(record, "bus.name", { bus: "mix-1" })).toMatchObject({ verdict: "round_tripped", stored: [{ kind: "text", value: values["584:0:0"] }, { kind: "text", value: "Partner" }] });
    expect(itemOf(record, "bus.color", { bus: "mix-2" })).toMatchObject({ verdict: "round_tripped", stored: [{ kind: "numeric", value: String(values["586:0:2"]) }, { kind: "numeric", value: "1" }] });
    // Where every instance holds the value read, the item is written back as any other.
    expect(itemOf(record, "bus.name", { bus: "mix-2" })).toMatchObject({ verdict: "round_tripped", stored: null });
    // Each instance is written its test value, then its own value back.
    expect(writes.filter((write) => write.key === "584:0:1").map((write) => String(write.value)).at(-1)).toBe("Partner");
    expect(writes.filter((write) => write.key === "586:0:3").map((write) => String(write.value)).at(-1)).toBe("1");
    expectAsRead(state(), values);
  });

  it("leaves a MIX 1/2 name unwritten where its partner alone holds a preset, and writes everything else back (ST-30, ST-38)", async () => {
    const values: Record<string, number | string> = { ...fullUnit("URX22"), "584:0:1": 3 };
    const { peer, state } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "bus.name", { bus: "mix-1" })).toMatchObject({ verdict: "unrestorable", stored: [{ kind: "text", value: values["584:0:0"] }, { kind: "numeric", value: "3" }] });
    expect(writesOf(peer.requests).filter((key) => key === "584:0:0" || key === "584:0:1")).toEqual([]);
    expect(itemOf(record, "bus.name", { bus: "mix-2" })?.verdict).toBe("round_tripped");
    expect(record.data).toMatchObject({ refused: false, restored: true, restore_lines: [], left_without_line: [] });
    expectAsRead(state(), values);
  });

  it("finds at the end a MIX 1/2 name with a preset at either instance that another write changed, and lists it with no line (ST-30, ST-38)", async () => {
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    // A preset at the representative or at the partner; the link's test write changes the other instance, with no notification.
    for (const [preset, changed] of [
      ["584:0:0", "584:0:1"],
      ["584:0:1", "584:0:0"],
    ] as const) {
      const values: Record<string, number | string> = { ...fullUnit("URX22"), [preset]: 3 };
      let linkWrites = 0;
      const made = await unit("URX22", values, {
        onWrite: (key, _value, parameters) => {
          if (key === link && ++linkWrites === 1) (parameters as Map<string, number | string>).set(changed, "Changed");
        },
      });
      const run = await urx(["self-test", "--json"], made.peer.listPort);
      const record = result(run.stdout);
      expect(writesOf(made.peer.requests).filter((key) => key === "584:0:0" || key === "584:0:1"), preset).toEqual([]);
      expect(itemOf(record, "bus.name", { bus: "mix-1" })?.verdict, preset).toBe("not_restored");
      expect(record.data.restored, preset).toBe(false);
      expect((record.data.restore_lines as string[]).filter((line) => line.startsWith("bus name set --bus=mix-1 ")), preset).toEqual([]);
      expect((record.data.left_without_line as { setting: string; target: unknown }[]).filter((each) => each.setting === "bus.name"), preset).toEqual([expect.objectContaining({ target: { bus: "mix-1" } })]);
      await made.peer.close();
    }
  });

  // The representative's read refused, or the partner's stored read, with a preset at the representative or text at both;
  // the link's test write changes the partner, or nothing does.
  it.each([
    ["the representative's read refused, text at both, nothing changed", "584:0:0", false, false],
    ["the representative's read refused, text at both, the partner changed", "584:0:0", false, true],
    ["the partner's stored read refused, a preset at the representative, nothing changed", "584:0:1", true, false],
    ["the partner's stored read refused, a preset at the representative, the partner changed", "584:0:1", true, true],
    ["the partner's stored read refused, text at both, nothing changed", "584:0:1", false, false],
    ["the partner's stored read refused, text at both, the partner changed", "584:0:1", false, true],
  ] as const)("never writes, and does not take as restored, a MIX 1/2 name not every instance of which was read at the start, %s (ST-38)", async (label, refused, preset, change) => {
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const values: Record<string, number | string> = { ...fullUnit("URX22"), ...(preset ? { "584:0:0": 3 } : {}) };
    let linkWrites = 0;
    const made = await unit("URX22", values, {
      readSequences: { [`/vd/parameters/${refused}`]: [{ code: 404 }, null] },
      onWrite: (key, _value, parameters) => {
        if (change && key === link && ++linkWrites === 1) (parameters as Map<string, number | string>).set("584:0:1", "Changed");
      },
    });
    const record = result((await urx(["self-test", "--json"], made.peer.listPort)).stdout);
    expect(record.error, label).toBeNull();
    expect(writesOf(made.peer.requests).filter((key) => key === "584:0:0" || key === "584:0:1"), label).toEqual([]);
    expect(record.data.restored, label).toBe(false);
    expect((record.data.restore_lines as string[]).filter((line) => line.startsWith("bus name set --bus=mix-1 ")), label).toEqual([]);
    expect((record.data.left_without_line as { setting: string; target: unknown }[]).filter((each) => each.setting === "bus.name"), label).toEqual([expect.objectContaining({ target: { bus: "mix-1" } })]);
    await made.peer.close();
  });

  it("reads every instance of a MIX 1/2 name and color after each write, so a partner storing another value is found (ST-38)", async () => {
    // The partner of MIX 1's color stores 5 for its test write; of MIX 2's, for its write back.
    for (const [key, write, verdict] of [
      ["586:0:1", 1, "mismatch"],
      ["586:0:3", 2, "restore_mismatch"],
    ] as const) {
      const values: Record<string, number | string> = fullUnit("URX22");
      let writes = 0;
      const made = await unit("URX22", values, { storeWrite: (path) => (path.endsWith(`/${key}`) && ++writes === write ? 5 : undefined) });
      const run = await urx(["self-test", "--json"], made.peer.listPort);
      const record = result(run.stdout);
      expect(itemOf(record, "bus.color", { bus: key === "586:0:1" ? "mix-1" : "mix-2" })?.verdict, key).toBe(verdict);
      // The second write back puts the partner back, and the end reads it so.
      expect(record.data, key).toMatchObject({ restored: true });
      expectAsRead(made.state(), values);
      await made.peer.close();
    }
  });

  it("floors only settings on a grid, at every target on every model", async () => {
    const { targetRuleOf } = await import("../src/values.js");
    for (const model of ["URX22", "URX44", "URX44V"] as const) {
      for (const setting of SILENCE_SETTINGS) {
        for (const target of targetsOf(settingDefinitions[setting].rule, model) as Record<string, string | number>[]) expect(targetRuleOf(setting, target)?.kind, `${model} ${setting} ${JSON.stringify(target)}`).toBe("grid");
      }
    }
  });

  it("tests an LCD selection that names no element, and writes it back as the unit stored it (ST-29)", async () => {
    // Raw 512 names no element (F13-L-B): the panel selection reads unmapped, which no command writes.
    const values = { ...fullUnit("URX22"), "762:0:0": 512 };
    const { peer, state } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(record.error).toBeNull();
    expect(record.data).toMatchObject({ refused: false, restored: true, restore_lines: [] });
    expect(itemOf(record, "panel.stereo-selection", {})).toMatchObject({ captured: "unmapped", verdict: "round_tripped", stored: [{ kind: "numeric", value: "512" }], restore_read: "unmapped", final_read: "unmapped" });
    expect(writesOf(peer.requests).filter((key) => key === "762:0:0")).toHaveLength(2);
    expectAsRead(state(), values);
    const human = await urx(["self-test"], peer.listPort);
    expect(human.stdout).toMatch(/\ncheck: [0-9]+ items to write, 1 of them to write back as the unit stores them, 0 with side effects not to write, 0 not to write: names held as presets and source pairs their own write cannot give back\n/);
    const dry = await urx(["self-test", "--dry-run"], peer.listPort);
    expect(dry.exit).toBe(0);
    expect(dry.stdout).toContain("; nothing is written (dry run)");
    expect(dry.stdout).toMatch(/\ncheck: [0-9]+ items to write, 1 of them to write back as the unit stores them, /);
  });

  it("tests an LCD selection with the next element the model's selection names, wrapping from the last bus (F13-L-B)", async () => {
    // URX22: CH 1 is raw 0, CH 9/10 right raw 263, FX 1 raw 768 and MIX 2 raw 1282: a stereo side goes on to the first bus,
    // and the last bus wraps to the first mono channel.
    for (const [raw, captured, next] of [
      [263, "channel-9-right", 768],
      [1282, "mix-2", 0],
    ] as const) {
      const values = { ...fullUnit("URX22"), "762:0:0": raw };
      const { peer, state, writes } = await unit("URX22", values);
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit, captured).toBe(0);
      const record = result(run.stdout);
      expect(itemOf(record, "panel.stereo-selection", {}), captured).toMatchObject({ captured, verdict: "round_tripped", final_read: captured });
      expect(
        writes.filter((write) => write.key === "762:0:0").map((write) => Number(write.value)),
        captured,
      ).toEqual([next, raw]);
      expectAsRead(state(), values);
      await peer.close();
    }
  });

  it("writes a value back once more as the unit stored it, when its write back read as another value (ST-29, ST-31)", async () => {
    const values = { ...fullUnit("URX22"), "762:0:0": 512 };
    // The selection's write back as stored is taken as channel 3 right, not its test value; its second write back is taken.
    let writesOfIt = 0;
    const { peer, state, writes } = await unit("URX22", values, { storeWrite: (path) => (path.endsWith("/762:0:0") && ++writesOfIt === 2 ? 257 : undefined) });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(itemOf(record, "panel.stereo-selection", {})).toMatchObject({ verdict: "restore_mismatch", rewrite_read: "unmapped" });
    expect(rewritten(record, writes)).toEqual(["762:0:0"]);
    expect(String(writes.at(-1)?.value)).toBe("512");
    expect(record.data).toMatchObject({ restored: true, restore_lines: [], left_without_line: [] });
    expectAsRead(state(), values);
  });

  it("lists a value to write back as the unit stored it with no restore line, after a stop at once", async () => {
    const values = { ...fullUnit("URX22"), "762:0:0": 512 };
    // A Console Lock once the selection's test write is answered, at the run's next request, which it sends only after that
    // answer: its write back is not sent.
    let armed = false;
    const locking = {
      onWrite: (key: string) => {
        if (key === "762:0:0") armed = true;
      },
      holdIf: () => {
        if (armed) peer?.notify("<id-a>", LOCK, 1);
        armed = false;
        return false;
      },
    };
    const first = await unit("URX22", values, locking);
    const run = await urx(["self-test", "--json"], first.peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "panel.stereo-selection", {})?.verdict).toBe("not_restored");
    expect((record.data.restore_lines as string[]).some((line) => line.startsWith("panel stereo-selection set"))).toBe(false);
    expect(record.data.left_without_line).toEqual([{ setting: "panel.stereo-selection", target: {}, captured: "unmapped", stored: [{ kind: "numeric", value: "512" }] }]);
    // The same, from a unit as first read, in the human output.
    await first.peer.close();
    const again = await unit("URX22", values, locking);
    const human = await urx(["self-test"], again.peer.listPort);
    expect(human.stdout).toContain("self-test: these were not restored, or are not known to be, and no command writes back their value first read; each is shown as first read:\npanel stereo-selection: read unmapped\n");
  });

  it("takes a value its write cannot give back as unread where its read as stored fails, and writes no setting whose write changes others", async () => {
    // The selection reads unmapped, then the unit refuses its read as stored, and reads it again at the end.
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), "762:0:0": 512 }, { readSequences: { "/vd/parameters/762:0:0": [512, { code: 404 }, 512] } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(itemOf(record, "panel.stereo-selection", {})).toMatchObject({ verdict: "unread", stored: null });
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })?.verdict).toBe("unrestorable_effect");
    expect(writesOf(peer.requests)).not.toContain("762:0:0");
  });

  it("takes a notification of a value written back as stored after its final read, and writes it back once more", async () => {
    // After the selection's final read (its capture, its read as stored, its read after the side-effect round trips, its test
    // read, its read after its write back, its final read), the unit moves it to another value that names no element, and
    // notifies it.
    let reads = 0;
    const { peer, state, writes } = await unit("URX22", { ...fullUnit("URX22"), "762:0:0": 512 }, {
      onRead: (key, parameters) => {
        if (key !== "762:0:0" || ++reads !== 6) return;
        queueMicrotask(() => {
          (parameters as Map<string, number | string>).set("762:0:0", 513);
          peer?.notify("<id-a>", "/vd/parameters/762:0:0", 513);
        });
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "panel.stereo-selection", {})).toMatchObject({ verdict: "round_tripped", final_read: "unmapped", rewrite_read: "unmapped" });
    expect(rewritten(record, writes)).toEqual(["762:0:0"]);
    expect(String(state().get("762:0:0"))).toBe("512");
  });

  it("takes a value as unread where its read as stored is not the value first read, and writes it not", async () => {
    const gain = keyOf("URX22", "input.gain", { input: 1 }) as string;
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    for (const [label, key, setting, target, sequence, exit] of [
      // 0.01 dB first, then 0.02 dB as stored: an input gain not read, so nothing is written.
      ["a gain that changed between its reads", gain, "input.gain", { input: 1 }, [1, 2], 1],
      // A name longer than a write takes, a preset as stored, then the name again.
      ["a long name read as a preset when stored", name, "channel.name", { channel: 1 }, ["a name longer than eight", 3, "a name longer than eight"], 0],
    ] as const) {
      const { peer } = await unit("URX22", { ...fullUnit("URX22"), [key]: sequence[0] }, { readSequences: { [`/vd/parameters/${key}`]: sequence } });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit, label).toBe(exit);
      const record = result(run.stdout);
      expect(itemOf(record, setting, target), label).toMatchObject({ verdict: "unread", stored: null });
      expect(writesOf(peer.requests), label).not.toContain(key);
      await peer.close();
    }
  });

  it("writes nothing back, and lists with no line, a value its own write cannot give back whose stored values are not known", async () => {
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    // A name longer than a write takes, then a preset as stored and at every read after it.
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [name]: "a name longer than eight" }, { readSequences: { [`/vd/parameters/${name}`]: ["a name longer than eight", 3] } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(record.error).toBeNull();
    expect(itemOf(record, "channel.name", { channel: 1 })).toMatchObject({ verdict: "not_restored", stored: null });
    expect((record.data.restore_lines as string[]).some((line) => line.startsWith("channel name set"))).toBe(false);
    expect(record.data.left_without_line).toEqual([{ setting: "channel.name", target: { channel: 1 }, captured: { value: "a name longer than eight", name_kind: "text", preset_index: null }, stored: null }]);
    expect(writesOf(peer.requests)).not.toContain(name);
  });

  it("writes a knob assignment the command does not list back as the unit stored it (ST-29)", async () => {
    const [named, first, second] = KNOB_RULES["knob.assignment"].components.map((component) => `${component.paramId}:0:0`) as [string, string, string];
    const values = { ...fullUnit("URX22"), [named]: "No Assign", [first]: "Screen", [second]: "" };
    const { peer, state } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    const target = (targetsOf(settingDefinitions["knob.assignment"].rule, "URX22") as Record<string, string | number>[])[0] as Record<string, string | number>;
    expect(itemOf(record, "knob.assignment", target)).toMatchObject({
      verdict: "round_tripped",
      stored: [
        { kind: "text", value: "No Assign" },
        { kind: "text", value: "Screen" },
        { kind: "text", value: "" },
      ],
    });
    expectAsRead(state(), values);
  });

  it("leaves a name held as a preset unwritten, and writes everything else, side-effect settings included (ST-30)", async () => {
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [name]: 3 });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.name", { channel: 1 })).toMatchObject({ verdict: "unrestorable", planned: null, stored: null });
    expect(writesOf(peer.requests)).not.toContain(name);
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })?.verdict).toBe("round_tripped");
    expect(record.data).toMatchObject({ refused: false, restored: true });
  });

  it("finds at the end a name held as a preset that another write changed, and lists it with no line (ST-30)", async () => {
    const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    // The link's test write turns the preset name to another preset, with no notification.
    let linkWrites = 0;
    const { peer } = await unit("URX22", { ...fullUnit("URX22"), [name]: 3 }, {
      onWrite: (key, _value, parameters) => {
        if (key === link && ++linkWrites === 1) (parameters as Map<string, number | string>).set(name, 4);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.name", { channel: 1 })?.verdict).toBe("not_restored");
    expect(record.data.restored).toBe(false);
    expect((record.data.restore_lines as string[]).some((line) => line.startsWith("channel name set"))).toBe(false);
    expect((record.data.left_without_line as { setting: string }[]).map((item) => item.setting)).toEqual(["channel.name"]);
    expect(writesOf(peer.requests)).not.toContain(name);
  });

  it("leaves a source pair its own write cannot give back unwritten, split or not taken at its destination, and writes everything else (ST-39)", async () => {
    // MAIN's sides split, STEREO's left lane on both; STREAMING at none, which no write to it takes.
    const main = [keyOf("URX44V", "output.source", { output: "main", side: "left" }), keyOf("URX44V", "output.source", { output: "main", side: "right" })] as string[];
    const stream = [keyOf("URX44V", "bus.source", { bus: "stream", side: "left" }), keyOf("URX44V", "bus.source", { bus: "stream", side: "right" })] as string[];
    const values = { ...fullUnit("URX44V"), [main[0] as string]: 256, [main[1] as string]: 256, [stream[0] as string]: 4294967295, [stream[1] as string]: 4294967295 };
    const { peer, state } = await unit("URX44V", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "output.source-pair", { output: "main" })).toMatchObject({ verdict: "unrestorable", captured: "split" });
    expect(itemOf(record, "bus.source-pair", { bus: "stream" })).toMatchObject({ verdict: "unrestorable", captured: "none" });
    for (const key of [...main, ...stream]) expect(writesOf(peer.requests), key).not.toContain(key);
    // Both are read again at the end as their two sides; every other pair is tested.
    expect(itemOf(record, "output.source-pair", { output: "line" })?.verdict).toBe("round_tripped");
    expect(itemOf(record, "bus.source-pair", { bus: "monitor-1" })?.verdict).toBe("round_tripped");
    expect(record.data).toMatchObject({ refused: false, restored: true, restore_lines: [] });
    expectAsRead(state(), values);
    // A change of a side another write makes is found at the end, and the pair is listed with no line.
    const link = keyOf("URX44V", "channel.stereo-link", { channel: 1 }) as string;
    let linkWrites = 0;
    const changed = await unit("URX44V", values, {
      onWrite: (key, _value, parameters) => {
        if (key === link && ++linkWrites === 1) (parameters as Map<string, number | string>).set(main[1] as string, 257);
      },
    });
    const after = result((await urx(["self-test", "--json"], changed.peer.listPort)).stdout);
    expect(itemOf(after, "output.source-pair", { output: "main" })?.verdict).toBe("not_restored");
    expect(after.data.restored).toBe(false);
    expect((after.data.restore_lines as string[]).some((line) => line.startsWith("output source set --output=main "))).toBe(false);
    expect((after.data.left_without_line as { setting: string; target: object }[]).map((item) => `${item.setting} ${JSON.stringify(item.target)}`)).toEqual(['output.source-pair {"output":"main"}']);
    for (const key of main) expect(writesOf(changed.peer.requests), key).not.toContain(key);
  });

  it("compares a source pair it never writes by both sides read once at the start, and never confirms one not read at the start or the end (ST-39)", async () => {
    const main = [keyOf("URX44V", "output.source", { output: "main", side: "left" }), keyOf("URX44V", "output.source", { output: "main", side: "right" })] as [string, string];
    const link = keyOf("URX44V", "channel.stereo-link", { channel: 1 }) as string;
    // MAIN's sides at STEREO's left lane: split, as with MIX 1's left lane on the right.
    const values = { ...fullUnit("URX44V"), [main[0]]: 256, [main[1]]: 256 };
    const listed = (record: Record<string, any>) => (record.data.left_without_line as { setting: string; target: object }[]).map((item) => `${item.setting} ${JSON.stringify(item.target)}`);
    for (const [label, settings, verdict] of [
      // Another write moves the right side from one split to another: the pair still reads split, its sides do not match.
      [
        "changed",
        { onWrite: (key: string, _value: unknown, parameters: ReadonlyMap<string, number | string>) => void (key === link && (parameters as Map<string, number | string>).set(main[1], 288)) },
        "not_restored",
      ],
      // The unit refuses the right side's read at the start: what the pair held is not known.
      ["refused", { readSequences: { [`/vd/parameters/${main[1]}`]: [{ code: 400 }, null] } }, "unconfirmed"],
      // The right side holds a value no source lane decodes: the pair's reply is outside its range.
      ["undecodable", { readSequences: { [`/vd/parameters/${main[1]}`]: [12345, null] } }, "unconfirmed"],
    ] as const) {
      const { peer } = await unit("URX44V", values, settings as Partial<PeerUnit>);
      const record = result((await urx(["self-test", "--json"], peer.listPort)).stdout);
      expect(itemOf(record, "output.source-pair", { output: "main" })?.verdict, label).toBe(verdict);
      expect(record.data.restored, label).toBe(false);
      expect((record.data.restore_lines as string[]).some((line) => line.startsWith("output source set --output=main ")), label).toBe(false);
      expect(listed(record), label).toContain('output.source-pair {"output":"main"}');
      for (const key of main) expect(writesOf(peer.requests), `${label} ${key}`).not.toContain(key);
      // Both sides are read once at the start, and once at the end where the run got there.
      expect(readsOf(peer.requests).filter((key) => key === main[1]), label).toHaveLength(2);
      await peer.close();
    }
    // A run that stops before its final read leaves the pair not known, listed with no line.
    // Send the lock before answering the read of the link just written, after its initial read.
    let linkWritten = false;
    const stopped = await unit("URX44V", values, {
      onWrite: (key) => {
        if (key === link) linkWritten = true;
      },
      onRead: (key) => {
        if (key !== link || !linkWritten) return;
        linkWritten = false;
        stopped.peer.notify("<id-a>", LOCK, 1);
      },
    });
    const record = result((await urx(["self-test", "--json"], stopped.peer.listPort)).stdout);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(writesOf(stopped.peer.requests).filter((key) => key === link)).toHaveLength(1);
    expect(record.data.restored).toBe(false);
    expect(listed(record)).toContain('output.source-pair {"output":"main"}');
    expect(readsOf(stopped.peer.requests).filter((key) => key === main[1])).toHaveLength(1);
  });

  // Store 5 on the first write back so the pan needs a second one after the final reads.
  async function lockAtPanRewrite(values: Record<string, number | string>, onPanWrite: (count: number, parameters: Map<string, number | string>) => void) {
    const pan = keyOf("URX44V", "channel.pan", { channel: 1 }) as string;
    const path = `/vd/parameters/${pan}`;
    let panWrites = 0;
    let firstWriteBack: number | string | undefined;
    let readsAtRewrite: number | undefined;
    const { peer, state } = await unit("URX44V", { ...values, [pan]: 10 }, {
      unnotified: [path],
      storeWrite: (at) => (at === path && ++panWrites === 2 ? 5 : undefined),
      onWrite: (key, value, parameters) => {
        // Notify the first write back after the next write so the pan is never the last write before its notification.
        if (firstWriteBack !== undefined) {
          peer.notify("<id-a>", path, firstWriteBack);
          firstWriteBack = undefined;
        }
        if (key !== pan) return;
        onPanWrite(panWrites, parameters as Map<string, number | string>);
        if (panWrites === 1) peer.notify("<id-a>", path, value);
        if (panWrites === 2) firstWriteBack = value;
        if (panWrites === 3) {
          readsAtRewrite = readsOf(peer.requests).length;
          vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
        }
      },
    });
    try {
      const pending = urx(["self-test", "--json"], peer.listPort);
      // Wait for the timer without advancing it. The lock must precede the pan notification that wakes the wait.
      await vi.waitUntil(() => vi.isFakeTimers() && vi.getTimerCount() > 0, { interval: 0, timeout: FULL_RUN_MS });
      peer.notify("<id-a>", LOCK, 1);
      peer.notify("<id-a>", path, state().get(pan));
      const record = result((await pending).stdout);
      expect(panWrites).toBe(3);
      expect(readsOf(peer.requests).length).toBe(readsAtRewrite);
      expect(record.error).toMatchObject({ code: "precondition_failed" });
      expect(record.data.restored).toBe(false);
      return { peer, record };
    } finally {
      vi.useRealTimers();
    }
  }

  it("keeps a name held as a preset that a read at the end found changed listed, though a second write back made that read stale (ST-30, ST-31)", async () => {
    const name = keyOf("URX44V", "channel.name", { channel: 1 }) as string;
    for (const changed of [true, false]) {
      const { peer, record } = await lockAtPanRewrite({ ...fullUnit("URX44V"), [name]: 3 }, (count, parameters) => {
        if (count === 1 && changed) parameters.set(name, 4);
      });
      const listed = (record.data.left_without_line as { setting: string }[]).map((item) => item.setting);
      expect(listed.includes("channel.name"), String(changed)).toBe(changed);
      expect((record.data.restore_lines as string[]).some((line) => line.startsWith("channel name set")), String(changed)).toBe(false);
      expect(writesOf(peer.requests), String(changed)).not.toContain(name);
      await peer.close();
    }
  });

  it("takes no read at the end from before a second write back as a source pair's, which a stop then leaves not known (ST-31, ST-39)", async () => {
    const main = [keyOf("URX44V", "output.source", { output: "main", side: "left" }), keyOf("URX44V", "output.source", { output: "main", side: "right" })] as [string, string];
    const values = { ...fullUnit("URX44V"), [main[0]]: 256, [main[1]]: 256 };
    const { peer, record } = await lockAtPanRewrite(values, (count, parameters) => {
      if (count === 3) parameters.set(main[1], 288);
    });
    // Read at the end once, before the second write back, and not since.
    expect(readsOf(peer.requests).filter((key) => key === main[1])).toHaveLength(2);
    expect((record.data.left_without_line as { setting: string; target: object }[]).map((item) => `${item.setting} ${JSON.stringify(item.target)}`)).toContain('output.source-pair {"output":"main"}');
    expect((record.data.restore_lines as string[]).some((line) => line.startsWith("output source set --output=main "))).toBe(false);
  });

  it("waits for a source pair write's notification of the side it changes only (ST-11, F07-R-B)", async () => {
    // MAIN at channel 2 on both sides: its test value, the mono pair 1-2, changes the left side only.
    const main = [keyOf("URX44V", "output.source", { output: "main", side: "left" }), keyOf("URX44V", "output.source", { output: "main", side: "right" })] as [string, string];
    const values = { ...fullUnit("URX44V"), [main[0]]: 1, [main[1]]: 1 };
    const { peer, state, writes } = await unit("URX44V", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "output.source-pair", { output: "main" })).toMatchObject({ verdict: "round_tripped", captured: "channel-2", planned: "channel-1-2" });
    expect(writes.filter((write) => main.includes(write.key)).map((write) => write.key)).toEqual([...main, ...main]);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("tests a recorder source only while the recorder is stopped", async () => {
    const source = keysOf("URX44V", ["recorder.source"]);
    const state = [...keysOf("URX44V", ["recorder.state"])][0] as string;
    expect(source.size).toBeGreaterThan(0);
    const recording = await unit("URX44V", { ...fullUnit("URX44V"), [state]: 3 });
    const run = await urx(["self-test", "--json"], recording.peer.listPort);
    expect(run.exit).toBe(0);
    const pairs = itemsOf(result(run.stdout)).filter((item) => item.setting === "recorder.source-pair");
    expect(pairs).toHaveLength(8);
    expect(pairs.every((item) => item.verdict === "not_applicable")).toBe(true);
    expect(readsOf(recording.peer.requests)).toContain(state);
    expect(writesOf(recording.peer.requests).filter((key) => source.has(key))).toEqual([]);
    await recording.peer.close();
    const stopped = await unit("URX44V", { ...fullUnit("URX44V"), [state]: 0 });
    const tested = await urx(["self-test", "--json"], stopped.peer.listPort);
    expect(tested.exit).toBe(0);
    expect(new Set(writesOf(stopped.peer.requests).filter((key) => source.has(key)))).toEqual(source);
  });

  it("does not write a setting the unit drives by what another setting reads, as a settings file's application does not", async () => {
    const values = fullUnit("URX22");
    const on = (setting: string, target: object) => (values[keyOf("URX22", setting, target) as string] = 1);
    // Channel 1: the COMP and PEQ 1-knobs On. Channel 2: Auto Makeup On. FX 1: Mono Delay with Sync On.
    on("channel.comp.one-knob.on", { channel: 1 });
    on("channel.eq.one-knob.on", { channel: 1 });
    on("channel.comp.auto-makeup", { channel: 2 });
    const fx: FxParameterRule = FX_RETURN_RULES["bus.fx.parameter"];
    const delay = fx.effects["mono-delay"];
    values[keyOf("URX22", "bus.fx.type", { bus: "fx-1" }) as string] = Number(delay?.selector["fx-1"]);
    values[`${fx.buses["fx-1"]?.array}:0:${delay?.parameters["sync"]?.slot}`] = 1;
    // A Delay Time of 0.1 ms (raw 1): raw 0 is below its range.
    values[`${fx.buses["fx-1"]?.array}:0:${delay?.parameters["delay-time"]?.slot}`] = 1;
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    // Every driven item read is not applicable, and none is written; a value 0 does not decode to is unread.
    const writes = writesOf(peer.requests);
    const driven = [
      ...["channel.comp.threshold", "channel.comp.ratio", "channel.comp.gain", "channel.comp.knee", "channel.comp.attack", "channel.comp.release"].map((setting) => [setting, { channel: 1 }] as const),
      ...["low", "low-mid", "high-mid", "high"].map((band) => ["channel.eq.band.gain", { channel: 1, band }] as const),
      ["channel.comp.gain", { channel: 2 }] as const,
    ];
    for (const [setting, target] of driven) {
      expect(["not_applicable", "unread"], `${setting} ${JSON.stringify(target)}`).toContain(itemOf(record, setting, target)?.verdict);
      expect(writes).not.toContain(keyOf("URX22", setting, target));
    }
    expect(itemOf(record, "channel.comp.threshold", { channel: 1 })?.verdict).toBe("not_applicable");
    expect(itemOf(record, "channel.eq.band.gain", { channel: 1, band: "low" })?.verdict).toBe("not_applicable");
    expect(itemOf(record, "channel.comp.gain", { channel: 2 })?.verdict).toBe("not_applicable");
    expect(itemOf(record, "bus.fx.parameter", { bus: "fx-1", effect: "mono-delay", parameter: "delay-time" })?.verdict).toBe("not_applicable");
    // The same settings where nothing drives them are written.
    expect(itemOf(record, "channel.comp.threshold", { channel: 2 })?.verdict).toBe("round_tripped");
    expect(writes).toContain(keyOf("URX22", "channel.comp.threshold", { channel: 2 }));
  });
});
