import path from "node:path";

import { msg } from "../../../src/i18n";

/**
 * One stdout line of `claude -p --output-format stream-json --verbose` or
 * `codex exec --json`, turned into what the bots care about: the
 * conversation id (to resume), the agent's own words, the tools it used (as
 * a short progress line) and the end of the run.
 */
export type AgentLineEvent =
  | { kind: "session"; sessionId: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; step: string | null }
  | { kind: "step"; text: string }
  | {
      kind: "result";
      text: string;
      isError: boolean;
      costUsd: number | null;
      sessionId: string | null;
    }
  /** Something went wrong; fatal only if the run ends with no answer. */
  | { kind: "error"; message: string }
  /** What the agent is doing right now, between two visible steps:
   * thinking, writing a file, writing its answer. `category` tells a new
   * activity from an update of the same one (more thinking tokens). */
  | { kind: "activity"; text: string; category: ActivityCategory };

export type ActivityCategory = "thinking" | "tool" | "writing" | "other";

/** 1234 → "1.2k": a token count that changes every second stays short. */
function compactCount(value: number): string {
  return value >= 1_000 ? `${(value / 1_000).toFixed(1).replace(/\.0$/u, "")}k` : String(value);
}

/** Conversation ids the CLIs print: UUIDs, sometimes without dashes. */
export const AGENT_SESSION_ID = /^[A-Za-z0-9-]{8,128}$/u;

const STEP_MAX_CHARS = 160;

