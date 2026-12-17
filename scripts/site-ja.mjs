// Japanese for the command reference. The English is the command table's own
// help text; its Japanese is put together from site/ja.json, which holds whole
// sentences (`sentences`) and patterns (`patterns`) for the sentences the
// command table builds from device definitions: ranges, steps, choices and
// models. A new range or choice therefore needs no new translation, and a new
// sentence has none: it is reported, never shown in English on a Japanese page.
//
// A text is translated a sentence at a time, split after `.` and `;`. A
// sentence's first letter may be of either case. The first pattern that fits a
// sentence is taken. A pattern's placeholders are:
//   {v}  a number with its unit, or -inf        {m}  models, or `every model`
//   {l}  a list of tokens, shown with commas    {o}  the same, as a choice
//   {q}  quoted strings                         {n}  numbered preset names
//   {p}  a parameter name of the command        {t}  one token
//   {s}  a sentence, translated too
// `{1}`, `{2}`… in a pattern's Japanese stand for them in their English order.

const NUMBER = String.raw`(?:-?\d+(?:\.\d+)?(?: ?(?:dB|ms|s|k?Hz|%|semitone|cent|bpm|min|midi-note))?|-inf)`;
const TOKEN = String.raw`(?:\d+(?:\.\d+)? Hz|channel-N(?:-M|-left|-right)?|(?!and\b|or\b)[a-z0-9][a-z0-9./-]*(?: \(CH \d+/\d+\))?)`;
const LIST = String.raw`${TOKEN}(?:, ${TOKEN})*(?: (?:and|or) ${TOKEN})?`;
const MODEL = String.raw`URX\d+V?`;
const KINDS = {
  v: NUMBER,
  l: LIST,
  o: String.raw`${TOKEN}(?:, ${TOKEN})* or ${TOKEN}`,
  m: String.raw`(?:every model|${MODEL}(?:, ${MODEL})*(?: and ${MODEL})?)`,
  q: String.raw`"[^"]*"(?:, "[^"]*")*`,
  n: String.raw`\d+ \d\d [^,;]+(?:, \d+ \d\d [^,;]+)*`,
  p: TOKEN,
  t: TOKEN,
  s: ".+",
};

const items = (list) => list.split(/, | and | or /);
const lowerFirst = (text) => text.charAt(0).toLowerCase() + text.slice(1);
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The sentences of a help text, each with the `.` or `;` it ends with, if any. */
export const sentencesOf = (text) => text.split(/(?<=[.;])\s+/);

function compile([english, japanese]) {
  const kinds = [];
  const source = lowerFirst(english)
    .split(/(\{[a-z]\})/)
    .map((part) => {
      const kind = /^\{([a-z])\}$/.exec(part)?.[1];
      if (kind === undefined) return escaped(part);
      if (!(kind in KINDS)) throw new Error(`site/ja.json: ${english}: no placeholder ${part}`);
      kinds.push(kind);
      return `(${KINDS[kind]})`;
    })
    .join("");
  return { english, japanese, kinds, expression: new RegExp(`^${source}$`) };
}

/**
 * A translator over the tables of site/ja.json. `text` gives the Japanese
 * sentences of a help text, and `summary` those of a command's summary, whose
 * verb goes after the noun phrase the tables hold. `parameters` are the names
 * `{p}` stands for. `missing` collects the English sentences that have no
 * Japanese, and `unused` names the entries nothing has used.
 */
export function translator({ sentences, patterns }) {
  const whole = new Map(Object.entries(sentences).map(([english, japanese]) => [lowerFirst(english), { english, japanese }]));
  const compiled = patterns.map(compile);
  const used = new Set();
  const missing = new Set();

  /** The Japanese of one sentence, or undefined. */
  function sentence(english, parameters) {
    const key = lowerFirst(english);
    const exact = whole.get(key);
    if (exact !== undefined) {
      used.add(exact.english);
      return exact.japanese;
    }
    for (const pattern of compiled) {
      const match = pattern.expression.exec(key);
      if (match === null) continue;
      const parts = match.slice(1).map((part, index) => placeholder(pattern.kinds[index], part, parameters));
      if (parts.includes(undefined)) continue;
      used.add(pattern.english);
      // A pattern puts a space beside each placeholder, as Latin text takes; Japanese beside Japanese takes none.
      return pattern.japanese.replace(/\{(\d)\}/g, (_, number) => parts[number - 1]).replace(/(?<=[^\x00-\x7f]) (?=[^\x00-\x7f])/g, "");
    }
    // `<heading>: <sentence>`, each translated on its own.
    for (let at = english.indexOf(": "); at >= 0; at = english.indexOf(": ", at + 1)) {
      const heading = sentence(english.slice(0, at), parameters);
      const rest = heading === undefined ? undefined : sentence(english.slice(at + 2), parameters);
      if (rest !== undefined) return `${heading}: ${rest}`;
    }
    return undefined;
  }

  function placeholder(kind, part, parameters) {
    if (kind === "s") return sentence(part, parameters);
    if (kind === "p") return parameters.has(part) ? part : undefined;
    if (kind === "m") return part === "every model" ? "全機種" : items(part).join("・");
    if (kind === "l") return items(part).join(", ");
    if (kind === "o") return items(part).length === 2 ? items(part).join(" か ") : `${items(part).join(", ")} のどれか`;
    return part;
  }

  function required(english, parameters) {
    const bare = english.replace(/[.;]$/, "");
    const japanese = sentence(bare, parameters);
    if (japanese === undefined) missing.add(bare);
    return japanese ?? bare;
  }

  function text(english, parameters = new Set()) {
    const translated = sentencesOf(english).map((each) => required(each, parameters));
    return translated.length > 1 || english.endsWith(".") ? translated.map((each) => `${each}。`) : translated;
  }

  function summary(english) {
    const [, verb, phrase] = /^(Read|Write|Watch) (.+?)(?:: its value, then each change, read again 1 second after each read, until Ctrl\+C)?$/.exec(english) ?? [];
    if (verb === undefined || whole.has(lowerFirst(english))) return text(`${english}.`);
    const [what, ...notes] = text(`${phrase}.`);
    const subject = what.slice(0, -1);
    const says = { Read: "を読む", Write: "を書く", Watch: "を見張る (今の値を表示し、そのあと変わるたびに表示する。1 回読むごとに 1 秒空けて読み直し、Ctrl+C で終わる)" }[verb];
    return [`${subject}${/[!-~]$/.test(subject) ? " " : ""}${says}。`, ...notes];
  }

  const unused = () => [...Object.keys(sentences), ...patterns.map(([english]) => english)].filter((english) => !used.has(english));
  return { text, summary, missing, unused };
}
