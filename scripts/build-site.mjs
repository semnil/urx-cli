// The command reference, as static pages: every command of the command table,
// in English and in Japanese, with the words its `--help` prints. It reads the
// built command in dist/ (run `pnpm build` first) and site/, and writes
// dist-site/. It stops when anything is at dist-site/, when a text has no
// Japanese in site/ja.json, and when site/ja.json holds an entry no text uses.
//
//   index.html       every command, with a filter
//   <word>.html      the commands that start with <word>
//   ja/              the same pages in Japanese
//   style.css, toc.js, filter.js, match.js, favicon.svg, share-en.png, share-ja.png
//   robots.txt, sitemap.xml   every page, for search engines
//
// Every page has a sidebar: the first words, and beside them the commands of
// the page's word with a filter of their own. The commands can be hidden.
// Every page also carries a description and the tags a shared link reads. The
// pictures those name, share-en.png and share-ja.png (1200x630), are made from
// the icon of favicon.svg in a browser and kept as they are.
//
// Usage: node scripts/build-site.mjs [--release v<version>]
//        --release names the release the pages are for; its version must be
//        the built command's. Without it they name the commit they come from.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireNoOutput } from "./release-build.mjs";
import { releaseTagProblem } from "./release-tag.mjs";
import { sentencesOf, translator } from "./site-ja.mjs";

export const SITE = "https://urx-cli-doc.semnil.com/";
const REPOSITORY = "https://github.com/semnil/urx-cli";
const VERBS = ["get", "set", "watch"];
const LANGUAGES = ["en", "ja"];
const folderOf = (language) => (language === "en" ? "" : "ja/");
/** A page in its folder's address: its file, an index by the folder alone. */
const inFolder = (file) => (file === "index.html" ? "" : file);
/** A page's address, which every link to the page resolves to. */
const addressOf = (language, file) => `${SITE}${folderOf(language)}${inFolder(file)}`;
/** The size of the picture a shared link to a page shows, `share` of its language. */
const SHARE = { width: 1200, height: 630 };
/** How many of a page's settings its description names. */
const NAMED = 4;
const listed = new Intl.ListFormat("en-GB");

