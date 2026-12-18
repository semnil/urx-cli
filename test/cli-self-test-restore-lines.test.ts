// The restore lines of `urx self-test`'s side-effect items against the
// controlled peer (K30, ST-2): each line followed by the lines of what it
// changes, whatever their K36 order, a chain or a group of side-effect
// settings, and the change a notification is taken to come from. Needs
// `pnpm build` and `pnpm build:native`.

import { describe, expect, it } from "vitest";
import { fullUnit, keyOf, otherRaw } from "./self-test-fixture.js";
import { FULL_RUN_MS, commandFile, expectAsRead, interrupts, itemOf, result, rewritten, unit, urx } from "./self-test-harness.js";

describe("side-effect items (ST-2)", { timeout: FULL_RUN_MS }, () => {
  it("follows a restore line of a side-effect setting with the lines of what its round trip was seen to change", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    values[pan] = 10;
    // Every link write centres the pan; the link's last write back stores On.
    let linkWrites = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      writeEffects: { [`/vd/parameters/${link}`]: { [pan]: 0 } },
      // Its second write back stores On too; a later write is taken.
      storeWrite: (path) => (path.endsWith(`/${link}`) && [3, 4].includes(++linkWrites) ? 1 : undefined),
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })?.verdict).toBe("restore_mismatch");
    // The pan was written back after the link and reads as it was read; its line follows the link's, as its second write back did.
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("round_tripped");
    expect(record.data.restore_lines).toEqual(["channel stereo-link set --channel=1 --value=off", "channel pan set --channel=1 --value=10"]);
    expect(rewritten(record, writes)).toEqual([link, pan]);
    const replay = await urx(["run", commandFile(record.data.restore_lines as string[])], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("puts the line of a setting a side-effect line changes after that line, whatever their K36 order", async () => {
    const values = fullUnit("URX22");
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const threshold = keyOf("URX22", "channel.comp.threshold", { channel: 1 }) as string;
    const moved = otherRaw("URX22", "channel.comp.threshold", { channel: 1 }, values[threshold] as number) as number;
    // Every preset write moves the Threshold; the preset's last write back stores another preset.
    let presetWrites = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      writeEffects: { [`/vd/parameters/${preset}`]: { [threshold]: moved } },
      // Its second write back stores another preset too; a later write is taken.
      storeWrite: (path, value) => (path.endsWith(`/${preset}`) && [3, 4].includes(++presetWrites) ? otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, value) : undefined),
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    const lines = record.data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel ssmcs preset set --channel=1 ")).toBeGreaterThanOrEqual(0);
    expect(at("channel comp threshold set --channel=1 ")).toBeGreaterThan(at("channel ssmcs preset set --channel=1 "));
    expect(lines.filter((line) => line.startsWith("channel comp threshold set --channel=1 "))).toHaveLength(1);
    const again = rewritten(record, writes);
    expect(again.indexOf(threshold)).toBeGreaterThan(again.indexOf(preset));
    expect(again.filter((key) => key === threshold)).toHaveLength(1);
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("follows the line of a setting a side-effect line changes with the lines of what that setting's own round trip changed", async () => {
    const values = fullUnit("URX22");
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const oneKnob = keyOf("URX22", "channel.comp.one-knob.on", { channel: 1 }) as string;
    const threshold = keyOf("URX22", "channel.comp.threshold", { channel: 1 }) as string;
    const moved = otherRaw("URX22", "channel.comp.threshold", { channel: 1 }, values[threshold] as number) as number;
    // Every link write turns the 1-knob On, and every 1-knob write moves the Threshold; the link's last write back stores On.
    let linkWrites = 0;
    const { peer, state } = await unit("URX22", values, {
      writeEffects: { [`/vd/parameters/${link}`]: { [oneKnob]: 1 }, [`/vd/parameters/${oneKnob}`]: { [threshold]: moved } },
      // Its second write back stores On too; a later write is taken.
      storeWrite: (path) => (path.endsWith(`/${link}`) && [3, 4].includes(++linkWrites) ? 1 : undefined),
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })?.verdict).toBe("restore_mismatch");
    const lines = record.data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel stereo-link set --channel=1 ")).toBe(0);
    expect(at("channel comp one-knob on set --channel=1 ")).toBeGreaterThan(0);
    expect(at("channel comp threshold set --channel=1 ")).toBeGreaterThan(at("channel comp one-knob on set --channel=1 "));
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("keeps the line of a setting the unit drives when the lines are made, once the lines before it make it manual", async () => {
    const values = fullUnit("URX22");
    const makeup = keyOf("URX22", "channel.comp.auto-makeup", { channel: 1 }) as string;
    const gain = keyOf("URX22", "channel.comp.gain", { channel: 1 }) as string;
    const moved = otherRaw("URX22", "channel.comp.gain", { channel: 1 }, values[gain] as number) as number;
    // Turning Auto Makeup Off moves the Gain; Auto Makeup's last write back stores On, leaving the Gain as it was read.
    let makeupWrites = 0;
    const { peer, state } = await unit("URX22", values, {
      // Its second write back stores On too; a later write is taken.
      storeWrite: (path) => (path.endsWith(`/${makeup}`) && [3, 4].includes(++makeupWrites) ? 1 : undefined),
      onWrite: (key, value, parameters) => {
        if (key !== makeup || Number(value) !== 0) return;
        (parameters as Map<string, number | string>).set(gain, moved);
        peer?.notify("<id-a>", `/vd/parameters/${gain}`, moved);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.comp.auto-makeup", { channel: 1 })?.verdict).toBe("restore_mismatch");
    const lines = record.data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel comp auto-makeup set --channel=1 ")).toBe(0);
    expect(at("channel comp gain set --channel=1 ")).toBeGreaterThan(0);
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("orders a chain of side-effect lines so each runs before every line of what it changes, as the second write back runs", async () => {
    const values = fullUnit("URX22");
    const at = (setting: string) => keyOf("URX22", setting, { channel: 1 }) as string;
    const [mode, oneKnob, makeup, level, pan] = ["channel.processing-mode", "channel.comp.one-knob.on", "channel.comp.auto-makeup", "channel.comp.one-knob.level", "channel.pan"].map(at) as string[];
    const other = (setting: string, key: string) => otherRaw("URX22", setting, { channel: 1 }, values[key] as number | string);
    // The 1-knob level's writes change Auto Makeup, Auto Makeup's the 1-knob, the 1-knob's the processing mode, and the
    // mode's the pan: each final write back changes the one written back before it.
    const { peer, state, writes } = await unit("URX22", values, {
      writeEffects: {
        [`/vd/parameters/${level}`]: { [makeup]: other("channel.comp.auto-makeup", makeup) },
        [`/vd/parameters/${makeup}`]: { [oneKnob]: other("channel.comp.one-knob.on", oneKnob) },
        [`/vd/parameters/${oneKnob}`]: { [mode]: other("channel.processing-mode", mode) },
        [`/vd/parameters/${mode}`]: { [pan]: other("channel.pan", pan) },
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    // The second write back runs in the order the lines would, each before what it changes, and puts everything back.
    const again = rewritten(record, writes);
    const order = [makeup, oneKnob, mode, pan].map((key) => again.indexOf(key));
    expect(order.every((position) => position >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("orders two side-effect lines that change each other by which one last changed the other", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    // Writing another processing mode moves the preset; writing the mode read moves nothing; every preset write moves the mode.
    const { peer, state, writes } = await unit("URX22", values, {
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        if (key === mode && String(value) !== String(values[mode])) {
          held.set(preset, otherPreset);
          peer?.notify("<id-a>", `/vd/parameters/${preset}`, otherPreset);
        }
        if (key === preset) {
          held.set(mode, otherMode);
          peer?.notify("<id-a>", `/vd/parameters/${mode}`, otherMode);
        }
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    // The second write back writes the preset before the mode it moves, and puts both back.
    const again = rewritten(record, writes);
    expect(again.indexOf(preset)).toBeGreaterThanOrEqual(0);
    expect(again.indexOf(mode)).toBeGreaterThan(again.indexOf(preset));
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("lists two side-effect settings each of whose writes changes the other, though no line of them runs first without changing the other", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    // Every write of either, its write back of the value read included, moves the other: the two cannot both be put back.
    const { peer, writes } = await unit("URX22", values, {
      onWrite: (key, _value, parameters) => {
        const held = parameters as Map<string, number | string>;
        if (key === mode) {
          held.set(preset, otherPreset);
          peer?.notify("<id-a>", `/vd/parameters/${preset}`, otherPreset);
        }
        if (key === preset) {
          held.set(mode, otherMode);
          peer?.notify("<id-a>", `/vd/parameters/${mode}`, otherMode);
        }
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    // The second write back writes the preset, then the mode, which moves the preset again.
    expect(rewritten(record, writes)).toEqual([preset, mode]);
    expect(record.data.restored).toBe(false);
    // The mode, which no other write changed last, comes first; its line moves the preset, whose line follows.
    expect((record.data.restore_lines as string[]).filter((line) => /^channel (processing-mode|ssmcs preset) /.test(line))).toEqual([
      expect.stringMatching(/^channel processing-mode set --channel=1 /),
      expect.stringMatching(/^channel ssmcs preset set --channel=1 /),
    ]);
  });

  it("puts the line of a setting a group of side-effect settings changes after the whole group", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    // Input 1's Clip Safe comes before the group in K36 order.
    const threshold = keyOf("URX22", "input.clip-safe", { input: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    const moved = otherRaw("URX22", "input.clip-safe", { input: 1 }, values[threshold] as number) as number;
    // Another mode moves the preset; every preset write moves the mode and Clip Safe, each notified where it changes.
    const { peer, state, writes } = await unit("URX22", values, {
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        const move = (at: string, to: number | string) => {
          if (String(held.get(at)) === String(to)) return;
          held.set(at, to);
          peer?.notify("<id-a>", `/vd/parameters/${at}`, to);
        };
        if (key === mode && String(value) !== String(values[mode])) move(preset, otherPreset);
        if (key === preset) {
          move(mode, otherMode);
          move(threshold, moved);
        }
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    // The second write back writes the group before Clip Safe, which it changes, and puts all three back.
    const again = rewritten(record, writes);
    const group = [again.indexOf(mode), again.indexOf(preset)];
    expect(group.every((index) => index >= 0)).toBe(true);
    expect(again.indexOf(threshold)).toBeGreaterThan(Math.max(...group));
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("takes no cause from a notification older than the item's own write back and its read", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    const signal = interrupts();
    let presetWrites = 0;
    let modeWrites = 0;
    // Another mode moves the preset and every preset write moves the mode, each notified where it changes; the preset's
    // own writes are not notified, its write back keeps the preset the mode gave it, and its final write back, the write
    // after the mode's, is held while Ctrl+C comes.
    let presetPosts = 0;
    const { peer, state } = await unit("URX22", values, {
      unnotified: [`/vd/parameters/${preset}`],
      storeWrite: (path) => (path.endsWith(`/${preset}`) && ++presetWrites === 2 ? otherPreset : undefined),
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        const move = (at: string, to: number | string) => {
          if (String(held.get(at)) === String(to)) return;
          held.set(at, to);
          peer?.notify("<id-a>", `/vd/parameters/${at}`, to);
        };
        if (key === mode) {
          modeWrites += 1;
          if (String(value) !== String(values[mode])) move(preset, otherPreset);
        }
        if (key === preset) move(mode, otherMode);
      },
      holdIf: (method, key) => {
        if (method !== "post" || key !== preset || presetPosts++ !== 2) return false;
        queueMicrotask(() => signal.send());
        return true;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal, timing: { deadlineMs: 50, windowMs: 5 } });
    expect([130, 5]).toContain(run.exit);
    expect(modeWrites).toBe(3);
    const lines = result(run.stdout).data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel ssmcs preset set --channel=1 ")).toBeGreaterThanOrEqual(0);
    expect(at("channel processing-mode set --channel=1 ")).toBeGreaterThan(at("channel ssmcs preset set --channel=1 "));
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("puts a group's item after the member whose write made its last change, before what was left changed", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    const signal = interrupts();
    let modePosts = 0;
    // Another mode moves the preset and every preset write moves the mode, each notified where it changes; the mode's
    // final write back is held and Ctrl+C follows, so the mode is left unconfirmed and the preset back at the value read.
    const { peer, state } = await unit("URX22", values, {
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        const move = (at: string, to: number | string) => {
          if (String(held.get(at)) === String(to)) return;
          held.set(at, to);
          peer?.notify("<id-a>", `/vd/parameters/${at}`, to);
        };
        if (key === mode && String(value) !== String(values[mode])) move(preset, otherPreset);
        if (key === preset) move(mode, otherMode);
      },
      holdIf: (method, key) => {
        if (method !== "post" || key !== mode || ++modePosts !== 3) return false;
        queueMicrotask(() => signal.send());
        return true;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect([130, 5]).toContain(run.exit);
    expect(modePosts).toBe(3);
    const record = result(run.stdout);
    // A write in flight at Ctrl+C: whether the unit took it is not known.
    expect(["unconfirmed", "uncertain"]).toContain(itemOf(record, "channel.processing-mode", { channel: 1 })?.verdict);
    const lines = record.data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel ssmcs preset set --channel=1 ")).toBeGreaterThanOrEqual(0);
    expect(at("channel processing-mode set --channel=1 ")).toBeGreaterThan(at("channel ssmcs preset set --channel=1 "));
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("puts a group's item left changed before one back at the value read where nothing tells which changes the other", async () => {
    const values = fullUnit("URX22");
    const mode = keyOf("URX22", "channel.processing-mode", { channel: 1 }) as string;
    const preset = keyOf("URX22", "channel.ssmcs.preset", { channel: 1 }) as string;
    const otherMode = otherRaw("URX22", "channel.processing-mode", { channel: 1 }, values[mode] as number | string);
    const otherPreset = otherRaw("URX22", "channel.ssmcs.preset", { channel: 1 }, values[preset] as number | string);
    const signal = interrupts();
    let presetWrites = 0;
    let presetPosts = 0;
    let modeWrites = 0;
    // Another mode moves the preset and every preset write moves the mode, each notified where it changes; the preset's
    // write back stores another preset, and its final write back, the write after the mode's, is held while Ctrl+C comes.
    const { peer, state } = await unit("URX22", values, {
      storeWrite: (path) => (path.endsWith(`/${preset}`) && ++presetWrites === 2 ? otherPreset : undefined),
      onWrite: (key, value, parameters) => {
        const held = parameters as Map<string, number | string>;
        const move = (at: string, to: number | string) => {
          if (String(held.get(at)) === String(to)) return;
          held.set(at, to);
          peer?.notify("<id-a>", `/vd/parameters/${at}`, to);
        };
        if (key === mode) {
          modeWrites += 1;
          if (String(value) !== String(values[mode])) move(preset, otherPreset);
        }
        if (key === preset) move(mode, otherMode);
      },
      holdIf: (method, key) => {
        if (method !== "post" || key !== preset || presetPosts++ !== 2) return false;
        queueMicrotask(() => signal.send());
        return true;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect([130, 5]).toContain(run.exit);
    expect(modeWrites).toBe(3);
    const lines = result(run.stdout).data.restore_lines as string[];
    const at = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("channel processing-mode set --channel=1 ")).toBeGreaterThan(at("channel ssmcs preset set --channel=1 "));
    const replay = await urx(["run", commandFile(lines)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });
});
