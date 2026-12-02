import { describe, expect, it } from "vitest";
import { COMMANDS } from "../cli/commands.js";
import { complete } from "./complete.js";

describe("Tab completion at the console prompt (U1)", () => {
  it("complete a command's next word from the console's commands only", () => {
    expect(complete("")[0]).toEqual([...new Set(COMMANDS.filter((command) => command.modes.includes("console")).map((command) => command.path[0]))].sort());
    expect(complete("dev")).toEqual([["device"], "dev"]);
    const deviceWords = [...new Set(COMMANDS.filter((command) => command.modes.includes("console") && command.path[0] === "device").map((command) => command.path[1] as string))].sort();
    expect(complete("device ")).toEqual([deviceWords, ""]);
    expect(deviceWords).toEqual(expect.arrayContaining(["current", "list", "use", "sample-rate"]));
    expect(complete("device u")).toEqual([deviceWords.filter((word) => word.startsWith("u")), "u"]);
    expect(complete("device cu")).toEqual([["current"], "cu"]);
    // `console` and `run` are the shell's.
    expect(complete("con")).toEqual([[], "con"]);
    expect(complete("ru")).toEqual([[], "ru"]);
    expect(complete("frobnicate ")).toEqual([[], ""]);
  });

  it("complete the arguments the console accepts and the line has not given yet", () => {
    const [names] = complete("channel fader set ");
    expect(names).toEqual(["--channel", "--json", "--value"]);
    // --device, --verbose and --dry-run are the shell's.
    expect(complete("channel fader set --channel 1 --")[0]).toEqual(["--json", "--value"]);
    expect(complete("channel fader set --j")).toEqual([["--json"], "--j"]);
    expect(complete("settings apply ./a.urxf --")[0]).toEqual(["--json"]);
  });

  it("complete a value argument's fixed choices, and nothing for an open value", () => {
    expect(complete("channel on set --channel 1 --value ")).toEqual([["on", "off"], ""]);
    expect(complete("channel on set --channel 1 --value o")).toEqual([["on", "off"], "o"]);
    expect(complete("channel on set --channel 1 --value=o")).toEqual([["--value=on", "--value=off"], "--value=o"]);
    expect(complete("channel fader set --channel ")).toEqual([[], ""]);
    // A placeholder's open part (`<dB>`) is not a choice; its fixed one is.
    expect(complete("channel fader set --channel 1 --value ")[0]).toEqual(["-inf"]);
  });

  it("complete nothing inside an open quote", () => {
    expect(complete('channel name set --channel 1 --value "Vo')).toEqual([[], ""]);
  });

  it("read a closed quote, a doubled quote inside one and repeated blanks as the console does", () => {
    // `"Vo""x"` is one closed word, so the next word is an argument name again.
    expect(complete('channel name set --channel 1 --value "Vo""x" --')).toEqual([["--json"], "--"]);
    expect(complete("channel name set --value 'a' --")).toEqual([["--channel", "--json"], "--"]);
    // A doubled quote keeps the quote open: no completion yet.
    expect(complete('channel name set --channel 1 --value "Vo""')).toEqual([[], ""]);
    expect(complete("channel  fader \t set  --channel 1  --j")).toEqual([["--json"], "--j"]);
  });

  it("complete no value after `--name=` for a name the command does not take", () => {
    expect(complete("channel on set --frobnicate=o")).toEqual([[], "--frobnicate=o"]);
    expect(complete("channel on set --json=o")).toEqual([[], "--json=o"]);
  });
});
