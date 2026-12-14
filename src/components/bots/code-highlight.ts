/**
 * Just enough colour for code a bot is typing: strings, comments and
 * numbers, line by line, by the file's extension. No parser — a string or a
 * comment that spans lines is only coloured on its first one — and nothing
 * for prose (Markdown, plain text), where an apostrophe is not a quote.
 */

export type CodeTokenKind = "text" | "string" | "comment" | "number";

export interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

type CommentStyle = "slash" | "hash" | "dash" | "none";

interface Language {
  comment: CommentStyle;
  strings: boolean;
}

const SLASH = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "c", "h", "cc", "cpp", "hpp", "cs", "java", "kt",
  "go", "rs", "swift", "php", "glsl", "hlsl", "wgsl", "shader", "gdshader", "css", "scss",
  "json", "jsonc",
]);
const HASH = new Set(["py", "sh", "bash", "zsh", "rb", "ps1", "gd", "r", "pl", "yml", "yaml", "toml"]);
const DASH = new Set(["lua", "sql"]);
/** Data with numbers and `#` comments, but no quotes: 3D formats. */
const DATA = new Set(["obj", "mtl", "ply"]);

export function languageOf(fileName: string | undefined): Language | null {
  const extension = /\.([a-z0-9]+)$/iu.exec(fileName ?? "")?.[1]?.toLowerCase() ?? "";
  if (SLASH.has(extension)) return { comment: "slash", strings: true };
  if (HASH.has(extension)) return { comment: "hash", strings: true };
  if (DASH.has(extension)) return { comment: "dash", strings: true };
  if (DATA.has(extension)) return { comment: "hash", strings: false };
  return null;
}

const COMMENT: Record<Exclude<CommentStyle, "none">, string> = {
  slash: String.raw`\/\/.*$|\/\*.*?(?:\*\/|$)`,
  hash: String.raw`#.*$`,
  dash: String.raw`--.*$`,
};
const BACKTICK = "`";
const STRING = [
  String.raw`"(?:[^"\\]|\\.)*"?`,
  String.raw`'(?:[^'\\]|\\.)*'?`,
  `${BACKTICK}(?:[^${BACKTICK}\\\\]|\\\\.)*${BACKTICK}?`,
].join("|");
const NUMBER = String.raw`\b(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b`;

const patterns = new Map<string, RegExp>();

function patternFor(language: Language): RegExp {
  const key = `${language.comment}:${language.strings}`;
  let pattern = patterns.get(key);
  if (!pattern) {
    // Three groups always, so match[1] is a comment and match[2] a string
    // whatever the language leaves out (`(?!)` never matches).
    const parts = [
      language.comment === "none" ? "((?!))" : `(${COMMENT[language.comment]})`,
      language.strings ? `(${STRING})` : "((?!))",
      `(${NUMBER})`,
    ];
    pattern = new RegExp(parts.join("|"), "giu");
    patterns.set(key, pattern);
  }
  return pattern;
}

/** One line as coloured runs; a single text run for a language it doesn't
 * know. */
export function highlightLine(line: string, language: Language | null): CodeToken[] {
  if (!language || !line) {
    return [{ kind: "text", text: line }];
  }
  const pattern = patternFor(language);
  pattern.lastIndex = 0;
  const tokens: CodeToken[] = [];
  let index = 0;
  for (const match of line.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > index) tokens.push({ kind: "text", text: line.slice(index, start) });
    const kind: CodeTokenKind = match[1] !== undefined ? "comment" : match[2] !== undefined ? "string" : "number";
    tokens.push({ kind, text: match[0] });
    index = start + match[0].length;
  }
  if (index < line.length) tokens.push({ kind: "text", text: line.slice(index) });
  return tokens;
}
