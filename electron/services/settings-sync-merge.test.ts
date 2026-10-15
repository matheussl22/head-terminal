import { describe, expect, it } from "vitest";

import { mergeJsonLines, mergeJsonText } from "./settings-sync-merge";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe("mergeJsonText", () => {
  it("keeps what each side changed in different keys", () => {
    const base = json({ theme: "dark", model: "opus", env: { A: "1" } });
    const ours = json({ theme: "light", model: "opus", env: { A: "1" } });
    const theirs = json({ theme: "dark", model: "sonnet", env: { A: "1", B: "2" } });

    expect(JSON.parse(mergeJsonText(base, ours, theirs, "theirs")!)).toEqual({
      theme: "light",
      model: "sonnet",
      env: { A: "1", B: "2" },
    });
  });

  it("lets the preferred side win where both changed the same key", () => {
    const base = json({ model: "opus" });
    const ours = json({ model: "haiku" });
    const theirs = json({ model: "sonnet" });

    expect(JSON.parse(mergeJsonText(base, ours, theirs, "theirs")!)).toEqual({ model: "sonnet" });
    expect(JSON.parse(mergeJsonText(base, ours, theirs, "ours")!)).toEqual({ model: "haiku" });
  });

  it("follows deletions made on one side", () => {
    const base = json({ keep: 1, drop: 2 });
    const ours = json({ keep: 1 });
    const theirs = json({ keep: 1, drop: 2, added: 3 });

    expect(JSON.parse(mergeJsonText(base, ours, theirs, "theirs")!)).toEqual({ keep: 1, added: 3 });
  });

  it("merges lists of strings item by item", () => {
    const base = json({ permissions: { allow: ["Bash(ls)", "Read"] } });
    const ours = json({ permissions: { allow: ["Bash(ls)", "Read", "Bash(git status)"] } });
    const theirs = json({ permissions: { allow: ["Read", "WebFetch"] } });

    expect(JSON.parse(mergeJsonText(base, ours, theirs, "theirs")!)).toEqual({
      permissions: { allow: ["Read", "WebFetch", "Bash(git status)"] },
    });
  });

  it("unions both files when both sides created it", () => {
    const merged = mergeJsonText(null, json({ a: 1, both: "ours" }), json({ b: 2, both: "theirs" }), "ours");

    expect(JSON.parse(merged!)).toEqual({ a: 1, b: 2, both: "ours" });
  });

  it("keeps the file's indentation and final newline", () => {
    const base = '{\n    "a": 1\n}\n';
    const merged = mergeJsonText(base, '{\n    "a": 1,\n    "b": 2\n}\n', '{\n    "a": 3\n}\n', "theirs");

    expect(merged).toBe('{\n    "a": 3,\n    "b": 2\n}\n');
  });

  it("gives up when a side is not JSON", () => {
    expect(mergeJsonText(json({}), "{ broken", json({ a: 1 }), "theirs")).toBeNull();
  });

  it("treats a __proto__ key as data", () => {
    const merged = mergeJsonText(null, '{"__proto__": {"x": 1}}', '{"y": 2}', "theirs");

    expect(merged).toBe('{"y":2,"__proto__":{"x":1}}');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe("mergeJsonLines", () => {
  it("keeps the lines either side appended", () => {
    const base = '{"n":1}\n';
    const ours = '{"n":1}\n{"n":2}\n';
    const theirs = '{"n":1}\n{"n":3}\n';

    expect(mergeJsonLines(base, ours, theirs, "theirs")).toBe('{"n":1}\n{"n":3}\n{"n":2}\n');
  });

  it("does not bring back a line the preferred side dropped", () => {
    expect(mergeJsonLines("a\nb\n", "a\nb\n", "a\n", "theirs")).toBe("a\n");
  });
});
