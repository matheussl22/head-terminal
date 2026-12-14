import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BotConfig, BotsEvent } from "../../../src/types/bots";
import type {
  AgentProcessLauncher,
  AgentProcessRequest,
  AgentProcessResult,
  RunningAgentProcess,
} from "./agent-process";
import { BotOrchestrator } from "./bot-orchestrator";

interface Control {
  line(value: unknown): void;
  close(code?: number): void;
}

type Script = (request: AgentProcessRequest, control: Control) => Promise<void> | void;

/** Stands in for the CLIs: each started process runs the next script. */
class FakeLauncher {
  readonly requests: AgentProcessRequest[] = [];
  private readonly scripts: Script[] = [];

  queue(...scripts: Script[]): void {
    this.scripts.push(...scripts);
  }

  async start(request: AgentProcessRequest): Promise<RunningAgentProcess> {
    this.requests.push(request);
    let finish: (result: AgentProcessResult) => void = () => undefined;
    const done = new Promise<AgentProcessResult>((resolve) => {
      finish = resolve;
    });
    const control: Control = {
      line: (value) => request.onLine(typeof value === "string" ? value : JSON.stringify(value)),
      close: (code = 0) => finish({ code, stderr: "", stopped: null }),
    };
    const script = this.scripts.shift();
    setTimeout(() => {
      void Promise.resolve(script?.(request, control)).catch((error: unknown) => {
        request.onLine(`script failed: ${String(error)}`);
        control.close(1);
      });
    }, 0);
    return { done, stop: async () => finish({ code: null, stderr: "", stopped: "cancelled" }) };
  }
}

/** A JSON-RPC call to the bots MCP server, the way Claude Code makes it. */
async function rpc(configPath: string, method: string, params: Record<string, unknown> = {}): Promise<any> {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const server = config.mcpServers["head-bots"];
  const response = await fetch(server.url, {
    method: "POST",
    headers: {
      ...server.headers,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6));
    return JSON.parse(data.at(-1) ?? "null");
  }
  return JSON.parse(text);
}

/** A Claude Code hook call to the master's settings, the way the CLI makes it. */
async function hook(settingsPath: string, event: string): Promise<any> {
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  const handler = settings.hooks[event][0].hooks[0];
  const response = await fetch(handler.url, {
    method: "POST",
    headers: { ...handler.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ hook_event_name: event, session_id: "s" }),
  });
  return response.json();
}

function argAfter(args: string[], flag: string): string {
  return args[args.indexOf(flag) + 1];
}

