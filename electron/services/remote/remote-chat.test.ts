import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RemoteChat, RemoteChatItem } from "../../../src/types/remote";
import type { AgentSessionRoots } from "../agent-sessions-service";
import {
  ChatTimeline,
  MAX_CHAT_CHARS,
  MAX_CHAT_ITEMS,
  RemoteChatFeed,
  TranscriptTail,
  cleanUserText,
  toolDetail,
} from "./remote-chat";

let home: string;
let roots: AgentSessionRoots;
const feeds: RemoteChatFeed[] = [];

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "ht-remote-chat-"));
  roots = {
    claudeProjectsRoot: path.join(home, ".claude", "projects"),
    codexRoot: path.join(home, ".codex"),
    cursorProjectsRoot: path.join(home, ".cursor", "projects"),
  };
});

afterEach(async () => {
  for (const feed of feeds.splice(0)) feed.dispose();
  await rm(home, { recursive: true, force: true });
});

const jsonl = (records: unknown[]) => records.map((record) => `${JSON.stringify(record)}\n`).join("");

function timeline(agent: "claude" | "codex", records: unknown[]): RemoteChatItem[] {
  const chat = new ChatTimeline(agent);
  records.forEach((record, index) => chat.ingest(JSON.stringify(record), index * 100));
  return chat.snapshot().items;
}

describe("cleanUserText", () => {
  it("keeps what was typed, line breaks included, and drops what the CLI injected", () => {
    expect(
      cleanUserText(
        "<system-reminder>Instruções do projeto…</system-reminder>Olha esse erro:\n\n  linha 1\n  linha 2\n<task-notification>fim",
      ),
    ).toBe("Olha esse erro:\n\n  linha 1\n  linha 2");
  });

  it("shows a slash command and a shell line as they were typed", () => {
    expect(
      cleanUserText(
        "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>",
      ),
    ).toBe("/model opus");
    expect(cleanUserText("<local-command-stdout>Set model to Opus</local-command-stdout>")).toBe("");
    expect(cleanUserText("<bash-input>git status</bash-input>")).toBe("! git status");
    expect(cleanUserText("[Request interrupted by user for tool use]")).toBe("");
  });
});

describe("toolDetail", () => {
  it("says in one line what a call is about", () => {
    expect(toolDetail("Bash", { command: "cd /repo && npm test | tail -5", description: "Roda os testes" })).toBe(
      "Roda os testes",
    );
    expect(toolDetail("Bash", { command: "npm   test\n--watch" })).toBe("npm test --watch");
    expect(toolDetail("Edit", { file_path: "C:\\Users\\me\\repo\\src\\core\\remote-bridge.ts" })).toBe(
      "…/core/remote-bridge.ts",
    );
    expect(toolDetail("Read", { file_path: "/repo/a.ts" })).toBe("repo/a.ts");
    expect(toolDetail("Grep", { pattern: "publishState", path: "src" })).toBe("publishState");
    expect(toolDetail("WebSearch", { query: "xterm serialize addon" })).toBe("xterm serialize addon");
    expect(toolDetail("TodoWrite", { todos: [] })).toBe("");
    expect(toolDetail("mcp__jira__getIssue", { issueKey: "HOLD-1", cloudId: "x" })).toBe("HOLD-1");
    expect(toolDetail("Bash", { command: "x".repeat(900) })).toHaveLength(200);
    expect(toolDetail("Whatever", null)).toBe("");
  });
});

