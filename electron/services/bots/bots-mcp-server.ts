import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

/**
 * The MCP server a master bot reaches its team through: Streamable HTTP on
 * the loopback, one path per master (`/mcp/<masterId>`), a bearer token only
 * this app run knows. Each master turn is a `claude -p` launched with an
 * `--mcp-config` that points here, so the master sees the delegation tools
 * as `mcp__head-bots__*`.
 *
 * Stateless: no session id, no server-initiated stream. A `tools/call` is
 * answered as an SSE stream — headers at once, a comment every few seconds,
 * the result when the tool is done — so a delegation can wait many minutes
 * without the client's idle timers (undici's headers/body timeouts) firing.
 */

export const BOTS_MCP_SERVER_NAME = "head-bots";

const PATH_PREFIX = "/mcp/";
const HOOK_PREFIX = "/hook/";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const KEEPALIVE_MS = 10_000;
const MASTER_ID = /^[A-Za-z0-9-]{1,64}$/u;
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolResult {
  text: string;
  isError?: boolean;
}

/** What the orchestrator answers for one master. */
export interface BotsMcpHandler {
  instructions(masterId: string): string | null;
  tools(masterId: string): McpTool[] | null;
  callTool(
    masterId: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<McpToolResult>;
  /** A Claude Code hook (PostToolUse, Stop) of the master's turn: the
   * answer is the hook's JSON output (`{}` for nothing to say). This is how
   * a message the user sends mid-turn reaches the master at its next step. */
  hook(masterId: string, event: Record<string, unknown>): Record<string, unknown>;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

type JsonRpcId = string | number;

function isId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: JsonRpcId | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export interface BotsMcpServerOptions {
  handler: BotsMcpHandler;
  log?(event: string, meta?: Record<string, unknown>): void;
  version?: string;
}

export class BotsMcpServer {
  private readonly handler: BotsMcpHandler;
  private readonly log: (event: string, meta?: Record<string, unknown>) => void;
  private readonly version: string;
  private readonly token = randomBytes(32).toString("hex");
  private server: Server | null = null;
  private port = 0;
  private startPromise: Promise<void> | null = null;
  private readonly open = new Set<ServerResponse>();

  constructor(options: BotsMcpServerOptions) {
    this.handler = options.handler;
    this.log = options.log ?? (() => undefined);
    this.version = options.version ?? "1.0.0";
  }

  start(): Promise<void> {
    this.startPromise ??= this.listen().catch((error: unknown) => {
      // The next turn tries again instead of failing until a restart.
      this.startPromise = null;
      throw error;
    });
    return this.startPromise;
  }

  /** The `--settings` content for one master turn: the hooks that hand it
   * the user's messages sent while it works. */
  async hookSettingsFor(masterId: string): Promise<Record<string, unknown>> {
    await this.start();
    const handler = {
      type: "http",
      url: `http://127.0.0.1:${this.port}${HOOK_PREFIX}${masterId}`,
      headers: { Authorization: `Bearer ${this.token}` },
      timeout: 5,
    };
    return {
      hooks: {
        PostToolUse: [{ matcher: "*", hooks: [handler] }],
        Stop: [{ hooks: [handler] }],
      },
    };
  }

  /** The `--mcp-config` content for one master. */
  async configFor(masterId: string): Promise<Record<string, unknown>> {
    await this.start();
    return {
      mcpServers: {
        [BOTS_MCP_SERVER_NAME]: {
          type: "http",
          url: `http://127.0.0.1:${this.port}${PATH_PREFIX}${masterId}`,
          headers: { Authorization: `Bearer ${this.token}` },
        },
      },
    };
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const response of this.open) response.destroy();
    this.open.clear();
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private listen(): Promise<void> {
    const server = createServer((request, response) => {
      void this.handle(request, response);
    });
    server.headersTimeout = 10_000;
    // A delegation holds its request open for as long as the bot works.
    server.requestTimeout = 0;
    server.keepAliveTimeout = 5_000;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        server.on("error", (error) => this.log("bots.mcp.server_error", { reason: error.message }));
        server.unref();
        this.server = server;
        this.port = (server.address() as AddressInfo).port;
        this.log("bots.mcp.started", { port: this.port });
        resolve();
      });
    });
  }

  private authorized(request: IncomingMessage): boolean {
    const header = request.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
    const given = Buffer.from(header.slice("Bearer ".length));
    const expected = Buffer.from(this.token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    request.on("error", () => undefined);
    response.on("error", () => undefined);
    const refuse = (status: number, extra: Record<string, string> = {}) => {
      response.writeHead(status, { "Content-Length": "0", ...extra });
      response.end();
      request.resume();
    };

    const url = request.url ?? "";
    const isHook = url.startsWith(HOOK_PREFIX);
    const prefix = isHook ? HOOK_PREFIX : PATH_PREFIX;
    const masterId = url.startsWith(prefix) ? url.slice(prefix.length).split("?")[0] : "";
    // DNS rebinding guard: the client addresses the loopback literally, and
    // never sends an Origin (a browser always would).
    const host = request.headers.host;
    if (
      !MASTER_ID.test(masterId)
      || request.headers.origin !== undefined
      || (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`)
    ) {
      refuse(404);
      return;
    }
    if (!this.authorized(request)) {
      refuse(401);
      return;
    }
    if (request.method === "DELETE") {
      refuse(200);
      return;
    }
    if (request.method !== "POST") {
      // No server-initiated stream: the client falls back to POST only.
      refuse(405, { Allow: "POST, DELETE" });
      return;
    }

    // Registered before the body is read: a client gone mid-request must
    // not leave a delegation waiting for nobody.
    const controller = new AbortController();
    response.on("close", () => {
      if (!response.writableFinished) controller.abort();
    });

    let body: unknown;
    try {
      body = JSON.parse(await this.readBody(request));
    } catch {
      this.sendJson(response, 400, rpcError(null, -32700, "Parse error"));
      return;
    }

    if (isHook) {
      let answer: Record<string, unknown> = {};
      try {
        answer = this.handler.hook(
          masterId,
          body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {},
        );
      } catch (error) {
        this.log("bots.hook_failed", { reason: error instanceof Error ? error.message : String(error) });
      }
      this.sendJson(response, 200, answer);
      return;
    }

    const messages = Array.isArray(body) ? body : [body];
    const requests = messages.filter(
      (message): message is JsonRpcRequest & { id: JsonRpcId; method: string } =>
        Boolean(message)
        && typeof message === "object"
        && isId((message as JsonRpcRequest).id)
        && typeof (message as JsonRpcRequest).method === "string",
    );
    // Notifications (`notifications/initialized`, cancellations) and
    // responses need no answer.
    if (requests.length === 0) {
      refuse(202);
      return;
    }

    const streams = requests.some((message) => message.method === "tools/call");

    if (!streams) {
      const answers = await Promise.all(requests.map((message) => this.answer(masterId, message, controller.signal)));
      this.sendJson(response, 200, Array.isArray(body) ? answers : answers[0]);
      return;
    }

    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    response.flushHeaders?.();
    this.open.add(response);
    const keepalive = setInterval(() => {
      if (!response.writableEnded) response.write(": keepalive\n\n");
    }, KEEPALIVE_MS);
    keepalive.unref?.();
    try {
      const answers = await Promise.all(requests.map((message) => this.answer(masterId, message, controller.signal)));
      if (!response.writableEnded) {
        for (const answer of answers) {
          response.write(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
        }
        response.end();
      }
    } finally {
      clearInterval(keepalive);
      this.open.delete(response);
    }
  }

  private async answer(
    masterId: string,
    message: JsonRpcRequest & { id: JsonRpcId; method: string },
    signal: AbortSignal,
  ): Promise<unknown> {
    const params = (message.params && typeof message.params === "object" ? message.params : {}) as Record<string, unknown>;
    try {
      switch (message.method) {
        case "initialize": {
          const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
          const instructions = this.handler.instructions(masterId);
          if (instructions === null) return rpcError(message.id, -32001, "Unknown master bot");
          return rpcResult(message.id, {
            protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[1],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: BOTS_MCP_SERVER_NAME, title: "Head Terminal bots", version: this.version },
            instructions,
          });
        }
        case "ping":
          return rpcResult(message.id, {});
        case "tools/list": {
          const tools = this.handler.tools(masterId);
          if (tools === null) return rpcError(message.id, -32001, "Unknown master bot");
          return rpcResult(message.id, { tools });
        }
        case "tools/call": {
          const name = typeof params.name === "string" ? params.name : "";
          const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? params.arguments
            : {}) as Record<string, unknown>;
          const result = await this.handler.callTool(masterId, name, args, signal);
          return rpcResult(message.id, {
            content: [{ type: "text", text: result.text }],
            ...(result.isError ? { isError: true } : {}),
          });
        }
        case "resources/list":
          return rpcResult(message.id, { resources: [] });
        case "prompts/list":
          return rpcResult(message.id, { prompts: [] });
        default:
          return rpcError(message.id, -32601, `Method not found: ${message.method}`);
      }
    } catch (error) {
      // A tool that throws is a tool error the model can read, not a
      // protocol failure.
      if (message.method === "tools/call") {
        return rpcResult(message.id, {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        });
      }
      return rpcError(message.id, -32603, error instanceof Error ? error.message : String(error));
    }
  }

  private readBody(request: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      request.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error("body too large"));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      request.on("error", reject);
    });
  }

  private sendJson(response: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    });
    response.end(body);
  }
}