const WORDS = {
  en: {
    name: "English",
    title: "urx command reference",
    locale: "en_US",
    share: "share-en.png",
    summary: "Every command of urx, which operates a YAMAHA URX22, URX44 or URX44V from a terminal or a script: its usage, its arguments and where it runs.",
    // A page's description: for the models it names, the settings it names or its one command's summary.
    about: (name, models, named, more) =>
      `${name} for the YAMAHA ${listed.format(models)}: the usage and arguments of ${listed.format(more === 0 ? named : [...named, `${more} more`])}.`,
    aboutOne: (name, models, summary) => `${name} for the YAMAHA ${listed.format(models)}: ${summary}`,
    shareAlt: "The urx command reference: its title and the usage line of urx channel fader set, in amber on a dark ground",
    lead: "Every command of <code>urx</code>, which operates a connected YAMAHA URX22, URX44 or URX44V from a terminal or a script. These pages are generated from the command's own help.",
    reading: [
      "The usage lines are written for a shell. In the console (<code>urx console</code>) and in a command file (<code>urx run &lt;file&gt;</code>) the same command is written without <code>urx</code>. A command that runs only in the console is shown as it is written there.",
      "<code>&lt;value&gt;</code> stands for a value you give. An argument in <code>[ ]</code> can be left out.",
      "<code>urx &lt;command&gt; --help</code> prints the same description of the installed version.",
    ],
    contents: "Contents",
    filter: "Filter commands",
    hint: "Words of a command or its description",
    count: "{n} of {total} commands",
    none: "No command matches.",
    all: "All commands",
    filterPage: "Filter this group",
    pageHint: "Words of a command",
    argument: "Argument",
    description: "Description",
    required: "required",
    runsIn: "Runs in: ",
    only: (places) => `${places} only`,
    places: { "one-shot": "shell", console: "console", "command-file": "command file" },
    development: (version, commit) => `Development build toward ${version}, at commit ${commit}`,
    disclaimer: "urx-cli is not a Yamaha product. It controls the hardware with a protocol determined by independent analysis and is provided without warranty.",
    source: "Source and downloads",
  },
  ja: {
    name: "日本語",
    title: "urx コマンドリファレンス",
    locale: "ja_JP",
    share: "share-ja.png",
    summary: "urx の全てのコマンドの使い方・引数・実行できる場所です。urx は、YAMAHA URX22, URX44, URX44V をターミナルやスクリプトから操作します。",
    about: (name, models, named, more) => `YAMAHA ${models.join(", ")} を操作する ${name} の使い方と引数です: ${named.join(", ")}${more === 0 ? "" : ` ほか ${more} 件`}。`,
    aboutOne: (name, models, summary) => `YAMAHA ${models.join(", ")} を操作する ${name}: ${summary}`,
    shareAlt: "urx コマンドリファレンス: 題と urx channel fader set の使い方の行を、暗い地にアンバー色で載せた絵",
    lead: "<code>urx</code> の全てのコマンドです。<code>urx</code> は、つないだ YAMAHA URX22, URX44, URX44V をターミナルやスクリプトから操作します。このページは、コマンド自身のヘルプから生成しています。",
    reading: [
      "使い方の行は、シェルでの書き方です。コンソール (<code>urx console</code>) とコマンドファイル (<code>urx run &lt;file&gt;</code>) では、同じコマンドを <code>urx</code> を付けずに書きます。コンソールでだけ実行できるコマンドは、コンソールでの書き方で載せています。",
      "<code>&lt;value&gt;</code> は、自分で決めて書く値を表します。<code>[ ]</code> で囲んだ引数は省けます。",
      "<code>urx &lt;command&gt; --help</code> は、インストールした版の同じ説明を英語で表示します。",
    ],
    contents: "目次",
    filter: "コマンドを絞り込む",
    hint: "コマンドや説明に含まれる語",
    count: "{total} 件中 {n} 件",
    none: "当てはまるコマンドはありません。",
    all: "全てのコマンド",
    filterPage: "このグループを絞り込む",
    pageHint: "コマンドに含まれる語",
    argument: "引数",
    description: "説明",
    required: "必須",
    runsIn: "実行できる場所: ",
    only: (places) => `${places}だけ`,
    places: { "one-shot": "シェル", console: "コンソール", "command-file": "コマンドファイル" },
    development: (version, commit) => `${version} に向けた開発中の版 (コミット ${commit})`,
    disclaimer: "urx-cli は Yamaha の製品ではありません。独自の解析で調べた通信の手順で機器を操作し、無保証で提供しています。",
    source: "ソースとダウンロード",
  },
};

