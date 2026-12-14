import path from "node:path";

import { describe, expect, it } from "vitest";

import { codexCommandText, createClaudeParser, isAuthFailure, mentionedFiles, parseClaudeLine, parseCodexLine } from "./agent-events";

describe("parseClaudeLine", () => {
  it("reads the session id from init", () => {
    const line = JSON.stringify({ type: "system", subtype: "init", session_id: "aaa0a77c-4673-4301-b910-a7e101107141" });
    expect(parseClaudeLine(line)).toEqual([{ kind: "session", sessionId: "aaa0a77c-4673-4301-b910-a7e101107141" }]);
  });

  it("splits an assistant message into its text and tool calls", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Vou ler o arquivo." },
          { type: "tool_use", name: "Read", input: { file_path: "C:\\proj\\src\\main.ts" } },
          { type: "tool_use", name: "mcp__head-bots__delegate_task", input: { bot: "Texturas" } },
        ],
      },
    });
    const events = parseClaudeLine(line);
    expect(events[0]).toEqual({ kind: "text", text: "Vou ler o arquivo." });
    expect(events[1]).toMatchObject({ kind: "tool", name: "Read", step: "lendo main.ts" });
    expect(events[2]).toMatchObject({ kind: "tool", name: "mcp__head-bots__delegate_task" });
  });

  it("ignores what subagents say", () => {
    const line = JSON.stringify({
      type: "assistant",
      parent_tool_use_id: "toolu_1",
      message: { content: [{ type: "text", text: "sub" }] },
    });
    expect(parseClaudeLine(line)).toEqual([]);
  });

  it("reads the result line even with the type key last", () => {
    const line = '{"duration_api_ms":596,"session_id":"aaa0a77c-4673-4301-b910-a7e101107141","total_cost_usd":0.002,"is_error":false,"result":"OK","type":"result","subtype":"success"}';
    expect(parseClaudeLine(line)).toEqual([
      { kind: "result", text: "OK", isError: false, costUsd: 0.002, sessionId: "aaa0a77c-4673-4301-b910-a7e101107141" },
    ]);
  });

  it("marks an error result", () => {
    const line = JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, result: "" });
    expect(parseClaudeLine(line)[0]).toMatchObject({ kind: "result", isError: true });
  });

  it("ignores noise", () => {
    expect(parseClaudeLine("not json")).toEqual([]);
    expect(parseClaudeLine(JSON.stringify({ type: "rate_limit_event" }))).toEqual([]);
  });
});

describe("parseCodexLine", () => {
  it("reads the thread id", () => {
    expect(parseCodexLine('{"type":"thread.started","thread_id":"01a2747d-dec6-79c2-aedd-31fb6b5995c0"}')).toEqual([
      { kind: "session", sessionId: "01a2747d-dec6-79c2-aedd-31fb6b5995c0" },
    ]);
  });

  it("treats error items as warnings, not failures", () => {
    const line = '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Codex is ignoring 2 unrecognized configuration settings."}}';
    expect(parseCodexLine(line)).toEqual([]);
  });

  it("reads the agent's message", () => {
    const line = '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"OK","phase":"final_answer"}}';
    expect(parseCodexLine(line).filter((event) => event.kind !== "activity")).toEqual([{ kind: "text", text: "OK" }]);
  });

  it("turns commands and image generation into steps", () => {
    const steps = (line: string) => parseCodexLine(line).filter((event) => event.kind !== "activity");
    expect(steps('{"type":"item.started","item":{"type":"command_execution","command":"ls -la"}}')).toEqual([
      { kind: "step", text: "rodando ls -la" },
    ]);
    expect(steps('{"type":"item.started","item":{"type":"image_generation"}}')).toEqual([
      { kind: "step", text: "gerando imagem" },
    ]);
  });

  it("shows the script a step ran, not the shell around it", () => {
    const pwsh = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe";
    expect(codexCommandText([pwsh, "-Command", "Get-ChildItem assets"])).toBe("Get-ChildItem assets");
    expect(codexCommandText(`"${pwsh}" -Command 'Get-Content -Raw a.json'`)).toBe("Get-Content -Raw a.json");
    expect(codexCommandText("/bin/bash -lc 'ls -la'")).toBe("ls -la");
    expect(codexCommandText("git status")).toBe("git status");
    const line = JSON.stringify({
      type: "item.started",
      item: {
        type: "command_execution",
        command: [pwsh, "-Command", "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Copy-Item a.png assets/"],
      },
    });
    expect(parseCodexLine(line).filter((event) => event.kind !== "activity")).toEqual([{ kind: "step", text: "rodando Copy-Item a.png assets/" }]);
  });

  it("reports a failed turn", () => {
    expect(parseCodexLine('{"type":"turn.failed","error":{"message":"usage limit"}}')).toEqual([
      { kind: "error", message: "usage limit" },
    ]);
  });
});

