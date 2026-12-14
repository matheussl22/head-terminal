import { describe, expect, it } from "vitest";

import { highlightLine, languageOf } from "./code-highlight";

const kinds = (line: string, file: string) =>
  highlightLine(line, languageOf(file)).map((token) => [token.kind, token.text]);

describe("highlightLine", () => {
  it("colours strings, comments and numbers by the file's language", () => {
    expect(kinds('hp = 100  # vida "base"', "heroi.py")).toEqual([
      ["text", "hp = "],
      ["number", "100"],
      ["text", "  "],
      ["comment", '# vida "base"'],
    ]);
    expect(kinds("const name = `baú` + 'x'; // fim", "chest.ts")).toEqual([
      ["text", "const name = "],
      ["string", "`baú`"],
      ["text", " + "],
      ["string", "'x'"],
      ["text", "; "],
      ["comment", "// fim"],
    ]);
    expect(kinds("v 0.5 -1.25 3e2", "chest.obj")).toEqual([
      ["text", "v "],
      ["number", "0.5"],
      ["text", " -"],
      ["number", "1.25"],
      ["text", " "],
      ["number", "3e2"],
    ]);
  });

  it("leaves prose and unknown files alone", () => {
    expect(kinds("don't 'quote' 42", "README.md")).toEqual([["text", "don't 'quote' 42"]]);
    expect(languageOf(undefined)).toBeNull();
    expect(highlightLine("", languageOf("a.ts"))).toEqual([{ kind: "text", text: "" }]);
  });

  it("keeps a string that runs past the line on that line", () => {
    expect(kinds('msg = "começa aqui', "a.py")).toEqual([
      ["text", "msg = "],
      ["string", '"começa aqui'],
    ]);
  });
});
