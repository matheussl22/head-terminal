import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * web/markdown.js is served to the phone as it is, with no build step: it
 * is run here the way the browser runs it, as a plain script that leaves
 * its API on the global object.
 */
interface Markdown {
  parse(source: string): any[];
  parseInline(source: string): any[];
  linkify(source: string): any[];
  findUrls(source: string): Array<{ start: number; end: number; href: string }>;
  safeHref(value: unknown): string | null;
}

const source = readFileSync(fileURLToPath(new URL("./web/markdown.js", import.meta.url)), "utf8");
new Function(source)();
const md = (globalThis as unknown as { HTMarkdown: Markdown }).HTMarkdown;

const text = (v: string) => ({ t: "text", v });
const para = (...c: unknown[]) => ({ t: "para", c });
const link = (href: string, label = href) => ({ t: "link", href, c: [text(label)] });

describe("markdown: inline", () => {
  it("reads emphasis, code and line breaks", () => {
    expect(md.parseInline("um **forte**, *leve*, ~~fora~~ e `x * y`\nfim")).toEqual([
      text("um "),
      { t: "strong", c: [text("forte")] },
      text(", "),
      { t: "em", c: [text("leve")] },
      text(", "),
      { t: "del", c: [text("fora")] },
      text(" e "),
      { t: "code", v: "x * y" },
      { t: "br" },
      text("fim"),
    ]);
    expect(md.parseInline("***os dois*** e **a *b***")).toEqual([
      { t: "strong", c: [{ t: "em", c: [text("os dois")] }] },
      text(" e "),
      { t: "strong", c: [text("a "), { t: "em", c: [text("b")] }] },
    ]);
  });

  it("leaves alone what only looks like emphasis", () => {
    expect(md.parseInline("snake_case_name e 5 * 3 * 2 e **sem fim")).toEqual([
      text("snake_case_name e 5 * 3 * 2 e **sem fim"),
    ]);
    expect(md.parseInline("\\*literal\\* e `sem fim")).toEqual([text("*literal* e `sem fim")]);
    expect(md.parseInline("``a ` b``")).toEqual([{ t: "code", v: "a ` b" }]);
  });

  it("makes links of Markdown links, autolinks and bare URLs", () => {
    expect(md.parseInline("[o **doc**](https://x.dev/a_b(c) \"título\") e <https://y.dev>")).toEqual([
      { t: "link", href: "https://x.dev/a_b(c)", c: [text("o "), { t: "strong", c: [text("doc")] }] },
      text(" e "),
      link("https://y.dev/", "https://y.dev"),
    ]);
    expect(md.parseInline("veja https://claude.ai/code/artifact/310eb313-5078.")).toEqual([
      text("veja "),
      link("https://claude.ai/code/artifact/310eb313-5078"),
      text("."),
    ]);
    // An image has nowhere to load from: it is its link.
    expect(md.parseInline("![captura](https://x.dev/i.png)")).toEqual([link("https://x.dev/i.png", "captura")]);
  });

  it("never links to anything but http(s) and mailto, and never builds markup", () => {
    expect(md.parseInline("[x](javascript:alert(1)) <b>oi</b> [y](data:text/html,x)")).toEqual([
      text("[x](javascript:alert(1)) <b>oi</b> [y](data:text/html,x)"),
    ]);
    expect(md.safeHref("javascript:alert(1)")).toBeNull();
    expect(md.safeHref(" https://x.dev/a ")).toBe("https://x.dev/a");
    expect(md.safeHref("mailto:a@b.co")).toBe("mailto:a@b.co");
    expect(md.safeHref("")).toBeNull();
  });

  it("stays fast on a text full of stray markers", () => {
    const started = Date.now();
    md.parse(`${"*".repeat(24_000)} a${" `".repeat(6_000)}${"[".repeat(6_000)}`);
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});

describe("markdown: urls", () => {
  it("finds the URLs written in a line, without what the sentence put after them", () => {
    expect(md.findUrls("│ https://claude.ai/code/artifact/abc-1 │ e (https://x.dev/a(b)), http://y.z.")).toEqual([
      { start: 2, end: 39, href: "https://claude.ai/code/artifact/abc-1" },
      { start: 45, end: 63, href: "https://x.dev/a(b)" },
      { start: 66, end: 76, href: "http://y.z/" },
    ]);
    expect(md.findUrls("nada aqui: http:// e ftp://x.y")).toEqual([]);
  });

  it("links plain text and keeps its line breaks", () => {
    expect(md.linkify("abre https://a.b/c\ne pronto")).toEqual([
      text("abre "),
      link("https://a.b/c"),
      { t: "br" },
      text("e pronto"),
    ]);
  });
});

describe("markdown: blocks", () => {
  it("reads headings, paragraphs, rules and quotes", () => {
    expect(md.parse("# Título\n\nPrimeira linha\nsegunda linha\n\n---\n> citado\n> ainda\n\n#hashtag")).toEqual([
      { t: "heading", level: 1, c: [text("Título")] },
      para(text("Primeira linha"), { t: "br" }, text("segunda linha")),
      { t: "hr" },
      { t: "quote", c: [para(text("citado"), { t: "br" }, text("ainda"))] },
      para(text("#hashtag")),
    ]);
  });

  it("reads fenced code as it is", () => {
    expect(md.parse("Código:\n```ts title=x\nconst a = 1;\n  if (a) { **não** }\n```\ndepois")).toEqual([
      para(text("Código:")),
      { t: "code", lang: "ts", v: "const a = 1;\n  if (a) { **não** }" },
      para(text("depois")),
    ]);
    // Never closed: the rest is code.
    expect(md.parse("~~~\na\nb")).toEqual([{ t: "code", lang: "", v: "a\nb" }]);
  });

  it("reads lists: nested, numbered, with tasks and continuation lines", () => {
    const item = (label: string, ...rest: unknown[]) => ({ task: null, c: [para(text(label)), ...rest] });
    expect(md.parse("Passos:\n- um\n- dois\n  - dentro\n- [x] feito\n- [ ] falta")).toEqual([
      para(text("Passos:")),
      {
        t: "list",
        ordered: false,
        start: 1,
        items: [
          item("um"),
          item("dois", { t: "list", ordered: false, start: 1, items: [item("dentro")] }),
          { task: true, c: [para(text("feito"))] },
          { task: false, c: [para(text("falta"))] },
        ],
      },
    ]);
    expect(md.parse("3. três\n   continua\n\n4. quatro\n  - sub\n\nfora")).toEqual([
      {
        t: "list",
        ordered: true,
        start: 3,
        items: [
          { task: null, c: [para(text("três"), { t: "br" }, text("continua"))] },
          item("quatro", { t: "list", ordered: false, start: 1, items: [item("sub")] }),
        ],
      },
      para(text("fora")),
    ]);
    // A bullet list and a numbered one are two lists.
    expect(md.parse("- a\n1. b").map((block) => block.ordered)).toEqual([false, true]);
    // "2024." in the middle of a paragraph is a sentence, not a list.
    expect(md.parse("Foi em\n2024. E depois")).toHaveLength(1);
  });

  it("reads tables, with alignment and pipes inside code", () => {
    expect(md.parse("| Arquivo | Linhas |\n|:--|--:|\n| `a|b.ts` | 10 |\n| c.ts |\nfim")).toEqual([
      {
        t: "table",
        align: ["left", "right"],
        head: [[text("Arquivo")], [text("Linhas")]],
        rows: [
          [[{ t: "code", v: "a|b.ts" }], [text("10")]],
          [[text("c.ts")], []],
        ],
      },
      para(text("fim")),
    ]);
    // A line with a pipe is not a table without the rule under it.
    expect(md.parse("a | b\nc | d")).toEqual([para(text("a | b"), { t: "br" }, text("c | d"))]);
  });

  it("takes anything without throwing", () => {
    expect(md.parse("")).toEqual([]);
    expect(md.parse(undefined as unknown as string)).toEqual([]);
    expect(md.parse("-\n\n*\n\n|\n|-|")).toBeInstanceOf(Array);
    expect(md.parse(`${"> ".repeat(40)}fundo`)).toBeInstanceOf(Array);
  });
});
