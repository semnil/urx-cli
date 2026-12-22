import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../src/cli/commands.ts";
import * as help from "../src/cli/help.ts";
import * as settings from "../src/cli/settings.ts";
import * as values from "../src/values.ts";
import { crawling, isRelease, readingOf, renderSite, SITE } from "./build-site.mjs";
import { translator } from "./site-ja.mjs";

const japanese = JSON.parse(readFileSync(new URL("../site/ja.json", import.meta.url), "utf8"));
const reading = readingOf(help, settings, values);
const build = { reading, japanese, version: "1.2.3", commit: "0123456789abcdef0123456789abcdef01234567" };
/** One command that needs none of the recorded Japanese, for the pages' own behaviour. */
const command = (more) => ({ path: ["thing", "get"], summary: "Read it", modes: ["console"], arguments: [], ...more });
const site = (commands, sentences = { it: "それ" }, more = {}) => renderSite({ ...build, ...more, commands, japanese: { sentences, patterns: [] } });
const canonicalOf = (html) => html.match(/<link rel="canonical" href="([^"]+)">/)[1];
const idsOf = (html) => [...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id);
/** What a page shows: the text between its tags. */
const shownBy = (html) => html.split(/<[^>]+>/).join("").replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code));
/** The texts of a command's help, its summary apart. */
const textsOf = ({ notes = [], positional, arguments: given }) => [...notes, ...(positional === undefined ? [] : [positional.description]), ...given.map(({ description }) => description)];

