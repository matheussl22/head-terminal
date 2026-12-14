import { describe, expect, it } from "vitest";

import type { BotAccountsInfo } from "../../types/bots";
import {
  botAccountLabel,
  engineAccountGroups,
  engineAccountValue,
  needsCodexLogin,
  parseEngineAccountValue,
} from "./bot-accounts";

const profiles = [
  { id: "default", name: "Conta padrão" },
  { id: "4b1c-uuid", name: "Trabalho" },
];

const signedIn: BotAccountsInfo = {
  codex: { available: true, email: "me@mail.com", plan: "plus" },
};
const signedOut: BotAccountsInfo = {
  codex: { available: false, email: null, plan: null },
};

describe("engine/account values", () => {
  it("round-trips and rejects what is not one", () => {
    expect(engineAccountValue("claude", "4b1c-uuid")).toBe("claude:4b1c-uuid");
    expect(parseEngineAccountValue("claude:4b1c-uuid")).toEqual({
      engine: "claude",
      accountId: "4b1c-uuid",
    });
    expect(parseEngineAccountValue("codex:default")).toEqual({
      engine: "codex",
      accountId: "default",
    });
    expect(parseEngineAccountValue("openai-image:api-key")).toBeNull();
    expect(parseEngineAccountValue("claude:")).toBeNull();
    expect(parseEngineAccountValue("nothing")).toBeNull();
  });
});

describe("engineAccountGroups", () => {
  it("offers one Claude option per profile and the Codex login", () => {
    const groups = engineAccountGroups(profiles, signedIn, { master: false });

    expect(groups.map((group) => group.id)).toEqual(["claude", "codex"]);
    expect(groups[0].options.map((option) => [option.value, option.label])).toEqual([
      ["claude:default", "Conta padrão"],
      ["claude:4b1c-uuid", "Trabalho"],
    ]);
    expect(groups[1].options).toEqual([
      expect.objectContaining({
        value: "codex:default",
        label: "Codex — me@mail.com · plus",
        disabled: false,
      }),
    ]);
  });

  it("gives a master only the Claude profiles", () => {
    const groups = engineAccountGroups(profiles, signedIn, { master: true });
    expect(groups.map((group) => group.id)).toEqual(["claude"]);
  });

  it("disables Codex without a login, unless the bot already uses it", () => {
    const fresh = engineAccountGroups(profiles, signedOut, { master: false });
    expect(fresh[1].options[0]).toMatchObject({ disabled: true });
    expect(fresh[1].options[0].label).toContain("sem login");

    const existing = engineAccountGroups(profiles, signedOut, {
      master: false,
      currentValue: "codex:default",
    });
    expect(existing[1].options[0]).toMatchObject({ disabled: false });
  });

  it("says it is still checking while the accounts are unknown", () => {
    const groups = engineAccountGroups(profiles, null, { master: false });
    expect(groups[1].options[0]).toMatchObject({ disabled: false });
    expect(groups[1].options[0].label).toContain("verificando");
  });

  it("names the login with whatever the token said", () => {
    const emailOnly = engineAccountGroups(
      profiles,
      { codex: { available: true, email: "me@mail.com", plan: null } },
      { master: false },
    );
    expect(emailOnly[1].options[0].label).toBe("Codex — me@mail.com");
    const nothing = engineAccountGroups(
      profiles,
      { codex: { available: true, email: null, plan: null } },
      { master: false },
    );
    expect(nothing[1].options[0].label).toBe("Codex — ChatGPT");
  });

  it("keeps a removed Claude profile listed, marked, when the bot is on it", () => {
    const groups = engineAccountGroups(profiles, signedIn, {
      master: true,
      currentValue: "claude:deleted-id",
    });
    const removed = groups[0].options.find((option) => option.accountId === "deleted-id");
    expect(removed).toMatchObject({ missing: true, value: "claude:deleted-id" });
    expect(groups[0].options).toHaveLength(3);
  });
});

describe("botAccountLabel", () => {
  it("names the profile, the Codex login, or a removed profile", () => {
    expect(botAccountLabel({ engine: "claude", accountId: "4b1c-uuid" }, profiles, null)).toBe(
      "Trabalho",
    );
    expect(botAccountLabel({ engine: "codex", accountId: "default" }, profiles, signedIn)).toBe(
      "me@mail.com · plus",
    );
    expect(botAccountLabel({ engine: "codex", accountId: "default" }, profiles, null)).toBe(
      "Codex · ChatGPT",
    );
    expect(botAccountLabel({ engine: "claude", accountId: "gone" }, profiles, null)).toBe(
      "perfil removido",
    );
  });
});

describe("needsCodexLogin", () => {
  it("warns only for Codex bots when the login is known to be missing", () => {
    expect(needsCodexLogin({ engine: "codex" }, signedOut)).toBe(true);
    expect(needsCodexLogin({ engine: "codex" }, signedIn)).toBe(false);
    expect(needsCodexLogin({ engine: "codex" }, null)).toBe(false);
    expect(needsCodexLogin({ engine: "claude" }, signedOut)).toBe(false);
  });
});