describe("mentionedFiles", () => {
  const cwd = path.resolve("/proj");
  const media = /\.(png|wav|mp3)$/iu;

  it("resolves relative and absolute paths with media extensions", () => {
    const text = "Salvei `assets/textures/madeira.png` e também " + path.join(cwd, "sfx", "abrir.wav") + ". Veja src/game.ts.";
    expect(mentionedFiles(text, cwd, media)).toEqual([
      path.join(cwd, "assets", "textures", "madeira.png"),
      path.join(cwd, "sfx", "abrir.wav"),
    ]);
  });
});

describe("isAuthFailure", () => {
  it("knows an expired Claude login", () => {
    expect(isAuthFailure("claude", "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again")).toBe(true);
    expect(isAuthFailure("claude", "Invalid API key · Please run /login")).toBe(true);
    expect(isAuthFailure("claude", "Prompt is too long")).toBe(false);
  });

  it("knows a Codex login that is gone", () => {
    expect(isAuthFailure("codex", "unexpected status 401 Unauthorized")).toBe(true);
    expect(isAuthFailure("codex", "Your access token could not be refreshed because your refresh token was already used")).toBe(true);
    expect(isAuthFailure("codex", "usage limit reached")).toBe(false);
  });
});

describe("createClaudeParser (partial messages)", () => {
  const line = (value: unknown) => JSON.stringify(value);

  it("turns thinking ticks into a live activity", () => {
    const parse = createClaudeParser();
    expect(parse(line({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "thinking" } } }))).toEqual([
      { kind: "activity", text: "pensando…", category: "thinking" },
    ]);
    expect(parse(line({ type: "system", subtype: "thinking_tokens", estimated_tokens: 950 }))).toEqual([
      { kind: "activity", text: "pensando… 950 tokens", category: "thinking" },
    ]);
    expect(parse(line({ type: "system", subtype: "thinking_tokens", estimated_tokens: 12_300 }))[0]).toMatchObject({
      text: "pensando… 12.3k tokens",
    });
  });

  it("names the file a tool is writing while its input still streams", () => {
    const parse = createClaudeParser();
    const start = parse(line({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "Write" } } }));
    expect(start).toEqual([{ kind: "activity", text: "usando Write", category: "tool" }]);
    const delta = (partial: string) =>
      parse(line({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: partial } } }));
    expect(delta('{"file_pa')).toEqual([]);
    expect(delta('th":"C:\\\\proj\\\\models\\\\heroi.obj","content":"v 0')).toEqual([
      { kind: "activity", text: "escrevendo heroi.obj", category: "tool" },
    ]);
    // The same step again says nothing new.
    expect(delta(" 0 0")).toEqual([]);
    expect(parse(line({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } }))).toEqual([
      { kind: "activity", text: "escrevendo a resposta", category: "writing" },
    ]);
  });

  it("still reads whole messages and ignores subagents", () => {
    const parse = createClaudeParser();
    expect(parse(line({ type: "assistant", message: { content: [{ type: "text", text: "oi" }] } }))).toEqual([{ kind: "text", text: "oi" }]);
    expect(parse(line({ type: "system", subtype: "thinking_tokens", estimated_tokens: 50, parent_tool_use_id: "toolu_1" }))).toEqual([]);
  });
});

describe("parseCodexLine activity", () => {
  it("thinks between steps", () => {
    expect(parseCodexLine('{"type":"turn.started"}')).toEqual([{ kind: "activity", text: "pensando…", category: "thinking" }]);
    expect(parseCodexLine('{"type":"item.started","item":{"type":"command_execution","command":"ls"}}')).toEqual([
      { kind: "step", text: "rodando ls" },
      { kind: "activity", text: "rodando ls", category: "tool" },
    ]);
  });
});

describe("describeClaudeTool for MCP tools", () => {
  it("says what the master is doing with the team, and hides housekeeping", async () => {
    const { describeClaudeTool } = await import("./agent-events");
    expect(describeClaudeTool("mcp__head-bots__delegate_task", { bot: "Modelagem" })).toBe("delegando para Modelagem");
    expect(describeClaudeTool("mcp__head-bots__create_bot", { name: "Arte" })).toBe("montando o bot Arte");
    expect(describeClaudeTool("mcp__head-bots__wait_for_tasks", {})).toBeNull();
    expect(describeClaudeTool("ToolSearch", {})).toBeNull();
    expect(describeClaudeTool("mcp__figma__get_file", {})).toBe("usando get_file (figma)");
  });
});

describe("codex step boilerplate", () => {
  it("drops PowerShell preamble however it is quoted", () => {
    const pwsh = "C:\\pwsh.exe";
    const line = JSON.stringify({
      type: "item.started",
      item: { type: "command_execution", command: [pwsh, "-Command", `$ErrorActionPreference='"'Stop'"'; Add-Type -AssemblyName System.Drawing; $i=[Drawing.Image]::FromFile('a.png')`] },
    });
    expect(parseCodexLine(line)[0]).toEqual({ kind: "step", text: "rodando $i=[Drawing.Image]::FromFile('a.png')" });
  });
});