describe("ChatTimeline (Claude Code)", () => {
  it("keeps what each side wrote and every tool call as one entry, in order", () => {
    const items = timeline("claude", [
      { type: "mode", mode: "normal" },
      { type: "user", uuid: "u0", isMeta: true, message: { content: "<local-command-caveat>x</local-command-caveat>" } },
      {
        type: "user",
        uuid: "u1",
        message: { content: "<system-reminder>ctx</system-reminder>Veja o bug do upload\nde voz" },
      },
      {
        type: "assistant",
        uuid: "a1",
        message: { content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Vou olhar o **serviço**.\n\n- um\n- dois" }] },
      },
      {
        type: "assistant",
        uuid: "a2",
        message: { content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/repo/src/voice.ts" } }] },
      },
      {
        type: "assistant",
        uuid: "a3",
        message: { content: [{ type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "npm test" } }] },
      },
      {
        type: "user",
        uuid: "u2",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "file body" },
            { type: "text", text: "<system-reminder>todo list is empty</system-reminder>" },
          ],
        },
        toolUseResult: { type: "text" },
      },
      {
        type: "user",
        uuid: "u3",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_2", is_error: true, content: "exit 1" }] },
      },
      { type: "assistant", uuid: "s1", isSidechain: true, message: { content: [{ type: "text", text: "subagent" }] } },
      { type: "user", uuid: "c1", isCompactSummary: true, message: { content: "This session is being continued…" } },
      { type: "assistant", uuid: "a4", message: { content: [{ type: "text", text: "(no content)" }] } },
      { type: "assistant", uuid: "a5", message: { content: [{ type: "text", text: "O bug está no mime." }] } },
      { type: "user", uuid: "u4", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } },
      { type: "user", uuid: "u5", message: { content: [{ type: "image", source: {} }, { type: "text", text: "e isso?" }] } },
    ]);

    expect(items).toEqual([
      { id: "u1", kind: "user", text: "Veja o bug do upload\nde voz" },
      { id: "a1:1", kind: "assistant", text: "Vou olhar o **serviço**.\n\n- um\n- dois" },
      { id: "toolu_1", kind: "tool", name: "Read", detail: "…/src/voice.ts", state: "ok" },
      { id: "toolu_2", kind: "tool", name: "Bash", detail: "npm test", state: "error" },
      { id: "a5:0", kind: "assistant", text: "O bug está no mime." },
      { id: "u5", kind: "user", text: "e isso?\n🖼" },
    ]);
  });

  it("gives a published artifact its link and title", () => {
    const use = {
      type: "assistant",
      uuid: "a1",
      message: {
        content: [
          { type: "tool_use", id: "toolu_art", name: "Artifact", input: { file_path: "C:\\tmp\\scratch\\novidades.html", description: "Story" } },
        ],
      },
    };
    const published = timeline("claude", [
      use,
      {
        type: "user",
        uuid: "u1",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "toolu_art", content: "Published C:\\tmp\\scratch\\novidades.html at https://claude.ai/code/artifact/310eb313\n\nLive subscription: arming" },
          ],
        },
        toolUseResult: { url: "https://claude.ai/code/artifact/310eb313", title: "Novidades v1.2.9" },
      },
    ]);
    expect(published).toEqual([
      {
        id: "toolu_art",
        kind: "tool",
        name: "Artifact",
        detail: "novidades.html",
        state: "ok",
        link: { url: "https://claude.ai/code/artifact/310eb313", title: "Novidades v1.2.9" },
      },
    ]);

    // Without the structured result, the address is read off its text.
    const fromText = timeline("claude", [
      use,
      {
        type: "user",
        uuid: "u1",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_art", content: [{ type: "text", text: "Published x at https://claude.ai/code/artifact/abc." }] }] },
      },
    ]);
    expect(fromText[0]).toMatchObject({ link: { url: "https://claude.ai/code/artifact/abc", title: "novidades.html" } });

    // A link is only ever https, and a failed publish has none.
    const unsafe = timeline("claude", [
      use,
      {
        type: "user",
        uuid: "u1",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_art", content: "nope" }] },
        toolUseResult: { url: "javascript:alert(1)" },
      },
    ]);
    expect(unsafe[0]).not.toHaveProperty("link");
  });

  it("links only what a call published, not the artifacts a lookup mentions", () => {
    const call = (id: string, input: unknown) => ({
      type: "assistant",
      uuid: `a-${id}`,
      message: { content: [{ type: "tool_use", id, name: "Artifact", input }] },
    });
    const answer = (id: string, content: string, toolUseResult?: unknown) => ({
      type: "user",
      uuid: `u-${id}`,
      message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
      ...(toolUseResult === undefined ? {} : { toolUseResult }),
    });
    const items = timeline("claude", [
      // Looking the types up: its text is full of other artifacts' addresses.
      call("quick", { action: "quickstart", intent: "other" }),
      answer("quick", "Quickstart. Start from https://claude.ai/artifact/GZLZthZ2sQjn7T16skfdeF or https://claude.ai/artifact/S4skLPbN9WeoFmuiTfaEFy"),
      call("read", { action: "read", url: "https://claude.ai/artifact/U7o8jDvQpxRCdPgwFMbHqi" }),
      answer("read", "Published earlier at https://claude.ai/artifact/U7o8jDvQpxRCdPgwFMbHqi", { url: "https://claude.ai/artifact/U7o8jDvQpxRCdPgwFMbHqi" }),
      call("asset", { url: "https://claude.ai/artifact/U7o8", file_path: "C:\\tmp\\logo.png", asset: true }),
      answer("asset", "Uploaded", { url: "https://claude.ai/artifact/U7o8/assets/1" }),
      // The publishes, each worded its own way.
      call("typed", { action: "publish", type_url: "https://claude.ai/artifact/GZLZ", title: "Reunião 03/11" }),
      answer("typed", "Created a new Artifact at https://claude.ai/artifact/U7o8jDvQpxRCdPgwFMbHqi (version 1) from the type https://claude.ai/artifact/8jTsAFQMFDb2oA8MsPJ2eL"),
      call("update", { url: "https://claude.ai/artifact/U7o8jDvQpxRCdPgwFMbHqi", file_path: "C:\\tmp\\data.json" }),
      answer("update", "Updated the Artifact at https://claude.ai/artifact/U7o8jDvQpxRCdPgwFMbHqi (Version 2, version id 17)"),
    ]);

    expect(items.map((item) => (item.kind === "tool" ? [item.id, item.link ?? null] : null))).toEqual([
      ["quick", null],
      ["read", null],
      ["asset", null],
      ["typed", { url: "https://claude.ai/artifact/U7o8jDvQpxRCdPgwFMbHqi", title: "Reunião 03/11" }],
      ["update", { url: "https://claude.ai/artifact/U7o8jDvQpxRCdPgwFMbHqi", title: "data.json" }],
    ]);
  });

  it("does not repeat records a resumed conversation wrote again", () => {
    const record = { type: "user", uuid: "u1", message: { content: "oi" } };
    const chat = new ChatTimeline("claude");
    chat.ingest(JSON.stringify(record), 0);
    const version = chat.version;
    chat.ingest(JSON.stringify(record), 500);
    expect(chat.snapshot().items).toHaveLength(1);
    expect(chat.version).toBe(version);
  });

  it("keeps only the newest entries and says older ones were left out", () => {
    const chat = new ChatTimeline("claude");
    const total = MAX_CHAT_ITEMS * 2;
    for (let index = 0; index < total; index += 1) {
      chat.ingest(JSON.stringify({ type: "user", uuid: `u${index}`, message: { content: `msg ${index}` } }), index);
    }
    const { items, truncated } = chat.snapshot();
    expect(truncated).toBe(true);
    expect(items).toHaveLength(MAX_CHAT_ITEMS);
    expect(items.at(-1)).toMatchObject({ text: `msg ${total - 1}` });
    expect(new ChatTimeline("claude").snapshot()).toEqual({ items: [], truncated: false });
  });

  it("sends long answers only while they fit the budget, the newest always", () => {
    const chat = new ChatTimeline("claude");
    const long = "x".repeat(20_000);
    for (let index = 0; index < 40; index += 1) {
      chat.ingest(JSON.stringify({ type: "assistant", uuid: `a${index}`, message: { content: `${index} ${long}` } }), index);
    }
    const { items, truncated } = chat.snapshot();
    expect(truncated).toBe(true);
    expect(items.length).toBeGreaterThanOrEqual(12);
    expect(items.length).toBeLessThan(20);
    expect(items.at(-1)).toMatchObject({ id: "a39" });
    const sent = items.reduce((total, item) => total + (item.kind === "tool" ? 0 : item.text.length), 0);
    expect(sent).toBeLessThanOrEqual(MAX_CHAT_CHARS);
  });

  it("cuts a message that is far too long", () => {
    const [item] = timeline("claude", [{ type: "assistant", uuid: "a", message: { content: "x".repeat(60_000) } }]);
    expect(item.kind === "assistant" && item.text.length).toBe(24_000);
  });
});

