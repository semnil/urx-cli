// A stopped `urx self-test` against the controlled peer (K30, ST-5, ST-6,
// ST-32): a Console Lock, the first Ctrl+C writing everything back and a
// second one stopping at once, a write accepted but not confirmed, a knob
// assignment stopped between its components, a write whose acceptance is
// unknown, and a Ctrl+C while each kind of request is unanswered (I3), while
// the run waits for a write's notification and at reads and writes spread
// over a whole run, each with its restore lines putting the unit back. Needs
// `pnpm build` and `pnpm build:native`.

import { KNOB_RULES, settingDefinitions, type Model, type SettingId } from "@urx/device-control/catalog";
import { targetsOf } from "@urx/device-control/operations";
import { describe, expect, it, vi } from "vitest";
import { SILENCE_SETTINGS } from "../src/self-test-classes.js";
import type { PeerUnit } from "./device-center-peer.js";
import { fullUnit, keyOf, keysOf, undecodable } from "./self-test-fixture.js";
import { FULL_RUN_MS, LOCK, commandFile, expectAsRead, interrupts, itemOf, itemsOf, readsOf, result, unit, urx, writesOf } from "./self-test-harness.js";

describe("a stopped self-test (ST-5, ST-6, ST-32)", { timeout: FULL_RUN_MS }, () => {
  it("stops at a Console Lock, writes nothing more, nothing back, and its restore lines put the unit back", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50, "725:0:1": 30 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    let writes = 0;
    let locked = false;
    const { peer, state } = await unit("URX22", values, {
      onWrite: () => {
        writes += 1;
      },
      // The lock is set while the silence writes' reads run, before any other test write.
      onRead: () => {
        if (locked || writes === 0) return;
        locked = true;
        peer?.notify("<id-a>", LOCK, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(record.data.restored).toBe(false);
    // Every silence write was accepted before the lock; nothing was written after them.
    expect(new Set(writesOf(peer.requests))).toEqual(silence);
    expect(writesOf(peer.requests)).toHaveLength(silence.size);
    const left = itemsOf(record).filter((item) => item.verdict === "not_restored");
    expect(left.length).toBe(silence.size);
    expect(left.every((item) => SILENCE_SETTINGS.has(item.setting as SettingId))).toBe(true);
    expect(record.data.restore_lines).toHaveLength(silence.size);
    expect(record.data.restore_lines).toContain("output level set --output=phones-1 --value=5");
    // The lines run as a command file once the unit is unlocked write back what was read.
    await peer.close();
    const unlocked = await unit("URX22", Object.fromEntries(state()));
    const replay = await urx(["run", commandFile(record.data.restore_lines as string[]), "--json"], unlocked.peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(unlocked.state(), values);
  });

  it("writes everything back at the first Ctrl+C after a test write, and ends as interrupted (ST-32)", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    let signal = interrupts();
    let count = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      // At the first side-effect test write, after every silence write.
      onWrite: () => {
        count += 1;
        if (count === silence.size + 1) signal.send();
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect(run.exit).toBe(130);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "interrupted" });
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    // The side-effect item's round trip finished with its write back; no other test write followed.
    const link = writes[silence.size]?.key as string;
    expect(writes.filter((write) => write.key === link).length).toBeGreaterThanOrEqual(2);
    expect(itemsOf(record).filter((item) => item.class === "plain" && item.test_read !== null)).toEqual([]);
    expectAsRead(state(), values);
    // The same in the human output: it says the run was interrupted after writing everything back.
    count = 0;
    signal = interrupts();
    const human = await urx(["self-test"], peer.listPort, { interrupts: signal });
    expect(human.exit).toBe(130);
    expect(human.stdout).toMatch(/; every written item was written back; the run was interrupted after writing everything back\n$/);
  });

  it("sends no test write, nor a component of one, after the first Ctrl+C, and writes back what was sent (ST-32)", async () => {
    const values = fullUnit("URX22");
    const [named, first, second] = KNOB_RULES["knob.assignment"].components.map((component) => `${component.paramId}:0:0`) as [string, string, string];
    const signal = interrupts();
    let knobWrites = 0;
    const { peer, state, writes } = await unit("URX22", values, {
      // Ctrl+C once the knob's test write has sent its first component.
      onWrite: (key) => {
        if (key === named && ++knobWrites === 1) signal.send();
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect(run.exit).toBe(130);
    const record = result(run.stdout);
    // Its other components took only the values read, from its write back.
    for (const key of [first, second]) expect(writes.filter((write) => write.key === key).map((write) => String(write.value)), key).toEqual([String(values[key] ?? "")]);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  for (const [label, model, read, count] of [
    ["a control's read before the Threshold's test write", "URX22", "comp-one-knob", 4],
    ["the recorder state's read before a source's test write", "URX44V", "recorder", 2],
  ] as const) {
    it(`sends no test write after the first Ctrl+C during ${label}, and writes back what was sent (ST-32)`, async () => {
      const values = fullUnit(model);
      const key = read === "recorder" ? ([...keysOf(model, ["recorder.state"])][0] as string) : (keyOf(model, "channel.comp.one-knob.on", { channel: 1 }) as string);
      // The setting whose test write that read comes before: a recorder source, or the Threshold of channel 1.
      const next = read === "recorder" ? keysOf(model, ["recorder.source"]) : new Set([keyOf(model, "channel.comp.threshold", { channel: 1 }) as string]);
      const signal = interrupts();
      // That read is held while Ctrl+C comes, and answered once it has.
      let reads = 0;
      let before = -1;
      const { peer, state, writes } = await unit(model, values, {
        holdIf: (method, at) => {
          if (method !== "get" || at !== key || ++reads !== count) return false;
          before = writes.length;
          setTimeout(() => {
            signal.send();
            setTimeout(() => peer?.answerHeld(), 100);
          }, 0);
          return true;
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
      expect(run.exit, label).toBe(130);
      const record = result(run.stdout);
      expect(before, label).toBeGreaterThan(0);
      expect(writes.map((write) => write.key).filter((each) => next.has(each)), label).toEqual([]);
      expect(record.data, label).toMatchObject({ restored: true, restore_lines: [] });
      expectAsRead(state(), values);
    });
  }

  it("stops at once at a second Ctrl+C while the run writes everything back, writing nothing more and no result", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    const signal = interrupts();
    let count = 0;
    let after = -1;
    const { peer, writes } = await unit("URX22", values, {
      // The first Ctrl+C at the first side-effect test write, the second at the next write after it.
      onWrite: () => {
        count += 1;
        if (count === silence.size + 1) signal.send();
        else if (count === silence.size + 2) {
          signal.send();
          after = writes.length;
        }
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { interrupts: signal });
    expect(run.exit).toBe(130);
    expect(run.stdout).toBe("");
    expect(after).toBeGreaterThan(0);
    expect(writes.length).toBe(after);
  });

  it("stops at a Console Lock after a test write, writes nothing back, and lists the restore lines in K36 order with the silence items last", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const silence = keysOf("URX22", SILENCE_SETTINGS);
    const link = keyOf("URX22", "channel.stereo-link", { channel: 1 }) as string;
    const path = `/vd/parameters/${link}`;
    let readsAtWrite: number | undefined;
    const { peer, state, writes } = await unit("URX22", values, {
      // Hold the first side-effect write's notification and freeze its deadline after the silence phase.
      unnotified: [path],
      onWrite: (key) => {
        if (key !== link || readsAtWrite !== undefined) return;
        readsAtWrite = readsOf(peer.requests).length;
        vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      },
    });
    let run: Awaited<ReturnType<typeof urx>>;
    try {
      const pending = urx(["self-test"], peer.listPort);
      // Once the wait is armed, the lock arrives first and the link notification wakes the wait.
      await vi.waitFor(() => expect(vi.isFakeTimers() && vi.getTimerCount() > 0).toBe(true), { interval: 0, timeout: 5000 });
      peer.notify("<id-a>", LOCK, 1);
      peer.notify("<id-a>", path, state().get(link));
      run = await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(readsOf(peer.requests).length).toBe(readsAtWrite);
    // A level already at its lowest value reads back as it was read, and needs no line.
    const floored = writes.filter((write) => silence.has(write.key) && String(write.value) !== String((values as Record<string, number | string>)[write.key] ?? 0)).length;
    expect(floored).toBeGreaterThan(0);
    expect(run.exit).toBe(6);
    expect(writesOf(peer.requests)).toHaveLength(silence.size + 1);
    const lines = run.stdout.split("\n");
    const at = lines.indexOf("self-test: these lines write back what was not restored, and after a setting whose write changes others what its writes were seen to change; save them to a file and run it with `urx run <file>` once the unit is unlocked or connected again:");
    expect(at).toBeGreaterThan(0);
    const restore = lines.slice(at + 1).filter((line) => line !== "" && !line.startsWith("self-test:"));
    // The side-effect write leaves every item to test not known (ST-35), so each has its line as first read; the silence
    // items come last.
    expect(restore[0]).toBe("channel stereo-link set --channel=1 --value=off");
    expect(restore.length).toBeGreaterThan(floored + 1);
    const level = /^(output level|bus fader|input gain|source gain) set /;
    expect(restore.slice(-floored).every((line) => level.test(line))).toBe(true);
    expect(restore.slice(0, -floored).some((line) => level.test(line))).toBe(false);
    // The restore lines run as a command file put the unit back.
    const replay = await urx(["run", commandFile(restore)], peer.listPort);
    expect(replay.exit).toBe(0);
    expectAsRead(state(), values);
  });

  it("lists no restore line for a side-effect item written back and unchanged since, when a stop comes later", async () => {
    const threshold = keyOf("URX22", "channel.comp.threshold", { channel: 1 }) as string;
    const { peer } = await unit("URX22", fullUnit("URX22"), {
      // A Console Lock at the Threshold's test write, after every side-effect round trip.
      onWrite: (key) => {
        if (key === threshold) peer?.notify("<id-a>", LOCK, 1);
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    const lines = record.data.restore_lines as string[];
    expect(lines.some((line) => line.startsWith("channel comp threshold set --channel=1 "))).toBe(true);
    expect(lines.some((line) => line.startsWith("channel stereo-link set "))).toBe(false);
    expect(itemOf(record, "channel.stereo-link", { channel: 1 })?.verdict).toBe("round_tripped");
  });

  it("reports a write back the unit accepted but a stop came before confirming as unconfirmed, and lists it", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [pan]: 10 };
    let panWrites = 0;
    let stopAt = false;
    const { peer, state } = await unit("URX22", values, {
      // The pan's write back is accepted and ignored, with no notification; a Console Lock at the next write.
      storeWrite: (path) => (path.endsWith(`/${pan}`) && ++panWrites === 2 ? null : undefined),
      onWrite: (key) => {
        if (stopAt) peer?.notify("<id-a>", LOCK, 1);
        stopAt = key === pan && panWrites === 2;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(String(state().get(pan))).not.toBe("10");
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("unconfirmed");
    expect(record.data.restore_lines).toContain("channel pan set --channel=1 --value=10");
  });

  it("reports a test write the unit accepted but a stop came before confirming as unconfirmed, and lists it", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [pan]: 10 };
    let stopAt = false;
    const { peer } = await unit("URX22", values, {
      // The pan's test write is accepted and ignored, with no notification; a Console Lock at the next write.
      storeWrite: (path) => (path.endsWith(`/${pan}`) ? null : undefined),
      onWrite: (key) => {
        if (stopAt) peer?.notify("<id-a>", LOCK, 1);
        stopAt = key === pan;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(6);
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("unconfirmed");
    expect(record.data.restore_lines).toContain("channel pan set --channel=1 --value=10");
  });

  it("keeps an accepted test write unconfirmed behind a write back of the value read, and lists the item", async () => {
    const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
    const values = { ...fullUnit("URX22"), [pan]: 10 };
    let panWrites = 0;
    let stopAt = false;
    const { peer, state } = await unit("URX22", values, {
      // The pan's test read is a value no read decodes, neither write is notified, and the write back is ignored.
      readSequences: { [`/vd/parameters/${pan}`]: [10, null, undecodable("URX22", "channel.pan", { channel: 1 }), 11] },
      unnotified: [`/vd/parameters/${pan}`],
      storeWrite: (path) => (path.endsWith(`/${pan}`) && ++panWrites === 2 ? null : undefined),
      onWrite: (key) => {
        if (stopAt) peer?.notify("<id-a>", LOCK, 1);
        stopAt = key === pan && panWrites === 2;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort, { timing: { deadlineMs: 50, windowMs: 5 } });
    expect(run.exit).toBe(6);
    expect(String(state().get(pan))).not.toBe("10");
    const record = result(run.stdout);
    expect(itemOf(record, "channel.pan", { channel: 1 })?.verdict).toBe("unconfirmed");
    expect(record.data.restore_lines).toContain("channel pan set --channel=1 --value=10");
  });

  it("lists a knob assignment the floor guard stopped after the unit took its first component", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    const components = KNOB_RULES["knob.assignment"].components.map((component) => `${component.paramId}:0:0`);
    let held = false;
    const { peer, writes } = await unit("URX22", values, {
      unnotified: components.map((component) => `/vd/parameters/${component}`),
      // The knob's first component's write is held while the phones level is notified above its lowest value, then taken.
      holdIf: (method, key) => {
        if (held || method !== "post" || key !== components[0]) return false;
        held = true;
        setTimeout(() => {
          peer?.notify("<id-a>", "/vd/parameters/725:0:0", 30);
          setTimeout(() => peer?.answerHeld(), 100);
        }, 0);
        return true;
      },
    });
    const run = await urx(["self-test", "--json"], peer.listPort);
    const record = result(run.stdout);
    expect(held).toBe(true);
    expect(record.error).toMatchObject({ code: "precondition_failed" });
    expect(writes.map((write) => write.key).filter((key) => components.includes(key))).toEqual([components[0]]);
    const item = itemsOf(record).find((each) => each.setting === "knob.assignment" && JSON.stringify(each.target) === JSON.stringify((targetsOf(settingDefinitions["knob.assignment"].rule, "URX22") as object[])[0]));
    expect(item?.verdict).toBe("unconfirmed");
    expect((record.data.restore_lines as string[]).some((each) => each.startsWith("knob assignment set --bank=1 --knob=a "))).toBe(true);
  });

  for (const [refused, line] of [
    [1, false],
    [2, true],
    [3, true],
  ] as const) {
    it(`lists a knob assignment whose write the unit refused at component ${refused}${line ? " after taking the ones before it" : ", taking none"}${line ? "" : ", with no line"}`, async () => {
      const values = fullUnit("URX22");
      const knob = KNOB_RULES["knob.assignment"];
      const components = knob.components.map((component) => `${component.paramId}:0:0`);
      const writeResponses: Record<string, number> = { [`/vd/parameters/${components[refused - 1]}`]: 404 };
      let taken = false;
      let stopAt = false;
      const { peer } = await unit("URX22", values, {
        writeResponses,
        // No component's write is notified, so only the run's own account of what the unit took tells the knob changed.
        unnotified: components.map((component) => `/vd/parameters/${component}`),
        // A Console Lock at the write after the knob's test write.
        onWrite: (key) => {
          if (stopAt && !components.includes(key)) peer?.notify("<id-a>", LOCK, 1);
          if (components.includes(key)) taken = true;
          stopAt ||= components.includes(key);
        },
        holdIf: (method, key) => {
          // A refusal of the first component takes nothing: stop at the next write all the same.
          if (method === "post" && key === components[0] && refused === 1) stopAt = true;
          return false;
        },
      });
      const run = await urx(["self-test", "--json"], peer.listPort);
      expect(run.exit).toBe(6);
      const record = result(run.stdout);
      const item = itemsOf(record).find((each) => each.setting === "knob.assignment" && JSON.stringify(each.target) === JSON.stringify((targetsOf(settingDefinitions["knob.assignment"].rule, "URX22") as object[])[0]));
      expect(taken).toBe(refused > 1);
      expect(item?.verdict).toBe(line ? "unconfirmed" : "rejected");
      expect((record.data.restore_lines as string[]).some((each) => each.startsWith("knob assignment set --bank=1 --knob=a "))).toBe(line);
    });
  }

  it("stops at a write whose acceptance is unknown, keeps its uncertain verdict, exits 5 and lists the item among the restore lines", async () => {
    // The unit takes the write to channel 2's switch and never answers it: the transport's response deadline passes.
    const { peer } = await unit("URX22", fullUnit("URX22"), { holdWrites: ["/vd/parameters/140:0:1"] });
    const run = await urx(["self-test", "--json"], peer.listPort);
    expect(run.exit).toBe(5);
    const record = result(run.stdout);
    expect(record.error).toMatchObject({ code: "response_timeout" });
    expect(itemOf(record, "channel.on", { channel: 1 })?.verdict).toBe("not_restored");
    expect(itemOf(record, "channel.on", { channel: 2 })?.verdict).toBe("uncertain");
    expect(record.data.restore_lines).toContain("channel on set --channel=1 --value=off");
    expect(record.data.restore_lines).toContain("channel on set --channel=2 --value=off");
  });
});

describe("a self-test stopped at any point (ST-5, ST-6)", { timeout: 120_000 }, () => {
  const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
  const oneKnob = keyOf("URX22", "channel.comp.one-knob.on", { channel: 1 }) as string;
  for (const [label, model, at, count] of [
    ["the guard's registration", "URX22", "regist 895:0:0", 1],
    ["a capture read", "URX22", "get 139:0:0", 1],
    ["an effect parameter's capture read", "URX22", "get 681:0:7", 1],
    ["a subscription's registration", "URX22", "regist 140:0:0", 1],
    ["a level's floor write", "URX22", "post 725:0:0", 1],
    ["a control's read before a setting it may drive", "URX22", `get ${oneKnob}`, 4],
    ["the recorder state's read before a source write", "URX44V", "get 836:0:0", 2],
    ["a write back", "URX22", `post ${pan}`, 2],
    ["a final read", "URX22", `get ${pan}`, 4],
  ] as const satisfies readonly (readonly [string, Model, string, number])[]) {
    // Each case waits out the response deadline of the request it holds (N2): run at once, the waits overlap.
    it.concurrent(`exits 130 at Ctrl+C while ${label} is unanswered, and its restore lines put the unit back`, async ({ expect, onTestFinished }) => {
      const values = { ...fullUnit(model), "725:0:0": 50 };
      const signal = interrupts();
      const counts = new Map<string, number>();
      let held = false;
      const { peer: stopped, state } = await unit(
        model,
        values,
        {
          holdIf: (method, key) => {
            const request = `${method} ${key}`;
            counts.set(request, (counts.get(request) ?? 0) + 1);
            if (held || request !== at || counts.get(request) !== count) return false;
            held = true;
            queueMicrotask(() => signal.send());
            return true;
          },
        },
        onTestFinished,
      );
      const run = await urx(["self-test", "--json"], stopped.listPort, { interrupts: signal });
      expect(held, label).toBe(true);
      expect(run.exit, label).toBe(130);
      const lines = result(run.stdout).data.restore_lines as string[];
      if (lines.length > 0) expect((await urx(["run", commandFile(lines, onTestFinished)], stopped.listPort)).exit, label).toBe(0);
      expectAsRead(state(), values);
    });
  }

  it("exits 130 at Ctrl+C while the run waits for a write's notification, after writing everything back", async () => {
    const values = { ...fullUnit("URX22"), [pan]: 10 };
    const signal = interrupts();
    let sent = false;
    const { peer: stopped, state } = await unit("URX22", values, {
      unnotified: [`/vd/parameters/${pan}`],
      onWrite: (key) => {
        if (key !== pan || sent) return;
        sent = true;
        signal.send();
      },
    });
    const run = await urx(["self-test", "--json"], stopped.listPort, { interrupts: signal, timing: { deadlineMs: 300, windowMs: 5 } });
    expect(run.exit).toBe(130);
    const record = result(run.stdout);
    expect(record.data).toMatchObject({ restored: true, restore_lines: [] });
    expectAsRead(state(), values);
  });

  it("exits 130 at Ctrl+C at a read or a write anywhere in the run, and its restore lines put the unit back", async () => {
    const values = { ...fullUnit("URX22"), "725:0:0": 50 };
    // The reads and writes of a whole run, to stop at points spread over it, the last read among them.
    let events = 0;
    const whole = await unit("URX22", values, { onRead: () => void (events += 1), onWrite: () => void (events += 1) });
    expect((await urx(["self-test", "--json"], whole.peer.listPort)).exit).toBe(0);
    await whole.peer.close();
    expect(events).toBeGreaterThan(1000);
    const points = Array.from({ length: 16 }, (_, index) => 1 + Math.floor((index * (events - 1)) / 15));
    for (const point of points) {
      const signal = interrupts();
      let seen = 0;
      const at = () => {
        seen += 1;
        if (seen === point) signal.send();
      };
      const { peer: stopped, state } = await unit("URX22", values, { onRead: at, onWrite: at });
      const run = await urx(["self-test", "--json"], stopped.listPort, { interrupts: signal });
      expect(run.exit, `stopped at ${point} of ${events}`).toBe(130);
      const record = result(run.stdout);
      const lines = record.data.restore_lines as string[];
      if (lines.length > 0) expect((await urx(["run", commandFile(lines)], stopped.listPort)).exit, `replay after ${point}`).toBe(0);
      expectAsRead(state(), values);
      await stopped.close();
    }
  });
});

describe("a self-test stopped while a request is unanswered (ST-5, I3)", { timeout: 120_000 }, () => {
  const mainLeft = keyOf("URX44V", "output.source", { output: "main", side: "left" }) as string;
  const pan = keyOf("URX22", "channel.pan", { channel: 1 }) as string;
  const name = keyOf("URX22", "channel.name", { channel: 1 }) as string;
  interface Stop {
    readonly label: string;
    readonly model: Model;
    /** The request held, `<method> <paramId:x:y>`, and which of its sends. */
    readonly at: string;
    readonly count: number;
    readonly presses: 1 | 2;
    readonly values?: Readonly<Record<string, number | string>>;
    readonly settings?: Partial<PeerUnit>;
    /** An item the stop leaves with this verdict. */
    readonly item?: { readonly setting: string; readonly target: Record<string, string | number>; readonly verdict: string | null };
  }
  const stops: readonly Stop[] = [
    { label: "the recorder state's read before the capture", model: "URX44V", at: "get 836:0:0", count: 1, presses: 1 },
    { label: "the recorder state's read before the capture", model: "URX44V", at: "get 836:0:0", count: 1, presses: 2 },
    { label: "a source pair's capture read as stored", model: "URX44V", at: `get ${mainLeft}`, count: 1, presses: 1 },
    { label: "a source pair's capture read as stored", model: "URX44V", at: `get ${mainLeft}`, count: 1, presses: 2 },
    // An LCD selection that names no element is read again as the unit stores it, before any write (ST-29).
    { label: "the read as stored of a value its write cannot give back", model: "URX22", at: "get 762:0:0", count: 2, presses: 1, values: { "762:0:0": 512 } },
    // FX 1's REV-X Room Size, read a third time by the Reverb Time's plan, which reads it of the unit.
    // The Reverb Time is left untested: its plan was stopped, not refused.
    {
      label: "a read a test write's plan makes",
      model: "URX22",
      at: "get 681:0:12",
      count: 3,
      presses: 1,
      item: { setting: "bus.fx.parameter", target: { bus: "fx-1", effect: "rev-x-hall", parameter: "reverb-time" }, verdict: null },
    },
    { label: "the guard's registration", model: "URX22", at: "regist 895:0:0", count: 1, presses: 2 },
    { label: "the guard's lock read", model: "URX22", at: "get 895:0:0", count: 1, presses: 1 },
    { label: "a test write", model: "URX22", at: `post ${pan}`, count: 1, presses: 2 },
    // The phones level keeps 5 whatever is written, so the levels are written back and nothing else.
    { label: "a level's write back after the levels did not floor", model: "URX22", at: "post 725:0:0", count: 2, presses: 2, values: { "725:0:0": 50 }, settings: { storeWrite: (path) => (path.endsWith("/725:0:0") ? 50 : undefined) } },
    // A name held as a preset is never written, and read once more at the end (ST-30).
    { label: "the final read of a name held as a preset", model: "URX22", at: `get ${name}`, count: 2, presses: 2, values: { [name]: 3 } },
  ];
  for (const { label, model, at, count, presses, values: extra, settings, item } of stops) {
    // Each case waits out the response deadline of the request it holds (N2): run at once, the waits overlap.
    it.concurrent(`exits 130 at ${presses === 1 ? "Ctrl+C" : "a second Ctrl+C"} while ${label} is unanswered, ${presses === 1 ? "writing nothing" : "with no result and nothing more sent"}`, async ({ expect, onTestFinished }) => {
      const values = { ...fullUnit(model), ...extra };
      const signal = interrupts();
      const counts = new Map<string, number>();
      let held = -1;
      const { peer: stopped, state } = await unit(
        model,
        values,
        {
          ...settings,
          holdIf: (method, key) => {
            const request = `${method} ${key}`;
            counts.set(request, (counts.get(request) ?? 0) + 1);
            if (held >= 0 || request !== at || counts.get(request) !== count) return false;
            held = stopped.requests.length;
            queueMicrotask(() => {
              for (let press = 0; press < presses; press += 1) signal.send();
            });
            return true;
          },
        },
        onTestFinished,
      );
      const run = await urx(["self-test", "--json"], stopped.listPort, { interrupts: signal });
      expect(held, label).toBeGreaterThan(0);
      expect(run.exit, label).toBe(130);
      if (presses === 2) {
        // A second Ctrl+C stops every wait: no result, and no request after the one held, though what was written stays so.
        expect(run.stdout, label).toBe("");
        expect(stopped.requests.slice(held).filter((request) => !request.includes("operation=unregist")), label).toEqual([]);
      } else {
        const record = result(run.stdout);
        expect(record.error, label).toMatchObject({ code: "interrupted" });
        expect(record.data.restore_lines, label).toEqual([]);
        // Stopped before the first write: nothing was written, and nothing after the held read was read.
        expect(writesOf(stopped.requests), label).toEqual([]);
        expect(readsOf(stopped.requests.slice(held)), label).toEqual([]);
        if (item !== undefined) expect(itemOf(record, item.setting, item.target)?.verdict, label).toBe(item.verdict);
        expectAsRead(state(), values);
      }
    });
  }
});
