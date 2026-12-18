import { afterEach, describe, expect, it } from "vitest";

import type { BotConversation, BotsState, BotTask } from "../types/bots";
import {
  latestSentence,
  liveCounts,
  liveTally,
  liveWorkOf,
  recordLiveState,
  resetLiveTallyForTests,
  runningTeamTasks,
} from "./bots-live";

function task(id: string, botId: string, extra: Partial<BotTask> = {}): BotTask {
  return {
    id,
    masterId: "m1",
    botId,
    botName: botId,
    engine: "claude",
    task: "faça",
    status: "running",
    startedAt: 100,
    steps: [],
    files: [],
    ...extra,
  };
}

function stateWith(
  conversations: Record<string, BotConversation> = {},
  tasks: Record<string, BotTask> = {},
): BotsState {
  return { projects: [], bots: [], conversations, tasks, schedules: [] };
}

describe("liveWorkOf", () => {
  it("takes the chat's turn first, from the message that started it", () => {
    const state = stateWith(
      {
        c1: {
          botId: "c1",
          running: true,
          items: [
            { id: "u1", kind: "user", text: "antes", at: 10 },
            { id: "a", kind: "assistant", text: "ok", at: 11 },
            { id: "u2", kind: "user", text: "agora", at: 20 },
            { id: "u3", kind: "user", text: "na fila", at: 30, pending: true },
          ],
        },
      },
      { t1: task("t1", "c1") },
    );
    expect(liveWorkOf(state, { id: "c1" })).toEqual(
      expect.objectContaining({ key: "c:c1", source: "conversation", startedAt: 20, activity: null }),
    );
  });

  it("else the bot's newest running task; nothing while idle", () => {
    const state = stateWith(
      { c1: { botId: "c1", running: false, items: [] } },
      {
        t1: task("t1", "c1", { startedAt: 100 }),
        t2: task("t2", "c1", { startedAt: 200 }),
        t3: task("t3", "c1", { startedAt: 300, status: "done" }),
      },
    );
    expect(liveWorkOf(state, { id: "c1" })).toEqual(
      expect.objectContaining({ key: "t:t2", source: "task", startedAt: 200 }),
    );
    expect(liveWorkOf(state, { id: "c2" })).toBeNull();
  });

  it("lists a master's running team in the order the work was handed out", () => {
    const state = stateWith(
      {},
      {
        t2: task("t2", "c2", { startedAt: 200 }),
        t1: task("t1", "c1", { startedAt: 100 }),
        t3: task("t3", "c3", { startedAt: 300, masterId: "m2" }),
        t4: task("t4", "c1", { startedAt: 50, status: "done" }),
      },
    );
    expect(runningTeamTasks(state, "m1").map((entry) => entry.id)).toEqual(["t1", "t2"]);
  });
});

describe("live tally", () => {
  afterEach(() => resetLiveTallyForTests());

  it("adds up the tokens of each stretch of thinking and the files written", () => {
    const at = (activity: BotTask["activity"]) =>
      recordLiveState(stateWith({}, { t1: task("t1", "c1", { activity }) }));

    at({ text: "pensando", since: 1, phase: "thinking", tokens: 300 });
    at({ text: "pensando", since: 1, phase: "thinking", tokens: 900 });
    expect(liveTally("t:t1").tokens).toBe(900);
    at({ text: "escrevendo", since: 2, phase: "writing", file: "a.py" });
    at({ text: "escrevendo", since: 2, phase: "writing", file: "a.py" });
    at({ text: "pensando", since: 3, phase: "thinking", tokens: 100 });
    at({ text: "escrevendo", since: 4, phase: "writing", file: "b.py" });
    expect(liveTally("t:t1")).toEqual({ files: ["a.py", "b.py"], tokens: 1000 });

    // The work ended: its tally goes with it.
    recordLiveState(stateWith({}, { t1: task("t1", "c1", { status: "done" }) }));
    expect(liveTally("t:t1")).toEqual({ files: [], tokens: 0 });
  });

  it("counts the steps and files of the work, not of the whole chat", () => {
    const state = stateWith({
      c1: {
        botId: "c1",
        running: true,
        activity: { text: "escrevendo", since: 5, phase: "writing", file: "tampa.py" },
        items: [
          { id: "u1", kind: "user", text: "antes", at: 1 },
          { id: "s0", kind: "step", text: "velho", at: 2 },
          { id: "u2", kind: "user", text: "agora", at: 3 },
          { id: "s1", kind: "step", text: "Lendo", at: 4 },
          { id: "s2", kind: "step", text: "Lendo", at: 4 },
          { id: "x", kind: "step", text: "de uma tarefa", at: 4, taskId: "t9" },
          { id: "f", kind: "files", files: [{ path: "C:\\g\\lid.png", kind: "image" }], at: 5 },
        ],
      },
    });
    recordLiveState(state);
    const work = liveWorkOf(state, { id: "c1" })!;
    expect(liveCounts(state, "c1", work)).toEqual({ steps: 2, files: 2, tokens: 0 });
  });
});

describe("latestSentence", () => {
  it("takes the newest sentence of a thinking summary, whole enough to read", () => {
    expect(latestSentence("I need a lid.  The hinge goes at the back of the chest")).toBe(
      "The hinge goes at the back of the chest",
    );
    expect(latestSentence("Planning the lid for the chest. Now UVs")).toBe(
      "Planning the lid for the chest. Now UVs",
    );
    expect(latestSentence("   ")).toBe("");
  });
});