describe("ChatTimeline (Codex)", () => {
  it("reads messages and tool calls off a rollout", () => {
    const items = timeline("codex", [
      { type: "session_meta", payload: { id: "abc" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Roda os testes" }] } },
      { type: "response_item", payload: { type: "reasoning", summary: [] } },
      { type: "response_item", payload: { type: "function_call", name: "shell", call_id: "call_1", arguments: JSON.stringify({ command: ["bash", "-lc", "npm test"] }) } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ output: "fail", metadata: { exit_code: 1 } }) } },
      { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "call_2", input: "*** Begin Patch\n*** Update File: src/core/a.ts\n@@\n" } },
      { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call_2", output: "Done" } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Um teste falhou." }] } },
    ]);
    expect(items).toEqual([
      { id: "o200", kind: "user", text: "Roda os testes" },
      { id: "call_1", kind: "tool", name: "shell", detail: "npm test", state: "error" },
      { id: "call_2", kind: "tool", name: "apply_patch", detail: "…/core/a.ts", state: "ok" },
      { id: "o800", kind: "assistant", text: "Um teste falhou." },
    ]);
  });
});

describe("TranscriptTail", () => {
  it("reads what was added since the last read, whole lines only", async () => {
    const file = path.join(home, "t.jsonl");
    await writeFile(file, "one\ntwo\npart");
    const tail = new TranscriptTail(file);
    expect(await tail.read()).toEqual({
      reset: false,
      lines: [
        { text: "one", offset: 0 },
        { text: "two", offset: 4 },
      ],
    });
    expect(await tail.read()).toEqual({ reset: false, lines: [] });

    await appendFile(file, "ial\r\n\nthree é\n");
    expect(await tail.read()).toEqual({
      reset: false,
      lines: [
        { text: "partial", offset: 8 },
        { text: "three é", offset: 18 },
      ],
    });
    expect(tail.skippedHead).toBe(false);
  });

  it("starts at the end of a long file, on a line boundary", async () => {
    const file = path.join(home, "long.jsonl");
    await writeFile(file, `${"a".repeat(50)}\n${"b".repeat(50)}\nlast\n`);
    const tail = new TranscriptTail(file, 20);
    const first = await tail.read();
    expect(first?.lines.map((line) => line.text)).toEqual(["last"]);
    expect(tail.skippedHead).toBe(true);
    await appendFile(file, "more\n");
    expect((await tail.read())?.lines.map((line) => line.text)).toEqual(["more"]);
  });

  it("starts over when the file was cut, and answers null when it is gone", async () => {
    const file = path.join(home, "cut.jsonl");
    await writeFile(file, "one\ntwo\nthree\n");
    const tail = new TranscriptTail(file);
    await tail.read();
    await writeFile(file, "new\n");
    expect(await tail.read()).toEqual({ reset: true, lines: [{ text: "new", offset: 0 }] });
    await rm(file);
    expect(await tail.read()).toBeNull();
    await writeFile(file, "back\n");
    expect((await tail.read())?.lines.map((line) => line.text)).toEqual(["back"]);
  });
});

