import { describe, expect, it } from "vitest";

import type { BotChatItem } from "../../types/bots";
import {
  buildChatBlocks,
  chatRowKey,
  fileBaseName,
  formatTaskDuration,
  groupChatItems,
  shortFolder,
  taskElapsedMs,
} from "./chat-items";

describe("groupChatItems", () => {
  it("folds consecutive steps into one row and keeps everything else", () => {
    const items: BotChatItem[] = [
      { id: "u", kind: "user", text: "hi", at: 1 },
      { id: "s1", kind: "step", text: "Lendo a.ts", at: 2 },
      { id: "s2", kind: "step", text: "Lendo b.ts", at: 3 },
      { id: "d", kind: "delegation", taskId: "t", at: 4 },
      { id: "s3", kind: "step", text: "Rodando testes", at: 5 },
      { id: "a", kind: "assistant", text: "pronto", at: 6 },
    ];

    const rows = groupChatItems(items);

    expect(rows.map((row) => (row.kind === "steps" ? `steps:${row.steps.length}` : chatRowKey(row)))).toEqual([
      "u",
      "steps:2",
      "d",
      "steps:1",
      "a",
    ]);
    expect(rows[1]).toMatchObject({ kind: "steps", id: "s1" });
  });

  it("folds consecutive thoughts the same way, apart from the steps between", () => {
    const items: BotChatItem[] = [
      { id: "h1", kind: "thought", text: "Planning the mesh.", at: 1 },
      { id: "h2", kind: "thought", text: "Budget: 800 tris.", at: 2 },
      { id: "s1", kind: "step", text: "Lendo a.obj", at: 3 },
      { id: "h3", kind: "thought", text: "UVs next.", at: 4 },
      { id: "o", kind: "output", text: "ok", label: "npm test", exitCode: 0, at: 5 },
    ];

    const rows = groupChatItems(items);
    expect(rows.map((row) => [row.kind, chatRowKey(row)])).toEqual([
      ["thoughts", "h1"],
      ["steps", "s1"],
      ["thoughts", "h3"],
      ["item", "o"],
    ]);
    expect(rows[0].kind === "thoughts" && rows[0].thoughts.map((thought) => thought.id)).toEqual(["h1", "h2"]);
  });

  it("returns nothing for an empty conversation", () => {
    expect(groupChatItems([])).toEqual([]);
  });
});

describe("formatTaskDuration", () => {
  it("is short at every scale", () => {
    expect(formatTaskDuration(0)).toBe("0s");
    expect(formatTaskDuration(8_400)).toBe("8s");
    expect(formatTaskDuration(125_000)).toBe("2m05s");
    expect(formatTaskDuration(3_720_000)).toBe("1h02m");
    expect(formatTaskDuration(-5)).toBe("0s");
  });

  it("measures a running task until now and a finished one until it ended", () => {
    expect(taskElapsedMs({ startedAt: 1000 }, 4000)).toBe(3000);
    expect(taskElapsedMs({ startedAt: 1000, finishedAt: 2000 }, 9000)).toBe(1000);
  });
});

describe("paths", () => {
  it("takes the file name with either separator", () => {
    expect(fileBaseName("C:\\game\\assets\\chest.png")).toBe("chest.png");
    expect(fileBaseName("/game/assets/open.wav")).toBe("open.wav");
    expect(fileBaseName("plain")).toBe("plain");
  });

  it("shortens a folder to its last two parts", () => {
    expect(shortFolder("C:\\Users\\me\\games\\chest")).toBe("…\\games\\chest");
    expect(shortFolder("/home/me/games/chest")).toBe("…/games/chest");
    expect(shortFolder("/games")).toBe("/games");
  });
});

describe("buildChatBlocks", () => {
  const items: BotChatItem[] = [
    { id: "u", kind: "user", text: "oi", at: 1 },
    { id: "d1", kind: "delegation", taskId: "t1", at: 2 },
    { id: "s1", kind: "step", text: "a", at: 3, taskId: "t1" },
    { id: "q", kind: "user", text: "e a tampa?", at: 4, pending: true },
    { id: "s2", kind: "step", text: "b", at: 5, taskId: "t1" },
    { id: "r1", kind: "assistant", text: "pronto", at: 6, taskId: "t1" },
    { id: "orphan", kind: "assistant", text: "de uma tarefa antiga", at: 7, taskId: "gone" },
    { id: "d2", kind: "delegation", taskId: "t2", at: 8 },
  ];

  it("gathers a child's task work under its delegation, wherever it fell", () => {
    const blocks = buildChatBlocks(items, true);
    expect(
      blocks.map((block) =>
        block.kind === "task"
          ? `task:${block.delegation.taskId}[${block.items.map((item) => item.id).join(",")}]`
          : block.row.kind === "steps"
            ? `steps:${block.row.steps.length}`
            : chatRowKey(block.row),
      ),
    ).toEqual(["u", "task:t1[s1,s2,r1]", "q", "orphan", "task:t2[]"]);
    const task = blocks[1];
    // The task's own steps fold together even with a message in between.
    expect(task.kind === "task" && task.rows.map((row) => row.kind)).toEqual(["steps", "item"]);
  });

  it("puts a task's thoughts and command output under its header too", () => {
    const blocks = buildChatBlocks(
      [
        { id: "d1", kind: "delegation", taskId: "t1", at: 1 },
        { id: "q", kind: "user", text: "e a tampa?", at: 2 },
        { id: "h1", kind: "thought", text: "Planning.", at: 3, taskId: "t1" },
        { id: "o1", kind: "output", text: "PASS", label: "npm test", exitCode: 0, at: 4, taskId: "t1" },
        { id: "h2", kind: "thought", text: "Direct answer.", at: 5 },
      ],
      true,
    );
    expect(blocks.map((block) => (block.kind === "task" ? block.items.map((item) => item.id) : chatRowKey(block.row)))).toEqual([
      ["h1", "o1"],
      "q",
      "h2",
    ]);
  });

  it("leaves a master's chat as plain rows", () => {
    const blocks = buildChatBlocks(items, false);
    expect(blocks.every((block) => block.kind === "row")).toBe(true);
    expect(blocks).toHaveLength(groupChatItems(items).length);
  });
});