/** A help text as plain text, for a description: what it puts between backticks is not marked. */
const plain = (text) => text.replace(/`([^`]+)`/g, "$1");
const escaped = (text) => text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);
/** A help text as HTML: what it puts between backticks is code. */
const prose = (text) => escaped(text).replace(/`([^`]+)`/g, "<code>$1</code>");
/** A list for a description of many sentences, such as one with a range for each parameter. */
const described = (sentences, between) =>
  sentences.length <= 5 ? prose(sentences.join(between)) : `<ul>\n${sentences.map((sentence) => `<li>${prose(sentence)}</li>`).join("\n")}\n</ul>`;
/** A usage line whose arguments are each kept on one line where they fit. */
const usage = (line) => line.split(/ (?=\[?--)/).map((part) => `<span>${escaped(part)}</span>`).join(" ");
const places = (modes, words) => modes.map((mode) => words.places[mode]).join(", ");

/** The commands on one setting: those whose paths differ only in a final get, set or watch. */
function topicsOf(commands) {
  const topics = new Map();
  for (const command of commands) {
    const verb = VERBS.includes(command.path.at(-1)) ? command.path.at(-1) : undefined;
    const path = verb === undefined ? command.path : command.path.slice(0, -1);
    const id = path.join("-");
    if (!topics.has(id)) topics.set(id, { id, path, members: [] });
    topics.get(id).members.push({ command, verb, id: command.path.join("-") });
  }
  return [...topics.values()];
}

/** The rows several commands share, each once, with the verbs of the commands that have it. */
function merged(members, rowsOf) {
  const rows = new Map();
  for (const member of members) {
    for (const row of rowsOf(member.command)) {
      const key = JSON.stringify(row);
      if (!rows.has(key)) rows.set(key, { ...row, verbs: [] });
      rows.get(key).verbs.push(member.verb);
    }
  }
  return [...rows.values()].map((row) => ({ ...row, verbs: row.verbs.length === members.length ? [] : row.verbs }));
}

/**
 * The pages, as a map from a path to its text. `version`, `commit` and
 * `released` name the build they describe, and `reading` is `readingOf` the
 * command's modules. Refuses a text without a translation and a translation
 * without a text.
 */
export function renderSite({ commands, reading: { usageOf, written, parametersOf, models, modelsOf }, japanese, version, commit, released = false }) {
  const translate = translator(japanese);
  // Each language's sentences, and what goes between them.
  const says = {
    en: { between: " ", summary: (text) => sentencesOf(`${text}.`), text: sentencesOf },
    ja: { between: "", summary: translate.summary, text: (text, command) => translate.text(text, parametersOf(command)) },
  };
  const rowsOf = (command) => [
    ...(command.positional === undefined ? [] : [{ left: command.positional.name, required: true, description: command.positional.description }]),
    ...command.arguments.map((argument) => ({
      left: written(argument),
      required: argument.required === true,
      description: argument.description,
      // Only where the command also runs in a mode that does not take the argument.
      modes: command.modes.every((mode) => argument.modes?.includes(mode) ?? true) ? undefined : argument.modes,
    })),
  ];
  const groups = Map.groupBy(commands, (command) => command.path[0]);
  const topicsByWord = new Map([...groups].map(([word, members]) => [word, topicsOf(members)]));
  const pages = new Map();

  for (const language of LANGUAGES) {
    const words = WORDS[language];
    const { between, summary, text } = says[language];
    const summed = (command) => prose(summary(command.summary).join(between));
    const root = language === "en" ? "" : "../";

    /** The sidebar: every first word, and the commands of the page's word where it has more than one setting. */
    const sidebar = (current) => {
      const marked = (word) => (word === current ? ' aria-current="page"' : "");
      const topics = topicsByWord.get(current) ?? [];
      const list = topics.length <= 1 ? "" : `
<div class="topics">
<label for="toc-words">${words.filterPage}</label>
<input id="toc-words" type="search" placeholder="${words.pageHint}" autocomplete="off" spellcheck="false">
<p id="toc-none" hidden>${words.none}</p>
<ul>
${topics.map(({ id, path }) => `<li><a href="#${id}"><code>${path.slice(1).join(" ")}</code></a></li>`).join("\n")}
</ul>
</div>`;
      return `<nav id="toc" aria-label="${words.contents}">
<ul class="groups">
<li><a href="./"${marked(null)}>${words.all}</a></li>
${[...groups.keys()].map((word) => `<li><a href="${word}.html"${marked(word)}><code>${word}</code></a></li>`).join("\n")}
</ul>${list}
</nav>`;
    };

    const page = (file, title, description, main, scripts = []) => {
      const current = file === "index.html" ? null : file.replace(/\.html$/, "");
      const address = (each) => addressOf(each, file);
      const other = LANGUAGES.find((candidate) => candidate !== language);
      pages.set(`${folderOf(language)}${file}`, `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'">
<title>${escaped(title)}</title>
<meta name="description" content="${escaped(description)}">
<link rel="canonical" href="${address(language)}">
${LANGUAGES.map((each) => `<link rel="alternate" hreflang="${each}" href="${address(each)}">`).join("\n")}
<link rel="icon" type="image/svg+xml" href="${root}favicon.svg">
<meta property="og:type" content="website">
<meta property="og:url" content="${address(language)}">
<meta property="og:site_name" content="${escaped(words.title)}">
<meta property="og:locale" content="${words.locale}">
<meta property="og:locale:alternate" content="${WORDS[other].locale}">
<meta property="og:title" content="${escaped(title)}">
<meta property="og:description" content="${escaped(description)}">
<meta property="og:image" content="${SITE}${words.share}">
<meta property="og:image:width" content="${SHARE.width}">
<meta property="og:image:height" content="${SHARE.height}">
<meta property="og:image:alt" content="${escaped(words.shareAlt)}">
<meta name="twitter:card" content="summary_large_image">
<link rel="stylesheet" href="${root}style.css">
<link rel="modulepreload" href="${root}match.js">
${["toc.js", ...scripts].map((name) => `<script type="module" src="${root}${name}"></script>`).join("\n")}
</head>
<body>
<header>
<button id="toc-toggle" type="button" aria-controls="toc" aria-expanded="true">${words.contents}</button>
<a href="./">${words.title}</a>
<a href="${other === "en" ? "../" : "ja/"}${inFolder(file)}" lang="${other}" hreflang="${other}">${WORDS[other].name}</a>
</header>
<div class="layout">
${sidebar(current)}
<div class="content">
<main>
${main}
</main>
<footer>
<p>${escaped(released ? `urx ${version}` : words.development(version, commit.slice(0, 12)))} · <a href="${REPOSITORY}">${words.source}</a></p>
<p>${words.disclaimer}</p>
</footer>
</div>
</div>
</body>
</html>
`);
    };

    const lists = [...groups].map(([word, members]) => {
      const rows = members.map((command) =>
        `<li><a href="${word}.html#${command.path.join("-")}"><code>${command.path.join(" ")}</code></a> <span>${summed(command)}</span></li>`);
      return `<section>\n<h2><a href="${word}.html"><code>${word}</code></a></h2>\n<ul class="commands">\n${rows.join("\n")}\n</ul>\n</section>`;
    });
    page("index.html", words.title, words.summary, `<h1>${words.title}</h1>
<p>${words.lead}</p>
<ul>
${words.reading.map((line) => `<li>${line}</li>`).join("\n")}
</ul>
<div id="filter" hidden>
<label for="words">${words.filter}</label>
<input id="words" type="search" placeholder="${words.hint}" autocomplete="off" spellcheck="false">
<p id="count" role="status" data-count="${words.count}" data-none="${words.none}"></p>
</div>
${lists.join("\n")}`, ["filter.js"]);

    for (const [word, members] of groups) {
      const topics = topicsByWord.get(word);
      const sections = topics.map((topic) => {
        const describe = topic.members.map(({ command, id }) => `<div class="command"${id === topic.id ? "" : ` id="${id}"`}>
<pre><code>${usage(usageOf(command))}</code></pre>
<p>${summed(command)}</p>
</div>`);
        const label = (verbs) => (verbs.length === 0 ? "" : ` <span class="verbs">${verbs.join(", ")}</span>`);
        const runs = merged(topic.members, (command) => [{ modes: command.modes }])
          .map(({ modes, verbs }) => `<p class="modes">${words.runsIn}${places(modes, words)}${label(verbs)}</p>`);
        const notes = merged(topic.members, (command) => (command.notes ?? []).map((note) => ({ note: text(note, command).join(between) })))
          .map(({ note, verbs }) => `<p>${prose(note)}${label(verbs)}</p>`);
        const rows = merged(topic.members, (command) => rowsOf(command).map((row) => ({ ...row, description: text(row.description, command) })))
          .map(({ left, required, description, modes, verbs }) => {
            const marks = [...(required ? [words.required] : []), ...(modes === undefined ? [] : [words.only(places(modes, words))])];
            const mark = marks.map((each) => ` <span class="mark">${each}</span>`).join("");
            return `<tr><th scope="row"><code>${escaped(left)}</code>${mark}${label(verbs)}</th><td>${described(description, between)}</td></tr>`;
          });
        const table = rows.length === 0 ? [] : [`<table>
<thead><tr><th scope="col">${words.argument}</th><th scope="col">${words.description}</th></tr></thead>
<tbody>
${rows.join("\n")}
</tbody>
</table>`];
        return `<section id="${topic.id}">
<h2><a href="#${topic.id}"><code>${topic.path.join(" ")}</code></a></h2>
${[...describe, ...runs, ...notes, ...table].join("\n")}
</section>`;
      });
      // As its usage lines are written: without `urx` where no command of the page runs in a shell.
      const name = members.some((command) => command.modes.includes("one-shot")) ? `urx ${word}` : word;
      // A word of one command is described by its summary, a word of more by the settings they act on, or by
      // the commands themselves where a setting is the word alone.
      const names = topics.flatMap(({ path, members: each }) => (path.length > 1 ? [path] : each.map(({ command }) => command.path)))
        .map((path) => path.slice(1).join(" ")).filter((each) => each !== "");
      const named = names.slice(0, NAMED);
      // The models any command of the page runs on.
      const on = models.filter((model) => members.some((command) => modelsOf(command).includes(model)));
      const about = members.length > 1
        ? words.about(name, on, named, names.length - named.length)
        : words.aboutOne(name, on, plain(summary(members[0].summary).join(between)));
      page(`${word}.html`, `${name} - ${words.title}`, about, `<h1><code>${name}</code></h1>
${sections.join("\n")}`);
    }
  }

  if (translate.missing.size > 0) throw new Error(`no Japanese in site/ja.json for:\n${[...translate.missing].map((text) => `  ${text}`).join("\n")}`);
  const unused = translate.unused();
  if (unused.length > 0) throw new Error(`no command's help has these entries of site/ja.json:\n${unused.map((text) => `  ${text}`).join("\n")}`);
  return pages;
}

/**
 * What search engines read beside the pages: robots.txt, which names the
 * sitemap, and sitemap.xml, every page with its other language's page. `files`
 * are the pages' files, each written in every language.
 */
export function crawling(files) {
  const entries = files.flatMap((file) => {
    const addresses = LANGUAGES.map((language) => addressOf(language, file));
    const both = LANGUAGES.map((language, i) => `<xhtml:link rel="alternate" hreflang="${language}" href="${addresses[i]}"/>`);
    return addresses.map((address) => `<url>
<loc>${address}</loc>
${both.join("\n")}
</url>`);
  });
  return new Map([
    ["robots.txt", `User-agent: *\nAllow: /\n\nSitemap: ${SITE}sitemap.xml\n`],
    ["sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${entries.join("\n")}
</urlset>
`],
  ]);
}

/**
 * What the pages take from the command's own modules: its help's notation, the
 * names a `--parameter` takes, and the models a command runs on, of `models`.
 */
export function readingOf({ usageLine, written }, { settingCommandOf, modelsOf }, { fxRuleOfSetting, insertRuleOfSetting }) {
  const settingOf = ({ path }) => settingCommandOf(path)?.binding.setting;
  const parametersOf = (command) => {
    const setting = settingOf(command);
    const rule = setting === undefined ? undefined : (fxRuleOfSetting(setting) ?? insertRuleOfSetting(setting));
    return new Set(Object.values(rule?.effects ?? {}).flatMap(({ parameters }) => Object.keys(parameters)));
  };
  return { usageOf: (command) => usageLine(command, command.modes[0]), written, parametersOf, models: modelsOf(undefined), modelsOf: (command) => modelsOf(settingOf(command)) };
}

/** Whether `--release` names the release of the built command; refuses another tag. */
export function isRelease(args, version) {
  if (args.length === 0) return false;
  const [option, tag] = args;
  if (args.length !== 2 || option !== "--release") throw new Error("usage: node scripts/build-site.mjs [--release v<version>]");
  const problem = releaseTagProblem(tag, version);
  if (problem !== null) throw new Error(problem);
  return true;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const output = join(root, "dist-site");
  requireNoOutput(output, "site build");
  const { COMMANDS } = await import("../dist/cli/commands.js");
  const reading = readingOf(await import("../dist/cli/help.js"), await import("../dist/cli/settings.js"), await import("../dist/values.js"));
  const { BUILD_INFO } = await import("../dist/build-info.js");
  const read = (name) => readFileSync(join(root, "site", name), "utf8");
  const pages = renderSite({
    commands: COMMANDS,
    reading,
    japanese: JSON.parse(read("ja.json")),
    version: BUILD_INFO.appVersion,
    commit: BUILD_INFO.appCommit,
    released: isRelease(process.argv.slice(2), BUILD_INFO.appVersion),
  });
  const files = [...pages.keys()].filter((path) => !path.includes("/"));
  const assets = ["style.css", "toc.js", "filter.js", "match.js", "favicon.svg", ...LANGUAGES.map((language) => WORDS[language].share)];
  for (const [path, text] of [...crawling(files), ...assets.map((name) => [name, readFileSync(join(root, "site", name))])]) pages.set(path, text);
  for (const [path, text] of pages) {
    mkdirSync(dirname(join(output, path)), { recursive: true });
    writeFileSync(join(output, path), text);
  }
  process.stdout.write(`${output}: ${pages.size} files\n`);
}