describe("RemoteChatFeed", () => {
  const cwd = "/repo/app";
  const projectDir = () => path.join(roots.claudeProjectsRoot, cwd.replace(/[^a-zA-Z0-9]/g, "-"));

  function feed(): { feed: RemoteChatFeed; chats: RemoteChat[] } {
    // The poll timer is not waited on: tests read with `refresh()`.
    const created = new RemoteChatFeed({ roots, pollMs: 60_000 });
    feeds.push(created);
    const chats: RemoteChat[] = [];
    created.onChat((chat) => chats.push(chat));
    return { feed: created, chats };
  }

  it("follows the transcript of a pane that is watched and has a source", async () => {
    await mkdir(projectDir(), { recursive: true });
    const file = path.join(projectDir(), "conv-0001.jsonl");
    await writeFile(file, jsonl([{ type: "user", uuid: "u1", message: { content: "Refatora o login" } }]));
    const { feed: chatFeed, chats } = feed();

    chatFeed.setSources({ "pane-a": { agent: "claude", sessionId: "conv-0001", cwd } });
    await chatFeed.refresh();
    expect(chats).toEqual([]); // nobody is looking at it

    chatFeed.setWatched(["pane-a", "pane-b"]);
    await chatFeed.refresh();
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ paneId: "pane-a", conversationId: "conv-0001", truncated: false });
    expect(chats[0].items).toEqual([{ id: "u1", kind: "user", text: "Refatora o login" }]);
    expect(chatFeed.get("pane-a")).toBe(chats[0]);
    expect(chatFeed.get("pane-b")).toBeNull();

    // Nothing new, nothing said.
    await chatFeed.refresh();
    expect(chats).toHaveLength(1);

    await appendFile(
      file,
      jsonl([
        { type: "assistant", uuid: "a1", message: { content: [{ type: "tool_use", id: "t1", name: "Grep", input: { pattern: "login" } }] } },
      ]),
    );
    await chatFeed.refresh();
    expect(chats).toHaveLength(2);
    expect(chats[1].items.at(-1)).toEqual({ id: "t1", kind: "tool", name: "Grep", detail: "login", state: "running" });

    chatFeed.setWatched([]);
    expect(chatFeed.get("pane-a")).toBeNull();
  });

  it("says a pane has no conversation yet, then finds the transcript when it shows up", async () => {
    let now = 1_000;
    const chatFeed = new RemoteChatFeed({ roots, pollMs: 60_000, now: () => now });
    feeds.push(chatFeed);
    const chats: RemoteChat[] = [];
    chatFeed.onChat((chat) => chats.push(chat));

    chatFeed.setWatched(["pane-a"]);
    chatFeed.setSources({ "pane-a": { agent: "claude", sessionId: "conv-0002", cwd } });
    await chatFeed.refresh();
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ paneId: "pane-a", items: [], truncated: false });

    // Filed under another project than the pane's cwd: found by its id.
    const elsewhere = path.join(roots.claudeProjectsRoot, "-some-other-dir");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(
      path.join(elsewhere, "conv-0002.jsonl"),
      jsonl([{ type: "user", uuid: "u1", message: { content: "oi" } }]),
    );
    await chatFeed.refresh();
    expect(chats).toHaveLength(1); // not looked for again right away
    now += 5_000;
    await chatFeed.refresh();
    expect(chats).toHaveLength(2);
    expect(chats[1].items).toEqual([{ id: "u1", kind: "user", text: "oi" }]);
  });

  it("reads from the pane's own Claude profile, and starts over on another conversation", async () => {
    const profile = path.join(home, "profiles", "work");
    const dir = path.join(profile, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "conv-0003.jsonl"), jsonl([{ type: "user", uuid: "u1", message: { content: "primeira" } }]));
    await writeFile(path.join(dir, "conv-0004.jsonl"), jsonl([{ type: "user", uuid: "u9", message: { content: "segunda" } }]));
    const { feed: chatFeed, chats } = feed();

    chatFeed.setWatched(["pane-a"]);
    chatFeed.setSources({ "pane-a": { agent: "claude", sessionId: "conv-0003", cwd, claudeConfigDir: profile } });
    await chatFeed.refresh();
    expect(chats.at(-1)).toMatchObject({ conversationId: "conv-0003", items: [{ text: "primeira" }] });

    // /clear, or a resume: the pane is on another conversation now.
    chatFeed.setSources({ "pane-a": { agent: "claude", sessionId: "conv-0004", cwd, claudeConfigDir: profile } });
    await chatFeed.refresh();
    expect(chats.at(-1)).toMatchObject({ conversationId: "conv-0004", items: [{ text: "segunda" }] });
  });
});
