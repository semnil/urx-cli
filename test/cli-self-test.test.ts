// `urx self-test` through the built CLI, the addon and the production Rust
// transport, against a controlled local peer that stores each accepted write
// and notifies it as a unit does (K30, F22-T-A): a run over every setting of
// each model, the Console Lock guard before the first read, the capture, the
// silence writes first and their write back last, each side-effect round trip
// before the other test writes, the human output and the dry run, where it
// runs, a device it cannot run on, the effect parameters it reads, the test
// values it picks, the items it cannot test and what it knows of an item
// after its writes. The other cases are in the test/cli-self-test-*.test.ts
// files beside this one, which share test/self-test-harness.ts. Needs
// `pnpm build` and `pnpm build:native`.

import { FX_RETURN_RULES, settingDefinitions, type FxParameterRule, type SettingId } from "@urx/device-control/catalog";
import { describe, expect, it } from "vitest";
import { EXCLUDED_SETTINGS, SIDE_EFFECT_SETTINGS, SILENCE_SETTINGS } from "../src/self-test-classes.js";
import { fullUnit, keyOf, keysOf, undecodable } from "./self-test-fixture.js";
import { FULL_RUN_MS, LOCK, commandFile, expectAsRead, itemOf, itemsOf, readsOf, result, start, unit, urx, writesOf } from "./self-test-harness.js";

