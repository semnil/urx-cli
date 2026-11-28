// The conditions a dry run's earlier unsent writes can change (O13, W4), by
// the setting and target each one names. A later write's dry run reports
// such a condition unverified instead of refusing it. The set only grows
// within one run; nothing is predicted or simulated.
//
// The same effects as urx-device's CURRENT composition (`PendingEffects` in
// packages/control/src/composition/apply.ts), which does not export them: an
// FX bus's type write changes its type and resets Room Size; a Room Size
// write changes the Reverb Time conversion; an EQ Type write changes the GEQ
// type; a Limit write changes that side's range, and a Link write copies the
// Limit to the other side; a Follow USB write changes Follow USB.

import type { UnverifiedCondition } from "@urx/device-control/operations";

export interface PlannedWrite {
  readonly setting: string;
  readonly target: unknown;
}

export class PendingEffects {
  readonly #conditions = new Map<string, Set<UnverifiedCondition>>();

  #mark(key: string, ...conditions: UnverifiedCondition[]): void {
    const set = this.#conditions.get(key) ?? new Set<UnverifiedCondition>();
    for (const condition of conditions) set.add(condition);
    this.#conditions.set(key, set);
  }

  /** Records an unsent write's effects. */
  add(write: PlannedWrite): void {
    const target = (write.target ?? {}) as { readonly bus?: string; readonly side?: string; readonly parameter?: string };
    switch (write.setting) {
      case "bus.fx.type":
        this.#mark(`fx ${target.bus}`, "fx_type_matches", "revx_room_size");
        break;
      case "bus.fx.parameter":
        if (target.parameter === "room-size") this.#mark(`fx ${target.bus}`, "revx_room_size");
        break;
      case "bus.eq.type":
        this.#mark(`geq ${target.bus}`, "geq_type_selected");
        break;
      case "bus.geq.limit":
        this.#mark(`limit ${target.bus} ${target.side}`, "geq_limit_allows_gain");
        break;
      case "bus.geq.link":
        this.#mark(`limit ${target.bus} left`, "geq_limit_allows_gain");
        this.#mark(`limit ${target.bus} right`, "geq_limit_allows_gain");
        break;
      case "device.follow-usb":
        this.#mark("device", "follow_usb_off");
        break;
    }
  }

  /** The conditions earlier writes can change that `write`'s prerequisites depend on. */
  affecting(write: PlannedWrite): ReadonlySet<UnverifiedCondition> {
    const target = (write.target ?? {}) as { readonly bus?: string; readonly side?: string };
    const keys =
      write.setting === "bus.fx.parameter"
        ? [`fx ${target.bus}`]
        : write.setting.startsWith("bus.geq.")
          ? [`geq ${target.bus}`, `limit ${target.bus} ${target.side}`]
          : write.setting === "device.sample-rate"
            ? ["device"]
            : [];
    return new Set(keys.flatMap((key) => [...(this.#conditions.get(key) ?? [])]));
  }
}
