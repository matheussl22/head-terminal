import path from "node:path";

import { describe, expect, it } from "vitest";

import type { BotConfig } from "../../../src/types/bots";
import { normalizeBot, resolveOutputPath, sanitizeLoadedBots, slugify } from "./bot-validation";

const cwd = path.resolve("/proj");

function master(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    id: "m1",
    name: "Diretor",
    parentId: null,
    engine: "claude",
    accountId: "default",
    model: "",
    instructions: "",
    permission: "auto",
    cwd,
    createdAt: 1,
    ...overrides,
  };
}

function child(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    id: "c1",
    name: "Texturas",
    parentId: "m1",
    engine: "codex",
    accountId: "default",
    model: "",
    instructions: "texturas",
    permission: "auto",
    createdAt: 2,
    ...overrides,
  };
}

describe("normalizeBot", () => {
  it("accepts a master and a codex child", () => {
    const saved = normalizeBot(master(), []);
    expect(saved).toMatchObject({ id: "m1", parentId: null, cwd });
    expect(normalizeBot(child(), [saved])).toMatchObject({ engine: "codex", parentId: "m1" });
  });

  it("drops the folder of a child", () => {
    expect(normalizeBot(child({ cwd: "/x" }), [master()]).cwd).toBeUndefined();
  });

  it("refuses a master that is not on Claude", () => {
    expect(() => normalizeBot(master({ engine: "codex" }), [])).toThrow(/Claude/);
  });

  it("refuses a master without an absolute folder", () => {
    expect(() => normalizeBot(master({ cwd: "" }), [])).toThrow(/pasta/);
    expect(() => normalizeBot(master({ cwd: "relativo" }), [])).toThrow(/pasta/);
  });

  it("refuses duplicate names, case-insensitively", () => {
    expect(() => normalizeBot(child({ id: "c2", name: "diretor" }), [master()])).toThrow(/Já existe/);
  });

  it("refuses an unknown or non-master parent", () => {
    expect(() => normalizeBot(child({ parentId: "nope" }), [master()])).toThrow(/master/);
    expect(() => normalizeBot(child({ id: "c2", name: "X", parentId: "c1" }), [master(), child()])).toThrow(/master/);
  });

  it("refuses to make a master with children a child", () => {
    const other = master({ id: "m2", name: "Outro" });
    expect(() => normalizeBot(child({ id: "m1", name: "Diretor" , parentId: "m2" }), [master(), other, child()])).toThrow(/filhos/);
  });

  it("checks the account against the engine", () => {
    expect(() => normalizeBot(child({ accountId: "api-key" }), [master()])).toThrow(/Conta/);
    expect(() => normalizeBot(master({ accountId: "../etc" }), [])).toThrow(/Conta/);
  });

  it("checks model names and keeps the first createdAt", () => {
    expect(() => normalizeBot(master({ model: "opus; rm -rf" }), [])).toThrow(/modelo/);
    expect(normalizeBot(master({ model: "opus[1m]", createdAt: 99 }), [master()]).createdAt).toBe(1);
  });

  it("checks the reasoning level against the engine", () => {
    expect(normalizeBot(master({ effort: "xhigh" }), []).effort).toBe("xhigh");
    expect(normalizeBot(master({ effort: "" }), []).effort).toBeUndefined();
    expect(() => normalizeBot(master({ effort: "ultra" }), [])).toThrow(/raciocínio/);
    expect(normalizeBot(child({ effort: "ultra" }), [master()]).effort).toBe("ultra");
    expect(() => normalizeBot(child({ effort: "x; rm" }), [master()])).toThrow(/raciocínio/);
  });

  it("defaults an unknown permission to auto", () => {
    expect(normalizeBot({ ...master(), permission: "root" }, []).permission).toBe("auto");
  });
});

describe("sanitizeLoadedBots", () => {
  it("keeps valid bots, children after their master, and drops the rest", () => {
    const loaded = sanitizeLoadedBots([child(), { id: "bad" }, master()]);
    expect(loaded.map((bot) => bot.id)).toEqual(["m1", "c1"]);
  });
});

describe("resolveOutputPath", () => {
  it("keeps paths inside the project", () => {
    expect(resolveOutputPath(cwd, "assets/a.png")).toBe(path.join(cwd, "assets", "a.png"));
    expect(resolveOutputPath(cwd, "../fora.png")).toBeNull();
    expect(resolveOutputPath(cwd, path.resolve("/outro/a.png"))).toBeNull();
    expect(resolveOutputPath(cwd, ".")).toBeNull();
  });
});

describe("slugify", () => {
  it("makes folder names", () => {
    expect(slugify("Texturas PBR!")).toBe("texturas-pbr");
    expect(slugify("Áudio")).toBe("audio");
    expect(slugify("???")).toBe("bot");
  });
});
