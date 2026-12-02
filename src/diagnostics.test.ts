import { describe, expect, it } from "vitest";
import { Diagnostics } from "./diagnostics.js";
import type { OutputStream } from "./output.js";

const build = { appVersion: "0.1.0", appCommit: "a".repeat(40), commonVersion: "0.1.0", commonCommit: "b".repeat(40) };
const runtime = { version: "26.13.0", platform: "darwin" as const, arch: "arm64" };

/** Standard error that records each line and fails the lines `fails` names. */
function stderr(fails: (line: string) => boolean = () => false) {
  const lines: string[] = [];
  const stream: OutputStream = { write: (chunk, done) => (lines.push(chunk), done(fails(chunk) ? new Error("EPIPE") : null), true) };
  return { stream, lines };
}

describe("diagnostics of a command that has no Ctrl+C of its own", () => {
  it("write each line, and nothing once a line could not be written", async () => {
    const { stream, lines } = stderr((line) => line.startsWith("urx: also:"));
    const diagnostics = new Diagnostics({ stderr: stream, verbose: false, build, runtime, now: () => 0 }, "self-test");
    await diagnostics.line("urx: internal_error: An internal error occurred.\n");
    expect(diagnostics.failure).toBeNull();
    await diagnostics.additional({ code: "output_error", message: "Standard output could not be written." });
    expect(diagnostics.failure).toBe("output_error");
    await diagnostics.line("never written\n");
    expect(lines).toEqual(["urx: internal_error: An internal error occurred.\n", "urx: also: output_error: Standard output could not be written.\n"]);
  });
});
