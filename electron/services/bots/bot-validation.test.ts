import path from "node:path";

import { describe, expect, it } from "vitest";

import type { BotConfig, BotSchedule } from "../../../src/types/bots";
import {
  normalizeBot,
  normalizeSchedule,
  resolveOutputPath,
  sanitizeLoadedBots,
  sanitizeLoadedSchedules,
  slugify,
} from "./bot-validation";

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

  it("keeps names unique per project: every project may have its Master", () => {
    const other = path.resolve("/outro");
    const first = master({ name: "Master" });
    expect(normalizeBot(master({ id: "m2", name: "Master", cwd: other }), [first])).toMatchObject({ cwd: other });
    expect(() => normalizeBot(master({ id: "m2", name: "master" }), [first])).toThrow(/Já existe/);
    // A child is of its master's project: a name taken in another is free.
    const second = master({ id: "m2", name: "Master", cwd: other });
    expect(normalizeBot(child({ name: "Diretor", parentId: "m2" }), [master(), second])).toMatchObject({ name: "Diretor" });
    expect(() => normalizeBot(child({ name: "Diretor" }), [master(), second])).toThrow(/Já existe/);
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

describe("normalizeSchedule", () => {
  // 2026-12-16 10:00, a Wednesday.
  const now = new Date(2026, 11, 16, 10, 0).getTime();
  const bots = [master(), child()];
  const routine = (overrides: Record<string, unknown> = {}) => ({
    id: "11111111-1111-4111-8111-111111111111",
    botId: "c1",
    title: "  Vigiar   PRs ",
    prompt: " Veja os PRs. ",
    cadence: { kind: "interval", minutes: 30 },
    report: "changes",
    enabled: true,
    createdAt: 5,
    nextRunAt: 123,
    ...overrides,
  });

  it("cleans a routine and computes when it runs, ignoring what was sent", () => {
    const saved = normalizeSchedule(routine(), bots, [], now);
    expect(saved).toMatchObject({ title: "Vigiar PRs", prompt: "Veja os PRs.", report: "changes", createdAt: 5, nextRunAt: now });
    const daily = normalizeSchedule(routine({ cadence: { kind: "daily", time: "09:00", days: [5, 1, 1, 3] } }), bots, [], now);
    expect(daily.cadence).toEqual({ kind: "daily", time: "09:00", days: [1, 3, 5] });
    expect(daily.nextRunAt).toBe(new Date(2026, 11, 18, 9, 0).getTime());
    expect(normalizeSchedule(routine({ enabled: false }), bots, [], now).nextRunAt).toBeNull();
  });

  it("refuses what cannot run", () => {
    expect(() => normalizeSchedule(routine({ botId: "x" }), bots, [], now)).toThrow();
    expect(() => normalizeSchedule(routine({ title: " " }), bots, [], now)).toThrow(/nome/);
    expect(() => normalizeSchedule(routine({ prompt: "" }), bots, [], now)).toThrow();
    expect(() => normalizeSchedule(routine({ cadence: { kind: "interval", minutes: 2 } }), bots, [], now)).toThrow(/5/);
    expect(() =>
      normalizeSchedule(routine({ cadence: { kind: "interval", minutes: 30, from: "18:00", to: "09:00" } }), bots, [], now),
    ).toThrow();
    expect(() => normalizeSchedule(routine({ cadence: { kind: "daily", time: "25:00", days: [1] } }), bots, [], now)).toThrow();
    expect(() => normalizeSchedule(routine({ cadence: { kind: "once", at: now - 1 } }), bots, [], now)).toThrow();
    expect(() => normalizeSchedule(routine({ cadence: { kind: "weekly" } }), bots, [], now)).toThrow();
  });

  it("keeps the last run and counts from it while the cadence stays", () => {
    const first = normalizeSchedule(routine(), bots, [], now);
    const ran: BotSchedule = { ...first, lastRun: { at: now, finishedAt: now + 1, status: "quiet" } };
    const paused = normalizeSchedule({ ...ran, enabled: false, lastRun: undefined }, bots, [ran], now + 60_000);
    expect(paused).toMatchObject({ enabled: false, nextRunAt: null, lastRun: { status: "quiet" } });
    const resumed = normalizeSchedule({ ...paused, enabled: true }, bots, [ran], now + 60_000);
    expect(resumed.nextRunAt).toBe(now + 30 * 60_000);
    // Another cadence starts over.
    const faster = normalizeSchedule({ ...paused, enabled: true, cadence: { kind: "interval", minutes: 10 } }, bots, [ran], now + 60_000);
    expect(faster.nextRunAt).toBe(now + 60_000);
    // A routine cannot move to another bot.
    expect(() => normalizeSchedule({ ...ran, botId: "m1" }, bots, [ran], now)).toThrow();
  });

  it("reads routines back, dropping those of bots that are gone and runs cut short", () => {
    const kept = normalizeSchedule(routine(), bots, [], now);
    const once = { ...normalizeSchedule(routine({ id: "22222222-2222-4222-8222-222222222222", cadence: { kind: "once", at: now + 1000 } }), bots, [], now) };
    const loaded = sanitizeLoadedSchedules(
      [
        { ...kept, lastRun: { at: now, status: "running" } },
        { ...kept, id: "33333333-3333-4333-8333-333333333333", botId: "gone" },
        once,
        "junk",
      ],
      bots,
      now + 5000,
    );
    expect(loaded.map((item) => item.id)).toEqual([kept.id, once.id]);
    expect(loaded[0].lastRun).toBeUndefined();
    // A one-off whose time passed while the app was closed is due now.
    expect(loaded[1].nextRunAt).toBe(now + 1000);
  });
});
