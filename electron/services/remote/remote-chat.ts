import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import type {
  RemoteChat,
  RemoteChatItem,
  RemoteChatLink,
  RemoteChatSource,
} from "../../../src/types/remote";
import { resolveTranscriptPath } from "../agent-conversation-reader";
import { isEnoent, type AgentSessionRoots } from "../agent-sessions-service";

/**
 * A pane's conversation for the phone, read from the agent's own transcript.
 *
 * A terminal is a poor thing to read on a phone: the TUI redraws, wraps at
 * the desktop's width and buries what was said under every tool's output.
 * The transcript has the same turn already structured — what each side
 * wrote, and each tool call with its input — so the phone can show prose as
 * prose and a tool call as one line.
 *
 * The file is only ever appended to, so it is followed like `tail -f`: the
 * end of it once, then just what was added since (TranscriptTail), folded
 * into a timeline (ChatTimeline). RemoteChatFeed keeps one of those per pane
 * some phone is looking at.
 */

/** Entries a phone gets; older ones stay on the desktop. A turn of an agent
 * at work is mostly tool calls, a line each, so this is a few turns. */
export const MAX_CHAT_ITEMS = 400;
/** The timeline is cut back to MAX_CHAT_ITEMS once it grows past this. */
const TRIM_AT_ITEMS = MAX_CHAT_ITEMS + 120;
/** Text a phone gets at most: a conversation is sent whole on every change. */
export const MAX_CHAT_CHARS = 300_000;
/** The newest entries are sent whatever they weigh. */
const MIN_CHAT_ITEMS = 12;
const MAX_MESSAGE_CHARS = 24_000;
const MAX_DETAIL_CHARS = 200;
/** How much of a transcript's end the first read takes. */
const INITIAL_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_READ_BYTES = 16 * 1024 * 1024;
const DEFAULT_POLL_MS = 700;
const FIRST_RESOLVE_DELAY_MS = 1_000;
const MAX_RESOLVE_DELAY_MS = 15_000;

type ToolItem = Extract<RemoteChatItem, { kind: "tool" }>;
type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLine(line: string): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function oneLine(text: string): string {
  return truncate(text.replace(/\s+/gu, " ").trim(), MAX_DETAIL_CHARS);
}

/** `C:\repo\src\core\file.ts` → `…/core/file.ts`: enough to tell files apart. */
function shortPath(filePath: string): string {
  const parts = filePath.split(/[\\/]+/u).filter(Boolean);
  if (parts.length <= 2) return oneLine(parts.join("/"));
  return oneLine(`…/${parts.slice(-2).join("/")}`);
}

function baseName(filePath: string): string {
  return filePath.split(/[\\/]+/u).filter(Boolean).pop() ?? "";
}

// --- what the CLI wraps around the user's own words -------------------------

// Blocks the CLI injects into a user turn that nobody typed. An unclosed one
// (a long output cut by the tail read) is dropped to the end.
const INJECTED_BLOCK =
  /<(system-reminder|task-notification|local-command-caveat|local-command-stdout|local-command-stderr|command-message|bash-stdout|bash-stderr|timestamp|image_files|attached_files)>[\s\S]*?(?:<\/\1>|$)/giu;
