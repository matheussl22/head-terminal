import { describe, expect, it } from "vitest";

import type { AgentUsage } from "../../../electron/types/api";
import { botUsageTarget, usageHasNumbers, usageSummary } from "./BotsUsage";
import { lastTaskAction } from "./BotTaskCard";

const NOW = 1_000_000_000;

function usage(extra: Partial<AgentUsage> = {}): AgentUsage {
  return {
    provider: "claude",
    status: "ok",
    windows: [
      { kind: "session", percent: 34.4, resetsAt: NOW + 3_600_000, windowMs: 18_000_000 },
      { kind: "week", percent: 12, resetsAt: NOW + 86_400_000, windowMs: 604_800_000 },
    ],
    extra: [],
    ...extra,
  };
}

describe("account usage", () => {
  it("sums up the plan's windows as they stand now", () => {
    expect(usageSummary(usage(), NOW)).toBe("5h 34% · 7d 12%");
    // A window whose reset passed started over.
    expect(usageSummary(usage(), NOW + 2 * 3_600_000)).toBe("5h 0% · 7d 12%");
  });

  it("shows numbers only when there are some to show", () => {
    expect(usageHasNumbers(usage())).toBe(true);
    expect(usageHasNumbers(usage({ status: "stale" }))).toBe(true);
    expect(usageHasNumbers(usage({ status: "signed-out", windows: [] }))).toBe(false);
    expect(usageHasNumbers(usage({ status: "unavailable" }))).toBe(false);
    expect(usageHasNumbers(null)).toBe(false);
  });

  it("reads a bot's usage from its own account", () => {
    const profiles = [{ id: "default", name: "Pessoal" }];
    expect(botUsageTarget({ engine: "claude", accountId: "default" }, profiles)).toEqual({
      provider: "claude",
      profileId: "default",
    });
    expect(botUsageTarget({ engine: "claude", accountId: "removed" }, profiles)).toBeNull();
    expect(botUsageTarget({ engine: "codex", accountId: "default" }, profiles)).toEqual({
      provider: "codex",
    });
  });
});

describe("lastTaskAction", () => {
  it("says the newest step, else what the task was asked", () => {
    expect(lastTaskAction({ steps: ["a", "b"], task: "x", status: "running" })).toBe("b");
    expect(lastTaskAction({ steps: [], task: "fazer o baú", status: "done" })).toBe("fazer o baú");
    expect(lastTaskAction({ steps: [], task: "x", status: "running" })).toBe("começando…");
  });
});