describe("a self-test of every setting of the connected unit (F22-T-A)", { timeout: FULL_RUN_MS }, () => {
  for (const model of ["URX22", "URX44", "URX44V"] as const) {
    it(`round-trips every writable setting of the ${model}, floors levels first and writes them back last, and leaves the unit as it read it`, async () => {
      const values = fullUnit(model);
      const { peer, state } = await unit(model, values);
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.stderr).not.toContain("urx: error");
      const record = result(run.stdout);
      expect(record).toMatchObject({ type: "result", command: "self-test", error: null, data: { mode: "execute", refused: false, restored: true, restore_lines: [] } });
      expect(run.exit).toBe(0);
      const verdicts = new Set(itemsOf(record).map((item) => item.verdict));
      expect([...verdicts].sort()).toEqual(["excluded", "not_applicable", "round_tripped"]);
      // A knob assignment round-trips as its three strings, the one left unchanged sending no notification.
      expect(itemsOf(record).filter((item) => item.setting === "knob.assignment").map((item) => item.verdict)).toEqual(Array(16).fill("round_tripped"));
      expectAsRead(state(), values);
      // +48V, the oscillator, the clock and the power are never written; every read-only setting is listed excluded and not written.
      const writes = writesOf(peer.requests);
      // A source pair's halves are the read-only side settings' addresses (F07-R-B): written by the pair, not by those.
      const halves = keysOf(model, ["output.source", "bus.source", "recorder.source"]);
      const readOnly = Object.keys(settingDefinitions).filter((setting) => !settingDefinitions[setting as SettingId].writable);
      for (const key of [...keysOf(model, [...EXCLUDED_SETTINGS, ...readOnly])].filter((each) => !halves.has(each))) expect(writes, key).not.toContain(key);
      for (const item of itemsOf(record).filter((each) => EXCLUDED_SETTINGS.has(each.setting as SettingId))) expect(item).toMatchObject({ class: "excluded", verdict: "excluded" });
      // No oscillator setting is written, by the catalog's own list.
      const oscillator = Object.keys(settingDefinitions).filter((setting) => setting.startsWith("oscillator."));
      expect(oscillator.length).toBeGreaterThan(1);
      for (const key of keysOf(model, oscillator)) expect(writes, key).not.toContain(key);
      for (const item of itemsOf(record).filter((each) => each.setting.startsWith("oscillator."))) expect(item.verdict).toBe("excluded");
      // The guard's registration and fresh lock read come before the first setting read.
      const parameterRequests = peer.requests.filter((request) => request.includes("/vd/parameters/"));
      expect(parameterRequests.slice(0, 2)).toEqual([`<id-a> post ${LOCK}?operation=regist`, `<id-a> get ${LOCK}`]);
      // Silence writes first, their write backs last; each side-effect item written and written back before any plain test write.
      const silence = keysOf(model, SILENCE_SETTINGS);
      const sideEffects = keysOf(model, SIDE_EFFECT_SETTINGS);
      const silenced = writes.findIndex((key) => !silence.has(key));
      expect(silenced).toBeGreaterThan(0);
      expect(writes.slice(0, silenced).every((key) => silence.has(key))).toBe(true);
      expect(writes.slice(-silenced).every((key) => silence.has(key))).toBe(true);
      const firstPlain = writes.findIndex((key, index) => index >= silenced && !sideEffects.has(key) && !/^(135|57[0-9]|58[0-9]|67[0-9]|68[0-9]):/.test(key));
      const roundTrips = writes.slice(silenced, firstPlain);
      expect(roundTrips.length).toBeGreaterThan(0);
      for (let index = 0; index < roundTrips.length; index += 2) expect(roundTrips[index + 1], `round trip ${index / 2}`).toBe(roundTrips[index]);
      // One subscription of every written address, before the first write.
      const firstWrite = peer.requests.findIndex((request) => request.endsWith("?operation=value"));
      const registered = new Set(peer.requests.slice(0, firstWrite).filter((request) => request.endsWith("?operation=regist")).map((request) => (/parameters\/([^?]+)/.exec(request) as RegExpExecArray)[1]));
      for (const key of new Set(writes)) expect(registered.has(key), key).toBe(true);
      expect(record.data.subscribed_addresses).toBe(new Set(writes).size);
    });
  }

  it("prints a line per phase, the items that did not round-trip, and the counts", async () => {
    const { peer } = await unit("URX22", fullUnit("URX22"));
    const run = await urx(["self-test"], peer.listPort);
    expect(run.exit).toBe(0);
    const lines = run.stdout.split("\n");
    expect(lines[0]).toMatch(/^self-test: [0-9]+ items on the URX22$/);
    expect(lines[1]).toMatch(/^capture: [0-9]+ reads; [0-9]+ excluded, [0-9]+ not applicable, [0-9]+ unread$/);
    expect(lines.slice(3, 9).map((line) => line.split(":")[0])).toEqual(["silence", "side effects", "test", "restore", "unsilence", "verify"]);
    expect(run.stdout).toContain("input phantom (input 1): excluded");
    expect(run.stdout).not.toContain(": round_tripped");
    expect(lines.at(-2)).toMatch(/^self-test: .*[0-9]+ round_tripped.*; every written item was written back$/);
  });

  it("reads and plans every item in a dry run, and writes nothing", async () => {
    const { peer, writes } = await unit("URX22", fullUnit("URX22"));
    const run = await urx(["self-test", "--dry-run", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    expect(writes).toEqual([]);
    expect(writesOf(peer.requests)).toEqual([]);
    // No subscription beyond the guard's own.
    expect(peer.requests.filter((request) => request.endsWith("?operation=regist"))).toEqual([`<id-a> post ${LOCK}?operation=regist`]);
    const record = result(run.stdout);
    expect(record.data.mode).toBe("dry_run");
    const planned = itemsOf(record).filter((item) => item.planned !== null);
    expect(planned.length).toBeGreaterThan(0);
    expect(planned.every((item) => item.verdict === null)).toBe(true);
    const phases = Object.fromEntries((record.data.phases as { phase: string; writes: number }[]).map((phase) => [phase.phase, phase.writes]));
    expect(phases["test"]).toBeGreaterThan(0);
    expect(phases["restore"]).toBe(phases["test"] + phases["side_effects"] / 2);
    expect(record.data.subscribed_addresses).toBeGreaterThan(0);
    const human = await urx(["self-test", "--dry-run"], peer.listPort);
    expect(human.stdout).toContain("nothing is written (dry run)");
    expect(human.stdout).toMatch(/channel fader \(channel 1\): would write 0\.01 dB, read 0 dB/);
  });
});

describe("where self-test runs (ST-7)", { timeout: FULL_RUN_MS }, () => {
  it("is refused on a command-file line before any device is involved", async () => {
    const { peer } = await unit("URX22", {});
    const run = await urx(["run", commandFile(["self-test"]), "--json"], peer.listPort);
    expect(run.exit).toBe(2);
    expect(writesOf(peer.requests)).toEqual([]);
  });

  it("is listed in help with its arguments, none of which narrows its items", async () => {
    const { peer } = await unit("URX22", {});
    const root = await urx(["--help"], peer.listPort);
    expect(root.stdout).toMatch(/\n {2}self-test +Write each setting of the connected device to another value and back/);
    const own = await urx(["self-test", "--help"], peer.listPort);
    expect(own.stdout).toContain("Usage: urx self-test [--device <device-id>] [--json] [--verbose] [--dry-run]");
    expect(own.stdout).toContain("No oscillator setting, +48V, the sample rate, Follow USB or Auto Power OFF is ever written");
    const narrowed = await urx(["self-test", "--setting", "channel.fader", "--json"], peer.listPort);
    expect(narrowed.exit).toBe(2);
    expect(peer.requests).toEqual([]);
  });
});

describe("a self-test without a device it can run on (D13, ST-7)", { timeout: FULL_RUN_MS }, () => {
  it("reports no device when none is online, with no item and no human-readable result", async () => {
    const peer = await start([]);
    const json = await urx(["self-test", "--json"], peer.listPort);
    expect(json.exit).toBe(3);
    const record = result(json.stdout);
    expect(record.error).toMatchObject({ code: "device_not_found" });
    expect(record.data).toMatchObject({ mode: "execute", device: null, items: [], restored: true, restore_lines: [] });
    const human = await urx(["self-test"], peer.listPort);
    expect(human.exit).toBe(3);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("urx: device_not_found:");
  });

  it("reads nothing on the device --device names when this CLI does not support its model, and closes the connection", async () => {
    const peer = await start([
      { id: "<id-a>", model: "URX22", firmware: "1.5.0.1", parameters: fullUnit("URX22") },
      { id: "<id-b>", model: "URX99", firmware: "1.5.0.1", defaultValue: 0 },
    ]);
    const run = await urx(["self-test", "--device", "<id-b>", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(record.error).toEqual({ code: "unsupported_operation", message: "This CLI does not support the device's model." });
    expect(record.data).toMatchObject({ device: { id: "<id-b>", model: "URX99" }, items: [] });
    // No Console Lock guard, no read and no write: the connection is only opened and closed.
    expect(peer.requests.filter((request) => request.includes("/vd/parameters/"))).toEqual([]);
    await expect.poll(() => peer?.openSockets()).toBe(0);
  });

  it("says in a dry run that nothing would be written when an output level, a bus master or an input gain cannot be read", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": undecodable("URX22", "output.level", { output: "phones-1" }) };
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--dry-run"], peer.listPort);
    expect(run.exit).toBe(1);
    expect(run.stdout).toContain("\ncheck: an output level, a bus master or an input gain could not be read; nothing would be written\n");
    expect(run.stdout).toMatch(/^self-test: [0-9]+ items on the URX22; nothing is written \(dry run\)\n/);
    expect(writesOf(peer.requests)).toEqual([]);
  });
});

describe("the effect parameters a self-test reads (F18-X-A)", { timeout: FULL_RUN_MS }, () => {
  it("reads no parameter of an FX bus or an Insert-FX holder whose effect could not be read, and writes no side-effect setting then (ST-2)", async () => {
    const fxType = keyOf("URX22", "bus.fx.type", { bus: "fx-1" }) as string;
    const insertType = keyOf("URX22", "channel.insert-fx.type", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [fxType]: undecodable("URX22", "bus.fx.type", { bus: "fx-1" }), [insertType]: undecodable("URX22", "channel.insert-fx.type", { channel: 1 }) };
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(itemOf(record, "bus.fx.type", { bus: "fx-1" })?.verdict).toBe("unread");
    expect(itemOf(record, "channel.insert-fx.type", { channel: 1 })?.verdict).toBe("unread");
    const parameters = itemsOf(record).filter((item) => item.setting === "bus.fx.parameter" || item.setting === "channel.insert-fx.parameter");
    // FX 2's effect was read: its parameters are items; FX 1's and channel 1's are not, nor any other channel's, which holds none.
    expect(parameters.length).toBeGreaterThan(0);
    expect(parameters.every((item) => item.setting === "bus.fx.parameter" && item.target.bus === "fx-2")).toBe(true);
    // A setting could not be read, so no side-effect setting is written.
    expect(itemsOf(record).filter((item) => item.class === "side_effect").every((item) => ["unrestorable_effect", "unread", "excluded", "not_applicable"].includes(item.verdict as string))).toBe(true);
    expect(itemsOf(record).filter((item) => item.class === "side_effect" && item.verdict === "unrestorable_effect").length).toBeGreaterThan(0);
    // Nothing read from the effects' parameter arrays of FX 1 or channel 1's engine.
    const fx1 = (FX_RETURN_RULES["bus.fx.parameter"] as FxParameterRule).buses["fx-1"]?.array;
    expect(fx1).toBeDefined();
    expect(readsOf(peer.requests).some((key) => key.startsWith(`${fx1}:`))).toBe(false);
  });

  it("reads a multiband Insert-FX effect's parameters band by band, at the holder holding it", async () => {
    const values = fullUnit("URX22", { inserts: [{ setting: "bus.insert-fx.parameter", holder: { bus: "stereo" }, effect: "multi-band-comp" }] });
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    const banded = itemsOf(record).filter((item) => item.setting === "bus.insert-fx.parameter" && item.target.band !== undefined);
    expect(banded.length).toBeGreaterThan(0);
    expect(new Set(banded.map((item) => item.target.band))).toEqual(new Set(["low", "mid", "high"]));
    expect(banded.every((item) => item.target.bus === "stereo" && item.target.effect === "multi-band-comp")).toBe(true);
    expect(banded.every((item) => item.verdict === "round_tripped")).toBe(true);
    expect(run.exit).toBe(0);
  });
});

describe("the test values a self-test picks (ST-8)", { timeout: FULL_RUN_MS }, () => {
  it("tests a fader at -inf at its lowest finite value, and writes -inf back", async () => {
    const fader = keyOf("URX22", "channel.fader", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [fader]: -32768 };
    const { peer, state, writes } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    expect(itemOf(result(run.stdout), "channel.fader", { channel: 1 })).toMatchObject({ verdict: "round_tripped", planned: { value: -96, state: "finite" } });
    expect(writes.filter((write) => write.key === fader).map((write) => String(write.value))).toEqual(["-9600", "-32768"]);
    expectAsRead(state(), values);
  });

  it("plans a REV-X Reverb Time among the stops of every Room Size when the run could not read its Room Size (F06-F)", async () => {
    const roomSize = { bus: "fx-1", effect: "rev-x-hall", parameter: "room-size" };
    const reverbTime = { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" };
    // FX 1's REV-X Room Size slot: its own capture read is refused; the reads after it, the Reverb Time's among them, are answered.
    const { peer } = await unit("URX22", fullUnit("URX22"), { readSequences: { "/vd/parameters/681:0:12": [{ code: 404 }, null] } });
    const dry = await urx(["self-test", "--dry-run", "--json"], peer.listPort);
    const record = result(dry.stdout);
    expect(itemOf(record, "bus.fx.parameter", roomSize)?.verdict).toBe("unread");
    // The time itself read; its candidates, the nearest stops of any Room Size around it, each plan back to the value read
    // at the Room Size the unit holds, so it is not tested.
    expect(itemOf(record, "bus.fx.parameter", reverbTime)).toMatchObject({ captured: { value: 0.103, state: "finite", unit: "s" }, planned: null, verdict: "excluded" });
    // The Room Size was read again for each plan of the time.
    expect(peer.requests.filter((request) => request === "<id-a> get /vd/parameters/681:0:12").length).toBeGreaterThan(2);
    expect(writesOf(peer.requests)).toEqual([]);
  });
});

describe("items a self-test cannot test (ST-2, F22-T-A)", { timeout: FULL_RUN_MS }, () => {
  it("does not write a channel's Insert-FX selector holding none when no other channel holds an effect to take", async () => {
    // A holder no URX22 has is named, so every channel holds none.
    const values = fullUnit("URX22", { inserts: [{ setting: "channel.insert-fx.parameter", holder: { channel: 99 }, effect: "clean" }] });
    const { peer, state } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    const selectors = itemsOf(record).filter((item) => item.setting === "channel.insert-fx.type");
    expect(selectors.map((item) => [item.captured, item.planned, item.verdict])).toEqual([
      ["none", null, "unrestorable_effect"],
      ["none", null, "unrestorable_effect"],
    ]);
    const keys = new Set([1, 2].map((channel) => keyOf("URX22", "channel.insert-fx.type", { channel }) as string));
    expect(writesOf(peer.requests).filter((key) => keys.has(key))).toEqual([]);
    // The bus selector, whose holders hold an effect, is still round-tripped.
    expect(itemsOf(record).filter((item) => item.setting === "bus.insert-fx.type").some((item) => item.verdict === "round_tripped")).toBe(true);
    expectAsRead(state(), values);
  });

  it("takes a setting the model writes nothing to at its target as unread where its read fails, and writes no side-effect setting then", async () => {
    // A URX22 sends channel 1 to FX 1 at no tap it can write.
    const target = { source: "channel-1", destination: "fx-1" };
    const tap = keyOf("URX22", "send.tap", target) as string;
    const values = { ...fullUnit("URX22"), [tap]: undecodable("URX22", "send.tap", target) };
    const { peer } = await unit("URX22", values);
    const run = await urx(["self-test", "--dry-run", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(itemOf(record, "send.tap", target)).toMatchObject({ captured: null, planned: null, verdict: "unread" });
    // One write of one address: it is confirmed at the end like any other, not left unconfirmable (ST-38).
    expect((record.data.left_without_line as { setting: string }[]).map((item) => item.setting)).not.toContain("send.tap");
    expect(itemsOf(record).filter((item) => item.class === "side_effect" && item.verdict === "unrestorable_effect").length).toBeGreaterThan(0);
    expect(writesOf(peer.requests)).toEqual([]);
  });
});

describe("what a self-test knows of an item after its writes (ST-19, ST-22)", { timeout: FULL_RUN_MS }, () => {
  for (const [label, key, notified, setting, target] of [
    ["a pan notified with a value its read does not decode", keyOf("URX22", "channel.pan", { channel: 1 }) as string, 99999, "channel.pan", { channel: 1 }],
    ["a knob assignment's component notified as a number, which no component is", "771:0:0", 5, "knob.assignment", { bank: 1, knob: "a" }],
  ] as const) {
    it(`takes ${label} after its final read as not known, and writes it back once more`, async () => {
      // The item's fifth read is its final read; the unit then notifies the value.
      let reads = 0;
      const { peer } = await unit("URX22", fullUnit("URX22"), {
        onRead: (read) => {
          if (read !== key || ++reads !== 5) return;
          queueMicrotask(() => peer?.notify("<id-a>", `/vd/parameters/${key}`, notified));
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit, label).toBe(0);
      const record = result(run.stdout);
      // Written back once more, read a sixth time, and a seventh with every item after it.
      expect(reads, label).toBe(7);
      expect(itemOf(record, setting, target)?.verdict, label).toBe("round_tripped");
      expect(itemOf(record, setting, target)?.rewrite_read, label).toEqual(itemOf(record, setting, target)?.captured);
      expect((record.data.phases as { phase: string; writes: number }[]).find((phase) => phase.phase === "rewrite")?.writes, label).toBeGreaterThan(0);
      expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    });
  }

  it("takes a MIX 2 name whose partner's read after its write back is refused as unread, and still reads it at the end (ST-38)", async () => {
    // The partner instance's fourth read, the one after the write back, is refused.
    const { peer, state } = await unit("URX22", fullUnit("URX22"), { readSequences: { "/vd/parameters/584:0:3": [null, null, null, { code: 404 }, null] } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(itemOf(record, "bus.name", { bus: "mix-2" })).toMatchObject({ verdict: "unread", test_read: { value: "urx-test" }, restore_read: null, final_read: { value: "Name" } });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [], left_without_line: [] });
    expectAsRead(state(), fullUnit("URX22"));
  });

  it("lists a value written back as the unit stored it whose write back a stop left unconfirmed, and not one its notification confirmed (ST-29)", async () => {
    for (const ignored of [true, false]) {
      // Raw 512 names no element, written back as stored. That write back is ignored, with no notification, or
      // taken and notified; a Console Lock comes at the next write, before the write back is read.
      const values = { ...fullUnit("URX22"), "762:0:0": 512 };
      let selectionWrites = 0;
      let stopAt = false;
      const { peer } = await unit("URX22", values, {
        storeWrite: (path) => (ignored && path.endsWith("/762:0:0") && ++selectionWrites === 2 ? null : undefined),
        onWrite: (key) => {
          if (!ignored && key === "762:0:0") selectionWrites += 1;
          if (stopAt) peer?.notify("<id-a>", LOCK, 1);
          stopAt = key === "762:0:0" && selectionWrites === 2;
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      const record = result(run.stdout);
      expect(record.error, `ignored: ${ignored}`).toMatchObject({ code: "precondition_failed" });
      const item = itemOf(record, "panel.stereo-selection", {});
      const listed = (record.data.left_without_line as { setting: string }[]).map((each) => each.setting);
      // No command writes a value as stored: an item left not known is listed with no line.
      expect((record.data.restore_lines as string[]).some((line) => line.startsWith("panel stereo-selection")), `ignored: ${ignored}`).toBe(false);
      if (ignored) {
        expect(item).toMatchObject({ verdict: "unconfirmed", stored: [{ kind: "numeric", value: "512" }] });
        expect(listed).toContain("panel.stereo-selection");
      } else {
        expect(item?.verdict).not.toBe("unconfirmed");
        expect(listed).not.toContain("panel.stereo-selection");
      }
      await peer.close();
    }
  });

  it("writes nothing back for a side-effect setting whose test write the unit rejects, and tests the rest", async () => {
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const { peer } = await unit("URX22", fullUnit("URX22"), { writeResponses: { [`/vd/parameters/${link}`]: 404 } });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })).toMatchObject({ class: "side_effect", verdict: "rejected" });
    expect(writesOf(peer.requests).filter((key) => key === link)).toEqual([link]);
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("round_tripped");
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
  });

  it("counts in a dry run the recorder state read before each recorder source pair write", async () => {
    const { peer } = await unit("URX44V", fullUnit("URX44V"));
    const run = await urx(["self-test", "--dry-run", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    const pairs = itemsOf(record).filter((item) => item.setting === "recorder.source-pair" && item.planned !== null);
    expect(pairs.length).toBeGreaterThan(0);
    const phases = Object.fromEntries((record.data.phases as { phase: string; writes: number; reads: number }[]).map((phase) => [phase.phase, phase]));
    // Each test write is read back, and the test phase reads more: the recorder state before each recorder source pair
    // write, and the controls before each write of a setting they may drive.
    expect(phases["test"]?.reads).toBeGreaterThanOrEqual((phases["test"]?.writes ?? 0) + pairs.length);
    expect(phases["restore"]?.reads).toBeGreaterThanOrEqual((phases["restore"]?.writes ?? 0) + pairs.length);
    expect(writesOf(peer.requests)).toEqual([]);
  });
});
