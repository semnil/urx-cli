// The classes of the settings `urx self-test` reads (F22-T-A): the ones it
// never writes, the levels and gains it floors first, and the ones whose
// write changes others, each round-tripped on its own first.

import { settingDefinitions, type SettingId } from "@urx/device-control/catalog";

/** Settings the run never writes: +48V, every oscillator setting (its sound and where it goes), the clock, and the power (F22-T-A). */
export const EXCLUDED_SETTINGS: ReadonlySet<SettingId> = new Set<SettingId>([
  "input.phantom",
  ...(Object.keys(settingDefinitions) as SettingId[]).filter((setting) => setting.startsWith("oscillator.")),
  "device.sample-rate",
  "device.follow-usb",
  "device.auto-power-off",
  "device.auto-power-off-time",
]);

/** Settings written to their lowest value before every other write, and written back after every other write back. */
export const SILENCE_SETTINGS: ReadonlySet<SettingId> = new Set<SettingId>(["output.level", "bus.fader", "input.gain", "source.gain"]);

/** Settings whose own contract states that a write changes other settings (ST-2): each is round-tripped on its own first. */
export const SIDE_EFFECT_SETTINGS: ReadonlySet<SettingId> = new Set<SettingId>([
  "channel.stereo-link",
  "channel.pan-mode",
  "channel.processing-mode",
  "channel.ssmcs.preset",
  // A Morphing change rewrites the SSMCS values it drives, after its write is answered (ST-28).
  "channel.ssmcs.morphing",
  "channel.comp.one-knob.on",
  "channel.comp.auto-makeup",
  "channel.comp.one-knob.level",
  "channel.eq.one-knob.on",
  "channel.eq.one-knob.type",
  "channel.eq.one-knob.level",
  "bus.peq.one-knob.on",
  "bus.peq.one-knob.type",
  "bus.peq.one-knob.level",
  "channel.insert-fx.type",
  "bus.insert-fx.type",
  "bus.fx.type",
  "bus.type",
  "bus.eq.type",
  "bus.pan-link",
  "bus.geq.link",
  // A CUE turned on clears the other group's cues, and under Last CUE the others of its own group; a CUE Mode change
  // clears every cue (F08-C-A). Written among the other test writes, each cleared those before it (ST-34).
  "channel.cue",
  "bus.cue",
  "cue.mode",
  // Turning HI-Z on may leave the input gain different, and a Clip Safe write may change it (F02-B); written among the other
  // test writes, the gain they change was being written back (ST-37).
  "input.hi-z",
  "input.clip-safe",
]);

/**
 * The CUE settings: a write of one can clear the CUE switches with no notification (F08-C-A), so what the run last saw
 * of them is not known after it (ST-36).
 */
export const CUE_SETTINGS: ReadonlySet<SettingId> = new Set<SettingId>(["channel.cue", "bus.cue", "cue.mode"]);

/** The CUE switches, which a CUE write can clear; the CUE Mode changes only by its own write. */
export const CUE_SWITCHES: ReadonlySet<SettingId> = new Set<SettingId>(["channel.cue", "bus.cue"]);

/**
 * The effect parameters whose write sets others or decides which the unit
 * drives: the Multi-band compressor's 1-knob, a Delay's Sync, Pitch Fix's
 * MIDI Enable and Scale, and a REV-X effect's Room Size, which changes what
 * its Reverb Time's stops mean and is read before a Reverb Time write
 * (ST-28).
 */
export const SIDE_EFFECT_PARAMETERS: ReadonlySet<string> = new Set(["one-knob-on", "one-knob-level", "sync", "midi-enable", "scale", "room-size"]);
