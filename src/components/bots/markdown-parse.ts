/**
 * A small Markdown reader for what the bots answer: paragraphs, line
 * breaks, `#`–`###` headings, `-`/`*`/`1.` lists, ``` fences, quotes, rules,
 * `inline code`, **bold**, *italics* and links. It returns a tree that
 * Markdown.tsx turns into React elements — never HTML — so nothing a model
 * writes can inject markup. Anything it does not know reads as plain text.
 */

export type MdInline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong"; children: MdInline[] }
  | { type: "em"; children: MdInline[] }
  | { type: "link"; href: string; children: MdInline[] };

export interface MdListItem {
  /** Nesting, from the item's indentation: 0, 1, 2… */
  depth: number;
  content: MdInline[];
}

export type MdBlock =
  | { type: "heading"; level: 1 | 2 | 3; content: MdInline[] }
  /** One entry per source line: they render separated by line breaks. */
  | { type: "paragraph"; lines: MdInline[][] }
  | { type: "quote"; lines: MdInline[][] }
  | { type: "list"; ordered: boolean; start: number; items: MdListItem[] }
  | { type: "code"; lang: string; text: string }
  | { type: "rule" };

/** Only web links leave the app; anything else (`javascript:`, `file:`) is
 * left as the text it was. */
export function isSafeHref(href: string): boolean {
  return /^https?:\/\/[^\s]+$/iu.test(href);
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/u;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/u;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/u;
const BULLET = /^(\s*)[-*+]\s+(.*)$/u;
const ORDERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/u;
const QUOTE = /^ {0,3}>\s?(.*)$/u;

function indentDepth(indent: string): number {
  const width = indent.replace(/\t/gu, "    ").length;
  return Math.min(4, Math.floor(width / 2));
}

function startsBlock(line: string): boolean {
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    BULLET.test(line) ||
    ORDERED.test(line) ||
    QUOTE.test(line)
  );
}