describe("the command reference", () => {
  // Rendering refuses a help text without Japanese and an entry of site/ja.json no help text uses.
  const pages = renderSite({ ...build, commands: COMMANDS });
  const words = [...new Set(COMMANDS.map(({ path }) => path[0]))];
  /** The pages of one language: "" for English, "ja/" for Japanese. */
  const pagesIn = (folder) => [...pages].filter(([name]) => name.startsWith("ja/") === (folder !== ""));

  it("has, in both languages, an index and a page for each first word", () => {
    const names = ["index.html", ...words.map((word) => `${word}.html`)];
    expect([...pages.keys()].sort()).toEqual([...names, ...names.map((name) => `ja/${name}`)].sort());
  });

  it.each(["", "ja/"])("links every command from the index, and shows its usage line (%s)", (folder) => {
    const index = pages.get(`${folder}index.html`);
    for (const { path } of COMMANDS) expect(index).toContain(`href="${path[0]}.html#${path.join("-")}"`);
    const lines = new Set(pagesIn(folder).flatMap(([, html]) => shownBy(html).split("\n")));
    expect(COMMANDS.map(reading.usageOf).filter((usage) => !lines.has(usage))).toEqual([]);
  });

  it("has no repeated anchor, and links to a page by its canonical address and to an anchor that is there", () => {
    const ids = new Map([...pages.values()].map((html) => [canonicalOf(html), idsOf(html)]));
    for (const [name, html] of pages) {
      const own = ids.get(canonicalOf(html));
      expect(new Set(own).size, name).toBe(own.length);
      for (const [, href] of html.matchAll(/<a href="([^"]+)"/g)) {
        if (href.startsWith("https://")) continue;
        const { origin, pathname, hash } = new URL(href, `${SITE}${name}`);
        const anchors = ids.get(`${origin}${pathname}`);
        expect(anchors, `${name}: ${href}`).toBeDefined();
        if (hash !== "") expect(anchors.includes(hash.slice(1)), `${name}: ${href}`).toBe(true);
      }
    }
  });

  it.each(["", "ja/"])("writes urx in a heading and a usage line only where a command runs in a shell (%s)", (folder) => {
    for (const [word, members] of Map.groupBy(COMMANDS, (command) => command.path[0])) {
      const html = pages.get(`${folder}${word}.html`);
      const shell = members.filter((command) => command.modes.includes("one-shot"));
      const name = shell.length > 0 ? `urx ${word}` : word;
      expect(html).toContain(`<h1><code>${name}</code></h1>`);
      expect(html).toContain(`<title>${name} - `);
      expect(html.match(/<pre><code><span>urx /g) ?? [], word).toHaveLength(shell.length);
    }
  });

  it("links each page to the same page in the other language", () => {
    for (const [name, html] of pages) {
      const [, href] = /<a href="([^"]+)" lang=/.exec(html);
      const counterpart = name.startsWith("ja/") ? name.slice("ja/".length) : `ja/${name}`;
      expect(new URL(href, `${SITE}${name}`).href, name).toBe(canonicalOf(pages.get(counterpart)));
    }
  });

  it("lists every first word in the sidebar of every page, and marks the page's own", () => {
    for (const [name, html] of pages) {
      const rail = /<ul class="groups">\n([\s\S]*?)\n<\/ul>/.exec(html)[1];
      expect([...rail.matchAll(/<a href="([^"]+)"/g)].map(([, href]) => href), name).toEqual(["./", ...words.map((word) => `${word}.html`)]);
      const own = name.endsWith("index.html") ? "./" : name.replace(/^ja\//, "");
      expect([...rail.matchAll(/<a href="([^"]+)" aria-current="page"/g)].map(([, href]) => href), name).toEqual([own]);
    }
  });

  it.each(["", "ja/"])("lists in the sidebar each setting of a page that has more than one, linked to its section (%s)", (folder) => {
    for (const word of words) {
      const html = pages.get(`${folder}${word}.html`);
      const sections = [...html.matchAll(/<section id="([^"]+)">/g)].map(([, id]) => id);
      const listed = [...html.matchAll(/<li><a href="#([^"]+)"><code>/g)].map(([, id]) => id);
      expect(listed, word).toEqual(sections.length > 1 ? sections : []);
      expect(html.includes('<input id="toc-words"'), word).toBe(sections.length > 1);
    }
  });

  it.each(["", "ja/"])("loads the sidebar's script on every page, and the index's filter on the index (%s)", (folder) => {
    const root = folder === "" ? "" : "../";
    for (const [name, html] of pagesIn(folder)) {
      const scripts = [...html.matchAll(/<script type="module" src="([^"]+)"><\/script>/g)].map(([, src]) => src);
      expect(scripts, name).toEqual(name.endsWith("index.html") ? [`${root}toc.js`, `${root}filter.js`] : [`${root}toc.js`]);
    }
  });

  it.each(["", "ja/"])("describes each page with words of its own, the same where the page is shared (%s)", (folder) => {
    const metas = (html) => new Map([...html.matchAll(/<meta (?:name|property)="([^"]+)" content="([^"]*)">/g)].map(([, key, value]) => [key, value]));
    const described = pagesIn(folder).map(([name, html]) => {
      const meta = metas(html);
      expect(meta.get("og:url"), name).toBe(canonicalOf(html));
      expect(meta.get("og:title"), name).toBe(html.match(/<title>([^<]+)<\/title>/)[1]);
      expect(meta.get("og:description"), name).toBe(meta.get("description"));
      expect(meta.get("og:image"), name).toBe(`${SITE}share-${folder === "" ? "en" : "ja"}.png`);
      return meta.get("description");
    });
    expect(described.every((text) => text.length > 0 && text.length <= 160)).toBe(true);
    expect(new Set(described).size).toBe(described.length);
  });

  it.each(["", "ja/"])("names in a page's description the models its commands run on (%s)", (folder) => {
    const modelsIn = (word) => {
      const description = pages.get(`${folder}${word}.html`).match(/<meta name="description" content="([^"]*)"/)[1];
      return description.split(/: |を操作する/)[0].match(/URX\w+/g);
    };
    for (const word of words) {
      const members = COMMANDS.filter(({ path }) => path[0] === word);
      expect(modelsIn(word), word).toEqual(reading.models.filter((model) => members.some((each) => reading.modelsOf(each).includes(model))));
    }
    // The recorder is on the URX44 and URX44V only.
    expect(modelsIn("recorder")).toEqual(["URX44", "URX44V"]);
  });

  it("names every page and its other language's to search engines, and the sitemap in robots.txt", () => {
    const crawl = crawling(pagesIn("").map(([name]) => name));
    expect(crawl.get("robots.txt")).toContain(`Sitemap: ${SITE}sitemap.xml`);
    const sitemap = crawl.get("sitemap.xml");
    const listed = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, address]) => address);
    expect(listed.sort()).toEqual([...pages.values()].map(canonicalOf).sort());
    const alternates = new Set([...sitemap.matchAll(/<xhtml:link rel="alternate" hreflang="([a-z]+)" href="([^"]+)"\/>/g)].map(([, language, address]) => `${language} ${address}`));
    const linked = [...pages.values()].flatMap((html) => [...html.matchAll(/<link rel="alternate" hreflang="([a-z]+)" href="([^"]+)">/g)].map(([, language, address]) => `${language} ${address}`));
    expect(linked.filter((each) => !alternates.has(each))).toEqual([]);
  });

  it("holds every text of every command's help in English", () => {
    const shown = new Map([...pages].map(([name, html]) => [name, shownBy(html).replace(/\s+/g, " ")]));
    const absent = COMMANDS.flatMap((each) => textsOf(each).filter((text) => !shown.get(`${each.path[0]}.html`).includes(text.replaceAll("`", ""))));
    expect(absent).toEqual([]);
  });
});

