import { MODELS, MONO_CHANNELS, STEREO_CHANNELS } from "@urx/device-control/catalog";
import { describe, expect, it } from "vitest";
import { channelHelp, SELECTION_BUSES, selectionArguments, selectionToken } from "./settings.js";

describe("the --channel help (C12)", () => {
  it("name every model's mono and stereo channels where no setting narrows them, a stereo channel by its first number", () => {
    const byModel = MODELS.map(
      (model) => `${MONO_CHANNELS[model].join(", ")} mono and ${STEREO_CHANNELS[model].map((first) => `${first} (CH ${first}/${first + 1})`).join(", ")} stereo on ${model}`,
    );
    expect(channelHelp()).toBe(`The channel number: ${byModel.join("; ")}. A stereo channel is named by its first number only`);
    // A setting every kind of channel has reads the same.
    expect(channelHelp("channel.fader")).toBe(channelHelp());
  });
});

describe("the panel selection's set arguments (F13-L-B)", () => {
  it("name a mono channel by --channel, a fixed stereo channel by --channel and --side, a bus by --bus, and nothing else", () => {
    expect(SELECTION_BUSES).toEqual(["fx-1", "fx-2", "stereo", "stream", "mix-1", "mix-2"]);
    expect(selectionArguments("channel-1")).toEqual({ channel: "1" });
    expect(selectionArguments("channel-11-right")).toEqual({ channel: "11", side: "right" });
    expect(SELECTION_BUSES.map(selectionArguments)).toEqual(SELECTION_BUSES.map((bus) => ({ bus })));
    for (const other of ["unmapped", "channel-", "channel-0", "channel-3-both", "mix-3", ""]) expect(selectionArguments(other), other).toBeUndefined();
    // The token each form names, which selectionArguments takes back to the arguments.
    expect([selectionToken({ channel: 1 }), selectionToken({ channel: 11, side: "right" }), selectionToken({ bus: "stream" })]).toEqual(["channel-1", "channel-11-right", "stream"]);
  });
});
