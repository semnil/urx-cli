import { describe, expect, it } from "vitest";
import { acceptsArgument, COMMANDS, MODES } from "./commands.js";
import { renderHelp } from "./help.js";
import { parse } from "./parse.js";

describe("help generated from the command table (H1)", () => {
  it("list every command at the root, in every mode", () => {
    for (const mode of MODES) {
      const help = renderHelp([], mode);
      for (const command of COMMANDS) expect(help, `${command.path.join(" ")} in ${mode}`).toContain(`  ${command.path.join(" ")} `);
    }
  });

  it("list every accepted argument of a command, and no argument the parser rejects there", () => {
    for (const command of COMMANDS) {
      for (const mode of command.modes) {
        const help = renderHelp(command.path, mode);
        for (const argument of command.arguments) {
          const shown = help.includes(`--${argument.name}`);
          expect(shown, `--${argument.name} of ${command.path.join(" ")} in ${mode}`).toBe(acceptsArgument(argument, mode));
        }
        if (command.positional !== undefined) expect(help).toContain(command.positional.name);
      }
    }
  });

  it("show the usage the parser accepts", () => {
    expect(renderHelp(["run"], "one-shot")).toContain("Usage: urx run <file> [--device <device-id>] [--json] [--verbose] [--dry-run]\n");
    expect(renderHelp(["device", "use"], "console")).toContain("Usage: device use --id <device-id> [--json]\n");
    expect(renderHelp(["device", "list"], "console")).toContain("Usage: device list [--json]\n");
  });

  it("describe a watch: its cadence, its end and its JSON lines, with a read's arguments (M1, M4, O15)", () => {
    const help = renderHelp(["channel", "fader", "watch"], "one-shot");
    expect(help).toContain("Usage: urx channel fader watch --channel <n> [--device <device-id>] [--json] [--verbose]\n");
    expect(help).toContain("Watch the channel fader level: its value, then each change, read again 1 second after each read, until Ctrl+C.\n");
    expect(help).toMatch(/^ {2}--json +Print each observation, then the result, as one JSON record a line on standard output$/m);
    expect(renderHelp(["channel", "fader", "get"], "one-shot")).toMatch(/^ {2}--json +Print the result as JSON on standard output$/m);
    // A watch is not offered in a command file (M2).
    expect(renderHelp(["channel", "fader", "watch"], "command-file")).toContain("\nAvailable shell and console only.\n");
    expect(renderHelp(["channel", "fader"], "command-file")).toMatch(/^ {2}channel fader watch +Watch the channel fader level: .+ \(shell and console only\)$/m);
  });

  it("mark commands that run only in another mode", () => {
    expect(renderHelp(["device"], "one-shot")).toMatch(/^ {2}device use +Close the current connection and connect to another device \(console only\)$/m);
    expect(renderHelp(["device"], "one-shot")).toMatch(/^ {2}device list +List the online devices and their IDs$/m);
    expect(renderHelp(["device", "list"], "one-shot")).not.toContain("only");
    expect(renderHelp(["exit"], "one-shot")).toContain("Available console only.");
  });

  it("offer help for every path the parser accepts with --help", () => {
    const paths = [[], ["device"], ...COMMANDS.map((command) => [...command.path])];
    for (const path of paths) {
      expect(parse([...path, "--help"], "one-shot")).toEqual({ kind: "help", path });
      expect(renderHelp(path, "one-shot").startsWith("Usage: urx ")).toBe(true);
    }
  });

  it("name --version only at the root outside a command file", () => {
    expect(renderHelp([], "one-shot")).toContain("`urx --version`");
    expect(renderHelp([], "command-file")).not.toContain("--version");
    expect(renderHelp(["device"], "one-shot")).not.toContain("--version");
  });
});
