// The settings the unit drives in `urx self-test` against the controlled peer
// (K30, ST-2): a setting a write left the unit driving, the controls that
// drive one, Pitch Fix's notes, a write its prerequisite refuses and an
// Insert-FX selector. Needs `pnpm build` and `pnpm build:native`.

import { INSERT_FX_PARAMETER_RULES, INSERT_FX_RULES, type SettingId } from "@urx/device-control/catalog";
import { deviceDriven } from "@urx/device-control/operations";
import { describe, expect, it } from "vitest";
import { SIDE_EFFECT_PARAMETERS, SIDE_EFFECT_SETTINGS } from "../src/self-test-classes.js";
import { fullUnit, keyOf, undecodable } from "./self-test-fixture.js";
import { FULL_RUN_MS, expectAsRead, itemOf, itemsOf, result, rewritten, unit, urx } from "./self-test-harness.js";

describe("side-effect items (ST-2)", { timeout: FULL_RUN_MS }, () => {
  it("does not test a setting a side-effect write left the unit driving, and writes the controller back", async () => {
    const values = fullUnit("URX22");
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 2 }) as string;
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 2 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 2 }) as string;
    let applied = false;
    const { peer, writes, state } = await unit("URX22", values, {
      // The SSMCS preset's test write turns Auto Makeup On, after Auto Makeup's own round trip.
      onWrite: (key, _value, parameters) => {
        if (applied || key !== preset) return;
        applied = true;
        (parameters as Map<string, number | string>).set(makeup, 1);
        peer?.notify("<id-a>", `/vd/parameters/${makeup}`, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    const keys = writes.map((write) => write.key);
    // Auto Makeup is round-tripped on its own before the preset, and written back once more at the end.
    expect(keys.filter((key) => key === makeup)).toHaveLength(3);
    expect(keys.indexOf(makeup)).toBeLessThan(keys.indexOf(preset));
    expect(itemOf(record, "channel.comp.gain", { channel: 2 })?.verdict).toBe("not_applicable");
    expect(keys).not.toContain(gain);
    expect(itemOf(record, "channel.comp.gain", { channel: 1 })?.verdict).toBe("round_tripped");
    expect(record.data.restore_lines).toEqual([]);
    expectAsRead(state(), values);
  });

  it("does not test the manual compressor values while a 1-knob the unit refused to write back is On", async () => {
    const values = fullUnit("URX22");
    const oneKnob = keyOf("URX22", "channel.comp.one-knob.on", { channel: 1 }) as string;
    const manual = ["channel.comp.threshold", "channel.comp.ratio", "channel.comp.gain", "channel.comp.knee", "channel.comp.attack", "channel.comp.release"];
    // The 1-knob takes its test write (On) and refuses every write after it.
    const writeResponses: Record<string, number> = {};
    const { peer, writes } = await unit("URX22", values, {
      writeResponses,
      onWrite: (key) => {
        if (key === oneKnob) writeResponses[`/vd/parameters/${oneKnob}`] = 404;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    const keys = writes.map((write) => write.key);
    for (const setting of manual) {
      expect(itemOf(record, setting, { channel: 1 })?.verdict, setting).toBe("not_applicable");
      expect(keys, setting).not.toContain(keyOf("URX22", setting, { channel: 1 }));
      expect(itemOf(record, setting, { channel: 2 })?.verdict, setting).toBe("round_tripped");
    }
    expect(itemOf(record, "channel.comp.one-knob.on", { channel: 1 })?.verdict).toBe("not_restored");
    expect(record.data.restore_lines).toEqual(["channel comp one-knob on set --channel=1 --value=off"]);
  });

  it("classes every control of a setting the unit drives as a side-effect item, written and read before what it drives", () => {
    // Every value read as false, so each rule reads every control it has.
    const controls = new Set<string>();
    const drives = deviceDriven((setting, target) => {
      const parameter = (target as { parameter?: string }).parameter;
      controls.add(parameter === undefined ? setting : `${setting} ${parameter}`);
      return false;
    });
    for (const setting of ["channel.comp.threshold", "channel.comp.gain", "channel.eq.band.gain"] as const) drives(setting, { channel: 1, band: "low" });
    drives("bus.peq.band.gain", { bus: "stereo", band: "low" });
    drives("bus.fx.parameter", { bus: "fx-1", effect: "mono-delay", parameter: "delay-time" });
    drives("channel.insert-fx.parameter", { channel: 1, effect: "multi-band-comp", parameter: "threshold-low" });
    drives("channel.insert-fx.parameter", { channel: 1, effect: "pitch-fix", parameter: "note-c" });
    expect([...controls].sort()).toEqual([
      "bus.fx.parameter sync",
      "bus.peq.one-knob.on",
      "channel.comp.auto-makeup",
      "channel.comp.one-knob.on",
      "channel.eq.one-knob.on",
      "channel.insert-fx.parameter midi-enable",
      "channel.insert-fx.parameter one-knob-on",
      "channel.insert-fx.parameter scale",
    ]);
    for (const control of controls) {
      const [setting, parameter] = control.split(" ");
      expect(parameter === undefined ? SIDE_EFFECT_SETTINGS.has(setting as SettingId) : SIDE_EFFECT_PARAMETERS.has(parameter), control).toBe(true);
    }
  });

  it("does not write a setting a plain test write left the unit driving", async () => {
    const values = fullUnit("URX22");
    const threshold = keyOf("URX22", "channel.comp.threshold", { channel: 1 }) as string;
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    let applied = false;
    const { peer, writes, state } = await unit("URX22", values, {
      // The Threshold's test write turns Auto Makeup On, before the Gain's test write.
      onWrite: (key, _value, parameters) => {
        if (applied || key !== threshold) return;
        applied = true;
        (parameters as Map<string, number | string>).set(makeup, 1);
        peer?.notify("<id-a>", `/vd/parameters/${makeup}`, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(writes.map((write) => write.key)).not.toContain(gain);
    expect(itemOf(record, "channel.comp.gain", { channel: 1 })?.verdict).toBe("not_applicable");
    expect(record.data.restore_lines).toEqual([]);
    expectAsRead(state(), values);
  });

  it("does not write back a setting a write back left the unit driving, until its control is written back again", async () => {
    const values = fullUnit("URX22");
    const threshold = keyOf("URX22", "channel.comp.threshold", { channel: 1 }) as string;
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    let thresholdWrites = 0;
    const { peer, writes } = await unit("URX22", values, {
      // The Threshold's write back turns Auto Makeup On, before the Gain's write back.
      onWrite: (key, _value, parameters) => {
        if (key !== threshold || ++thresholdWrites !== 2) return;
        (parameters as Map<string, number | string>).set(makeup, 1);
        peer?.notify("<id-a>", `/vd/parameters/${makeup}`, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    // Before the second write back, the Gain's test write only; Auto Makeup written back Off, the Gain is written back after it.
    const again = rewritten(record, writes);
    expect(writes.slice(0, writes.length - again.length).filter((write) => write.key === gain)).toHaveLength(1);
    expect(again.indexOf(gain)).toBeGreaterThan(again.indexOf(makeup));
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
  });

  it("does not write back a setting whose control's write back read as another value", async () => {
    const values = fullUnit("URX22");
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    // Auto Makeup's last write back stores On: its round trip's two writes, then the final write back.
    let makeupWrites = 0;
    // Its second write back stores On too.
    const { peer, writes } = await unit("URX22", values, { storeWrite: (path) => (path.endsWith(`/${makeup}`) && [3, 4].includes(++makeupWrites) ? 1 : undefined) });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(makeupWrites).toBe(4);
    expect(writes.filter((write) => write.key === gain)).toHaveLength(1);
    expect(itemOf(record, "channel.comp.auto-makeup", { channel: 1 })?.verdict).toBe("restore_mismatch");
    expect(itemOf(record, "channel.comp.gain", { channel: 1 })?.verdict).toBe("not_restored");
  });

  it("does not write a setting whose control changed and could not be read again", async () => {
    const values = fullUnit("URX22");
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 2 }) as string;
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 2 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 2 }) as string;
    const readResponses: Record<string, number> = {};
    let applied = false;
    const { peer, writes } = await unit("URX22", values, {
      readResponses,
      // The SSMCS preset's test write turns Auto Makeup On; no read of Auto Makeup answers after it.
      onWrite: (key, _value, parameters) => {
        if (applied || key !== preset) return;
        applied = true;
        (parameters as Map<string, number | string>).set(makeup, 1);
        readResponses[`/vd/parameters/${makeup}`] = 404;
        peer?.notify("<id-a>", `/vd/parameters/${makeup}`, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(applied).toBe(true);
    expect(writes.map((write) => write.key)).not.toContain(gain);
    expect(itemOf(record, "channel.comp.gain", { channel: 2 })?.verdict).toBe("not_applicable");
  });

  it("reads a control again when its change is notified while its read is answered, and does not write what it drives", async () => {
    const values = fullUnit("URX22");
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    // Auto Makeup's reads: the capture, its round trip's two, then the one before the Gain's test write. That read is
    // answered Off after a notification that it turned On, which the unit then holds.
    let makeupReads = 0;
    const { peer, writes } = await unit("URX22", values, {
      onRead: (key, parameters) => {
        if (key !== makeup || ++makeupReads !== 4) return;
        peer?.notify("<id-a>", `/vd/parameters/${makeup}`, 1);
        queueMicrotask(() => (parameters as Map<string, number | string>).set(makeup, 1));
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(makeupReads).toBeGreaterThan(4);
    expect(writes.map((write) => write.key)).not.toContain(gain);
    expect(itemOf(record, "channel.comp.gain", { channel: 1 })?.verdict).toBe("not_applicable");
  });

  it("does not write a setting whose control could not be read at capture", async () => {
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [makeup]: undecodable("URX22", "channel.comp.auto-makeup", { channel: 1 }) };
    const { peer, writes } = await unit("URX22", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.comp.auto-makeup", { channel: 1 })?.verdict).toBe("unread");
    expect(itemOf(record, "channel.comp.gain", { channel: 1 })?.verdict).toBe("not_applicable");
    expect(writes.map((write) => write.key)).not.toContain(gain);
    // A setting the unread control does not drive is still tested.
    expect(itemOf(record, "channel.comp.threshold", { channel: 1 })?.verdict).toBe("round_tripped");
    // Decided before any write: a dry run plans no write of the Gain.
    const dry = result((await urx(["self-test", "--dry-run", "--json"], peer.listPort)).stdout);
    expect(itemOf(dry, "channel.comp.gain", { channel: 1 })).toMatchObject({ verdict: "not_applicable", planned: null });
  });

  it("decides Pitch Fix's notes by MIDI Enable and the Scale as the unit holds them at each write", async () => {
    const rule = INSERT_FX_PARAMETER_RULES["channel.insert-fx.parameter"].effects["pitch-fix"] as unknown as { engine: number; parameters: Record<string, { slot: number }> };
    const at = (parameter: string) => `${rule.engine}:0:${rule.parameters[parameter]?.slot}`;
    // MIDI Enable Off and the Scale Custom: the notes are the user's.
    const values = fullUnit("URX44", { inserts: [{ setting: "channel.insert-fx.parameter", holder: { channel: 1 }, effect: "pitch-fix" }] });
    expect(values[at("midi-enable")]).toBe(0);
    expect(values[at("scale")]).toBe(0);
    let applied = false;
    const { peer, writes } = await unit("URX44", values, {
      // The Key's test write sets the Scale to Single, before the notes' test writes.
      onWrite: (key, _value, parameters) => {
        if (applied || key !== at("key")) return;
        applied = true;
        (parameters as Map<string, number | string>).set(at("scale"), 1);
        peer?.notify("<id-a>", `/vd/parameters/${at("scale")}`, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(applied).toBe(true);
    expect(writes.map((write) => write.key)).not.toContain(at("note-c"));
    expect(itemOf(record, "channel.insert-fx.parameter", { channel: 1, effect: "pitch-fix", parameter: "note-c" })?.verdict).toBe("not_applicable");
    // The Key itself, which nothing drives, round-trips.
    expect(itemOf(record, "channel.insert-fx.parameter", { channel: 1, effect: "pitch-fix", parameter: "key" })?.verdict).toBe("round_tripped");
  });

  it("takes a write its prerequisite refuses as not applicable, and writes back what changed it", async () => {
    const values = fullUnit("URX22");
    const type = keyOf("URX22", "channel.insert-fx.type", { channel: 1 }) as string;
    const bass = keyOf("URX22", "channel.insert-fx.parameter", { channel: 1, effect: "clean", parameter: "bass" }) ?? "697:0:9";
    const none = (INSERT_FX_RULES["channel.insert-fx.type"].value as unknown as { none: { raw: string } }).none.raw;
    expect(String(values[type])).not.toBe(none);
    let changed = false;
    const { peer, writes, state } = await unit("URX22", values, {
      // The Bass's test write turns channel 1's Insert-FX to none: the next Clean parameter's write is refused by its prerequisite.
      onWrite: (key, _value, parameters) => {
        if (changed || key !== bass) return;
        changed = true;
        (parameters as Map<string, number | string>).set(type, Number(none));
        peer?.notify("<id-a>", `/vd/parameters/${type}`, Number(none));
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    // The parameters written before it cannot be read back either: unread, a finding.
    expect(run.exit).toBe(1);
    const record = result(run.stdout);
    expect(changed).toBe(true);
    expect(itemOf(record, "channel.insert-fx.parameter", { channel: 1, effect: "clean", parameter: "middle" })?.verdict).toBe("not_applicable");
    expect(itemOf(record, "channel.insert-fx.parameter", { channel: 1, effect: "clean", parameter: "bass" })?.verdict).toBe("unread");
    expect(record.data.restore_lines).toEqual([]);
    expect(writes.filter((write) => write.key === type).length).toBeGreaterThanOrEqual(3);
    expectAsRead(state(), values);
  });

  it("writes an Insert-FX selector holding an effect to none, and one holding none to another holder's effect", async () => {
    const rule = INSERT_FX_RULES["channel.insert-fx.type"].value as unknown as { none: { raw: string }; choices: { token: string; raw: string; models?: string[] }[] };
    const effect = rule.choices.find((choice) => choice.models === undefined || choice.models.includes("URX44")) as { token: string; raw: string };
    // Channel 1 holds the effect, with its engine's parameters at their lowest values; channels 2 to 4 hold none.
    const values = fullUnit("URX44", { inserts: [{ setting: "channel.insert-fx.parameter", holder: { channel: 1 }, effect: effect.token }] });
    const first = keyOf("URX44", "channel.insert-fx.type", { channel: 1 }) as string;
    const second = keyOf("URX44", "channel.insert-fx.type", { channel: 2 }) as string;
    const { peer, writes, state } = await unit("URX44", values);
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(0);
    const at = (key: string) => writes.filter((write) => write.key === key).map((write) => String(write.value));
    expect(at(first).slice(0, 2)).toEqual([rule.none.raw, effect.raw]);
    expect(at(second).slice(0, 2)).toEqual([effect.raw, rule.none.raw]);
    expect(String(state().get(first))).toBe(effect.raw);
    expect(String(state().get(second))).toBe(rule.none.raw);
    // The engine's parameters are items once, at the first holder holding it.
    const parameters = itemsOf(result(run.stdout)).filter((item) => item.setting === "channel.insert-fx.parameter");
    expect(parameters.length).toBeGreaterThan(0);
    expect(parameters.every((item) => item.target.channel === 1 && item.target.effect === effect.token)).toBe(true);
  });
});
