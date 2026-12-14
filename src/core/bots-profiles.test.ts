import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startClaudeProfileSync } from "./bots-profiles";
import { createClaudeAccountProfile, renameClaudeAccountProfile } from "./claude-accounts";
import { setCachedPlatformInfoForTests } from "./platform-info";

describe("startClaudeProfileSync", () => {
  let setClaudeProfiles: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    setCachedPlatformInfoForTests({
      platform: "linux",
      homeDir: "/home/test",
    } as unknown as Parameters<typeof setCachedPlatformInfoForTests>[0]);
    setClaudeProfiles = vi.fn(async () => undefined);
    vi.stubGlobal("headTerminal", { bots: { setClaudeProfiles } });
  });

  afterEach(() => {
    setCachedPlatformInfoForTests(null);
    vi.unstubAllGlobals();
  });

  it("sends the profiles now and after every change in Settings, until stopped", () => {
    const stop = startClaudeProfileSync();
    expect(setClaudeProfiles).toHaveBeenLastCalledWith([{ id: "default", name: expect.any(String) }]);

    const work = createClaudeAccountProfile("Trabalho", "/home/test");
    expect(setClaudeProfiles).toHaveBeenLastCalledWith([
      { id: "default", name: expect.any(String) },
      { id: work.id, name: "Trabalho" },
    ]);

    renameClaudeAccountProfile(work.id, "Empresa");
    expect(setClaudeProfiles).toHaveBeenCalledTimes(3);
    expect(setClaudeProfiles.mock.lastCall?.[0][1]).toEqual({ id: work.id, name: "Empresa" });

    stop();
    createClaudeAccountProfile("Outra", "/home/test");
    expect(setClaudeProfiles).toHaveBeenCalledTimes(3);
  });

  it("keeps going when main can't take them yet", async () => {
    setClaudeProfiles.mockRejectedValue(new Error("No handler registered"));
    const stop = startClaudeProfileSync();
    await Promise.resolve();
    expect(() => createClaudeAccountProfile("Trabalho", "/home/test")).not.toThrow();
    expect(setClaudeProfiles).toHaveBeenCalledTimes(2);
    stop();
  });
});