function shorten(value: string, max = STEP_MAX_CHARS): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function parseJson(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function str(record: Record<string, unknown> | undefined, key: string): string {
  const value = record?.[key];
  return typeof value === "string" ? value : "";
}

/** A short line for one Claude tool call; null for tools not worth a line. */
export function describeClaudeTool(name: string, input: Record<string, unknown>): string | null {
  const steps = msg.main.brainstorm.steps;
  const bots = msg.main.bots.steps;
  // MCP tools are `mcp__<server>__<tool>`: the bots' own read as what the
  // master is doing, others by their short name.
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(name);
  if (mcp) {
    const activity = msg.main.bots.activity;
    const bot = str(input, "bot") || str(input, "name") || null;
    if (mcp[1] === "head-bots") {
      switch (mcp[2]) {
        case "delegate_task":
          return activity.delegating(bot);
        case "wait_for_tasks":
          return null;
        case "list_bots":
        case "list_bot_options":
          return activity.checkingTeam;
        case "create_bot":
        case "update_bot":
          return activity.buildingTeam(bot);
        case "open_preview":
          return msg.main.bots.steps.openingPreview;
        case "capture_preview":
          return activity.capturing;
        default:
          return null;
      }
    }
    return activity.mcpTool(mcp[2], mcp[1]);
  }
  const file = path.basename(str(input, "file_path") || str(input, "notebook_path"));
  switch (name) {
    case "Read":
      return file ? steps.reading(file) : steps.readingAFile;
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return file ? bots.editing(file) : steps.using(name);
    case "Write":
      return file ? bots.writing(file) : steps.using(name);
    case "Grep":
      return str(input, "pattern") ? steps.searchingFor(shorten(str(input, "pattern"), 60)) : steps.searchingCode;
    case "Glob":
      return str(input, "pattern") ? steps.listing(str(input, "pattern")) : steps.listingFiles;
    case "Bash":
    case "PowerShell":
      return str(input, "description")
        ? shorten(str(input, "description"))
        : str(input, "command")
          ? shorten(steps.running(str(input, "command")))
          : steps.using(name);
    case "WebSearch":
      return str(input, "query") ? steps.searchingWebFor(str(input, "query")) : steps.searchingWeb;
    case "WebFetch":
      return str(input, "url") ? steps.opening(str(input, "url")) : steps.openingAPage;
    case "Task":
    case "Agent":
      return str(input, "description") ? bots.subagent(str(input, "description")) : steps.using(name);
    case "TodoWrite":
    case "ToolSearch":
      return null;
    default:
      return steps.using(name);
  }
}

/** Fields a tool's live step can name, read from its input while Claude is
 * still streaming it. */
const PARTIAL_FIELDS = ["file_path", "notebook_path", "command", "description", "pattern", "query", "url", "bot", "name"] as const;

/**
 * A Claude stream parser that also reads the partial messages
 * (`--include-partial-messages`): the thinking-token ticks and the tool a
 * message is writing, as `activity` events, so a turn that thinks for
 * minutes shows it is alive. Keeps the tool input streamed so far.
 */
export function createClaudeParser(): (line: string) => AgentLineEvent[] {
  let tool: { name: string; input: string; shown: string } | null = null;
  return (line) => {
    const event = parseJson(line);
    if (!event) return [];
    // Subagents stream through the same pipe; only the bot itself counts.
    if (typeof event.parent_tool_use_id === "string" && event.parent_tool_use_id) return [];
    if (event.type === "system" && event.subtype === "thinking_tokens") {
      const tokens = typeof event.estimated_tokens === "number" ? compactCount(event.estimated_tokens) : null;
      return [{ kind: "activity", text: msg.main.bots.activity.thinking(tokens), category: "thinking" }];
    }
    if (event.type !== "stream_event") return parseClaudeLine(line);
    const stream = event.event && typeof event.event === "object" ? (event.event as Record<string, unknown>) : {};
    if (stream.type === "content_block_start") {
      const block = stream.content_block && typeof stream.content_block === "object"
        ? (stream.content_block as Record<string, unknown>)
        : {};
      if (block.type === "thinking") {
        tool = null;
        return [{ kind: "activity", text: msg.main.bots.activity.thinking(null), category: "thinking" }];
      }
      if (block.type === "text") {
        tool = null;
        return [{ kind: "activity", text: msg.main.bots.activity.writingAnswer, category: "writing" }];
      }
      if (block.type === "tool_use" && typeof block.name === "string") {
        // Housekeeping tools (ToolSearch, TodoWrite, waiting) say nothing.
        const step = describeClaudeTool(block.name, {});
        tool = { name: block.name, input: "", shown: step ?? "" };
        return step ? [{ kind: "activity", text: step, category: "tool" }] : [];
      }
      return [];
    }
    if (stream.type === "content_block_delta" && tool) {
      const delta = stream.delta && typeof stream.delta === "object" ? (stream.delta as Record<string, unknown>) : {};
      if (delta.type !== "input_json_delta" || typeof delta.partial_json !== "string") return [];
      tool.input = (tool.input + delta.partial_json).slice(0, 64 * 1024);
      const input: Record<string, unknown> = {};
      for (const field of PARTIAL_FIELDS) {
        const value = scanJsonString(tool.input, field);
        if (value) input[field] = value;
      }
      const step = describeClaudeTool(tool.name, input);
      if (!step || step === tool.shown) return [];
      tool.shown = step;
      return [{ kind: "activity", text: step, category: "tool" }];
    }
    if (stream.type === "content_block_stop") tool = null;
    return [];
  };
}

/** A complete `"key": "value"` of a JSON object still being streamed. */
function scanJsonString(partial: string, key: string): string | null {
  const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, "u").exec(partial);
  if (!match) return null;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return match[1];
  }
}