export function parseMarkdown(source: string): MdBlock[] {
  const lines = source.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: MdBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];

    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      const body: string[] = [];
      index += 1;
      while (index < lines.length) {
        const closing = lines[index].trim();
        if (closing.startsWith(marker[0].repeat(marker.length)) && /^[`~]+$/u.test(closing)) {
          index += 1;
          break;
        }
        body.push(lines[index]);
        index += 1;
      }
      blocks.push({ type: "code", lang: fence[2] ?? "", text: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = Math.min(3, heading[1].length) as 1 | 2 | 3;
      blocks.push({ type: "heading", level, content: parseInline(heading[2]) });
      index += 1;
      continue;
    }

    // Before the bullet check: `* * *` is a rule, not a list of stars.
    if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      index += 1;
      continue;
    }

    if (BULLET.test(line) || ORDERED.test(line)) {
      const ordered = !BULLET.test(line);
      // Raw text first: a continuation line joins its item before parsing,
      // so **bold** may span the break.
      const items: Array<{ depth: number; text: string }> = [];
      let start = 1;
      while (index < lines.length) {
        const current = lines[index];
        const bullet = BULLET.exec(current);
        const numbered = ORDERED.exec(current);
        if (bullet && !RULE.test(current)) {
          if (ordered && indentDepth(bullet[1]) === 0) {
            break;
          }
          items.push({ depth: indentDepth(bullet[1]), text: bullet[2] });
        } else if (numbered) {
          if (!ordered && indentDepth(numbered[1]) === 0) {
            break;
          }
          if (items.length === 0) {
            start = Number.parseInt(numbered[2], 10);
          }
          items.push({ depth: indentDepth(numbered[1]), text: numbered[3] });
        } else if (current.trim() && /^\s+/u.test(current) && items.length > 0) {
          // An indented line under an item continues it.
          items[items.length - 1].text += ` ${current.trim()}`;
        } else {
          break;
        }
        index += 1;
      }
      blocks.push({
        type: "list",
        ordered,
        start,
        items: items.map(
          (item): MdListItem => ({ depth: item.depth, content: parseInline(item.text) }),
        ),
      });
      continue;
    }

    if (QUOTE.test(line)) {
      const quoted: MdInline[][] = [];
      while (index < lines.length) {
        const match = QUOTE.exec(lines[index]);
        if (!match) {
          break;
        }
        quoted.push(parseInline(match[1]));
        index += 1;
      }
      blocks.push({ type: "quote", lines: quoted });
      continue;
    }

    const paragraph: MdInline[][] = [];
    while (index < lines.length && lines[index].trim() && (paragraph.length === 0 || !startsBlock(lines[index]))) {
      paragraph.push(parseInline(lines[index].trim()));
      index += 1;
    }
    blocks.push({ type: "paragraph", lines: paragraph });
  }

  return blocks;
}

/** Trailing punctuation is the sentence's, not the URL's: "veja
 * https://x.com." links to https://x.com. A `)` stays when the URL opened
 * one (Wikipedia-style links). */
function trimUrl(url: string): string {
  let end = url.length;
  while (end > 0) {
    const char = url[end - 1];
    if (/[.,;:!?'"*_]/u.test(char)) {
      end -= 1;
      continue;
    }
    if (char === ")") {
      const body = url.slice(0, end);
      const opens = body.split("(").length - 1;
      const closes = body.split(")").length - 1;
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return url.slice(0, end);
}

/** `` ` `x` ` `` shows `` `x` ``: one space on each side is padding. */
function stripCodeSpaces(code: string): string {
  return code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()
    ? code.slice(1, -1)
    : code;
}

function pushText(out: MdInline[], text: string): void {
  if (!text) {
    return;
  }
  const last = out[out.length - 1];
  if (last?.type === "text") {
    last.text += text;
  } else {
    out.push({ type: "text", text });
  }
}

function isSpace(char: string | undefined): boolean {
  return char === undefined || /\s/u.test(char);
}

/** Finds the `]` that closes the `[` at `open`, nested brackets included. */
function closingBracket(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "\\") {
      index += 1;
    } else if (text[index] === "[") {
      depth += 1;
    } else if (text[index] === "]") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

export function parseInline(text: string): MdInline[] {
  const out: MdInline[] = [];
  let index = 0;

  while (index < text.length) {
    const char = text[index];

    // \* stays a star.
    if (char === "\\" && index + 1 < text.length && /[\\`*_[\]()#>-]/u.test(text[index + 1])) {
      pushText(out, text[index + 1]);
      index += 2;
      continue;
    }

    if (char === "`") {
      let ticks = 1;
      while (text[index + ticks] === "`") {
        ticks += 1;
      }
      const marker = "`".repeat(ticks);
      const close = text.indexOf(marker, index + ticks);
      if (close !== -1) {
        out.push({ type: "code", text: stripCodeSpaces(text.slice(index + ticks, close)) });
        index = close + ticks;
        continue;
      }
      pushText(out, marker);
      index += ticks;
      continue;
    }

    if (char === "[") {
      const close = closingBracket(text, index);
      if (close !== -1 && text[close + 1] === "(") {
        const end = text.indexOf(")", close + 2);
        if (end !== -1) {
          const href = text.slice(close + 2, end).trim().split(/\s+/u)[0] ?? "";
          const label = parseInline(text.slice(index + 1, close));
          if (isSafeHref(href)) {
            out.push({ type: "link", href, children: label.length ? label : [{ type: "text", text: href }] });
          } else {
            for (const part of label) {
              if (part.type === "text") {
                pushText(out, part.text);
              } else {
                out.push(part);
              }
            }
          }
          index = end + 1;
          continue;
        }
      }
    }

    if ((char === "h" || char === "H") && /^https?:\/\//iu.test(text.slice(index, index + 8))) {
      const previous = text[index - 1];
      if (previous === undefined || !/[\w/]/u.test(previous)) {
        const match = /^https?:\/\/[^\s<>"'`]+/iu.exec(text.slice(index));
        const url = match ? trimUrl(match[0]) : "";
        if (isSafeHref(url)) {
          out.push({ type: "link", href: url, children: [{ type: "text", text: url }] });
          index += url.length;
          continue;
        }
      }
    }

    if (char === "*" && text[index + 1] === "*" && !isSpace(text[index + 2])) {
      const close = findClosing(text, "**", index + 2);
      if (close !== -1) {
        out.push({ type: "strong", children: parseInline(text.slice(index + 2, close)) });
        index = close + 2;
        continue;
      }
    }

    if (char === "*" && text[index + 1] !== "*" && !isSpace(text[index + 1])) {
      const close = findClosing(text, "*", index + 1);
      if (close !== -1) {
        out.push({ type: "em", children: parseInline(text.slice(index + 1, close)) });
        index = close + 1;
        continue;
      }
    }

    pushText(out, char);
    index += 1;
  }

  return out;
}

/** The closing delimiter: not after a space (`2 * 3 * 4` is no italics) and,
 * for a single star, not half of a `**`. Inline code in between is skipped. */
function findClosing(text: string, marker: string, from: number): number {
  for (let index = from; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === "`") {
      const close = text.indexOf("`", index + 1);
      if (close !== -1) {
        index = close;
        continue;
      }
    }
    if (!text.startsWith(marker, index) || isSpace(text[index - 1])) {
      continue;
    }
    if (marker === "*") {
      if (text[index + 1] === "*") {
        // `**` inside italics: skip the pair (bold nested in italics).
        index += 1;
        continue;
      }
      if (text[index - 1] === "*") {
        continue;
      }
    }
    if (index > from) {
      return index;
    }
  }
  return -1;
}
