import { mkdtemp, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { BotsState } from "../../../src/types/bots";
import { AgentProcessLauncher } from "./agent-process";
import { BotOrchestrator } from "./bot-orchestrator";

/**
 * The real thing: real `claude` and `codex` on the accounts this machine is
 * logged in to, the real MCP server, a throwaway project. Costs a few cents
 * of quota and a few minutes, so it only runs on demand:
 *
 *   HT_BOTS_LIVE=<claude profile id> npx vitest run \
 *     --config electron/services/vitest.config.ts bot-orchestrator.live
 */
const profile = process.env.HT_BOTS_LIVE;

/** Until the master, its quick lines and its tasks have been still for a
 * few seconds: a finished task wakes the master ~1.5 s later. */
async function quiet(orchestrator: BotOrchestrator, masterId: string, deadline: number): Promise<BotsState> {
  let state = await orchestrator.getState();
  let calm = 0;
  while (Date.now() < deadline && calm < 3) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    state = await orchestrator.getState();
    const conversation = state.conversations[masterId];
    const busy = conversation?.running
      || (conversation?.quickReplies ?? 0) > 0
      || Object.values(state.tasks).some((task) => task.status === "running");
    calm = busy ? 0 : calm + 1;
  }
  return state;
}

describe.skipIf(!profile)("BotOrchestrator (live CLIs)", () => {
  it("a Claude master delegates an image to Codex and a file to Claude, in parallel", async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), "bots-live-project-"));
    const userData = await mkdtemp(path.join(os.tmpdir(), "bots-live-ud-"));
    const home = os.homedir();
    const orchestrator = new BotOrchestrator({
      userDataPath: userData,
      homeDir: home,
      launcher: new AgentProcessLauncher({ homeDir: home }),
      openPath: async () => undefined,
      revealPath: () => undefined,
    });
    orchestrator.onEvent((event) => {
      if (event.type === "task") {
        console.log(`[task ${event.task.id}] ${event.task.botName} ${event.task.status} ${event.task.steps.at(-1) ?? ""}`);
      }
    });
    const masterId = "aaaaaaaa-1111-4111-8111-000000000001";
    await orchestrator.saveBot({
      id: masterId, name: "Diretor", parentId: null, engine: "claude", accountId: profile,
      model: "haiku", instructions: "", permission: "auto", cwd: project, createdAt: 1,
    });
    await orchestrator.saveBot({
      id: "aaaaaaaa-1111-4111-8111-000000000002", name: "Texturas", parentId: masterId, engine: "codex",
      accountId: "default", model: "", permission: "auto", createdAt: 2,
      instructions: "Você gera texturas de jogo com a ferramenta nativa de geração de imagem. Seja rápido: uma imagem só, sem iterar.",
    });
    await orchestrator.saveBot({
      id: "aaaaaaaa-1111-4111-8111-000000000003", name: "Escritor", parentId: masterId, engine: "claude",
      accountId: profile, model: "haiku", permission: "auto", createdAt: 3,
      instructions: "Você escreve arquivos de texto no projeto.",
    });

    await orchestrator.send(
      masterId,
      "Delegue em paralelo: (1) ao bot Texturas: gere uma textura simples de madeira, quadrada, e salve em assets/madeira.png; (2) ao bot Escritor: crie o arquivo notas.txt contendo a frase 'olá bots'. Quando terminarem, responda com os caminhos.",
    );
    const state = await quiet(orchestrator, masterId, Date.now() + 14 * 60_000);
    for (const item of state.conversations[masterId].items) {
      console.log(`[${item.kind}]`, "text" in item ? item.text : item.kind === "delegation" ? item.taskId : JSON.stringify(item.files));
    }
    for (const task of Object.values(state.tasks)) {
      console.log(JSON.stringify({ ...task, task: task.task.slice(0, 120) }, null, 1));
    }
    await orchestrator.dispose();

    expect(Object.values(state.tasks).map((task) => task.status).sort()).toEqual(["done", "done"]);
    expect((await stat(path.join(project, "notas.txt"))).isFile()).toBe(true);
    expect((await stat(path.join(project, "assets", "madeira.png"))).size).toBeGreaterThan(1_000);
  }, 15 * 60_000);

  it("a master builds its own team, and a child answers directly on Codex", async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), "bots-live-project-"));
    const userData = await mkdtemp(path.join(os.tmpdir(), "bots-live-ud-"));
    const home = os.homedir();
    const orchestrator = new BotOrchestrator({
      userDataPath: userData,
      homeDir: home,
      launcher: new AgentProcessLauncher({ homeDir: home }),
      openPath: async () => undefined,
      revealPath: () => undefined,
    });
    await orchestrator.setClaudeProfiles([{ id: profile as string, name: "Pessoal" }]);
    const masterId = "aaaaaaaa-1111-4111-8111-000000000010";
    await orchestrator.saveBot({
      id: masterId, name: "Diretor", parentId: null, engine: "claude", accountId: profile,
      model: "haiku", instructions: "", permission: "auto", cwd: project, createdAt: 1,
    });
    const idle = async (id: string) => {
      const deadline = Date.now() + 8 * 60_000;
      let state = await orchestrator.getState();
      while (state.conversations[id]?.running && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        state = await orchestrator.getState();
      }
      return state;
    };

    await orchestrator.send(
      masterId,
      "Crie dois bots: 'Pixel', no Codex, para gerar texturas, com raciocínio high; e 'Coder', no Claude Code com o modelo sonnet e raciocínio medium, para escrever código. Não delegue nada, só crie e me diga o que criou.",
    );
    let state = await idle(masterId);
    for (const item of state.conversations[masterId].items) {
      console.log(`[${item.kind}]`, "text" in item ? item.text.slice(0, 300) : "");
    }
    const team = state.bots.filter((bot) => bot.parentId === masterId);
    console.log(JSON.stringify(team.map(({ name, engine, model, effort }) => ({ name, engine, model, effort }))));
    const pixel = team.find((bot) => bot.name === "Pixel");
    const coder = team.find((bot) => bot.name === "Coder");
    expect(pixel).toMatchObject({ engine: "codex", effort: "high" });
    expect(coder).toMatchObject({ engine: "claude", model: "sonnet", effort: "medium" });

    await orchestrator.send(pixel!.id, "Responda apenas: OK, sou o Pixel.");
    state = await idle(pixel!.id);
    const items = state.conversations[pixel!.id].items;
    console.log(items.map((item) => `[${item.kind}] ${"text" in item ? item.text : ""}`).join("\n"));
    expect(items.some((item) => item.kind === "assistant" && /pixel/iu.test(item.text))).toBe(true);
    await orchestrator.dispose();
  }, 15 * 60_000);

  it("a 3D request uses modeling and texturing in parallel, and takes a new instruction mid-turn", async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), "bots-live-project-"));
    const userData = await mkdtemp(path.join(os.tmpdir(), "bots-live-ud-"));
    const home = os.homedir();
    const orchestrator = new BotOrchestrator({
      userDataPath: userData,
      homeDir: home,
      launcher: new AgentProcessLauncher({ homeDir: home }),
      openPath: async () => undefined,
      revealPath: () => undefined,
    });
    const masterId = "aaaaaaaa-1111-4111-8111-000000000020";
    await orchestrator.saveBot({
      id: masterId, name: "Diretor", parentId: null, engine: "claude", accountId: profile,
      model: process.env.HT_BOTS_LIVE_MASTER_MODEL ?? "sonnet", instructions: "", permission: "auto", cwd: project, createdAt: 1,
    });
    await orchestrator.saveBot({
      id: "aaaaaaaa-1111-4111-8111-000000000021", name: "Modelagem", parentId: masterId, engine: "claude",
      accountId: profile, model: "haiku", permission: "auto", createdAt: 2,
      instructions: "Você faz a modelagem 3D: escreve malhas low poly em .obj (vértices, faces e coordenadas UV) direto no arquivo pedido.",
    });
    await orchestrator.saveBot({
      id: "aaaaaaaa-1111-4111-8111-000000000022", name: "Texturas", parentId: masterId, engine: "codex",
      accountId: "default", model: "", effort: "low", permission: "auto", createdAt: 3,
      instructions: "Você gera texturas com a ferramenta nativa de geração de imagem. Uma imagem só, sem iterar.",
    });

    await orchestrator.send(
      masterId,
      "Crie do zero um personagem 3D simples low poly: a modelagem em models/personagem.obj e a textura em textures/personagem.png.",
    );
    // Steer as soon as the team is working.
    const steerBy = Date.now() + 4 * 60_000;
    let state = await orchestrator.getState();
    while (Object.keys(state.tasks).length === 0 && Date.now() < steerBy) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      state = await orchestrator.getState();
    }
    const runningAtSteer = state.conversations[masterId]?.running;
    await orchestrator.send(masterId, "Também crie um README.md curto na raiz explicando os dois arquivos.");

    state = await quiet(orchestrator, masterId, Date.now() + 12 * 60_000);
    const items = state.conversations[masterId].items;
    const report = {
      runningAtSteer,
      items: items.map((item) => `[${item.kind}${"pending" in item ? ` pending=${item.pending}` : ""}] ${"text" in item ? item.text.slice(0, 160) : "taskId" in item ? item.taskId : ""}`),
      tasks: Object.values(state.tasks).map((task) => ({ bot: task.botName, status: task.status, start: task.startedAt, end: task.finishedAt, files: task.files.map((file) => file.path), error: task.error })),
      childItems: Object.fromEntries(Object.values(state.conversations).filter((c) => c.botId !== masterId).map((c) => [c.botId, c.items.map((item) => item.kind)])),
    };
    await writeFile(path.join(os.tmpdir(), "bots-live-3d-report.json"), JSON.stringify(report, null, 2));
    await orchestrator.dispose();

    const tasks = Object.values(state.tasks);
    const modeling = tasks.find((task) => task.botName === "Modelagem");
    const texturing = tasks.find((task) => task.botName === "Texturas");
    expect(modeling?.status).toBe("done");
    expect(texturing?.status).toBe("done");
    // Both ran at the same time.
    expect(Math.max(modeling!.startedAt, texturing!.startedAt)).toBeLessThan(Math.min(modeling!.finishedAt!, texturing!.finishedAt!));
    expect(items.find((item) => item.kind === "user" && item.text.startsWith("Também crie"))).toMatchObject({ pending: false });
    expect((await stat(path.join(project, "models", "personagem.obj"))).isFile()).toBe(true);
    expect((await stat(path.join(project, "textures", "personagem.png"))).isFile()).toBe(true);
    expect((await stat(path.join(project, "README.md"))).isFile()).toBe(true);
  }, 16 * 60_000);
});