const COMMAND_NAME = /<command-name>([\s\S]*?)<\/command-name>/iu;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/iu;
const BASH_INPUT = /<bash-input>([\s\S]*?)<\/bash-input>/iu;
const LEFTOVER_TAGS = /<\/?(?:command-name|command-args|bash-input|user_query)[^>]*>/giu;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001B\[[0-9;]*[A-Za-z]/gu;
const INTERRUPTED = /^\[Request interrupted by user[^\]]*\]$/iu;
// Codex's own preamble records wear the user role.
const CODEX_INJECTED_PROMPT =
  /^\s*(?:<(?:environment_context|user_instructions|permissions)|#\s*AGENTS\.md)/iu;

/** What the user actually typed, line breaks kept; "" when it was all scaffolding. */
export function cleanUserText(raw: string): string {
  const command = COMMAND_NAME.exec(raw)?.[1]?.trim();
  const args = COMMAND_ARGS.exec(raw)?.[1]?.trim();
  const bash = BASH_INPUT.exec(raw)?.[1]?.trim();
  let text = raw
    .replace(INJECTED_BLOCK, "")
    .replace(COMMAND_NAME, "")
    .replace(COMMAND_ARGS, "")
    .replace(BASH_INPUT, "")
    .replace(LEFTOVER_TAGS, "")
    .replace(ANSI, "")
    .replace(/\r\n?/gu, "\n")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  // A slash command or a `!` shell line is something the user typed too.
  if (command) text = [`${command}${args ? ` ${args}` : ""}`, text].filter(Boolean).join("\n");
  if (bash) text = [`! ${bash}`, text].filter(Boolean).join("\n");
  return INTERRUPTED.test(text) ? "" : text;
}

function cleanAssistantText(raw: string): string {
  const text = raw.replace(/\r\n?/gu, "\n").trim();
  return text === "(no content)" ? "" : text;
}

// --- tools -------------------------------------------------------------------

/** `mcp__claude_ai_Atlassian__getJiraIssue` → `Atlassian · getJiraIssue`. */
function toolLabel(name: string): string {
  const parts = name.split("__");
  if (parts[0] !== "mcp" || parts.length < 3) return truncate(name, 80);
  const server = parts[1].replace(/^claude_ai_/u, "").replace(/_/gu, " ");
  return truncate(`${server} · ${parts.slice(2).join("__")}`, 80);
}

const DETAIL_KEYS = [
  "description",
  "command",
  "file_path",
  "path",
  "query",
  "pattern",
  "url",
  "prompt",
  "title",
  "name",
];

/** One line saying what a tool call is about. Display only. */
export function toolDetail(name: string, input: unknown): string {
  const args = isRecord(input) ? input : {};
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
  switch (name) {
    case "Bash":
    case "PowerShell":
      // The agent's own description reads better on a phone than a pipeline.
      return oneLine(text("description") || text("command"));
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return shortPath(text("file_path") || text("notebook_path"));
    case "Glob":
    case "Grep":
      return oneLine(text("pattern"));
    case "Task":
    case "Agent":
      return oneLine(text("description") || text("prompt"));
    case "WebFetch":
      return oneLine(text("url"));
    case "WebSearch":
      return oneLine(text("query"));
    case "Skill":
      return oneLine(text("skill") || text("command"));
    case "Artifact":
      return oneLine(text("title") || baseName(text("file_path")) || text("description") || text("url"));
    case "TodoWrite":
      return "";
    default: {
      for (const key of DETAIL_KEYS) if (text(key)) return oneLine(text(key));
      const first = Object.values(args).find((value) => typeof value === "string" && value.trim());
      return typeof first === "string" ? oneLine(first) : "";
    }
  }
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2_000) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Whether an Artifact call puts a page up. The same tool also looks types
 * up, lists and reads artifacts and uploads their assets, and those answer
 * with other artifacts' addresses in their text: none of them made a page.
 */
function isArtifactPublish(input: unknown): boolean {
  const args = isRecord(input) ? input : {};
  return (args.action === undefined || args.action === "publish") && args.asset !== true;
}

// "Published <file> at <url>", "Created a new Artifact at <url>",
// "Updated the Artifact at <url>": how a publish's text starts.
const PUBLISHED_AT = /^(?:Published|Created|Updated)\b[^\n]*?\bat (https:\/\/[^\s"'<>)\]]+)/u;

/** Where an Artifact publish put its page: the result's own field, or the
 * line its text opens with. Never just any address the text mentions. */
function artifactLink(toolUseResult: unknown, content: unknown, fallbackTitle: string): RemoteChatLink | null {
  const result = isRecord(toolUseResult) ? toolUseResult : {};
  const url =
    httpsUrl(result.url) ??
    httpsUrl(PUBLISHED_AT.exec(resultText(content).trimStart())?.[1]?.replace(/[.,;]+$/u, ""));
  if (!url) return null;
  const title = typeof result.title === "string" && result.title.trim() ? result.title : fallbackTitle;
  return { url, title: oneLine(title) || "Artifact" };
}

/** `["bash", "-lc", "npm test"]` → `npm test`. */
function codexCommand(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const parts = value.filter((part): part is string => typeof part === "string");
  const shell = /^(?:ba|z|da)?sh$|^(?:pwsh|powershell)(?:\.exe)?$|^cmd(?:\.exe)?$/iu;
  if (parts.length >= 3 && shell.test(baseName(parts[0])) && parts[1].startsWith("-")) {
    return parts.slice(2).join(" ");
  }
  return parts.join(" ");
}

function codexToolDetail(name: string, rawArguments: unknown): string {
  let args: unknown = rawArguments;
  if (typeof rawArguments === "string") {
    try {
      args = JSON.parse(rawArguments);
    } catch {
      // A custom tool's input is free text: a patch names the file it touches.
      const file = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/mu.exec(rawArguments)?.[1];
      return file ? shortPath(file) : oneLine(rawArguments);
    }
  }
  if (isRecord(args)) {
    const command = codexCommand(args.command ?? args.cmd);
    if (command) return oneLine(command);
  }
  return toolDetail(name, args);
}

// --- timeline ----------------------------------------------------------------

/** A conversation as a list of entries, built record by record. */
export class ChatTimeline {
  private items: RemoteChatItem[] = [];
  private readonly byId = new Map<string, RemoteChatItem>();
  /** Artifact calls still in the timeline that publish a page. */
  private readonly publishes = new Set<string>();
  private dropped = false;
  /** Bumps whenever what a phone would be shown changes. */
  version = 0;

  constructor(private readonly agent: RemoteChatSource["agent"]) {}

  /** `offset` is the line's position in the file: an id for records that carry none. */
  ingest(line: string, offset: number): void {
    const record = parseLine(line);
    if (!record) return;
    if (this.agent === "claude") this.ingestClaude(record, offset);
    else this.ingestCodex(record, offset);
  }

  snapshot(): { items: RemoteChatItem[]; truncated: boolean } {
    let start = Math.max(0, this.items.length - MAX_CHAT_ITEMS);
    // Long answers add up: from the newest back, until the budget is spent.
    let budget = MAX_CHAT_CHARS;
    for (let index = this.items.length - 1; index >= start; index -= 1) {
      const item = this.items[index];
      budget -= item.kind === "tool" ? item.name.length + item.detail.length : item.text.length;
      if (budget < 0 && this.items.length - index > MIN_CHAT_ITEMS) {
        start = index + 1;
        break;
      }
    }
    return { items: this.items.slice(start), truncated: this.dropped || start > 0 };
  }

  private put(item: RemoteChatItem): void {
    const known = this.byId.get(item.id);
    if (known) {
      // A resumed conversation repeats records it already wrote.
      if (JSON.stringify(known) === JSON.stringify(item)) return;
      this.items[this.items.indexOf(known)] = item;
    } else {
      this.items.push(item);
      if (this.items.length > TRIM_AT_ITEMS) {
        for (const old of this.items.splice(0, this.items.length - MAX_CHAT_ITEMS)) {
          this.byId.delete(old.id);
          this.publishes.delete(old.id);
        }
        this.dropped = true;
      }
    }
    this.byId.set(item.id, item);
    this.version += 1;
  }

  private putText(kind: "user" | "assistant", id: string, text: string): void {
    if (text) this.put({ id, kind, text: truncate(text, MAX_MESSAGE_CHARS) });
  }

  private putTool(id: string, name: string, detail: string): void {
    this.put({ id, kind: "tool", name: toolLabel(name), detail, state: "running" });
  }

  private tool(id: unknown): ToolItem | null {
    const item = typeof id === "string" ? this.byId.get(id) : undefined;
    return item && item.kind === "tool" ? item : null;
  }

  // Claude Code: one JSON record per content block, `user` records carrying
  // either what was typed or the results of the tools the turn before called.
  private ingestClaude(record: JsonRecord, offset: number): void {
    if (record.type !== "user" && record.type !== "assistant") return;
    // Subagent traffic, the CLI's own notes and a compaction's summary are
    // not the conversation.
    if (record.isSidechain === true || record.isMeta === true) return;
    if (record.isCompactSummary === true || record.isVisibleInTranscriptOnly === true) return;
    const base = typeof record.uuid === "string" && record.uuid ? record.uuid : `o${offset}`;
    const content = isRecord(record.message) ? record.message.content : undefined;

    if (record.type === "assistant") {
      if (typeof content === "string") {
        this.putText("assistant", base, cleanAssistantText(content));
        return;
      }
      if (!Array.isArray(content)) return;
      content.forEach((block, index) => {
        if (!isRecord(block)) return;
        if (block.type === "text" && typeof block.text === "string") {
          this.putText("assistant", `${base}:${index}`, cleanAssistantText(block.text));
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          const id = typeof block.id === "string" && block.id ? block.id : `${base}:${index}`;
          this.putTool(id, block.name, toolDetail(block.name, block.input));
          if (block.name === "Artifact" && isArtifactPublish(block.input)) this.publishes.add(id);
        }
      });
      return;
    }

    if (typeof content === "string") {
      this.putText("user", base, cleanUserText(content));
      return;
    }
    if (!Array.isArray(content)) return;
    const texts: string[] = [];
    let images = 0;
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
      else if (block.type === "image") images += 1;
      else if (block.type === "tool_result") this.finishClaudeTool(block, record.toolUseResult);
    }
    const text = cleanUserText(texts.join("\n"));
    // A pasted screenshot is part of what was asked, even with no words.
    const marker = images > 0 ? (images > 1 ? `🖼 ×${images}` : "🖼") : "";
    this.putText("user", base, [text, marker].filter(Boolean).join("\n"));
  }

  private finishClaudeTool(block: JsonRecord, toolUseResult: unknown): void {
    const item = this.tool(block.tool_use_id);
    if (!item) return;
    const next: ToolItem = { ...item, state: block.is_error === true ? "error" : "ok" };
    if (this.publishes.has(item.id) && next.state === "ok") {
      const link = artifactLink(toolUseResult, block.content, item.detail);
      if (link) next.link = link;
    }
    this.put(next);
  }

  // Codex: `response_item` records whose payload is a message, a tool call
  // or a tool's output. Records carry no id, so the line's offset is one.
  private ingestCodex(record: JsonRecord, offset: number): void {
    if (record.type !== "response_item" || !isRecord(record.payload)) return;
    const payload = record.payload;
    const id = `o${offset}`;
    const callId = typeof payload.call_id === "string" && payload.call_id ? payload.call_id : id;
    switch (payload.type) {
      case "message": {
        if (payload.role !== "user" && payload.role !== "assistant") return;
        const text = resultText(payload.content);
        if (payload.role === "assistant") {
          this.putText("assistant", id, cleanAssistantText(text));
        } else if (!CODEX_INJECTED_PROMPT.test(text)) {
          this.putText("user", id, cleanUserText(text));
        }
        return;
      }
      case "function_call":
      case "custom_tool_call": {
        const name = typeof payload.name === "string" && payload.name ? payload.name : "tool";
        this.putTool(callId, name, codexToolDetail(name, payload.arguments ?? payload.input));
        return;
      }
      case "local_shell_call": {
        const action = isRecord(payload.action) ? payload.action : {};
        this.putTool(callId, "shell", oneLine(codexCommand(action.command)));
        return;
      }
      case "function_call_output":
      case "custom_tool_call_output": {
        const item = this.tool(payload.call_id);
        if (item) this.put({ ...item, state: codexFailed(payload.output) ? "error" : "ok" });
        return;
      }
      default:
    }
  }
}

/** A shell call's output says how it exited: `{"metadata":{"exit_code":1}}`. */
function codexFailed(output: unknown): boolean {
  let value: unknown = output;
  if (typeof output === "string") {
    try {
      value = JSON.parse(output);
    } catch {
      return false;
    }
  }
  if (!isRecord(value)) return false;
  if (value.success === false) return true;
  const exitCode = isRecord(value.metadata) ? value.metadata.exit_code : undefined;
  return typeof exitCode === "number" && exitCode !== 0;
}

// --- following the file ------------------------------------------------------

export interface TranscriptLine {
  text: string;
  /** Byte position of the line's start in the file. */
  offset: number;
}

/** Reads an append-only file a piece at a time: its end first, then what was added. */
export class TranscriptTail {
  private offset = 0;
  private identity: string | null = null;
  /** The first read started past the file's beginning. */
  skippedHead = false;

  constructor(
    private readonly filePath: string,
    private readonly maxInitialBytes = INITIAL_TAIL_BYTES,
  ) {}

  /**
   * The lines completed since the last call; a line still being written
   * waits for its newline. `reset` says the file was replaced or cut, so
   * what was read before no longer stands. Null when the file is gone.
   */
  async read(): Promise<{ reset: boolean; lines: TranscriptLine[] } | null> {
    let info;
    try {
      info = await stat(this.filePath);
    } catch (error) {
      if (!isEnoent(error)) throw error;
      this.identity = null;
      this.offset = 0;
      return null;
    }
    const identity = `${info.ino}:${info.birthtimeMs}`;
    let reset = false;
    if (this.identity !== null && (identity !== this.identity || info.size < this.offset)) {
      reset = true;
      this.identity = null;
    }
    const first = this.identity === null;
    const from = first ? Math.max(0, info.size - this.maxInitialBytes) : this.offset;
    if (first) this.skippedHead = from > 0;
    const length = Math.min(info.size - from, MAX_READ_BYTES);
    if (length <= 0) {
      if (first) {
        this.identity = identity;
        this.offset = from;
      }
      return { reset, lines: [] };
    }

    const buffer = Buffer.allocUnsafe(length);
    const handle = await open(this.filePath, "r");
    let bytesRead: number;
    try {
      ({ bytesRead } = await handle.read(buffer, 0, length, from));
    } finally {
      await handle.close();
    }

    // A read that starts mid-file starts mid-line: that line is left out.
    let begin = 0;
    if (first && from > 0) {
      const newline = buffer.indexOf(0x0a);
      if (newline === -1 || newline >= bytesRead) return { reset, lines: [] };
      begin = newline + 1;
    }
    const lines: TranscriptLine[] = [];
    let cursor = begin;
    while (cursor < bytesRead) {
      const newline = buffer.indexOf(0x0a, cursor);
      if (newline === -1 || newline >= bytesRead) break;
      const text = buffer.toString("utf8", cursor, newline).replace(/\r$/u, "");
      if (text.trim()) lines.push({ text, offset: from + cursor });
      cursor = newline + 1;
    }
    this.identity = identity;
    this.offset = from + cursor;
    return { reset, lines };
  }
}

/** A Claude transcript filed under another project directory than the
 * pane's cwd suggests (the agent was started elsewhere, or moved). */
async function findClaudeTranscript(projectsRoot: string, sessionId: string): Promise<string | null> {
  let entries;
  try {
    entries = await readdir(projectsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(projectsRoot, entry.name, `${sessionId}.jsonl`);
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Not in this project.
    }
  }
  return null;
}

// --- feed ----------------------------------------------------------------------

export interface RemoteChatFeedOptions {
  roots: AgentSessionRoots;
  /** How often a followed transcript is checked for more. */
  pollMs?: number;
  now?: () => number;
  log?: (event: string, meta?: Record<string, unknown>) => void;
}

interface Follower {
  paneId: string;
  /** The source it follows, as one string: another source is another follower. */
  key: string;
  source: RemoteChatSource;
  tail: TranscriptTail | null;
  timeline: ChatTimeline;
  /** Counts the timelines this follower went through (a reset starts one). */
  generation: number;
  /** What listeners last got, as `generation:version`. */
  sent: string;
  resolveAt: number;
  resolveDelay: number;
  /** The read under way, if any: one at a time per transcript. */
  running: Promise<void> | null;
  disposed: boolean;
}

/**
 * The conversations of the panes phones are looking at. The renderer says
 * where each pane's transcript is (setSources) and the server which panes
 * are watched (setWatched); every pane in both is followed, and a listener
 * hears its conversation whenever it changes — an empty one while there is
 * no transcript, so a phone knows to show the terminal instead.
 */
export class RemoteChatFeed {
  private sources = new Map<string, RemoteChatSource>();
  private watched = new Set<string>();
  private readonly followers = new Map<string, Follower>();
  private readonly chats = new Map<string, RemoteChat>();
  private readonly listeners = new Set<(chat: RemoteChat) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  private readonly log: (event: string, meta?: Record<string, unknown>) => void;

  constructor(private readonly options: RemoteChatFeedOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => undefined);
  }

  setSources(sources: Readonly<Record<string, RemoteChatSource>>): void {
    this.sources = new Map(Object.entries(sources));
    this.sync();
  }

  setWatched(paneIds: readonly string[]): void {
    this.watched = new Set(paneIds);
    this.sync();
  }

  get(paneId: string): RemoteChat | null {
    return this.chats.get(paneId) ?? null;
  }

  onChat(listener: (chat: RemoteChat) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Reads every followed transcript now; resolves when all were read. */
  async refresh(): Promise<void> {
    await Promise.all(
      [...this.followers.values()].map(async (follower) => {
        // A read already under way may have started before what is wanted.
        await follower.running;
        await this.poll(follower);
      }),
    );
  }

  dispose(): void {
    this.watched = new Set();
    this.sources = new Map();
    this.sync();
    this.listeners.clear();
  }

  private sync(): void {
    for (const [paneId, follower] of this.followers) {
      const source = this.watched.has(paneId) ? this.sources.get(paneId) : undefined;
      if (source && JSON.stringify(source) === follower.key) continue;
      follower.disposed = true;
      this.followers.delete(paneId);
      this.chats.delete(paneId);
    }
    for (const paneId of this.watched) {
      const source = this.sources.get(paneId);
      if (!source || this.followers.has(paneId)) continue;
      const follower: Follower = {
        paneId,
        key: JSON.stringify(source),
        source,
        tail: null,
        timeline: new ChatTimeline(source.agent),
        generation: 0,
        sent: "",
        resolveAt: 0,
        resolveDelay: FIRST_RESOLVE_DELAY_MS,
        running: null,
        disposed: false,
      };
      this.followers.set(paneId, follower);
      void this.poll(follower);
    }
    if (this.followers.size > 0 && this.timer === null) {
      this.timer = setInterval(() => {
        for (const follower of this.followers.values()) void this.poll(follower);
      }, this.options.pollMs ?? DEFAULT_POLL_MS);
      this.timer.unref?.();
    } else if (this.followers.size === 0 && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async resolve(source: RemoteChatSource): Promise<string | null> {
    const found = await resolveTranscriptPath(source, this.options.roots);
    if (found || source.agent !== "claude") return found;
    const projectsRoot = source.claudeConfigDir
      ? join(source.claudeConfigDir, "projects")
      : this.options.roots.claudeProjectsRoot;
    return findClaudeTranscript(projectsRoot, source.sessionId);
  }

  private poll(follower: Follower): Promise<void> {
    if (follower.disposed) return Promise.resolve();
    follower.running ??= this.read(follower).finally(() => {
      follower.running = null;
    });
    return follower.running;
  }

  private async read(follower: Follower): Promise<void> {
    try {
      if (!follower.tail) {
        // A `claude` at an empty prompt has no transcript yet: looked for
        // again, less and less often.
        if (this.now() < follower.resolveAt) return;
        const filePath = await this.resolve(follower.source);
        if (follower.disposed) return;
        if (!filePath) {
          follower.resolveAt = this.now() + follower.resolveDelay;
          follower.resolveDelay = Math.min(follower.resolveDelay * 2, MAX_RESOLVE_DELAY_MS);
          this.emit(follower);
          return;
        }
        follower.tail = new TranscriptTail(filePath);
        follower.resolveDelay = FIRST_RESOLVE_DELAY_MS;
      }
      const result = await follower.tail.read();
      if (follower.disposed) return;
      if (!result || result.reset) {
        follower.timeline = new ChatTimeline(follower.source.agent);
        follower.generation += 1;
      }
      if (!result) {
        follower.tail = null;
        follower.resolveAt = 0;
      } else {
        for (const line of result.lines) follower.timeline.ingest(line.text, line.offset);
      }
      this.emit(follower);
    } catch (error) {
      this.log("remote.chat_failed", { paneId: follower.paneId, error: String(error) });
    }
  }

  private emit(follower: Follower): void {
    if (follower.disposed) return;
    const stamp = `${follower.generation}:${follower.timeline.version}`;
    if (stamp === follower.sent) return;
    follower.sent = stamp;
    const { items, truncated } = follower.timeline.snapshot();
    const chat: RemoteChat = {
      paneId: follower.paneId,
      conversationId: follower.source.sessionId,
      items,
      truncated: truncated || Boolean(follower.tail?.skippedHead),
      at: this.now(),
    };
    this.chats.set(follower.paneId, chat);
    for (const listener of this.listeners) {
      try {
        listener(chat);
      } catch {
        // A listener's failure is its own.
      }
    }
  }
}
