/* Head Terminal — phone remote: Markdown for the conversation view.
 *
 * What an agent writes is Markdown, and a terminal can only pretend to
 * render it. Here it becomes real headings, lists, tables and code blocks
 * that wrap at the phone's width.
 *
 * Vanilla ES2020 like app.js, and loaded before it. `parse` turns the text
 * into a small tree, `render` turns the tree into DOM built node by node:
 * the text of a message only ever becomes text nodes, never markup, and a
 * link only ever points at http(s) or mailto. Not CommonMark to the letter —
 * the subset agents actually write, read the way a chat reads it (a line
 * break is a line break).
 */
(function () {
  "use strict";

  /** How far ahead the closing half of a pair is looked for. Keeps a text
   * full of stray asterisks or backticks linear instead of quadratic. */
  const LOOKAHEAD = 4000;
  const MAX_DEPTH = 8;

  // ------------------------------------------------------------------ links

  // A URL ends at whitespace, at quotes and brackets that cannot be part of
  // one, and at a box-drawing character (a TUI's border right after it).
  const URL_PATTERN = /https?:\/\/[^\s<>"'`─-╿]+/g;

  function count(text, ch) {
    let total = 0;
    for (let index = 0; index < text.length; index += 1) if (text[index] === ch) total += 1;
    return total;
  }

  /** Drops what a sentence put after the URL: "(see https://x.dev/a)." */
  function trimUrl(url) {
    let end = url.length;
    for (;;) {
      const ch = url[end - 1];
      if (end > 0 && ".,;:!?*_~".includes(ch)) {
        end -= 1;
        continue;
      }
      const open = ch === ")" ? "(" : ch === "]" ? "[" : ch === "}" ? "{" : "";
      if (open) {
        const body = url.slice(0, end);
        if (count(body, ch) > count(body, open)) {
          end -= 1;
          continue;
        }
      }
      return url.slice(0, end);
    }
  }

  /** The href when it is one a tap may follow, else null. */
  function safeHref(value) {
    const text = String(value || "").trim();
    if (!text || text.length > 2000) return null;
    try {
      const url = new globalThis.URL(text);
      return url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:" ? url.href : null;
    } catch (error) {
      return null;
    }
  }

  /** Every URL written out in `text`: [{ start, end, href }]. */
  function findUrls(text) {
    const found = [];
    const source = String(text);
    URL_PATTERN.lastIndex = 0;
    let match;
    while ((match = URL_PATTERN.exec(source))) {
      const raw = trimUrl(match[0]);
      const href = safeHref(raw);
      if (href && raw.length > match[0].indexOf("//") + 2) {
        found.push({ start: match.index, end: match.index + raw.length, href });
      }
    }
    return found;
  }

  // ------------------------------------------------------------------ inline

  const ESCAPABLE = /[\\`*_{}[\]()#+\-.!|~<>]/;
  const WORD = /[\p{L}\p{N}]/u;

  function runLength(text, at, ch) {
    let end = at;
    while (end < text.length && text[end] === ch) end += 1;
    return end - at;
  }

  /** Where a backtick run of exactly `size` starts, from `from` on. */
  function findBackticks(text, from, size) {
    const limit = Math.min(text.length, from + LOOKAHEAD);
    let at = from;
    while (at < limit) {
      if (text[at] !== "`") {
        at += 1;
        continue;
      }
      const run = runLength(text, at, "`");
      if (run === size) return at;
      at += run;
    }
    return -1;
  }

  /** Where the run closing an emphasis opened with `size` × `ch` starts. */
  function findCloser(text, from, ch, size) {
    const limit = Math.min(text.length, from + LOOKAHEAD);
    let at = from;
    while (at < limit) {
      const current = text[at];
      if (current === "\\") {
        at += 2;
        continue;
      }
      if (current === "`") {
        const run = runLength(text, at, "`");
        const close = findBackticks(text, at + run, run);
        at = close === -1 ? at + run : close + run;
        continue;
      }
      if (current !== ch) {
        at += 1;
        continue;
      }
      const run = runLength(text, at, ch);
      const before = text[at - 1] || "";
      const after = text[at + run] || "";
      const closes = at > from && !/\s/.test(before) && !(ch === "_" && WORD.test(after));
      if (closes && run === size) return at;
      // `**a *b***`: the last two of the three close the bold.
      if (closes && run > size && size > 1) return at + run - size;
      at += run;
    }
    return -1;
  }

  /** `[label](href "title")` starting at the `[` in `at`, or null. */
  function readLink(text, at) {
    const limit = Math.min(text.length, at + LOOKAHEAD);
    let depth = 0;
    let close = -1;
    for (let index = at; index < limit; index += 1) {
      const ch = text[index];
      if (ch === "\\") index += 1;
      else if (ch === "[") depth += 1;
      else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          close = index;
          break;
        }
      }
    }
    if (close === -1 || text[close + 1] !== "(") return null;
    let parens = 1;
    let end = -1;
    for (let index = close + 2; index < limit; index += 1) {
      const ch = text[index];
      if (ch === "\\") index += 1;
      else if (ch === "\n") break;
      else if (ch === "(") parens += 1;
      else if (ch === ")") {
        parens -= 1;
        if (parens === 0) {
          end = index;
          break;
        }
      }
    }
    if (end === -1) return null;
    let target = text.slice(close + 2, end).trim();
    // An optional title after the address.
    const title = /^(\S+)\s+(?:"[^"]*"|'[^']*'|\([^)]*\))$/.exec(target);
    if (title) target = title[1];
    if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
    const href = safeHref(target);
    if (!href) return null;
    return { label: text.slice(at + 1, close), href, end: end + 1 };
  }

  /**
   * Inline Markdown as nodes: { t: "text", v }, { t: "code", v }, { t: "br" },
   * { t: "strong" | "em" | "del", c: [...] }, { t: "link", href, c: [...] }.
   */
  function parseInline(source, depth) {
    const text = String(source);
    const level = depth || 0;
    const out = [];
    let buffer = "";
    const flush = () => {
      if (buffer) out.push({ t: "text", v: buffer });
      buffer = "";
    };
    let at = 0;
    while (at < text.length) {
      const ch = text[at];
      if (ch === "\\" && at + 1 < text.length && ESCAPABLE.test(text[at + 1])) {
        buffer += text[at + 1];
        at += 2;
        continue;
      }
      if (ch === "\n") {
        flush();
        out.push({ t: "br" });
        at += 1;
        continue;
      }
      if (ch === "`") {
        const run = runLength(text, at, "`");
        const close = findBackticks(text, at + run, run);
        if (close !== -1) {
          let code = text.slice(at + run, close).replace(/\n/g, " ");
          if (code.length > 2 && code[0] === " " && code[code.length - 1] === " " && code.trim()) {
            code = code.slice(1, -1);
          }
          flush();
          out.push({ t: "code", v: code });
          at = close + run;
        } else {
          buffer += text.slice(at, at + run);
          at += run;
        }
        continue;
      }
      if (ch === "[" || (ch === "!" && text[at + 1] === "[")) {
        // An image has nowhere to load from here: it is shown as its link.
        const image = ch === "!";
        const link = level < MAX_DEPTH ? readLink(text, image ? at + 1 : at) : null;
        if (link) {
          flush();
          const label = link.label.trim();
          out.push({
            t: "link",
            href: link.href,
            c: label ? parseInline(label.replace(/\n/g, " "), level + 1) : [{ t: "text", v: link.href }],
          });
          at = link.end;
          continue;
        }
      }
      if (ch === "<") {
        const auto = /^<(https?:\/\/[^\s<>]+)>/.exec(text.slice(at, at + 2100));
        const href = auto ? safeHref(auto[1]) : null;
        if (href) {
          flush();
          out.push({ t: "link", href, c: [{ t: "text", v: auto[1] }] });
          at += auto[0].length;
          continue;
        }
      }
      if (ch === "h" && (text.startsWith("http://", at) || text.startsWith("https://", at))) {
        const before = text[at - 1] || "";
        if (!WORD.test(before)) {
          URL_PATTERN.lastIndex = at;
          const match = URL_PATTERN.exec(text);
          const raw = match && match.index === at ? trimUrl(match[0]) : "";
          const href = raw ? safeHref(raw) : null;
          if (href && raw.length > raw.indexOf("//") + 2) {
            flush();
            out.push({ t: "link", href, c: [{ t: "text", v: raw }] });
            at += raw.length;
            continue;
          }
        }
      }
      if (ch === "*" || ch === "_" || ch === "~") {
        const run = runLength(text, at, ch);
        const before = text[at - 1] || "";
        const after = text[at + run] || "";
        let done = false;
        const opens = after && !/\s/.test(after) && !(ch === "_" && WORD.test(before)) && level < MAX_DEPTH;
        if (opens) {
          const sizes = ch === "~" ? (run >= 2 ? [2] : []) : run >= 3 ? [3, 2, 1] : run === 2 ? [2, 1] : [1];
          for (const size of sizes) {
            const close = findCloser(text, at + size, ch, size);
            if (close === -1) continue;
            const children = parseInline(text.slice(at + size, close), level + 1);
            flush();
            if (ch === "~") out.push({ t: "del", c: children });
            else if (size === 3) out.push({ t: "strong", c: [{ t: "em", c: children }] });
            else if (size === 2) out.push({ t: "strong", c: children });
            else out.push({ t: "em", c: children });
            at = close + size;
            done = true;
            break;
          }
        }
        if (!done) {
          buffer += text.slice(at, at + run);
          at += run;
        }
        continue;
      }
      buffer += ch;
      at += 1;
    }
    flush();
    return out;
  }

  /** Plain text with its URLs made links and its line breaks kept. */
  function linkify(source) {
    const text = String(source);
    const out = [];
    const pushText = (value) => {
      const lines = value.split("\n");
      lines.forEach((line, index) => {
        if (index > 0) out.push({ t: "br" });
        if (line) out.push({ t: "text", v: line });
      });
    };
    let at = 0;
    for (const url of findUrls(text)) {
      if (url.start > at) pushText(text.slice(at, url.start));
      out.push({ t: "link", href: url.href, c: [{ t: "text", v: text.slice(url.start, url.end) }] });
      at = url.end;
    }
    if (at < text.length) pushText(text.slice(at));
    return out;
  }

  // ------------------------------------------------------------------ blocks

  const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
  const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
  const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  const QUOTE = /^ {0,3}>[ ]?/;
  const ITEM = /^( *)([-*+]|\d{1,3}[.)])(?:( +)(.*))?$/;
  const TABLE_RULE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
  const TASK = /^\[([ xX])\][ \t]+/;

  const indentOf = (line) => line.length - line.trimStart().length;
  const isOrdered = (item) => /\d/.test(item[2][0]);

  function splitRow(line) {
    let row = line.trim();
    if (row.startsWith("|")) row = row.slice(1);
    if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
    const cells = [];
    let cell = "";
    let at = 0;
    while (at < row.length) {
      const ch = row[at];
      if (ch === "\\" && row[at + 1] === "|") {
        cell += "|";
        at += 2;
      } else if (ch === "`") {
        // A pipe inside code is not a column.
        const run = runLength(row, at, "`");
        const close = findBackticks(row, at + run, run);
        const end = close === -1 ? at + run : close + run;
        cell += row.slice(at, end);
        at = end;
      } else if (ch === "|") {
        cells.push(cell.trim());
        cell = "";
        at += 1;
      } else {
        cell += ch;
        at += 1;
      }
    }
    cells.push(cell.trim());
    return cells;
  }

  function tableAt(lines, at) {
    if (!lines[at].includes("|") || at + 1 >= lines.length) return false;
    const rule = lines[at + 1];
    if (!TABLE_RULE.test(rule) || !rule.includes("-")) return false;
    return splitRow(lines[at]).length === splitRow(rule).length;
  }

  /** A line that starts something else than the paragraph before it. */
  function interrupts(lines, at) {
    const line = lines[at];
    if (FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line)) return true;
    const item = ITEM.exec(line);
    // "1." may start a list mid-paragraph; "2024." is more likely a sentence.
    if (item && item[4] !== undefined && item[4].trim()) return !isOrdered(item) || parseInt(item[2], 10) === 1;
    return tableAt(lines, at);
  }

  function readList(lines, start, depth) {
    const first = ITEM.exec(lines[start]);
    const ordered = isOrdered(first);
    const base = first[1].length;
    const items = [];
    let at = start;
    while (at < lines.length) {
      const item = ITEM.exec(lines[at]);
      if (!item || item[1].length !== base || isOrdered(item) !== ordered || RULE.test(lines[at])) break;
      const gap = item[3] || "";
      const contentIndent = base + item[2].length + (gap.length >= 1 && gap.length <= 4 ? gap.length : 1);
      const body = [item[4] === undefined ? "" : gap.length > 4 ? gap.slice(1) + item[4] : item[4]];
      at += 1;
      // The item goes on for as long as lines are indented under it.
      while (at < lines.length) {
        const line = lines[at];
        if (!line.trim()) {
          let next = at + 1;
          while (next < lines.length && !lines[next].trim()) next += 1;
          if (next >= lines.length || indentOf(lines[next]) <= base) break;
          for (; at < next; at += 1) body.push("");
          continue;
        }
        const indent = indentOf(line);
        if (indent <= base) break;
        body.push(line.slice(Math.min(indent, contentIndent)));
        at += 1;
      }
      let task = null;
      const check = TASK.exec(body[0]);
      if (check) {
        task = check[1] !== " ";
        body[0] = body[0].slice(check[0].length);
      }
      items.push({ task, c: parseBlocks(body, depth + 1) });
      // Blank lines between two items of the same list.
      let next = at;
      while (next < lines.length && !lines[next].trim()) next += 1;
      if (next === at) continue;
      const sibling = next < lines.length ? ITEM.exec(lines[next]) : null;
      if (!sibling || sibling[1].length !== base || isOrdered(sibling) !== ordered) break;
      at = next;
    }
    return {
      block: { t: "list", ordered, start: ordered ? parseInt(first[2], 10) : 1, items },
      next: at,
    };
  }

  function readTable(lines, start, depth) {
    const head = splitRow(lines[start]);
    const align = splitRow(lines[start + 1]).map((cell) => {
      const left = cell.startsWith(":");
      const right = cell.endsWith(":");
      return left && right ? "center" : right ? "right" : left ? "left" : "";
    });
    const rows = [];
    let at = start + 2;
    while (at < lines.length && lines[at].trim() && lines[at].includes("|")) {
      const cells = splitRow(lines[at]);
      while (cells.length < head.length) cells.push("");
      rows.push(cells.slice(0, head.length).map((cell) => parseInline(cell, depth)));
      at += 1;
    }
    return {
      block: { t: "table", align, head: head.map((cell) => parseInline(cell, depth)), rows },
      next: at,
    };
  }

  function parseBlocks(lines, depth) {
    const blocks = [];
    let at = 0;
    while (at < lines.length) {
      const line = lines[at];
      if (!line.trim()) {
        at += 1;
        continue;
      }
      // Too deep to keep nesting: the rest is shown as it was written.
      if (depth > MAX_DEPTH) {
        blocks.push({ t: "para", c: [{ t: "text", v: lines.slice(at).join("\n") }] });
        break;
      }

      const fence = FENCE.exec(line);
      if (fence) {
        const marker = fence[2][0];
        const size = fence[2].length;
        const indent = fence[1].length;
        const body = [];
        at += 1;
        while (at < lines.length) {
          const current = lines[at];
          const trimmed = current.trim();
          if (
            trimmed.length >= size &&
            trimmed === marker.repeat(trimmed.length) &&
            indentOf(current) <= 3
          ) {
            break;
          }
          body.push(current.slice(Math.min(indent, indentOf(current))));
          at += 1;
        }
        at += 1;
        blocks.push({ t: "code", lang: fence[3].trim().split(/\s+/)[0] || "", v: body.join("\n") });
        continue;
      }

      const heading = HEADING.exec(line);
      if (heading) {
        blocks.push({ t: "heading", level: heading[1].length, c: parseInline(heading[2] || "", depth) });
        at += 1;
        continue;
      }

      if (RULE.test(line)) {
        blocks.push({ t: "hr" });
        at += 1;
        continue;
      }

      if (QUOTE.test(line)) {
        const body = [];
        while (at < lines.length && QUOTE.test(lines[at])) {
          body.push(lines[at].replace(QUOTE, ""));
          at += 1;
        }
        blocks.push({ t: "quote", c: parseBlocks(body, depth + 1) });
        continue;
      }

      if (ITEM.test(line)) {
        const list = readList(lines, at, depth);
        blocks.push(list.block);
        at = list.next;
        continue;
      }

      if (tableAt(lines, at)) {
        const table = readTable(lines, at, depth);
        blocks.push(table.block);
        at = table.next;
        continue;
      }

      const body = [line.trim()];
      at += 1;
      while (at < lines.length && lines[at].trim() && !interrupts(lines, at)) {
        body.push(lines[at].trim());
        at += 1;
      }
      blocks.push({ t: "para", c: parseInline(body.join("\n"), depth) });
    }
    return blocks;
  }

  /**
   * Markdown as blocks: { t: "para" | "heading", c }, { t: "code", lang, v },
   * { t: "quote", c: blocks }, { t: "list", ordered, start, items: [{ task, c }] },
   * { t: "table", align, head, rows }, { t: "hr" }.
   */
  function parse(source) {
    const lines = String(source == null ? "" : source)
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.replace(/^\t+/, (tabs) => "    ".repeat(tabs.length)));
    return parseBlocks(lines, 0);
  }

  // ------------------------------------------------------------------ dom

  function renderInline(nodes, doc, parent) {
    for (const node of nodes) {
      if (node.t === "text") {
        parent.appendChild(doc.createTextNode(node.v));
      } else if (node.t === "br") {
        parent.appendChild(doc.createElement("br"));
      } else if (node.t === "code") {
        const code = doc.createElement("code");
        code.textContent = node.v;
        parent.appendChild(code);
      } else if (node.t === "link") {
        const link = doc.createElement("a");
        link.setAttribute("href", node.href);
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener noreferrer");
        renderInline(node.c, doc, link);
        parent.appendChild(link);
      } else {
        const el = doc.createElement(node.t === "strong" ? "strong" : node.t === "em" ? "em" : "del");
        renderInline(node.c, doc, el);
        parent.appendChild(el);
      }
    }
    return parent;
  }

  function renderBlocks(blocks, doc, parent, options) {
    for (const block of blocks) {
      if (block.t === "para") {
        parent.appendChild(renderInline(block.c, doc, doc.createElement("p")));
      } else if (block.t === "heading") {
        parent.appendChild(renderInline(block.c, doc, doc.createElement(`h${block.level}`)));
      } else if (block.t === "hr") {
        parent.appendChild(doc.createElement("hr"));
      } else if (block.t === "quote") {
        parent.appendChild(renderBlocks(block.c, doc, doc.createElement("blockquote"), options));
      } else if (block.t === "code") {
        const box = doc.createElement("div");
        box.className = "md-code";
        const bar = doc.createElement("div");
        bar.className = "md-code-bar";
        const lang = doc.createElement("span");
        lang.className = "md-code-lang";
        lang.textContent = block.lang;
        const copy = doc.createElement("button");
        copy.className = "md-copy";
        copy.setAttribute("type", "button");
        // app.js answers the tap: it copies the text of the block.
        copy.setAttribute("data-copy-code", "");
        copy.textContent = options.copyLabel;
        bar.appendChild(lang);
        bar.appendChild(copy);
        const pre = doc.createElement("pre");
        const code = doc.createElement("code");
        code.textContent = block.v;
        pre.appendChild(code);
        box.appendChild(bar);
        box.appendChild(pre);
        parent.appendChild(box);
      } else if (block.t === "list") {
        const list = doc.createElement(block.ordered ? "ol" : "ul");
        if (block.ordered && block.start !== 1) list.setAttribute("start", String(block.start));
        for (const item of block.items) {
          const li = doc.createElement("li");
          if (item.task !== null) {
            li.className = item.task ? "md-task is-done" : "md-task";
            const box = doc.createElement("span");
            box.className = "md-check";
            box.setAttribute("aria-hidden", "true");
            li.appendChild(box);
          }
          // A one-line item is just its text, with no paragraph around it.
          if (item.c.length === 1 && item.c[0].t === "para") renderInline(item.c[0].c, doc, li);
          else renderBlocks(item.c, doc, li, options);
          list.appendChild(li);
        }
        parent.appendChild(list);
      } else if (block.t === "table") {
        // Wider than the phone more often than not: it scrolls on its own.
        const scroller = doc.createElement("div");
        scroller.className = "md-table";
        const table = doc.createElement("table");
        const row = (cells, tag) => {
          const tr = doc.createElement("tr");
          cells.forEach((cell, index) => {
            const el = doc.createElement(tag);
            if (block.align[index]) el.className = `al-${block.align[index]}`;
            renderInline(cell, doc, el);
            tr.appendChild(el);
          });
          return tr;
        };
        const head = doc.createElement("thead");
        head.appendChild(row(block.head, "th"));
        table.appendChild(head);
        const body = doc.createElement("tbody");
        for (const cells of block.rows) body.appendChild(row(cells, "td"));
        table.appendChild(body);
        scroller.appendChild(table);
        parent.appendChild(scroller);
      }
    }
    return parent;
  }

  /** The Markdown in `source` as a `<div class="md">`. */
  function render(source, doc, options) {
    const root = doc.createElement("div");
    root.className = "md";
    return renderBlocks(parse(source), doc, root, { copyLabel: (options && options.copyLabel) || "Copy" });
  }

  /** Plain text as a fragment: URLs become links, line breaks stay. */
  function renderText(source, doc) {
    return renderInline(linkify(source), doc, doc.createDocumentFragment());
  }

  globalThis.HTMarkdown = { parse, parseInline, linkify, findUrls, safeHref, render, renderText };
})();
