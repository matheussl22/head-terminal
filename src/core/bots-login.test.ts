import { describe, expect, it } from "vitest";

import type { BotConversation, BotTask } from "../types/bots";
import { loginPromptsIn } from "./bots-login";

const now = 1_000_000;

describe("loginPromptsIn", () => {
  it("finds a fresh login failure in a bot's chat", () => {
    const conversation: BotConversation = {
      botId: "m1",
      running: false,
      items: [
        { id: "u", kind: "user", text: "oi", at: now - 5_000 },
        { id: "e", kind: "error", text: "Failed to authenticate", at: now - 1_000, auth: { engine: "claude", accountId: "default" } },
        { id: "old", kind: "error", text: "Failed to authenticate", at: now - 10 * 60_000, auth: { engine: "claude", accountId: "default" } },
      ],
    };
    expect(loginPromptsIn({ type: "conversation", conversation }, now)).toEqual([
      { id: "e", auth: { engine: "claude", accountId: "default" }, botId: "m1" },
    ]);
  });

  it("finds a child task that needs a login, and nothing else", () => {
    const task: BotTask = {
      id: "t1", masterId: "m1", botId: "b1", botName: "Texturas", engine: "codex", task: "x",
      status: "error", startedAt: now - 3_000, finishedAt: now - 500, steps: [], files: [],
      error: "401 Unauthorized", authRequired: { engine: "codex", accountId: "default" },
    };
    expect(loginPromptsIn({ type: "task", task }, now)).toEqual([
      { id: "t1", auth: { engine: "codex", accountId: "default" }, botId: "b1" },
    ]);
    expect(loginPromptsIn({ type: "task", task: { ...task, authRequired: undefined } }, now)).toEqual([]);
    expect(loginPromptsIn({ type: "state", state: { projects: [], bots: [], conversations: {}, tasks: {}, schedules: [] } }, now)).toEqual([]);
  });
});
