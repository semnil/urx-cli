// Tab completion at the console prompt (U1): command words, argument names
// and the fixed choices the command table names, from that table alone. It
// asks nothing of the device or the file system, and a candidate is no
// promise that the connected device supports it.

import { acceptsArgument, COMMANDS, type ArgumentSpec, type CommandSpec } from "../cli/commands.js";

const MODE = "console";
const IN_CONSOLE = COMMANDS.filter((command) => command.modes.includes(MODE));

/** The fixed choices an argument's placeholder names: `left|right`, or `-inf` of `<dB>|-inf`. */
function choicesOf(argument: ArgumentSpec): readonly string[] {
  const placeholder = argument.placeholder ?? "";
  if (!placeholder.includes("|")) return [];
  return placeholder.split("|").filter((part) => part !== "" && !part.includes("<"));
}

/** A candidate as it is typed: quoted when it holds a space, a quote or a Tab. */
const typed = (candidate: string): string => (/[\s"']/.test(candidate) ? `"${candidate.replace(/"/g, '""')}"` : candidate);

/** The line's words before the one being completed, read as the console reads them, and that one as typed. */
function wordsOf(before: string): { readonly words: readonly string[]; readonly current: string } | undefined {
  const words: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < before.length; i += 1) {
    const character = before[i] as string;
    if (quote !== null) {
      if (character === quote && before[i + 1] === quote) i += 1;
      else if (character === quote) quote = null;
      current += character;
      continue;
    }
    if (character === " " || character === "\t") {
      if (current !== "") words.push(current);
      current = "";
    } else {
      if (character === '"' || character === "'") quote = character;
      current += character;
    }
  }
  // Inside an open quote there is nothing this completion names.
  return quote === null ? { words, current } : undefined;
}

/**
 * The completions of the line up to the cursor: the candidates, and the text
 * they replace (Node's completer contract). None inside an open quote.
 */
export function complete(before: string): [string[], string] {
  const read = wordsOf(before);
  if (read === undefined) return [[], ""];
  const { words, current } = read;
  // The command path: the words that go on naming a command, up to a complete one.
  const path: string[] = [];
  const named = () => IN_CONSOLE.find((each) => sameWords(each.path, path));
  while (path.length < words.length && named() === undefined) {
    const next = [...path, words[path.length] as string];
    if (!IN_CONSOLE.some((each) => sameWords(each.path.slice(0, next.length), next))) break;
    path.push(next[next.length - 1] as string);
  }
  const command = named();
  if (command === undefined) {
    // Words that name no command have no completion; otherwise the next word of a command path.
    if (path.length < words.length) return [[], current];
    const next = new Set(
      IN_CONSOLE.filter((each) => each.path.length > path.length && sameWords(each.path.slice(0, path.length), path)).map((each) => each.path[path.length] as string),
    );
    return [[...next].filter((word) => word.startsWith(current)).sort(), current];
  }
  return [argumentCompletions(command, words.slice(path.length), current), current];
}

function argumentCompletions(command: CommandSpec, given: readonly string[], current: string): string[] {
  const accepted = command.arguments.filter((argument) => acceptsArgument(argument, MODE));
  // A value argument just named takes a value next: one of its fixed choices.
  const previous = given[given.length - 1];
  const awaiting = previous !== undefined && previous.startsWith("--") && !previous.includes("=") ? accepted.find((argument) => `--${argument.name}` === previous && argument.kind === "value") : undefined;
  if (awaiting !== undefined) return choicesOf(awaiting).map(typed).filter((choice) => choice.startsWith(current));
  // `--name=` with its value being typed.
  const equals = current.match(/^--([^=]+)=(.*)$/);
  if (equals !== null) {
    const argument = accepted.find((each) => each.name === equals[1] && each.kind === "value");
    return argument === undefined ? [] : choicesOf(argument).map((choice) => `--${argument.name}=${typed(choice)}`).filter((choice) => choice.startsWith(current));
  }
  // An argument not given yet.
  const named = new Set(given.filter((word) => word.startsWith("--")).map((word) => word.slice(2).split("=")[0]));
  return accepted
    .filter((argument) => !named.has(argument.name))
    .map((argument) => `--${argument.name}`)
    .filter((name) => name.startsWith(current))
    .sort();
}

const sameWords = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((word, i) => word === b[i]);