describe("the Japanese of the help texts", () => {
  const { text, summary } = translator(japanese);
  const pairs = COMMANDS.flatMap((each) => [
    [each.summary, summary(each.summary).join("")],
    ...textsOf(each).map((english) => [english, text(english, reading.parametersOf(each)).join("")]),
  ]);

  it("keeps every number", () => {
    const numbers = (value) => new Set(value.match(/\d+(?:\.\d+)?/g));
    expect(pairs.filter(([english, translated]) => !numbers(english).isSubsetOf(numbers(translated)))).toEqual([]);
  });

  it("leaves no English sentence", () => {
    expect(pairs.filter(([, translated]) => /\b(?:the|is|of|from|with|which|its)\b/.test(translated.replace(/`[^`]*`/g, "")))).toEqual([]);
  });

  it("reads a list of names as a list, and a name before its values as a name", () => {
    const names = new Set(["gate", "output", "mod-depth"]);
    expect(text("gate, output, mod-depth for clean; gate, on or off", names)).toEqual(["clean では gate, output, mod-depth。", "gate は on か off。"]);
    expect(text("clean, crunch or lead", names)).toEqual(["clean, crunch, lead のどれか"]);
    expect(text("output, a value from -84.2 dB to 0 dB, set to the nearest of its 127 steps (a tie goes to the lower value), or -inf", names)).toEqual([
      "output は -84.2 dB から 0 dB までの値 (127 段階のうち最も近い値にする。真ん中なら小さいほう)、または -inf",
    ]);
  });

  it("knows the parameter names of every command that takes a `--parameter`", () => {
    for (const each of COMMANDS) {
      const names = reading.parametersOf(each);
      const takes = each.arguments.some(({ name }) => name === "parameter");
      expect(names.size > 0, each.path.join(" ")).toBe(takes);
    }
  });
});

describe("a page", () => {
  it("shows what a help text holds as text, and its backticks as code", () => {
    const pages = site([command({ notes: ['Use `a <b>` & "c".'] })], { it: "それ", 'Use `a <b>` & "c"': '`a <b>` & "c" を使う' });
    for (const name of ["thing.html", "ja/thing.html"]) expect(pages.get(name)).toContain("<code>a &#60;b&#62;</code> &#38; &#34;c&#34;");
  });

  it("names the commands an argument belongs to when the others do not take it", () => {
    const argument = { name: "json", kind: "flag", description: "It" };
    const html = site([command({ arguments: [argument] }), command({ path: ["thing", "set"], summary: "Write it" })]).get("thing.html");
    expect(html).toContain('<code>--json</code> <span class="verbs">get</span>');
  });

  it("names where an argument is taken only when its command also runs elsewhere", () => {
    const argument = { name: "json", kind: "flag", description: "It", modes: ["one-shot"] };
    const marked = (modes) => site([command({ modes, arguments: [argument] })]).get("thing.html").includes("shell only");
    expect(marked(["one-shot"])).toBe(false);
    expect(marked(["one-shot", "console"])).toBe(true);
  });

  it("describes a word by its settings, or by its commands where they differ only in the verb", () => {
    const describe = (paths) => {
      const pages = site(paths.map((path) => command({ path })));
      return ["thing.html", "ja/thing.html"].map((name) => pages.get(name).match(/<meta name="description" content="([^"]*)"/)[1]);
    };
    expect(describe([["thing", "get"], ["thing", "set"]])).toEqual([
      "thing for the YAMAHA URX22, URX44 and URX44V: the usage and arguments of get and set.",
      "YAMAHA URX22, URX44, URX44V を操作する thing の使い方と引数です: get, set。",
    ]);
    expect(describe([["thing", "a", "get"], ["thing", "b", "set"], ["thing", "c"], ["thing", "d"], ["thing", "e"]])[0])
      .toBe("thing for the YAMAHA URX22, URX44 and URX44V: the usage and arguments of a, b, c, d and 1 more.");
    expect(describe([["thing"]])[0]).toBe("thing for the YAMAHA URX22, URX44 and URX44V: Read it.");
  });

  it("names the commit it is built from, or the release it is given", () => {
    expect(site([command()]).get("index.html")).toContain("Development build toward 1.2.3, at commit 0123456789ab ·");
    for (const [name, html] of site([command()], undefined, { released: true })) expect(html, name).toContain("<p>urx 1.2.3 ·");
  });
});

describe("the site build", () => {
  it("refuses a help text that has no Japanese", () => {
    expect(() => site([command({ notes: ["New text."] })])).toThrow("no Japanese in site/ja.json for:\n  New text");
  });

  it("refuses an entry no help text uses", () => {
    expect(() => site([command()], { it: "それ", gone: "無い" })).toThrow("no command's help has these entries of site/ja.json:\n  gone");
  });

  it("takes the release of the built command only", () => {
    expect(isRelease([], "1.2.3")).toBe(false);
    expect(isRelease(["--release", "v1.2.3"], "1.2.3")).toBe(true);
    expect(() => isRelease(["--release", "v1.2.4"], "1.2.3")).toThrow("v1.2.4 is not a release tag of this commit");
    for (const args of [["--release"], ["v1.2.3"], ["--release", "v1.2.3", "more"]]) expect(() => isRelease(args, "1.2.3")).toThrow("usage:");
  });
});