function jwt(payload: Record<string, unknown>): string {
  return `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
}

describe("BotOrchestrator", () => {
  let root: string;
  let home: string;
  let project: string;
  let userData: string;
  let launcher: FakeLauncher;
  let orchestrator: BotOrchestrator;
  const events: BotsEvent[] = [];

  const master: BotConfig = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Diretor",
    parentId: null,
    engine: "claude",
    accountId: "default",
    model: "",
    instructions: "Seja breve.",
    permission: "auto",
    cwd: "",
    createdAt: 1,
  };
  const texturas: BotConfig = {
    id: "22222222-2222-4222-8222-222222222222",
    name: "Texturas",
    parentId: master.id,
    engine: "codex",
    accountId: "default",
    model: "",
    instructions: "Você gera texturas PBR.",
    permission: "auto",
    createdAt: 2,
  };

  function create(): BotOrchestrator {
    const created = new BotOrchestrator({
      userDataPath: userData,
      homeDir: home,
      launcher: launcher as unknown as AgentProcessLauncher,
      openPath: async () => undefined,
      revealPath: () => undefined,
      env: {},
    });
    created.onEvent((event) => events.push(event));
    return created;
  }

  async function idle(masterId: string): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const state = await orchestrator.getState();
      if (state.conversations[masterId] && !state.conversations[masterId].running) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("master never finished");
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "bots-"));
    home = path.join(root, "home");
    project = path.join(root, "projeto");
    userData = path.join(root, "userData");
    await mkdir(path.join(home, ".head-terminal", "claude-profiles", "default"), { recursive: true });
    await mkdir(path.join(home, ".codex"), { recursive: true });
    await writeFile(
      path.join(home, ".codex", "auth.json"),
      JSON.stringify({
        tokens: {
          access_token: "x",
          id_token: jwt({ email: "eu@exemplo.com", "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } }),
        },
      }),
    );
    await mkdir(project, { recursive: true });
    master.cwd = project;
    launcher = new FakeLauncher();
    events.length = 0;
    orchestrator = create();
  });

  afterEach(async () => {
    await orchestrator.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it("reads who is logged in to Codex", async () => {
    expect(await orchestrator.getAccounts()).toEqual({
      codex: { available: true, email: "eu@exemplo.com", plan: "plus" },
    });
  });

  it("runs a master turn that delegates to a Codex bot and collects its image", async () => {
    await orchestrator.saveBot({ ...master, effort: "high" });
    await orchestrator.saveBot({ ...texturas, effort: "ultra" });
    let toolResult = "";

    launcher.queue(
      // The master: lists its tools, delegates, then answers.
      async (request, control) => {
        control.line({ type: "system", subtype: "init", session_id: "aaaaaaaa-0000-4000-8000-000000000001" });
        const configPath = argAfter(request.args, "--mcp-config");
        const init = await rpc(configPath, "initialize", { protocolVersion: "2025-06-18" });
        expect(init.result.serverInfo.name).toBe("head-bots");
        const tools = await rpc(configPath, "tools/list");
        const delegate = tools.result.tools.find((tool: { name: string }) => tool.name === "delegate_task");
        // No enum: the master can add bots mid-turn. The names are in the text.
        expect(delegate.inputSchema.properties.bot.enum).toBeUndefined();
        expect(delegate.inputSchema.properties.bot.description).toContain("Texturas");
        control.line({
          type: "assistant",
          message: { content: [{ type: "tool_use", name: "mcp__head-bots__delegate_task", input: {} }] },
        });
        const call = await rpc(configPath, "tools/call", {
          name: "delegate_task",
          arguments: { bot: "texturas", task: "Textura de madeira do baú", output_path: "assets/madeira.png" },
        });
        toolResult = call.result.content[0].text;
        control.line({ type: "assistant", message: { content: [{ type: "text", text: "Pronto: assets/madeira.png" }] } });
        control.line({ type: "result", is_error: false, result: "Pronto: assets/madeira.png", session_id: "aaaaaaaa-0000-4000-8000-000000000001" });
        control.close(0);
      },
      // The Codex child: generates an image outside the project, as Codex does.
      async (_request, control) => {
        const thread = "01a2747d-dec6-79c2-aedd-31fb6b5995c0";
        control.line({ type: "thread.started", thread_id: thread });
        control.line({ type: "item.started", item: { type: "image_generation" } });
        const dir = path.join(home, ".codex", "generated_images", thread);
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, "exec-1.png"), "png-bytes");
        control.line({ type: "item.completed", item: { type: "agent_message", text: "Gerei a textura de madeira." } });
        control.close(0);
      },
    );

    await orchestrator.send(master.id, "Crie a textura do baú");
    await idle(master.id);

    const [masterRun, childRun] = launcher.requests;
    expect(masterRun.cli).toBe("claude");
    expect(argAfter(masterRun.args, "--permission-mode")).toBe("auto");
    expect(argAfter(masterRun.args, "--allowedTools")).toBe("mcp__head-bots");
    expect(argAfter(masterRun.args, "--append-system-prompt")).toContain("Texturas");
    expect(masterRun.env?.CLAUDE_CONFIG_DIR).toBe(path.join(home, ".head-terminal", "claude-profiles", "default"));
    expect(masterRun.stdin).toBe("Crie a textura do baú");
    expect(masterRun.cwd).toBe(project);

    expect(argAfter(masterRun.args, "--effort")).toBe("high");
    expect(childRun.cli).toBe("codex");
    expect(argAfter(childRun.args, "-c")).toBe("model_reasoning_effort=ultra");
    expect(childRun.args).toEqual(expect.arrayContaining(["exec", "--json", "--approve-for-me", "-"]));
    expect(childRun.stdin).toContain("Você gera texturas PBR.");
    expect(childRun.stdin).toContain("Textura de madeira do baú");
    expect(childRun.stdin).toContain(path.join(project, "assets", "madeira.png"));

    const copied = path.join(project, "assets", "madeira.png");
    expect(await readFile(copied, "utf8")).toBe("png-bytes");
    expect(toolResult).toContain("concluída");
    expect(toolResult).toContain(copied);

    const state = await orchestrator.getState();
    const conversation = state.conversations[master.id];
    expect(conversation.agentSessionId).toBe("aaaaaaaa-0000-4000-8000-000000000001");
    expect(conversation.items.map((item) => item.kind)).toEqual(["user", "delegation", "assistant"]);
    const task = Object.values(state.tasks)[0];
    expect(task).toMatchObject({ status: "done", botName: "Texturas", result: "Gerei a textura de madeira." });
    expect(task.files).toEqual([{ path: copied, kind: "image" }]);
    expect(task.steps).toContain("gerando imagem");

    // Only files a task produced can be read back.
    expect((await orchestrator.readPreview(copied))?.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(await orchestrator.readPreview(path.join(project, "outro.png"))).toBeNull();

    // The next message resumes the same conversation.
    launcher.queue((_request, control) => {
      control.line({ type: "result", is_error: false, result: "ok" });
      control.close(0);
    });
    await orchestrator.send(master.id, "Valeu");
    await idle(master.id);
    expect(argAfter(launcher.requests[2].args, "--resume")).toBe("aaaaaaaa-0000-4000-8000-000000000001");
  });

  it("stops a master's turn", async () => {
    await orchestrator.saveBot(master);
    launcher.queue(() => undefined); // never closes on its own
    await orchestrator.send(master.id, "um");
    await orchestrator.stop(master.id);
    await idle(master.id);
    const items = (await orchestrator.getState()).conversations[master.id].items;
    expect(items.at(-1)).toMatchObject({ kind: "notice", text: "Interrompido." });
  });

  it("keeps one team per project folder, outside the folder", async () => {
    const other = path.join(root, "outro-projeto");
    await mkdir(other);
    let state = await orchestrator.addProject(project);
    // Another spelling of the same folder is the same project.
    state = await orchestrator.addProject(`${project}${path.sep}`);
    expect(state.projects.map((item) => item.path)).toEqual([project]);
    state = await orchestrator.addProject(other);
    expect(state.projects.map((item) => item.name)).toEqual(["outro-projeto", "projeto"]);
    await expect(orchestrator.addProject(path.join(root, "nao-existe"))).rejects.toThrow(/Pasta/);

    await orchestrator.saveBot(master);
    await orchestrator.saveBot(texturas);
    await orchestrator.saveBot({ ...master, id: "44444444-4444-4444-8444-444444444444", name: "Outro", cwd: other });
    state = await orchestrator.removeProject(project);
    expect(state.projects.map((item) => item.path)).toEqual([other]);
    expect(state.bots.map((bot) => bot.name)).toEqual(["Outro"]);
    // The folder itself is never touched.
    expect((await stat(project)).isDirectory()).toBe(true);
  });

  it("brings the projects of masters saved before projects existed", async () => {
    await orchestrator.dispose();
    await mkdir(path.join(userData, "bots"), { recursive: true });
    await writeFile(
      path.join(userData, "bots", "bots.v1.json"),
      JSON.stringify({ version: 1, bots: [{ ...master, cwd: `${project}${path.sep}` }, texturas], conversations: {}, tasks: {} }),
    );
    orchestrator = create();
    const state = await orchestrator.getState();
    expect(state.projects).toEqual([{ path: project, name: "projeto", addedAt: 1 }]);
    expect(state.bots[0].cwd).toBe(project);
  });

  it("keeps an image the master gave no path for out of the project", async () => {
    await orchestrator.saveBot(master);
    await orchestrator.saveBot(texturas);
    launcher.queue(
      async (request, control) => {
        await rpc(argAfter(request.args, "--mcp-config"), "tools/call", {
          name: "delegate_task",
          arguments: { bot: "Texturas", task: "Um ícone" },
        });
        control.line({ type: "result", is_error: false, result: "ok" });
        control.close(0);
      },
      async (request, control) => {
        expect(request.stdin).toContain("não copie para dentro do projeto");
        const thread = "01a2747d-dec6-79c2-aedd-31fb6b5995c1";
        control.line({ type: "thread.started", thread_id: thread });
        const dir = path.join(home, ".codex", "generated_images", thread);
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, "exec-9.png"), "png");
        control.line({ type: "item.completed", item: { type: "agent_message", text: "Gerei." } });
        control.close(0);
      },
    );
    await orchestrator.send(master.id, "ícone");
    await idle(master.id);
    const [task] = Object.values((await orchestrator.getState()).tasks);
    expect(task.files).toHaveLength(1);
    expect(task.files[0].path.startsWith(path.join(userData, "bots", "outputs", task.id))).toBe(true);
    expect(await readFile(task.files[0].path, "utf8")).toBe("png");
    expect(await readdir(project)).toEqual([]);
  });

  it("marks login failures of the master and of a child with their account", async () => {
    await orchestrator.saveBot(master);
    await orchestrator.saveBot(texturas);
    const expired = "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again";
    launcher.queue(
      async (request, control) => {
        const call = await rpc(argAfter(request.args, "--mcp-config"), "tools/call", {
          name: "delegate_task",
          arguments: { bot: "Texturas", task: "x" },
        });
        expect(call.result.content[0].text).toContain("sem login");
        control.line({ type: "assistant", message: { content: [{ type: "text", text: expired }] } });
        control.line({ type: "result", is_error: true, result: expired });
        control.close(1);
      },
      (_request, control) => {
        control.line({ type: "error", message: "unexpected status 401 Unauthorized" });
        control.close(1);
      },
    );
    await orchestrator.send(master.id, "oi");
    await idle(master.id);
    const state = await orchestrator.getState();
    const items = state.conversations[master.id].items;
    // The failure is shown once, as the error, not also as Claude's message.
    expect(items.filter((item) => "text" in item && item.text === expired)).toHaveLength(1);
    expect(items.at(-1)).toMatchObject({ kind: "error", auth: { engine: "claude", accountId: "default" } });
    expect(Object.values(state.tasks)[0]).toMatchObject({
      status: "error",
      authRequired: { engine: "codex", accountId: "default" },
    });
  });

  it("talks to a child directly, on its own engine, and shows what it generated", async () => {
    await orchestrator.saveBot(master);
    await orchestrator.saveBot({ ...texturas, model: "gpt-6.3-astra", effort: "high" });
    const thread = "01a2747d-dec6-79c2-aedd-31fb6b5995c2";
    launcher.queue(async (request, control) => {
      control.line({ type: "thread.started", thread_id: thread });
      const dir = path.join(home, ".codex", "generated_images", thread);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "exec-1.png"), "png");
      control.line({ type: "item.completed", item: { type: "agent_message", text: "Aqui está a textura." } });
      control.close(0);
    });
    await orchestrator.send(texturas.id, "uma textura de grama");
    await idle(texturas.id);

    const [run] = launcher.requests;
    expect(run.cli).toBe("codex");
    expect(run.cwd).toBe(project);
    expect(argAfter(run.args, "--model")).toBe("gpt-6.3-astra");
    expect(argAfter(run.args, "-c")).toBe("model_reasoning_effort=high");
    // The bot's brief opens a new thread; the user's words come after it.
    expect(run.stdin).toContain("Você gera texturas PBR.");
    expect(run.stdin.endsWith("uma textura de grama")).toBe(true);

    const conversation = (await orchestrator.getState()).conversations[texturas.id];
    expect(conversation.botId).toBe(texturas.id);
    expect(conversation.agentSessionId).toBe(thread);
    expect(conversation.items.map((item) => item.kind)).toEqual(["user", "assistant", "files"]);
    const files = conversation.items[2];
    expect(files.kind === "files" && files.files[0].kind).toBe("image");
    expect(await orchestrator.readPreview(files.kind === "files" ? files.files[0].path : "")).not.toBeNull();

    // The next message continues the same Codex thread, without the brief.
    launcher.queue((_request, control) => {
      control.line({ type: "item.completed", item: { type: "agent_message", text: "Feito." } });
      control.close(0);
    });
    await orchestrator.send(texturas.id, "mais escura");
    await idle(texturas.id);
    const second = launcher.requests[1];
    expect(second.args).toEqual(expect.arrayContaining(["resume", thread]));
    expect(second.stdin).toBe("mais escura");
  });

  it("lets the master build its team with models the accounts offer", async () => {
    await orchestrator.saveBot(master);
    await writeFile(
      path.join(home, ".codex", "models_cache.json"),
      JSON.stringify({
        models: [{
          slug: "gpt-6.3-astra",
          display_name: "GPT-6.3-Astra",
          visibility: "list",
          supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
        }],
      }),
    );
    await orchestrator.setClaudeProfiles([{ id: "default", name: "Pessoal" }]);
    const answers: string[] = [];
    launcher.queue(async (request, control) => {
      const config = argAfter(request.args, "--mcp-config");
      const call = async (name: string, args: Record<string, unknown>) => {
        const reply = await rpc(config, "tools/call", { name, arguments: args });
        answers.push(`${reply.result.isError ? "ERRO " : ""}${reply.result.content[0].text}`);
      };
      await call("list_bot_options", {});
      await call("create_bot", { name: "Arte", engine: "codex", model: "gpt-6.3-astra", effort: "high", instructions: "Gera arte." });
      await call("create_bot", { name: "Lógica", engine: "claude", account: "pessoal", model: "opus", effort: "xhigh", instructions: "Código." });
      await call("create_bot", { name: "Ruim", engine: "codex", model: "gpt-9", instructions: "x" });
      await call("create_bot", { name: "Ruim", engine: "codex", effort: "ultra", instructions: "x" });
      await call("update_bot", { bot: "arte", effort: "low" });
      control.line({ type: "result", is_error: false, result: "ok" });
      control.close(0);
    });
    await orchestrator.send(master.id, "cria dois bots");
    await idle(master.id);

    expect(answers[0]).toContain("Pessoal (id default)");
    expect(answers[0]).toContain("gpt-6.3-astra (GPT-6.3-Astra) — raciocínio: low, high");
    expect(answers[1]).toContain("Bot Arte criado (Codex · GPT-6.3-Astra · Alto)");
    expect(answers[2]).toContain("Bot Lógica criado (Claude Code · Opus 5.5 · Muito alto)");
    expect(answers[3]).toMatch(/^ERRO Modelo "gpt-9" não existe/);
    expect(answers[4]).toMatch(/^ERRO O modelo .* aceita raciocínio: low, high/);
    expect(answers[5]).toContain("Bot Arte ajustado (Codex · GPT-6.3-Astra · Baixo)");

    const state = await orchestrator.getState();
    expect(state.bots.filter((bot) => bot.parentId === master.id).map((bot) => [bot.name, bot.engine, bot.model, bot.effort])).toEqual([
      ["Arte", "codex", "gpt-6.3-astra", "low"],
      ["Lógica", "claude", "opus", "xhigh"],
    ]);
    const notices = state.conversations[master.id].items.filter((item) => item.kind === "notice");
    expect(notices.map((item) => ("text" in item ? item.text : ""))).toEqual([
      "Diretor criou o bot Arte (Codex · GPT-6.3-Astra · Alto).",
      "Diretor criou o bot Lógica (Claude Code · Opus 5.5 · Muito alto).",
      "Diretor ajustou o bot Arte (Codex · GPT-6.3-Astra · Baixo).",
    ]);
  });

  it("hands a message sent mid-turn to the master at its next step, and shows the task live in the child's chat", async () => {
    await orchestrator.saveBot(master);
    await orchestrator.saveBot(texturas);
    let releaseChild: () => void = () => undefined;
    const childMayEnd = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    let waiting: () => void = () => undefined;
    const masterWaits = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    let waitAnswer = "";
    let afterStep: any = null;
    let atStop: any = null;
    let owedAnswer = "";
    launcher.queue(
      async (request, control) => {
        const config = argAfter(request.args, "--mcp-config");
        const settings = argAfter(request.args, "--settings");
        await rpc(config, "tools/call", {
          name: "delegate_task",
          arguments: { bot: "Texturas", task: "Textura de pedra", wait: false },
        });
        waiting();
        const wait = await rpc(config, "tools/call", { name: "wait_for_tasks", arguments: { timeout_seconds: 60 } });
        waitAnswer = wait.result.content[0].text;
        afterStep = await hook(settings, "PostToolUse");
        atStop = await hook(settings, "Stop");
        // Back to waiting without a word to the user: held to answer first.
        const owed = await rpc(config, "tools/call", { name: "wait_for_tasks", arguments: {} });
        owedAnswer = owed.result.content[0].text;
        control.line({ type: "assistant", message: { content: [{ type: "text", text: "Anotado: tons de cinza." }] } });
        releaseChild();
        await rpc(config, "tools/call", { name: "wait_for_tasks", arguments: {} });
        control.line({ type: "result", is_error: false, result: "ok" });
        control.close(0);
      },
      async (_request, control) => {
        control.line({ type: "item.started", item: { type: "command_execution", command: "ls" } });
        control.line({ type: "item.completed", item: { type: "agent_message", text: "Comecei a textura." } });
        await childMayEnd;
        control.line({ type: "item.completed", item: { type: "agent_message", text: "Textura pronta." } });
        control.close(0);
      },
    );

    await orchestrator.send(master.id, "faça a textura");
    await masterWaits;
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Busy: queued, not refused.
    await orchestrator.send(master.id, "e use tons de cinza");
    let items = (await orchestrator.getState()).conversations[master.id].items;
    expect(items.at(-1)).toMatchObject({ kind: "user", text: "e use tons de cinza" });
    await idle(master.id);

    // The wait ended at once, and the next step carried the message.
    expect(waitAnswer).toContain("chegou mensagem nova");
    expect(afterStep.hookSpecificOutput.additionalContext).toContain("e use tons de cinza");
    expect(atStop).toEqual({});
    expect(owedAnswer).toContain("Antes de esperar");
    expect(owedAnswer).toContain('"e use tons de cinza"');
    expect(owedAnswer).toContain("Texturas — ainda trabalhando");
    const state = await orchestrator.getState();
    items = state.conversations[master.id].items;
    expect(items.find((item) => item.kind === "user" && item.text === "e use tons de cinza")).toMatchObject({ pending: false });
    // Delivered mid-turn: no extra turn was started for it.
    expect(launcher.requests.filter((request) => request.cli === "claude")).toHaveLength(1);

    // The child's chat shows the task and its work, live.
    const child = state.conversations[texturas.id].items;
    const [task] = Object.values(state.tasks);
    expect(child[0]).toMatchObject({ kind: "delegation", taskId: task.id });
    expect(child.slice(1).map((item) => item.kind)).toEqual(["step", "assistant", "assistant"]);
    expect(child.slice(1).every((item) => "taskId" in item && item.taskId === task.id)).toBe(true);
  });

  it("keeps a master's turn going when the user wrote just as it was ending", async () => {
    await orchestrator.saveBot(master);
    let mayEnd: () => void = () => undefined;
    const ending = new Promise<void>((resolve) => {
      mayEnd = resolve;
    });
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let atStop: any = null;
    launcher.queue(async (request, control) => {
      started();
      await ending;
      atStop = await hook(argAfter(request.args, "--settings"), "Stop");
      control.line({ type: "result", is_error: false, result: "ok" });
      control.close(0);
    });
    await orchestrator.send(master.id, "um");
    await running;
    await orchestrator.send(master.id, "mais uma coisa");
    mayEnd();
    await idle(master.id);
    expect(atStop.decision).toBe("block");
    expect(atStop.reason).toContain("mais uma coisa");
  });

  it("runs a message sent to a busy child as its next turn", async () => {
    await orchestrator.saveBot(master);
    await orchestrator.saveBot(texturas);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    launcher.queue(
      async (_request, control) => {
        control.line({ type: "thread.started", thread_id: "01a2747d-dec6-79c2-aedd-31fb6b5995c9" });
        await gate;
        control.line({ type: "item.completed", item: { type: "agent_message", text: "primeira" } });
        control.close(0);
      },
      (_request, control) => {
        control.line({ type: "item.completed", item: { type: "agent_message", text: "segunda" } });
        control.close(0);
      },
    );
    await orchestrator.send(texturas.id, "a");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await orchestrator.send(texturas.id, "b");
    expect((await orchestrator.getState()).conversations[texturas.id].items.at(-1)).toMatchObject({ pending: true });
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await idle(texturas.id);
    expect(launcher.requests).toHaveLength(2);
    expect(launcher.requests[1].stdin).toBe("b");
    expect(launcher.requests[1].args).toEqual(expect.arrayContaining(["resume", "01a2747d-dec6-79c2-aedd-31fb6b5995c9"]));
    const items = (await orchestrator.getState()).conversations[texturas.id].items;
    expect(items.map((item) => item.kind)).toEqual(["user", "user", "assistant", "assistant"]);
    expect(items[1]).toMatchObject({ text: "b", pending: false });
  });

  it("tells what a task and its master are doing while the bot thinks", async () => {
    await orchestrator.saveBot(master);
    await orchestrator.saveBot({ ...texturas, engine: "claude", accountId: "default", name: "Modelagem" });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let seenWhileWaiting: unknown[] = [];
    launcher.queue(
      async (request, control) => {
        expect(request.args).toContain("--include-partial-messages");
        const config = argAfter(request.args, "--mcp-config");
        const delegated = rpc(config, "tools/call", { name: "delegate_task", arguments: { bot: "Modelagem", task: "um cubo" } });
        await new Promise((resolve) => setTimeout(resolve, 60));
        seenWhileWaiting = events.filter((event) => event.type === "activity");
        release();
        await delegated;
        control.line({ type: "result", is_error: false, result: "ok" });
        control.close(0);
      },
      async (_request, control) => {
        control.line({ type: "system", subtype: "thinking_tokens", estimated_tokens: 300 });
        await gate;
        control.line({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "Write" } } });
        control.line({ type: "assistant", message: { content: [{ type: "text", text: "Feito." }] } });
        control.close(0);
      },
    );
    events.length = 0;
    await orchestrator.send(master.id, "faça um cubo");
    await idle(master.id);

    const [task] = Object.values((await orchestrator.getState()).tasks);
    const texts = (filter: (event: Extract<BotsEvent, { type: "activity" }>) => boolean) =>
      (seenWhileWaiting as Array<Extract<BotsEvent, { type: "activity" }>>).filter(filter).map((event) => event.activity?.text);
    expect(texts((event) => event.taskId === task.id)).toContain("pensando… 300 tokens");
    expect(texts((event) => event.botId === master.id)).toContain("acompanhando Modelagem");
    // Over: no stale activity is left on screen.
    const ends = events.filter((event): event is Extract<BotsEvent, { type: "activity" }> => event.type === "activity");
    expect(ends.filter((event) => event.taskId === task.id).at(-1)?.activity).toBeNull();
    expect(ends.filter((event) => event.botId === master.id).at(-1)?.activity).toBeNull();
    const state = await orchestrator.getState();
    expect(state.tasks[task.id].activity).toBeUndefined();
    expect(state.conversations[master.id].activity).toBeUndefined();
  });

  it("lets the master open things in the viewer and look at a page", async () => {
    await orchestrator.dispose();
    const opened: unknown[] = [];
    const captures: Array<[string | undefined, number]> = [];
    orchestrator = new BotOrchestrator({
      userDataPath: userData,
      homeDir: home,
      launcher: launcher as unknown as AgentProcessLauncher,
      openPath: async () => undefined,
      revealPath: () => undefined,
      env: {},
      preview: {
        capturesDir: path.join(userData, "previews", "captures"),
        requestOpen: (request) => opened.push(request),
        captureFor: async (urlContains, settleMs) => {
          captures.push([urlContains, settleMs]);
          return urlContains === "nada" ? null : { path: "C:\\cap.png", url: "http://127.0.0.1:5173/", title: "Jogo" };
        },
      },
    });
    await orchestrator.saveBot(master);
    await mkdir(path.join(project, "models"));
    await writeFile(path.join(project, "models", "cubo.obj"), "v 0 0 0");
    const answers: string[] = [];
    launcher.queue(async (request, control) => {
      expect(argAfter(request.args, "--add-dir")).toBe(path.join(userData, "previews", "captures"));
      const config = argAfter(request.args, "--mcp-config");
      const tools = await rpc(config, "tools/list");
      expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toEqual(
        expect.arrayContaining(["open_preview", "capture_preview"]),
      );
      const call = async (name: string, args: Record<string, unknown>) => {
        const reply = await rpc(config, "tools/call", { name, arguments: args });
        answers.push(`${reply.result.isError ? "ERRO " : ""}${reply.result.content[0].text}`);
      };
      await call("open_preview", { url: "http://127.0.0.1:5173", title: "Jogo" });
      await call("open_preview", { path: "models/cubo.obj" });
      await call("open_preview", { url: "file:///C:/Windows/win.ini" });
      await call("open_preview", { path: "models/nada.obj" });
      await call("capture_preview", { url_contains: "5173", wait_seconds: 1 });
      await call("capture_preview", { url_contains: "nada" });
      control.line({ type: "result", is_error: false, result: "ok" });
      control.close(0);
    });
    await orchestrator.send(master.id, "mostra o jogo");
    await idle(master.id);

    expect(opened).toEqual([
      { source: { kind: "url", url: "http://127.0.0.1:5173/" }, requestedBy: "Diretor", title: "Jogo" },
      { source: { kind: "file", path: path.join(project, "models", "cubo.obj") }, requestedBy: "Diretor" },
    ]);
    expect(answers[2]).toMatch(/^ERRO Só páginas http/u);
    expect(answers[3]).toMatch(/^ERRO Arquivo não encontrado/u);
    expect(answers[4]).toContain("Use a ferramenta Read");
    expect(answers[5]).toMatch(/^ERRO Nenhuma aba de navegador/u);
    expect(captures).toEqual([["5173", 1_000], ["nada", 2_000]]);
  });

  it("lets the user watch a bot think, write and run, live in its chat", async () => {
    await orchestrator.saveBot(master);
    await orchestrator.saveBot({ ...texturas, engine: "claude", accountId: "default", name: "Modelagem" });
    const stream = (event: unknown) => ({ type: "stream_event", event });
    launcher.queue(
      async (request, control) => {
        await rpc(argAfter(request.args, "--mcp-config"), "tools/call", {
          name: "delegate_task",
          arguments: { bot: "Modelagem", task: "um cubo" },
        });
        control.line({ type: "result", is_error: false, result: "ok" });
        control.close(0);
      },
      async (request, control) => {
        // Thinking summaries are on for every Claude run.
        const settings = JSON.parse(await readFile(argAfter(request.args, "--settings"), "utf8"));
        expect(settings).toEqual({ showThinkingSummaries: true });
        control.line(stream({ type: "content_block_start", content_block: { type: "thinking" } }));
        // A real stretch of thinking lasts seconds: past the stream window.
        await new Promise((resolve) => setTimeout(resolve, 300));
        control.line(stream({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Planning the cube." } }));
        await new Promise((resolve) => setTimeout(resolve, 300));
        control.line(stream({ type: "content_block_stop" }));
        control.line(stream({ type: "content_block_start", content_block: { type: "tool_use", id: "b1", name: "Bash" } }));
        control.line(stream({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"command":"python cubo.py"}' } }));
        control.line(stream({ type: "content_block_stop" }));
        // The command runs for a while before its output comes back.
        await new Promise((resolve) => setTimeout(resolve, 300));
        control.line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", content: "8 vértices\nok" }] } });
        control.line({ type: "assistant", message: { content: [{ type: "text", text: "Feito." }] } });
        control.close(0);
      },
    );
    events.length = 0;
    await orchestrator.send(master.id, "faça um cubo");
    await idle(master.id);

    const state = await orchestrator.getState();
    const [task] = Object.values(state.tasks);
    const child = state.conversations[texturas.id].items.filter((item) => "taskId" in item && item.taskId === task.id);
    // (The step of the command comes from Claude's whole message, which this
    // stand-in does not send; the stream alone gives thought and output.)
    expect(child.map((item) => item.kind)).toEqual(["delegation", "thought", "output", "assistant"]);
    expect(child[1]).toMatchObject({ text: "Planning the cube." });
    expect(child[2]).toMatchObject({ text: "8 vértices\nok", label: "python cubo.py", exitCode: 0 });
    // The live view saw the thought and the command, with their content.
    const live = events.filter((event): event is Extract<BotsEvent, { type: "activity" }> => event.type === "activity" && event.taskId === task.id);
    expect(live.some((event) => event.activity?.phase === "thinking" && event.activity.detail === "Planning the cube.")).toBe(true);
    expect(live.some((event) => event.activity?.phase === "running" && event.activity.detail === "python cubo.py")).toBe(true);
    expect(live.at(-1)?.activity).toBeNull();
  });

  it("starts no delegation once the master was stopped", async () => {
    await orchestrator.saveBot(master);
    await orchestrator.saveBot(texturas);
    let configPath = "";
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    launcher.queue(async (request) => {
      configPath = argAfter(request.args, "--mcp-config");
      started();
      await released;
    });
    await orchestrator.send(master.id, "um");
    // The master's process is up (not a fixed delay: under load it may
    // take longer than any guess).
    await running;
    await orchestrator.stop(master.id);
    // A delegate_task that was still in flight when Stop was clicked.
    const late = await rpc(configPath, "tools/call", {
      name: "delegate_task",
      arguments: { bot: "Texturas", task: "tarde demais" },
    });
    release();
    expect(late.result.isError).toBe(true);
    expect(launcher.requests).toHaveLength(1);
    expect(Object.keys((await orchestrator.getState()).tasks)).toEqual([]);
  });

  it("opens only media; other files are only revealed", async () => {
    await expect(orchestrator.openPath(path.join(project, "build.bat"))).rejects.toThrow(/nenhum bot/);
  });

  it("refuses a master whose folder is gone, and a Claude account never logged in", async () => {
    await expect(orchestrator.saveBot({ ...master, cwd: path.join(root, "nada") })).rejects.toThrow(/Pasta/);
    await orchestrator.saveBot({ ...master, accountId: "33333333-3333-4333-8333-333333333333" });
    await expect(orchestrator.send(master.id, "oi")).rejects.toThrow(/faça login/);
  });

  it("deletes a master with its children and keeps the team across restarts", async () => {
    await orchestrator.saveBot(master);
    await orchestrator.saveBot(texturas);
    await orchestrator.dispose();

    orchestrator = create();
    expect((await orchestrator.getState()).bots.map((bot) => bot.name)).toEqual(["Diretor", "Texturas"]);
    const state = await orchestrator.deleteBot(master.id);
    expect(state.bots).toEqual([]);
    expect(events.some((event) => event.type === "state")).toBe(true);
    await orchestrator.dispose();
    expect(JSON.parse(await readFile(path.join(userData, "bots", "bots.v1.json"), "utf8")).bots).toEqual([]);
  });

  it("guards the MCP endpoint with its token", async () => {
    await orchestrator.saveBot(master);
    launcher.queue(async (request, control) => {
      const config = JSON.parse(await readFile(argAfter(request.args, "--mcp-config"), "utf8"));
      const url = config.mcpServers["head-bots"].url;
      const anonymous = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      control.line({ type: "result", is_error: false, result: String(anonymous.status) });
      control.close(0);
    });
    await orchestrator.send(master.id, "oi");
    await idle(master.id);
    const items = (await orchestrator.getState()).conversations[master.id].items;
    expect(items.at(-1)).toMatchObject({ kind: "assistant", text: "401" });
    expect((await stat(path.join(userData, "bots", "mcp", `${master.id}.json`))).isFile()).toBe(true);
  });
});