export function parseClaudeLine(line: string): AgentLineEvent[] {
  const event = parseJson(line);
  if (!event) return [];

  if (event.type === "system" && event.subtype === "init") {
    const sessionId = str(event, "session_id");
    return AGENT_SESSION_ID.test(sessionId) ? [{ kind: "session", sessionId }] : [];
  }

  if (event.type === "assistant") {
    // Subagents report through the same stream; only the top-level agent
    // speaks for the bot.
    if (typeof event.parent_tool_use_id === "string" && event.parent_tool_use_id) return [];
    const message = event.message as { content?: unknown } | undefined;
    const content = Array.isArray(message?.content) ? message.content : [];
    const out: AgentLineEvent[] = [];
    const texts: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const piece = part as { type?: unknown; text?: unknown; name?: unknown; input?: unknown };
      if (piece.type === "text" && typeof piece.text === "string" && piece.text.trim()) {
        texts.push(piece.text);
      } else if (piece.type === "tool_use" && typeof piece.name === "string") {
        const input =
          piece.input && typeof piece.input === "object" && !Array.isArray(piece.input)
            ? (piece.input as Record<string, unknown>)
            : {};
        out.push({ kind: "tool", name: piece.name, step: describeClaudeTool(piece.name, input) });
      }
    }
    if (texts.length > 0) out.unshift({ kind: "text", text: texts.join("\n\n") });
    return out;
  }

  // The last line: `type: "result"`, though older builds put the type last.
  if (event.type === "result" || ("result" in event && "is_error" in event)) {
    const sessionId = str(event, "session_id");
    const isError = event.is_error === true || (typeof event.subtype === "string" && event.subtype.startsWith("error"));
    const text = typeof event.result === "string" ? event.result : "";
    return [
      {
        kind: "result",
        text,
        isError,
        costUsd: typeof event.total_cost_usd === "number" ? event.total_cost_usd : null,
        sessionId: AGENT_SESSION_ID.test(sessionId) ? sessionId : null,
      },
    ];
  }

  return [];
}

const SHELL_EXE = /(?:^|[\\/])(?:pwsh|powershell|cmd|bash|zsh|sh)(?:\.exe)?$/iu;
const SHELL_SCRIPT_FLAG = /^(?:-Command|-c|-lc|\/c)$/iu;

/**
 * The command a Codex step ran, without the shell around it: Codex reports
 * `["…\\pwsh.exe", "-Command", "Get-Content …"]` (or the same joined into one
 * string), and only the script part says what the bot is doing.
 */
export function codexCommandText(command: unknown): string {
  if (Array.isArray(command)) {
    const parts = command.filter((part): part is string => typeof part === "string");
    if (parts.length > 0 && SHELL_EXE.test(parts[0].replace(/^"|"$/gu, ""))) {
      const flag = parts.findIndex((part) => SHELL_SCRIPT_FLAG.test(part));
      if (flag >= 0 && parts[flag + 1]) return parts.slice(flag + 1).join(" ");
    }
    return parts.join(" ");
  }
  if (typeof command !== "string") return "";
  const match = /^\s*(?:"[^"]*"|\S+)\s+(?:-NoProfile\s+|-NonInteractive\s+)*(?:-Command|-c|-lc|\/c)\s+([\s\S]+)$/iu.exec(command);
  const shell = /^\s*(?:"([^"]*)"|(\S+))/u.exec(command);
  const exe = shell?.[1] ?? shell?.[2] ?? "";
  if (match && SHELL_EXE.test(exe)) {
    return match[1].trim().replace(/^'([\s\S]*)'$/u, "$1").replace(/^"([\s\S]*)"$/u, "$1");
  }
  return command;
}

function codexItemStep(item: Record<string, unknown>): string | null {
  const type = str(item, "type");
  if (type === "command_execution") {
    const text = codexCommandText(item.command)
      // PowerShell boilerplate Codex prepends to every script.
      .replace(/\[Console\]::OutputEncoding\s*=\s*\[(?:System\.)?Text\.Encoding\]::UTF8;?\s*/giu, "")
      // However it is quoted ('Stop', "Stop", '"'Stop'"'), up to its `;`.
      .replace(/\$ErrorActionPreference\s*=\s*[^;\n]*;?\s*/giu, "")
      .replace(/^Add-Type\s+-AssemblyName\s+[\w.]+;?\s*/iu, "");
    return text.trim() ? shorten(msg.main.brainstorm.steps.running(text.trim())) : null;
  }
  if (type === "web_search") {
    const query = str(item, "query");
    return query ? shorten(msg.main.brainstorm.steps.searchingWebFor(query)) : msg.main.brainstorm.steps.searchingWeb;
  }
  if (type === "file_change") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const first = changes.find(
      (change): change is { path: string } =>
        Boolean(change) && typeof (change as { path?: unknown }).path === "string",
    );
    return first ? msg.main.bots.steps.editing(path.basename(first.path)) : null;
  }
  if (type === "mcp_tool_call") {
    const tool = str(item, "tool");
    return tool ? msg.main.brainstorm.steps.using(tool) : null;
  }
  // Image generation has gone by several item names across Codex versions
  // (`image_generation`, an `Extension` of kind `image_gen.generation`…).
  if (/image/iu.test(type) || /image/iu.test(str(item, "kind"))) {
    return msg.main.bots.steps.generatingImage;
  }
  return null;
}

