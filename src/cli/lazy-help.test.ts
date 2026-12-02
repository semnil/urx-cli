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
  const pair = SETTING_BINDINGS.find((binding) => binding.target === "output-pair")!;
  expect(renderHelp([...pair.path, "set"], "one-shot")).toContain("A write takes");
  expect(preview).toHaveBeenCalled();
  preview.mockRestore();
});
