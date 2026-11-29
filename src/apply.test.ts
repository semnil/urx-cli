import { describe, expect, it } from "vitest";
import { fromCommandFile } from "./apply.js";

describe("a command file line's settings path (T2)", () => {
  it.each([
    // [command file, the line's path, the path opened from C:\shows\day1]
    ["C:run.urx", "setup.urxf", "C:\\shows\\day1\\setup.urxf"],
    ["C:run.urx", "sub/setup.urxf", "C:\\shows\\day1\\sub\\setup.urxf"],
    ["C:\\shows\\day1\\run.urx", "C:setup.urxf", "C:\\shows\\day1\\setup.urxf"],
    ["D:\\shows\\day2\\run.urx", "/setup.urxf", "D:\\setup.urxf"],
    ["D:\\shows\\day2\\run.urx", "\\setup.urxf", "D:\\setup.urxf"],
    ["run.urx", "setup.urxf", "C:\\shows\\day1\\setup.urxf"],
    ["D:\\shows\\day2\\run.urx", "sub\\..\\setup.urxf", "D:\\shows\\day2\\setup.urxf"],
    ["D:\\shows\\day2\\run.urx", "C:\\other\\setup.urxf", "C:\\other\\setup.urxf"],
    ["\\\\server\\share\\day3\\run.urx", "setup.urxf", "\\\\server\\share\\day3\\setup.urxf"],
  ])("on Windows, take %s's line %s as the folder's working directory would", (commandFile, path, opened) => {
    expect(fromCommandFile(path, commandFile, "win32", "C:\\shows\\day1")).toBe(opened);
  });

  it.each([
    ["run.urx", "setup.urxf", "./setup.urxf"],
    ["/shows/day1/run.urx", "alias/../setup.urxf", "/shows/day1/alias/../setup.urxf"],
    ["shows/run.urx", "/other/setup.urxf", "/other/setup.urxf"],
  ])("elsewhere, join %s's folder and its line %s as text", (commandFile, path, opened) => {
    expect(fromCommandFile(path, commandFile, "darwin", "/unused")).toBe(opened);
  });
});
