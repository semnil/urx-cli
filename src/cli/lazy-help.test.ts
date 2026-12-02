import { expect, it, vi } from "vitest";
import { previewSetting } from "@urx/device-control/operations";
vi.mock("@urx/device-control/operations", async (original) => {
  const actual = await original<typeof import("@urx/device-control/operations")>();
  return { ...actual, previewSetting: vi.fn(actual.previewSetting) };
});

it("defers source-pair previews until detailed help is rendered", async () => {
  const preview = vi.mocked(previewSetting);
  preview.mockClear();
  vi.resetModules();
  const { parse } = await import("./parse.js");
  expect(parse(["--version"], "one-shot")).toEqual({ kind: "version" });
  parse(["device", "list"], "one-shot");
  parse(["output", "source", "set", "--help"], "one-shot");
  expect(preview.mock.calls.length).toBe(0);
  const { complete } = await import("../console/complete.js");
  expect(complete("output source set --")[0]).toContain("--value");
  expect(preview.mock.calls.length).toBe(0);
  const { renderHelp } = await import("./help.js");
  renderHelp([], "one-shot");
  expect(preview.mock.calls.length).toBe(0);
  const { SETTING_BINDINGS } = await import("./settings.js");
  const pairs = SETTING_BINDINGS.filter((binding) => binding.sideRead !== undefined);
  expect(pairs.map((pair) => pair.setting)).toEqual(["output.source-pair", "bus.source-pair", "recorder.source-pair"]);
  for (const pair of pairs) {
    const before = preview.mock.calls.length;
    const side = pair.sideRead!;
    expect(side.placeholder).toBe("<source>");
    expect(side.value).toMatch(/one of none, stereo-left, stereo-right/i);
    expect(side.value).toContain("another of these is refused as unsupported");
    expect(preview.mock.calls.length, "read-side metadata needs no pair previews").toBe(before);
    const help = renderHelp([...pair.path, "set"], "one-shot");
    expect(help).toContain("A write takes");
    expect(preview.mock.calls.length).toBeGreaterThan(before);
    const after = preview.mock.calls.length;
    expect(renderHelp([...pair.path, "set"], "console")).toContain("A write takes");
    expect(preview.mock.calls.length, "the pair help is cached across modes").toBe(after);
  }
  preview.mockRestore();
});
