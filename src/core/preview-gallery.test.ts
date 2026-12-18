import { describe, expect, it } from "vitest";

import type { BotConfig, BotsState } from "../types/bots";
import { collectProjectFiles, filterGalleryFiles } from "./preview-gallery";

const GAME = "C:\\games\\chest";
const SITE = "C:\\work\\site";

function bot(id: string, name: string, parentId: string | null, cwd?: string): BotConfig {
  return {
    id,
    name,
    parentId,
    engine: "codex",
    accountId: "default",
    model: "",
    instructions: "",
    permission: "auto",
    cwd,
    createdAt: 1,
  } as BotConfig;
}

const STATE: BotsState = {
  schedules: [],
  projects: [
    { path: GAME, name: "chest", addedAt: 2 },
    { path: SITE, name: "site", addedAt: 1 },
  ],
  bots: [
    bot("m1", "Diretor", null, GAME),
    bot("c1", "Texturas", "m1"),
    bot("c2", "Modelagem", "m1"),
    bot("m2", "Editor do site", null, SITE),
  ],
  conversations: {
    c1: {
      botId: "c1",
      running: false,
      items: [
        { id: "u", kind: "user", text: "pedra", at: 1 },
        { id: "f", kind: "files", files: [{ path: "C:\\g\\stone.png", kind: "image" }], at: 40 },
      ],
    },
    m1: {
      botId: "m1",
      running: false,
      items: [{ id: "f", kind: "files", files: [{ path: "C:\\g\\notes.md", kind: "other" }], at: 5 }],
    },
    m2: {
      botId: "m2",
      running: false,
      items: [{ id: "f", kind: "files", files: [{ path: "C:\\site\\hero.png", kind: "image" }], at: 99 }],
    },
  },
  tasks: {
    t1: {
      id: "t1",
      masterId: "m1",
      botId: "c2",
      botName: "Modelagem",
      engine: "codex",
      task: "baú",
      status: "done",
      startedAt: 10,
      finishedAt: 30,
      steps: [],
      files: [
        { path: "C:\\g\\chest.glb", kind: "other" },
        { path: "C:\\g\\intro.mp4", kind: "other" },
      ],
    },
    // The same texture made again later, spelled differently: once, newest.
    t2: {
      id: "t2",
      masterId: "m1",
      botId: "c1",
      botName: "Texturas (antigo)",
      engine: "codex",
      task: "pedra de novo",
      status: "running",
      startedAt: 50,
      steps: [],
      files: [{ path: "c:/G/STONE.png", kind: "image" }, { path: "C:\\g\\open.wav", kind: "audio" }],
    },
  },
};

describe("collectProjectFiles", () => {
  it("gathers the team's task files and chat files, newest first, each once", () => {
    const files = collectProjectFiles(STATE, GAME);
    expect(files.map((file) => [file.path, file.kind, file.botName, file.at])).toEqual([
      ["c:/G/STONE.png", "image", "Texturas", 50],
      ["C:\\g\\open.wav", "audio", "Texturas", 50],
      ["C:\\g\\chest.glb", "model", "Modelagem", 30],
      ["C:\\g\\intro.mp4", "video", "Modelagem", 30],
      ["C:\\g\\notes.md", "text", "Diretor", 5],
    ]);
  });

  it("is empty without a project or a state", () => {
    expect(collectProjectFiles(null, GAME)).toEqual([]);
    expect(collectProjectFiles(STATE, null)).toEqual([]);
    expect(collectProjectFiles(STATE, SITE).map((file) => file.path)).toEqual(["C:\\site\\hero.png"]);
  });

  it("filters by kind", () => {
    const files = collectProjectFiles(STATE, GAME);
    const paths = (filter: Parameters<typeof filterGalleryFiles>[1]) =>
      filterGalleryFiles(files, filter).map((file) => file.path);
    expect(paths("all")).toHaveLength(5);
    expect(paths("image")).toEqual(["c:/G/STONE.png"]);
    expect(paths("model")).toEqual(["C:\\g\\chest.glb"]);
    expect(paths("media")).toEqual(["C:\\g\\open.wav", "C:\\g\\intro.mp4"]);
    expect(paths("other")).toEqual(["C:\\g\\notes.md"]);
  });
});