export function parseCodexLine(line: string): AgentLineEvent[] {
  const event = parseJson(line);
  if (!event) return [];
  const type = str(event, "type");

  if (type === "thread.started") {
    const sessionId = str(event, "thread_id");
    return AGENT_SESSION_ID.test(sessionId) ? [{ kind: "session", sessionId }] : [];
  }

  const item = event.item && typeof event.item === "object"
    ? (event.item as Record<string, unknown>)
    : undefined;

  if (type === "turn.started") {
    return [{ kind: "activity", text: msg.main.bots.activity.thinking(null), category: "thinking" }];
  }

  if (type === "item.started" && item) {
    const step = codexItemStep(item);
    if (step) return [{ kind: "step", text: step }, { kind: "activity", text: step, category: "tool" }];
    return item.type === "reasoning"
      ? [{ kind: "activity", text: msg.main.bots.activity.thinking(null), category: "thinking" }]
      : [];
  }

  if (type === "item.completed" && item) {
    if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
      // Codex says what it is about to do, then goes on thinking.
      return [
        { kind: "text", text: item.text },
        { kind: "activity", text: msg.main.bots.activity.thinking(null), category: "thinking" },
      ];
    }
    // `type: "error"` items are warnings Codex keeps going after (an
    // unrecognized config key, a skipped MCP server): never fatal.
    if (item.type === "file_change" || /image/iu.test(str(item, "type"))) {
      const step = codexItemStep(item);
      return step ? [{ kind: "step", text: step }] : [];
    }
    return [];
  }

  if (type === "turn.failed") {
    const error = event.error as { message?: unknown } | undefined;
    return [{ kind: "error", message: typeof error?.message === "string" ? error.message : "turn failed" }];
  }

  if (type === "error" && typeof event.message === "string") {
    return [{ kind: "error", message: event.message }];
  }

  return [];
}

const CLAUDE_AUTH_FAILURE =
  /failed to authenticate|authentication[_ ]error|claude auth login|please run \/login|run \/login|invalid api key|oauth token|not logged in|log ?in again|credit balance|\b401\b/iu;
const CODEX_AUTH_FAILURE =
  /\b401\b|unauthori[sz]ed|not logged in|log ?in again|codex login|refresh[_ ]token|token (?:has )?expired|sign in again|re-?authenticate/iu;

/** The error says the account needs a login (expired, revoked, missing). */
export function isAuthFailure(engine: "claude" | "codex", text: string | null | undefined): boolean {
  if (!text) return false;
  return (engine === "claude" ? CLAUDE_AUTH_FAILURE : CODEX_AUTH_FAILURE).test(text);
}

/** Absolute paths of existing-looking files an agent's answer names:
 * `assets/x.png`, `C:\\proj\\a.wav`, `` `out/b.mp3` ``. Resolved against the
 * project folder; existence is checked by the caller. */
export function mentionedFiles(text: string, cwd: string, extensions: RegExp): string[] {
  const found = new Set<string>();
  const candidates = text.match(/[^\s`'"()<>[\]{}*|]+\.[A-Za-z0-9]{2,5}\b/gu) ?? [];
  for (const raw of candidates) {
    const cleaned = raw.replace(/^file:\/\/\/?/u, "").replace(/[.,;:]+$/u, "");
    if (!extensions.test(cleaned)) continue;
    // A network path would make the app open an SMB connection (and hand
    // out the user's NTLM hash) just to check that the file exists.
    if (/^(?:\\\\|\/\/)/u.test(cleaned)) continue;
    const resolved = path.isAbsolute(cleaned) ? path.normalize(cleaned) : path.resolve(cwd, cleaned);
    found.add(resolved);
  }
  return [...found];
}
