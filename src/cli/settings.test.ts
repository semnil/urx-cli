import { MODELS, MONO_CHANNELS, STEREO_CHANNELS } from "@urx/device-control/catalog";
import { describe, expect, it } from "vitest";
import { channelHelp } from "./settings.js";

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
