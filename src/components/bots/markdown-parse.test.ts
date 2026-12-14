import { describe, expect, it } from "vitest";

import { isSafeHref, parseInline, parseMarkdown } from "./markdown-parse";

describe("parseInline", () => {
  it("reads code, bold, italics and links", () => {
    expect(parseInline("use `npm test` and **ship** it *now*")).toEqual([
      { type: "text", text: "use " },
      { type: "code", text: "npm test" },
      { type: "text", text: " and " },
      { type: "strong", children: [{ type: "text", text: "ship" }] },
      { type: "text", text: " it " },
      { type: "em", children: [{ type: "text", text: "now" }] },
    ]);
  });

  it("keeps markup inside inline code as text", () => {
    expect(parseInline("`**not bold**`")).toEqual([{ type: "code", text: "**not bold**" }]);
  });

  it("links [text](url) only to web addresses", () => {
    expect(parseInline("[docs](https://example.com/a)")).toEqual([
      { type: "link", href: "https://example.com/a", children: [{ type: "text", text: "docs" }] },
    ]);
    expect(parseInline("[x](javascript:alert(1))")).toEqual([{ type: "text", text: "x)" }]);
    expect(parseInline("[main.ts](src/main.ts)")).toEqual([{ type: "text", text: "main.ts" }]);
  });

  it("links bare URLs without the sentence's punctuation", () => {
    expect(parseInline("veja https://example.com/x.")).toEqual([
      { type: "text", text: "veja " },
      {
        type: "link",
        href: "https://example.com/x",
        children: [{ type: "text", text: "https://example.com/x" }],
      },
      { type: "text", text: "." },
    ]);
    expect(parseInline("(see https://en.wikipedia.org/wiki/A_(b))")[1]).toMatchObject({
      type: "link",
      href: "https://en.wikipedia.org/wiki/A_(b)",
    });
  });

  it("leaves lone stars, math and escaped markup alone", () => {
    expect(parseInline("2 * 3 * 4")).toEqual([{ type: "text", text: "2 * 3 * 4" }]);
    expect(parseInline("\\*literal\\*")).toEqual([{ type: "text", text: "*literal*" }]);
    expect(parseInline("unclosed **bold")).toEqual([{ type: "text", text: "unclosed **bold" }]);
  });

  it("nests italics in bold", () => {
    expect(parseInline("**a *b* c**")).toEqual([
      {
        type: "strong",
        children: [
          { type: "text", text: "a " },
          { type: "em", children: [{ type: "text", text: "b" }] },
          { type: "text", text: " c" },
        ],
      },
    ]);
  });
});

describe("parseMarkdown", () => {
  it("splits paragraphs on blank lines and keeps line breaks inside one", () => {
    expect(parseMarkdown("one\ntwo\n\nthree")).toEqual([
      {
        type: "paragraph",
        lines: [[{ type: "text", text: "one" }], [{ type: "text", text: "two" }]],
      },
      { type: "paragraph", lines: [[{ type: "text", text: "three" }]] },
    ]);
  });

  it("reads headings up to ###, deeper ones as ###", () => {
    expect(parseMarkdown("# A\n## B\n#### D")).toEqual([
      { type: "heading", level: 1, content: [{ type: "text", text: "A" }] },
      { type: "heading", level: 2, content: [{ type: "text", text: "B" }] },
      { type: "heading", level: 3, content: [{ type: "text", text: "D" }] },
    ]);
  });

  it("reads bullet and numbered lists, nesting and continuation lines", () => {
    const [bullets, numbered] = parseMarkdown("- a\n  - b\n* c\n  more\n\n3. x\n4. y");
    expect(bullets).toEqual({
      type: "list",
      ordered: false,
      start: 1,
      items: [
        { depth: 0, content: [{ type: "text", text: "a" }] },
        { depth: 1, content: [{ type: "text", text: "b" }] },
        { depth: 0, content: [{ type: "text", text: "c more" }] },
      ],
    });
    expect(numbered).toMatchObject({ type: "list", ordered: true, start: 3 });
    expect(numbered.type === "list" && numbered.items).toHaveLength(2);
  });

  it("keeps fenced code verbatim, markup and blank lines included", () => {
    expect(parseMarkdown("```ts\nconst a = **1**;\n\n# no\n```\nafter")).toEqual([
      { type: "code", lang: "ts", text: "const a = **1**;\n\n# no" },
      { type: "paragraph", lines: [[{ type: "text", text: "after" }]] },
    ]);
  });

  it("closes an unterminated fence at the end", () => {
    expect(parseMarkdown("```\nopen")).toEqual([{ type: "code", lang: "", text: "open" }]);
  });

  it("reads quotes and rules, and CRLF text", () => {
    expect(parseMarkdown("> quoted\r\n> more\r\n\r\n---")).toEqual([
      {
        type: "quote",
        lines: [[{ type: "text", text: "quoted" }], [{ type: "text", text: "more" }]],
      },
      { type: "rule" },
    ]);
  });

  it("returns nothing for empty text", () => {
    expect(parseMarkdown("")).toEqual([]);
    expect(parseMarkdown("\n\n  \n")).toEqual([]);
  });

  it("never lets HTML through as anything but text", () => {
    expect(parseMarkdown("<img src=x onerror=alert(1)>")).toEqual([
      { type: "paragraph", lines: [[{ type: "text", text: "<img src=x onerror=alert(1)>" }]] },
    ]);
  });
});

describe("isSafeHref", () => {
  it("accepts http(s) only", () => {
    expect(isSafeHref("https://a.b")).toBe(true);
    expect(isSafeHref("http://a.b/c?d=e")).toBe(true);
    expect(isSafeHref("javascript:alert(1)")).toBe(false);
    expect(isSafeHref("file:///etc/passwd")).toBe(false);
    expect(isSafeHref("https://")).toBe(false);
  });
});
