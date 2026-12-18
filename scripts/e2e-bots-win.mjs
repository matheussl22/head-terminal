#!/usr/bin/env node
// Windows E2E of the Bots view: drives the real dev app (npm run dev) through
// CDP like a user would — real mouse clicks at the element's centre (after
// checking nothing covers it), real key presses, text typed with
// Input.insertText. Store/API access is only for reading state and for the
// preconditions the UI cannot automate (a project folder comes from a native
// dialog; the live teams are built with saveBot).
//
//   node --experimental-websocket scripts/e2e-bots-win.mjs [--only=<ids>] [--force-alongside]
//
// Scenarios (ids for --only, comma-separated):
//   ui            Bots view through the UI, no LLM.
//   team          live: a master builds a team.
//   parallel      live: two children work at the same time, live log, image.
//   steer         live: a message sent mid-turn is queued, then delivered; a
//                 question mid-work is answered within a minute.
//   watch         live: a delegated task can be followed as it runs.
//   liveview      live: an Opus/high child's live view — team-live on the
//                 master, bot-live (thought, code, command) sampled every
//                 500 ms, the longest silence on screen, thought/output items.
//   preview       viewer dock, no LLM: browser tab on a local test server,
//                 _blank → new tab, back/forward/reload, capture, Ctrl+click
//                 on a terminal link, image/text/3D model files, resize,
//                 toggle keeps tabs, switching views with the dock open.
//   preview-bots  viewer dock from a bot's file, no LLM: the bots' saved state
//                 is written before boot with a finished task and its image.
//   preview-live  live: the master opens a page in the viewer, captures it and
//                 says the square's colour.
//
// Run from the repo root (spawnDev runs `npm run dev` in the cwd). With the
// user's dev app open on the same worktree, run from a mirror folder instead
// (its own .vite): Vite then takes the next free port and the script checks
// the renderer really comes from this run's Vite. --force-alongside skips the
// "a dev app of this folder is already open" guard.
//
// Env:
//   HT_BOTS_E2E_PROFILE        Claude profile id (folder under
//                              ~/.head-terminal/claude-profiles). Without it the
//                              live scenarios (team, parallel, steer, watch) are skipped.
//   HT_BOTS_E2E_PROFILE_NAME   name shown for that profile (default "E2E Bots").
//   HT_BOTS_E2E_MASTER_MODEL   master's model (default "sonnet").
//   HT_BOTS_E2E_PERMISSION     auto | edits | full for the live bots (default auto).
//   HEAD_TERMINAL_E2E_CDP      CDP port (default 9351, not the harness's 9339).
//
// Isolation: every scenario boots its own app on a fresh userData
// (<out>/<scenario>/user-data) with its own project folder
// (<out>/<scenario>/project). Bot names are unique per project, and every
// project comes with its "Master"; parallel and steer both need
// "Modelagem"/"Texturas" by name (the prompts say so); a fresh app also means a master still running from one scenario
// cannot leak into the next, and "the panel starts closed" / empty states
// are deterministic. The extra boot (~30–60 s) is small next to the live runs.
//
// Output: %TEMP%\head-terminal-e2e-bots-<timestamp>\ with NN-<scenario>-<step>.png
// screenshots, report.json, debug.log, and per scenario its app.log and the
// project folder (what the bots produced). userData is deleted when the
// scenario passed and kept when it failed.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { readdir, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deflateSync, inflateSync } from "node:zlib";

import {
  PROJECT_DIR,
  connectRenderer,
  evaluate,
  makeDebug,
  powershell,
  spawnDev,
  stopApp,
  waitForPtySpawn,
} from "./e2e-win-harness.mjs";

// ─── Configuration ──────────────────────────────────────────────────────────

const SCENARIOS = ["ui", "team", "parallel", "steer", "watch", "liveview", "preview", "preview-bots", "preview-live"];
const LIVE = new Set(["team", "parallel", "steer", "watch", "liveview", "preview-live"]);

/** Its own CDP port (not the harness's 9339), so it can run next to the
 * other E2E scripts and next to the user's dev app. */
const PORT = process.env.HEAD_TERMINAL_E2E_CDP ?? "9351";
/** Skips the "another dev app of this folder is open" guard. */
const FORCE_ALONGSIDE = process.argv.includes("--force-alongside");

const PROFILE_ID = process.env.HT_BOTS_E2E_PROFILE?.trim() || null;
const PROFILE_NAME = process.env.HT_BOTS_E2E_PROFILE_NAME?.trim() || "E2E Bots";
const MASTER_MODEL = process.env.HT_BOTS_E2E_MASTER_MODEL?.trim() || "sonnet";
const PERMISSION = process.env.HT_BOTS_E2E_PERMISSION?.trim() || "auto";

const TEAM_TIMEOUT_MS = 6 * 60_000;
const PARALLEL_TIMEOUT_MS = 12 * 60_000;
const STEER_TIMEOUT_MS = 10 * 60_000;

const TEAM_PROMPT =
  "Crie um time de bots para criar um modelo 3D de personagem de forma eficiente. Só crie os bots, não delegue nada ainda.";
const PARALLEL_PROMPT =
  "Crie do zero um personagem 3D simples low poly: a modelagem (arquivo .obj em models/) e a textura (PNG em textures/). Use o time em paralelo.";
const STEER_FIRST = "Delegue ao Texturas uma textura de pedra (textures/pedra.png) e espere.";
const STEER_SECOND = "Também peça ao Modelagem um cubo em models/cubo.obj.";
const STEER_NEEDLE = "models/cubo.obj";
/** Asked while the master works: it must answer within a minute, mid-task. */
const STEER_QUESTION = "o que está acontecendo agora?";

const LIVEVIEW_PROMPT =
  "Delegue ao Modelagem: escrever um script Python models/gerar_heroi.py que gera um personagem low poly em models/heroi.obj (com UVs) e rodá-lo. Espere ele terminar.";
const LIVEVIEW_MODELAGEM_INSTRUCTIONS = [
  "Você faz modelagem 3D procedural.",
  "Escreva um script Python (sem dependências externas) que gera o modelo e grava um Wavefront .obj com vértices, coordenadas de textura (vt) e faces em models/;",
  "rode o script e confira que o .obj existe. No fim, responda com os caminhos dos arquivos.",
].join(" ");

const MODELAGEM_INSTRUCTIONS = [
  "Você faz modelagem 3D procedural.",
  "Gere a geometria escrevendo um script (Python ou Node, sem dependências externas) que grava um arquivo Wavefront .obj em models/, rode o script e confira que o arquivo existe.",
  "Low poly, poucos vértices. No fim, responda com o caminho do arquivo.",
].join(" ");
const TEXTURAS_INSTRUCTIONS = [
  "Você cria texturas.",
  "Gere a imagem com a sua ferramenta de geração de imagem e salve como PNG em textures/ no projeto.",
  "No fim, responda com o caminho do arquivo.",
].join(" ");

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** Every data-testid of the Bots contract; each scenario reports which of
 * its contracts' ids it never saw. */
const BOTS_CONTRACT = [
  "view-switch-terminals", "view-switch-bots",
  "project-picker", "project-option", "project-open",
  "bot-row", "new-child", "bot-row-routine",
  "schedule-add", "schedule-editor", "schedule-title", "schedule-prompt", "schedule-kind-daily", "schedule-save",
  "schedule-card", "schedule-toggle", "schedule-delete", "chat-routines", "chat-suggestion",
  "bot-chat", "chat-item", "task-card", "task-card-bot", "chat-file",
  "composer-input", "composer-send", "composer-mic", "chat-stop", "chat-new",
  "model-picker", "model-picker-effort", "model-picker-option",
  "bot-panel", "bot-panel-toggle", "bot-panel-close",
  "editor-name", "editor-engine", "editor-instructions", "editor-save", "editor-delete",
  "usage-panel", "usage-account", "bot-usage",
  "task-activity", "bot-activity",
];

/** The viewer dock (src/types/preview.ts, src/components/preview/). Never
 * clicked: preview-devtools (opens a window) and preview-external (the
 * user's own browser). */
const PREVIEW_CONTRACT = [
  "preview-dock", "preview-toggle", "preview-resize", "preview-close", "preview-new-tab",
  "preview-tab", "preview-tab-close",
  "preview-address", "preview-back", "preview-forward", "preview-reload", "preview-devtools",
  "preview-external", "preview-webview",
  "preview-image", "preview-video", "preview-audio", "preview-text", "preview-error",
  "preview-model", "preview-model-texture", "preview-model-wireframe",
  "preview-follow", "preview-gallery", "preview-gallery-item", "bot-preview-toggle",
];

/** The live view of a working bot (src/types/bots.ts: BotActivity phase,
 * detail, file, tokens; chat items thought and output). */
const LIVEVIEW_CONTRACT = [
  "bot-row", "bot-chat", "chat-item", "task-card",
  "bot-live", "bot-live-thought", "bot-live-code", "bot-live-command",
  "team-live", "team-live-row",
];

const SCENARIO_CONTRACT = {
  liveview: LIVEVIEW_CONTRACT,
  ui: BOTS_CONTRACT,
  team: BOTS_CONTRACT,
  parallel: BOTS_CONTRACT,
  steer: BOTS_CONTRACT,
  watch: BOTS_CONTRACT,
  // The gallery and the chat's own toggle are preview-bots' business.
  preview: PREVIEW_CONTRACT.filter((testid) => !["preview-gallery-item", "bot-preview-toggle"].includes(testid)),
  "preview-bots": [
    "view-switch-bots", "bot-row", "bot-chat", "task-card", "chat-item", "chat-file",
    "preview-dock", "preview-toggle", "preview-tab", "preview-image",
    "preview-follow", "preview-gallery", "preview-gallery-item", "bot-preview-toggle",
  ],
  "preview-live": [
    "bot-row", "bot-chat", "chat-item", "composer-input", "composer-send", "bot-activity",
    "preview-dock", "preview-tab", "preview-webview", "preview-model",
  ],
};

const STAMP = new Date().toISOString().replace(/[-:]/gu, "").replace("T", "-").slice(0, 15);
const OUT = join(tmpdir(), `head-terminal-e2e-bots-${STAMP}`);
mkdirSync(OUT, { recursive: true });
const debug = makeDebug(join(OUT, "debug.log"));

const report = {
  startedAt: new Date().toISOString(),
  finishedAt: null,
  outDir: OUT,
  repo: PROJECT_DIR,
  node: process.version,
  cdpPort: PORT,
  env: {
    profile: PROFILE_ID,
    profileName: PROFILE_ID ? PROFILE_NAME : null,
    masterModel: MASTER_MODEL,
    permission: PERMISSION,
  },
  scenarios: [],
};

let shotCounter = 0;
/** The app running right now, so Ctrl+C can still stop it. */
let currentApp = null;

// ─── Small helpers ──────────────────────────────────────────────────────────

function parseOnly(argv = process.argv.slice(2)) {
  const flag = argv.find((arg) => arg.startsWith("--only="));
  if (!flag) return null;
  const ids = flag.slice("--only=".length).split(",").map((id) => id.trim()).filter(Boolean);
  return ids.length > 0 ? ids : null;
}

function fmtMs(ms) {
  if (!Number.isFinite(ms)) return "-";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}s`;
}

function slug(text) {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 48);
}

function normPath(value) {
  return String(value ?? "").replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
}

/** An assertion failure: never retried by the polling loops. */
function fatal(message) {
  const error = new Error(message);
  error.fatal = true;
  return error;
}

async function withTimeout(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what}: timeout ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A testid spec the page understands: `T("bot-row", { botId })` →
 * [data-testid="bot-row"][data-bot-id="…"]. `opts`: within, text, visible, index. */
function T(testid, attrs = {}, opts = {}) {
  const spec = { testid };
  const mapped = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined) continue;
    const name = key.startsWith("data-") || key.startsWith("aria-")
      ? key
      : `data-${key.replace(/[A-Z]/gu, (m) => `-${m.toLowerCase()}`)}`;
    mapped[name] = value;
  }
  if (Object.keys(mapped).length > 0) spec.attrs = mapped;
  return { ...spec, ...opts };
}

const S = (spec) => JSON.stringify(spec);

function describe(spec) {
  let text = `[data-testid=${spec.testid}]`;
  for (const [key, value] of Object.entries(spec.attrs ?? {})) {
    text += value === true ? `[${key}]` : `[${key}=${value}]`;
  }
  if (spec.text) text += ` com texto "${spec.text}"`;
  if (spec.within) text += ` dentro de ${describe(spec.within)}`;
  return text;
}

// In-page helpers, prepended to every evaluation (survives reloads). No
// backticks or `${` in here: it is pasted into template literals.
const PRELUDE = String.raw`
  const __text = (el) => ((el && el.textContent) || "").replace(/\s+/g, " ").trim();
  const __attrOk = (el, attrs) => !attrs || Object.entries(attrs).every(([name, want]) => {
    const got = el.getAttribute(name);
    if (want === null) return got === null;
    if (want === true) return got !== null;
    return got === String(want);
  });
  const __visible = (el) => {
    if (!el || !el.isConnected) return false;
    if (el.closest("[inert],[hidden]")) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    if (typeof el.checkVisibility === "function"
      && !el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true })) return false;
    return true;
  };
  const __all = (spec) => {
    const roots = spec.within ? __all(spec.within) : [document];
    const out = [];
    for (const root of roots) {
      for (const el of root.querySelectorAll('[data-testid="' + spec.testid + '"]')) {
        if (out.includes(el) || !__attrOk(el, spec.attrs)) continue;
        if (spec.text && !__text(el).includes(spec.text)) continue;
        if (spec.visible && !__visible(el)) continue;
        out.push(el);
      }
    }
    return out;
  };
  const __one = (spec) => __all(spec)[spec.index || 0] || null;
  const __desc = (el) => {
    if (!el || !el.tagName) return "nada";
    const id = el.getAttribute("data-testid");
    const cls = typeof el.className === "string" && el.className.trim()
      ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
      : "";
    const owner = id ? "" : (el.closest("[data-testid]") ? " em [data-testid=" + el.closest("[data-testid]").getAttribute("data-testid") + "]" : "");
    return el.tagName.toLowerCase() + (id ? "[data-testid=" + id + "]" : "") + cls + owner;
  };
  const __info = (el) => {
    const data = {};
    for (const [key, value] of Object.entries(el.dataset)) if (key !== "testid") data[key] = value;
    return {
      data,
      text: __text(el).slice(0, 70),
      visible: __visible(el),
      disabled: el.disabled === true || el.getAttribute("aria-disabled") === "true",
    };
  };
`;

function wrap(body, isAsync) {
  return isAsync
    ? `(async () => {${PRELUDE}\nreturn await (${body});\n})()`
    : `(() => {${PRELUDE}\nreturn (${body});\n})()`;
}

const DUMP_EXPR = `(() => {
  const groups = {};
  for (const el of document.querySelectorAll("[data-testid]")) {
    const id = el.getAttribute("data-testid");
    const group = groups[id] || (groups[id] = { total: 0, visible: 0, items: [] });
    group.total += 1;
    if (__visible(el)) group.visible += 1;
    if (group.items.length < 8) group.items.push(__info(el));
  }
  return { groups, viewport: [innerWidth, innerHeight], focused: __desc(document.activeElement) };
})()`;

function summarizeDump(dump) {
  if (!dump?.groups) return "(sem dump)";
  const entries = Object.entries(dump.groups);
  if (entries.length === 0) return "nenhum [data-testid] na tela";
  const parts = entries.map(([id, group]) => {
    const details = group.items
      .map((item) => {
        const data = Object.entries(item.data).map(([k, v]) => `${k}=${v}`).join(",");
        const text = ["chat-item", "task-card", "usage-account"].includes(id) && item.text
          ? ` "${item.text.slice(0, 40)}"`
          : "";
        return data || text ? `{${data}${text}${item.visible ? "" : ",oculto"}}` : "";
      })
      .filter(Boolean)
      .join(" ");
    return `${id}×${group.total}(${group.visible} vis.)${details ? ` ${details}` : ""}`;
  });
  const text = parts.join("; ");
  return `${text.length > 3_500 ? `${text.slice(0, 3_500)}…` : text} | viewport=${dump.viewport?.join("x")} foco=${dump.focused}`;
}

/** In-page: is the element visible, enabled, inside the window and the
 * topmost thing at its centre? `arm` also listens for the click to come. */
function clickProbe(visibleSpec, arm) {
  return `(() => {
    const host = __one(${S(visibleSpec)});
    const inner = ${JSON.stringify(visibleSpec.inner ?? null)};
    const el = host && inner ? host.querySelector(inner) || null : host;
    if (!el) return { ok: false, why: host ? "sem " + inner + " dentro" : "não encontrado ou invisível" };
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return { ok: false, why: "desabilitado" };
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    const r = el.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
      return { ok: false, why: "fora da janela", rect: [r.left, r.top, r.width, r.height], viewport: [innerWidth, innerHeight] };
    }
    const hit = document.elementFromPoint(x, y);
    if (!hit || !(hit === el || el.contains(hit))) return { ok: false, why: "coberto por " + __desc(hit) };
    if (${arm ? "true" : "false"}) {
      window.__e2eClickSpec = ${S({ ...visibleSpec, inner: undefined })};
      window.__e2eClickEl = el;
      window.__e2eClickHit = null;
      if (window.__e2eClickListener) document.removeEventListener("click", window.__e2eClickListener, true);
      window.__e2eClickListener = (event) => {
        window.__e2eClickHit = event.target;
        window.__e2eClickOwner = event.target && event.target.closest ? event.target.closest("[data-testid]") : null;
      };
      document.addEventListener("click", window.__e2eClickListener, true);
    }
    return { ok: true, x, y };
  })()`;
}

// ─── Scenario context: evaluation, waits, real input ────────────────────────

function makeCtx({ rec, cdp, dir, logPath, pageId }) {
  const ctx = {
    rec,
    cdp,
    dir,
    logPath,
    pageId,
    projectDir: join(dir, "project"),
    seen: new Set(),
    /** Run when the scenario ends, pass or fail (servers…). */
    cleanup: [],
    /** What the scenario's beforeBoot prepared. */
    seed: null,

    warn(message) {
      rec.warnings.push(message);
      debug(`[${rec.id}] AVISO ${message}`);
    },

    /** A check that fails the scenario at its end but lets the rest run:
     * one broken detail must not hide the steps after it. */
    expect(ok, message) {
      if (ok) return true;
      rec.failures.push(message);
      debug(`[${rec.id}] FALHA (segue) ${message}`);
      return false;
    },

    /** Real key presses, one character at a time (xterm reads keydown and
     * keypress, not Input.insertText). */
    async typeKeys(text) {
      for (const ch of text) {
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, unmodifiedText: ch });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
      }
    },

    async ev(body, awaitPromise = false) {
      return evaluate(cdp, wrap(body, awaitPromise), awaitPromise);
    },

    async state() {
      return ctx.ev("window.headTerminal.bots.getState()", true);
    },

    async dump() {
      const dump = await ctx.ev(DUMP_EXPR);
      for (const id of Object.keys(dump?.groups ?? {})) ctx.seen.add(id);
      return dump;
    },

    async dumpSummary() {
      try {
        const dump = await ctx.dump();
        debug(`[${rec.id}] dump ${JSON.stringify(dump)}`);
        return summarizeDump(dump);
      } catch (error) {
        return `(dump falhou: ${error instanceof Error ? error.message : error})`;
      }
    },

    /** Polls `body` until `predicate`; on timeout throws what it expected,
     * what it saw last and the data-testids on screen. */
    async waitFor(description, body, options = {}) {
      const timeout = options.timeout ?? 15_000;
      const interval = options.interval ?? 200;
      const predicate = options.predicate ?? Boolean;
      const deadline = Date.now() + timeout;
      let last;
      let lastError = null;
      for (;;) {
        try {
          last = await ctx.ev(body, Boolean(options.awaitPromise));
          lastError = null;
          if (predicate(last)) return last;
        } catch (error) {
          lastError = error;
        }
        if (Date.now() >= deadline) break;
        await delay(interval);
      }
      const seen = JSON.stringify(last)?.slice(0, 900) ?? "undefined";
      if (options.quiet) throw fatal(`${description}: viu ${seen}`);
      throw fatal(
        `Esperava: ${description} (timeout ${fmtMs(timeout)}).\n`
        + `Viu: ${seen}${lastError ? ` | erro: ${lastError.message.slice(0, 300)}` : ""}\n`
        + `Tela: ${await ctx.dumpSummary()}`,
      );
    },

    /** Like waitFor but answers instead of throwing. */
    async tryWait(body, options = {}) {
      try {
        return { ok: true, value: await ctx.waitFor("(tentativa)", body, { ...options, quiet: true }) };
      } catch (error) {
        return { ok: false, error };
      }
    },

    async count(spec) {
      return ctx.ev(`__all(${S(spec)}).length`);
    },

    async waitVisible(spec, description, timeout = 10_000) {
      const visible = { ...spec, visible: true };
      return ctx.waitFor(
        description ?? `${describe(spec)} visível`,
        `__all(${S(visible)}).length`,
        { predicate: (n) => n >= 1, timeout },
      );
    },

    async waitGone(spec, description, timeout = 8_000) {
      const visible = { ...spec, visible: true };
      return ctx.waitFor(
        description ?? `${describe(spec)} fora da tela`,
        `__all(${S(visible)}).length`,
        { predicate: (n) => n === 0, timeout },
      );
    },

    /**
     * A real click: waits until the element is visible, enabled, inside the
     * window and not covered (elementFromPoint at its centre), then sends
     * mouse events through CDP and checks the click reached it.
     */
    /** Could a user click it right now? `{ ok, why }`, without waiting. */
    async probeClick(spec) {
      return ctx.ev(clickProbe({ ...spec, visible: true }, false));
    },

    async click(spec, { timeout = 10_000, label } = {}) {
      const visible = { ...spec, visible: true };
      const target = await ctx.waitFor(
        `${label ?? describe(spec)} clicável (visível, habilitado, sem nada por cima)`,
        clickProbe(visible, true),
        { predicate: (value) => value?.ok === true, timeout },
      );
      const { x, y } = target;
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1,
      });
      const landed = await ctx.ev(`(() => {
        const el = window.__e2eClickEl;
        const hit = window.__e2eClickHit;
        document.removeEventListener("click", window.__e2eClickListener, true);
        window.__e2eClickListener = null;
        const owner = window.__e2eClickOwner;
        const same = (node) => node && hit && (node === hit || node.contains(hit) || (owner && node === owner));
        return {
          clicked: Boolean(hit),
          landed: Boolean(same(el) || __all(window.__e2eClickSpec).some(same)),
          hit: hit ? __desc(hit) : null,
        };
      })()`);
      if (!landed.clicked) {
        ctx.warn(`clique real em ${describe(spec)} não gerou evento click; usei el.click()`);
        await ctx.ev(`(() => { const el = __one(${S(visible)}); if (el) el.click(); return Boolean(el); })()`);
      } else if (!landed.landed) {
        throw fatal(`Clique em ${describe(spec)} caiu em ${landed.hit}, não no elemento.\nTela: ${await ctx.dumpSummary()}`);
      }
    },

    /** Clicks the field, selects what is there and types `text` as input. */
    async type(spec, text) {
      await ctx.click(spec);
      const visible = { ...spec, visible: true };
      await ctx.ev(`(() => {
        const el = __one(${S(visible)});
        if (!el) return false;
        el.focus();
        if (typeof el.select === "function") el.select();
        return document.activeElement === el;
      })()`);
      await cdp.send("Input.insertText", { text });
      const typed = await ctx.tryWait(`(__one(${S(visible)}) || {}).value`, {
        predicate: (value) => value === text,
        timeout: 3_000,
      });
      if (!typed.ok) {
        ctx.warn(`Input.insertText não chegou a ${describe(spec)}; usei o setter nativo + evento input`);
        await ctx.ev(`(() => {
          const el = __one(${S(visible)});
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(text)});
          el.dispatchEvent(new Event("input", { bubbles: true }));
          return true;
        })()`);
        await ctx.waitFor(`${describe(spec)} com o texto digitado`, `(__one(${S(visible)}) || {}).value`, {
          predicate: (value) => value === text,
          timeout: 3_000,
        });
      }
    },

    /** A native <select>: there is no way to drive its popup through CDP. */
    async select(spec, value) {
      const visible = { ...spec, visible: true };
      const result = await ctx.ev(`(() => {
        const el = __one(${S(visible)});
        if (!el) return { ok: false, why: "não encontrado" };
        if (!(el instanceof HTMLSelectElement)) return { ok: false, why: "não é um <select>: " + __desc(el) };
        const options = [...el.options].map((o) => ({ value: o.value, label: o.label, disabled: o.disabled }));
        const option = options.find((o) => o.value === ${JSON.stringify(value)});
        if (!option) return { ok: false, why: "opção ausente", options };
        if (option.disabled) return { ok: false, why: "opção desabilitada", options };
        el.focus();
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, options };
      })()`);
      if (!result?.ok) {
        throw fatal(
          `Não consegui escolher "${value}" em ${describe(spec)}: ${result?.why}. Opções: ${JSON.stringify(result?.options ?? [])}`,
        );
      }
      await ctx.waitFor(`${describe(spec)} = "${value}" (o React aceitou a troca)`, `(__one(${S(visible)}) || {}).value`, {
        predicate: (current) => current === value,
        timeout: 3_000,
      });
    },

    async key(key) {
      const KEYS = { Escape: 27, ArrowRight: 39, ArrowLeft: 37, ArrowUp: 38, ArrowDown: 40, Enter: 13 };
      const vk = KEYS[key];
      if (!vk) throw new Error(`tecla sem mapa: ${key}`);
      const base = { key, code: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
      if (key === "Enter") {
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: "\r", unmodifiedText: "\r" });
      } else {
        await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
      }
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    },

    /** Raw mouse at page coordinates; `modifiers`: Alt 1, Ctrl 2, Meta 4, Shift 8. */
    async mouse(type, x, y, { button = "none", buttons = 0, modifiers = 0, clickCount = 0 } = {}) {
      await cdp.send("Input.dispatchMouseEvent", { type, x, y, button, buttons, modifiers, clickCount });
    },

    /** Presses on the element's centre (it must be hittable) and drags it by
     * dx/dy in steps, like a hand would. Returns where it started. */
    async drag(spec, dx, dy, { steps = 12 } = {}) {
      const start = await ctx.waitFor(
        `${describe(spec)} arrastável (visível, sem nada por cima)`,
        clickProbe({ ...spec, visible: true }, false),
        { predicate: (value) => value?.ok === true, timeout: 10_000 },
      );
      const { x, y } = start;
      await ctx.mouse("mouseMoved", x, y);
      await ctx.mouse("mousePressed", x, y, { button: "left", buttons: 1, clickCount: 1 });
      for (let i = 1; i <= steps; i += 1) {
        await ctx.mouse("mouseMoved", Math.round(x + (dx * i) / steps), Math.round(y + (dy * i) / steps), {
          button: "left",
          buttons: 1,
        });
      }
      await ctx.mouse("mouseReleased", x + dx, y + dy, { button: "left", buttons: 0, clickCount: 1 });
      return { x, y };
    },

    /** A PNG of one rectangle of the page (CSS pixels). */
    async cropShot(rect) {
      const clip = {
        x: Math.max(0, rect.x),
        y: Math.max(0, rect.y),
        width: Math.max(1, rect.width),
        height: Math.max(1, rect.height),
        scale: 1,
      };
      const { data } = await withTimeout(
        cdp.send("Page.captureScreenshot", { format: "png", clip }),
        15_000,
        "Page.captureScreenshot (recorte)",
      );
      return Buffer.from(data, "base64");
    },

    /** Saves a PNG the test made among the screenshots. */
    async saveImage(name, bytes) {
      shotCounter += 1;
      const file = join(OUT, `${String(shotCounter).padStart(3, "0")}-${rec.id}-${slug(name)}.png`);
      await writeFile(file, bytes);
      rec.screenshots.push(basename(file));
      return file;
    },

    async shot(name, { dump = true } = {}) {
      shotCounter += 1;
      const file = join(OUT, `${String(shotCounter).padStart(3, "0")}-${rec.id}-${slug(name)}.png`);
      try {
        if (dump) await ctx.dump().catch(() => undefined);
        // Let CSS transitions end (a selection fading out would read as two
        // rows selected); infinite animations (working dots) are not waited.
        await ctx.tryWait(
          `document.getAnimations().filter((a) => typeof CSSTransition !== "undefined" && a instanceof CSSTransition && a.playState === "running").length`,
          { predicate: (n) => n === 0, timeout: 1_000, interval: 50 },
        );
        const { data } = await withTimeout(
          cdp.send("Page.captureScreenshot", { format: "png" }),
          15_000,
          "Page.captureScreenshot",
        );
        await writeFile(file, Buffer.from(data, "base64"));
        rec.screenshots.push(basename(file));
        debug(`[${rec.id}] screenshot ${basename(file)}`);
      } catch (error) {
        ctx.warn(`screenshot "${name}" falhou: ${error instanceof Error ? error.message : error}`);
      }
    },

    async step(name, fn) {
      const started = Date.now();
      const entry = { name, atMs: started - rec.t0, ms: null, ok: null };
      rec.steps.push(entry);
      debug(`[${rec.id}] > ${name}`);
      try {
        const result = await fn();
        entry.ok = true;
        return result;
      } catch (error) {
        entry.ok = false;
        if (error instanceof Error && !error.stepTagged) {
          error.message = `[${name}] ${error.message}`;
          error.stepTagged = true;
        }
        throw error;
      } finally {
        entry.ms = Date.now() - started;
        debug(`[${rec.id}] < ${name} ${entry.ok ? "ok" : "FALHOU"} ${fmtMs(entry.ms)}`);
      }
    },
  };
  return ctx;
}

// ─── App-level building blocks ──────────────────────────────────────────────

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

async function cdpAnswering() {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Only one dev app per folder: two would share its `.vite`. The electron
 * main process runs from the shared node_modules (a junction), so its
 * command line does not name the folder; its renderer/GPU children carry
 * `--app-path="<folder>"`, matched exactly (the -e2e mirror is a different
 * folder from the worktree it copies).
 */
async function assertNoOtherApp() {
  if (await cdpAnswering()) {
    throw fatal(
      `Já há algo respondendo CDP na porta ${PORT} (outro app de E2E aberto?). Feche-o ou use HEAD_TERMINAL_E2E_CDP.`,
    );
  }
  if (FORCE_ALONGSIDE) {
    debug("--force-alongside: sem checar outros electron.exe desta pasta");
    return;
  }
  try {
    const lines = await powershell(
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'electron.exe' } | ForEach-Object { [string]$_.ProcessId + ' ' + $_.CommandLine }",
    );
    const mine = new RegExp(`--app-path="?${escapeRegExp(PROJECT_DIR)}\\\\?(?:"|\\s|$)`, "iu");
    const found = lines.split(/\r?\n/u).filter((line) => mine.test(line));
    if (found.length > 0) {
      throw fatal(
        `Já há um app dev desta pasta aberto (${PROJECT_DIR}; PIDs ${found.map((line) => line.split(" ")[0]).join(", ")}). `
        + "Só um por pasta (compartilham o .vite): feche-o, rode do espelho, ou use --force-alongside.",
      );
    }
  } catch (error) {
    if (error.fatal) throw error;
    debug(`checagem de processos falhou (seguindo): ${error instanceof Error ? error.message : error}`);
  }
}

async function cdpPages() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  const targets = await response.json();
  return targets.filter((target) => target.type === "page");
}

async function cdpPageIds() {
  return (await cdpPages()).map((target) => target.id);
}

/**
 * The renderer must come from this run's own Vite. With the user's dev app
 * on 5173, Vite moves to the next free port and forge hands that one to
 * main; this checks it did, by asking Windows which process listens on the
 * page's port and walking up to the npm we spawned.
 */
async function assertOwnVite(rec, childPid) {
  const page = (await cdpPages())[0];
  rec.counts.rendererUrl = page?.url ?? null;
  let url;
  try {
    url = new URL(page.url);
  } catch {
    return;
  }
  if (url.protocol !== "http:" || !url.port) return;
  // Plain text, not JSON: Windows PowerShell flattens nested arrays.
  const raw = await powershell(
    `$l = (@(Get-NetTCPConnection -State Listen -LocalPort ${Number(url.port)} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess)) -join ',';`
    + " $p = (@(Get-CimInstance Win32_Process | ForEach-Object { '' + $_.ProcessId + ':' + $_.ParentProcessId })) -join ',';"
    + " $l + '|' + $p",
  ).catch((error) => {
    debug(`checagem do Vite falhou (seguindo): ${error.message}`);
    return null;
  });
  if (!raw || !raw.includes("|")) return;
  const [listenerText, procText] = raw.split("|");
  const listeners = listenerText.split(",").filter(Boolean);
  const parent = new Map();
  for (const pair of procText.split(",")) {
    const [pid, ppid] = pair.split(":").map(Number);
    if (pid) parent.set(pid, ppid);
  }
  const descends = (pid) => {
    for (let current = Number(pid), hops = 0; current && hops < 64; hops += 1) {
      if (current === childPid) return true;
      current = parent.get(current);
    }
    return false;
  };
  const owners = [listeners].flat().map(Number).filter(Boolean);
  rec.counts.vite = { port: Number(url.port), owners };
  if (owners.length > 0 && !owners.some(descends)) {
    throw fatal(
      `O renderer carregou de ${url.origin}, mas quem escuta nessa porta (PID ${owners.join(", ")}) não é o Vite deste E2E: `
      + "provavelmente o app dev do usuário. Rode do espelho com o Vite em outra porta.",
    );
  }
}

/** The shells (pwsh, powershell, cmd, bash) running under the app we
 * spawned, by "name#pid". The cmd.exe of npm/forge are among them. */
async function shellsUnder(rootPid) {
  const raw = await powershell(
    "(@(Get-CimInstance Win32_Process | ForEach-Object { '' + $_.ProcessId + ':' + $_.ParentProcessId + ':' + $_.Name })) -join ','",
  );
  const procs = raw.split(",").map((item) => {
    const [pid, ppid, name] = item.split(":");
    return { pid: Number(pid), ppid: Number(ppid), name: name ?? "" };
  });
  const parent = new Map(procs.map((proc) => [proc.pid, proc.ppid]));
  const under = (pid) => {
    for (let current = pid, hops = 0; current && hops < 64; hops += 1) {
      if (current === rootPid) return true;
      current = parent.get(current);
    }
    return false;
  };
  return procs
    .filter((proc) => /^(pwsh|powershell|cmd|bash|wsl)\.exe$/iu.test(proc.name) && under(proc.pid))
    .map((proc) => `${proc.name}#${proc.pid}`);
}

async function waitPortGone(deadlineMs = 15_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline && (await cdpAnswering())) await delay(250);
}

/** Why the renderer may have gone away under the test: a restart (another
 * agent saving a main-process file) or a reload. */
async function diagnoseApp(ctx) {
  const notes = [];
  try {
    const pages = await withTimeout(cdpPageIds(), 3_000, "json/list");
    if (ctx.pageId && !pages.includes(ctx.pageId)) {
      notes.push(`o alvo CDP do renderer mudou (${ctx.pageId} → ${pages.join(",") || "nenhum"}): o app reiniciou no meio`);
    }
  } catch {
    notes.push("CDP não responde: o app caiu ou está reiniciando");
  }
  try {
    const log = await readFile(ctx.logPath, "utf8");
    // Printed once per window (did-finish-load, `once`): a second one is a
    // new window, i.e. the app restarted. A Page.reload does not print it.
    const loads = (log.match(/HEAD_TERMINAL_RENDERER_READY/gu) ?? []).length;
    if (loads > 1) notes.push(`o app abriu a janela ${loads}x: reiniciou no meio`);
    const hmr = log.split(/\r?\n/u).filter((line) => /page reload|hmr update|restarting/iu.test(line));
    if (hmr.length > 0) {
      notes.push(`log do app com reload/HMR (outro agente salvando arquivo?): ${hmr.slice(-4).join(" | ").slice(0, 600)}`);
    }
  } catch {
    // no log yet
  }
  return notes;
}

/** Registers the Claude profile the live bots run on and reloads, so both
 * the renderer and main (startClaudeProfileSync) know it. */
async function installProfile(ctx) {
  if (!PROFILE_ID) throw fatal("HT_BOTS_E2E_PROFILE não definido");
  if (!/^[A-Za-z0-9-]{1,64}$/u.test(PROFILE_ID)) {
    throw fatal(`HT_BOTS_E2E_PROFILE="${PROFILE_ID}" não é um id de perfil válido`);
  }
  const configDir = join(homedir(), ".head-terminal", "claude-profiles", PROFILE_ID);
  if (!existsSync(configDir)) {
    throw fatal(`HT_BOTS_E2E_PROFILE=${PROFILE_ID}: a pasta ${configDir} não existe (perfil sem login?)`);
  }
  ctx.rec.counts.profile = { id: PROFILE_ID, configDir };
  if (PROFILE_ID === "default") return;
  const profiles = JSON.stringify([{ id: PROFILE_ID, name: PROFILE_NAME, configDir }]);
  await ctx.ev(`(() => {
    localStorage.setItem("head-terminal.claude-accounts", ${JSON.stringify(profiles)});
    window.__e2eBeforeReload = true;
    return true;
  })()`);
  await ctx.cdp.send("Page.reload", { ignoreCache: false });
  await ctx.waitFor(
    "renderer recarregado com o perfil Claude no localStorage",
    `!window.__e2eBeforeReload && document.readyState === "complete"
      && Boolean(document.querySelector(".terminal-pane") && document.querySelector(".xterm") && window.headTerminal)`,
    { timeout: 120_000, interval: 400 },
  );
  const ids = await ctx
    .ev(`import("/src/core/claude-accounts.ts").then((m) => m.loadClaudeAccountProfiles().map((p) => p.id))`, true)
    .catch((error) => {
      ctx.warn(`não consegui ler os perfis pelo módulo: ${error.message}`);
      return null;
    });
  if (ids && !ids.includes(PROFILE_ID)) {
    throw fatal(`Depois do reload o app não lista o perfil ${PROFILE_ID}; perfis: ${JSON.stringify(ids)}`);
  }
}

async function addProjectApi(ctx, dir) {
  await mkdir(dir, { recursive: true });
  const state = await ctx.ev(`window.headTerminal.bots.addProject(${JSON.stringify(dir)})`, true);
  const projects = state?.projects ?? [];
  const project = projects.find((item) => normPath(item.path) === normPath(dir))
    ?? (projects.length === 1 ? projects[0] : null);
  if (!project) {
    throw fatal(`addProject(${dir}) não devolveu o projeto. projects=${JSON.stringify(projects)}`);
  }
  ctx.rec.counts.project = project.path;
  return project;
}

async function saveBotApi(ctx, bot) {
  const result = await ctx.ev(
    `window.headTerminal.bots.saveBot(${JSON.stringify(bot)}).then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error: String((error && error.message) || error) }),
    )`,
    true,
  );
  if (!result?.ok) throw fatal(`saveBot("${bot.name}") recusado: ${result?.error}`);
}

async function openBotsView(ctx) {
  await ctx.click(T("view-switch-bots"));
  await ctx.waitFor(
    "visão Bots ativa (view-switch-bots selecionada)",
    `(() => {
      const tab = __one(${S(T("view-switch-bots"))});
      return {
        selected: Boolean(tab && (tab.getAttribute("aria-selected") === "true" || /active/.test(tab.className))),
        mode: localStorage.getItem("head-terminal.view-mode"),
        terminalsParked: Boolean(document.querySelector("[inert] .terminal-pane")),
      };
    })()`,
    { predicate: (value) => value.selected || value.mode === "bots", timeout: 10_000 },
  );
}

async function openTerminalsView(ctx) {
  await ctx.click(T("view-switch-terminals"));
  await ctx.waitFor(
    "visão Terminais ativa (pane do terminal visível e não estacionado)",
    `__visible(document.querySelector(".session-workspace--visible .terminal-pane") || document.querySelector(".terminal-pane"))`,
    { timeout: 10_000 },
  );
}

async function panelOpen(ctx) {
  return (await ctx.count(T("bot-panel", {}, { visible: true }))) > 0;
}

async function closePanelIfOpen(ctx) {
  if (await panelOpen(ctx)) {
    await ctx.click(T("bot-panel-close"));
    await ctx.waitGone(T("bot-panel"), "bot-panel fechado depois de bot-panel-close");
  }
}

async function selectBotRow(ctx, botId, name) {
  await closePanelIfOpen(ctx);
  await ctx.click(T("bot-row", { botId }), { label: `bot-row de ${name ?? botId}` });
  await ctx.waitVisible(T("bot-chat", { botId }), `bot-chat[data-bot-id=${botId}] (${name ?? "bot"}) na tela`);
  await ctx.waitFor(
    `bot-row de ${name ?? botId} com data-selected=true`,
    `(__one(${S(T("bot-row", { botId }, { visible: true }))}) || { getAttribute: () => null }).getAttribute("data-selected")`,
    { predicate: (value) => value === "true", timeout: 5_000 },
  );
}

/** The editor, through the UI: "+ bot" on a master, name, engine/account,
 * optional model and instructions, "Salvar". (Masters are not created by
 * hand: every project comes with one — see projectMaster.) */
async function createBotViaUi(ctx, { parentId, name, engineValue = null, model = null, instructions = null }) {
  await closePanelIfOpen(ctx);
  await ctx.click(T("new-child", { masterId: parentId }), { label: `new-child do master ${parentId}` });
  const panel = T("bot-panel", {}, { visible: true });
  await ctx.waitVisible(T("editor-name", {}, { within: panel }), "bot-panel aberto com o editor (editor-name)");
  await ctx.type(T("editor-name", {}, { within: panel }), name);
  if (engineValue) await ctx.select(T("editor-engine", {}, { within: panel }), engineValue);
  if (instructions) await ctx.type(T("editor-instructions", {}, { within: panel }), instructions);
  if (model) {
    const picker = T("model-picker", {}, { within: panel });
    await ctx.click(picker, { label: "model-picker do editor" });
    const option = T("model-picker-option", { model }, { visible: true });
    const found = await ctx.tryWait(`__all(${S(option)}).length`, { predicate: (n) => n >= 1, timeout: 8_000 });
    if (found.ok) {
      await ctx.click(option);
    } else {
      ctx.warn(`model-picker-option[data-model=${model}] não apareceu no editor; o modelo vai pela API`);
    }
    // Picking may or may not close the popover; close it if it stayed, so
    // it does not cover editor-save.
    if ((await ctx.count(T("model-picker-option", {}, { visible: true }))) > 0) {
      await ctx.click(picker, { label: "model-picker do editor (fechar)" });
      await ctx.waitGone(T("model-picker-option"), "seletor de modelo do editor fechado").catch((error) => {
        ctx.warn(`seletor do editor não fechou ao clicar de novo: ${error.message.split("\n")[0]}`);
      });
    }
  }
  await ctx.click(T("editor-save", {}, { within: panel }));
  const saved = await ctx.waitFor(
    `bot "${name}" salvo pelo editor-save (no estado do main)`,
    `window.headTerminal.bots.getState().then((s) => {
      const bot = s.bots.find((b) => b.name === ${JSON.stringify(name)}) || null;
      const alert = document.querySelector('[data-testid="bot-panel"] [role="alert"]');
      return { bot, alert: alert ? __text(alert) : null };
    })`,
    { awaitPromise: true, predicate: (value) => Boolean(value?.bot), timeout: 15_000 },
  );
  await ctx.waitVisible(T("bot-row", { botId: saved.bot.id }), `bot-row de "${name}" na árvore`);
  return saved.bot;
}

/** The master main makes for every project it opens, once it is in the
 * tree. */
async function projectMaster(ctx, projectPath) {
  const mine = (bot) => normPath(bot.cwd || "") === normPath(projectPath);
  const masters = await ctx.waitFor(
    `o master padrão do projeto ${projectPath} no estado`,
    `window.headTerminal.bots.getState().then((s) => s.bots.filter((b) => b.parentId === null))`,
    { awaitPromise: true, predicate: (list) => Array.isArray(list) && list.some(mine), timeout: 15_000 },
  );
  const found = masters.find(mine);
  await ctx.waitVisible(T("bot-row", { botId: found.id }), `bot-row do master padrão ("${found.name}")`);
  return found;
}

async function sendMessage(ctx, botId, text) {
  const chat = T("bot-chat", { botId }, { visible: true });
  await ctx.type(T("composer-input", {}, { within: chat }), text);
  await ctx.click(T("composer-send", {}, { within: chat }), { label: "composer-send" });
  const needle = text.slice(0, 40);
  await ctx.waitVisible(
    T("chat-item", { kind: "user" }, { within: chat, text: needle }),
    `a mensagem "${needle}…" no chat como chat-item[data-kind=user]`,
    15_000,
  );
  const left = await ctx.ev(`(__one(${S(T("composer-input", {}, { within: chat }))}) || {}).value`);
  if (left) ctx.warn(`o composer não esvaziou depois de enviar (ficou "${String(left).slice(0, 40)}")`);
}

// The active pane's xterm: through the registry (Vite serves the same module
// the app imported), else by walking the React fiber like e2e-fit-guard.
const TERMINAL_SIZE = `(async () => {
  let t = null, paneId = null, source = null, err = null;
  try {
    const sm = await import("/src/core/session-manager.ts");
    const reg = await import("/src/core/terminal-registry.ts");
    paneId = sm.useSessionStore.getState().activePaneId;
    const handle = paneId ? reg.getTerminal(paneId) : undefined;
    if (handle && handle.terminal) { t = handle.terminal; source = "registry"; }
  } catch (error) { err = String((error && error.message) || error); }
  if (!t) {
    const pane = document.querySelector(".session-workspace--visible .terminal-pane") || document.querySelector(".terminal-pane");
    const key = pane ? Object.keys(pane).find((name) => name.startsWith("__reactFiber$")) : null;
    let fiber = key ? pane[key] : null;
    while (fiber && !t) {
      let hook = fiber.memoizedState;
      while (hook) {
        const s = hook.memoizedState;
        if (s && typeof s === "object" && s.terminal && s.fitAddon) { t = s.terminal; source = "fiber"; break; }
        hook = hook.next;
      }
      fiber = fiber.return;
    }
  }
  if (!t) return { error: err || "nenhum terminal encontrado" };
  if (!t.__e2eResizeHooked) {
    t.__e2eResizeHooked = true;
    t.onResize((size) => {
      (window.__e2eTermResizes = window.__e2eTermResizes || []).push({
        cols: size.cols, rows: size.rows, at: Date.now(), mode: localStorage.getItem("head-terminal.view-mode"),
      });
    });
  }
  return { paneId, source, cols: t.cols, rows: t.rows };
})()`;

async function terminalBaseline(ctx) {
  let previous = null;
  let stable = 0;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const size = await ctx.ev(TERMINAL_SIZE, true);
    if (size?.error) throw fatal(`Não achei o terminal ativo: ${size.error}`);
    stable = previous && previous.cols === size.cols && previous.rows === size.rows ? stable + 1 : 0;
    previous = size;
    if (stable >= 5) break;
    await delay(200);
  }
  await ctx.ev("(window.__e2eTermResizes = [], true)");
  debug(`[${ctx.rec.id}] terminal base ${JSON.stringify(previous)}`);
  return previous;
}

/** Watches the terminal for 1.5 s: same cols/rows as the baseline and no
 * resize event since it was taken. */
async function assertTerminalUnchanged(ctx, base, label) {
  const end = Date.now() + 1_500;
  const samples = [];
  while (Date.now() < end) {
    const size = await ctx.ev(TERMINAL_SIZE, true);
    samples.push(size);
    if (size?.cols !== base.cols || size?.rows !== base.rows) {
      throw fatal(
        `Mudar de visão mudou o tamanho do terminal (${label}): era ${base.cols}x${base.rows}, ficou ${size?.cols}x${size?.rows}. `
        + `Eventos de resize: ${JSON.stringify(await ctx.ev("window.__e2eTermResizes || []"))}`,
      );
    }
    await delay(150);
  }
  const resizes = await ctx.ev("window.__e2eTermResizes || []");
  if (resizes.length > 0) {
    throw fatal(
      `O terminal recebeu ${resizes.length} resize(s) desde a medida inicial (${label}), mesmo voltando a ${base.cols}x${base.rows}: ${JSON.stringify(resizes)}`,
    );
  }
  if (samples[0]?.paneId && base.paneId && samples[0].paneId !== base.paneId) {
    ctx.warn(`o pane ativo mudou de ${base.paneId} para ${samples[0].paneId} (${label})`);
  }
  return { label, cols: base.cols, rows: base.rows, samples: samples.length };
}

function tasksOf(state, masterId) {
  return Object.values(state?.tasks ?? {}).filter((task) => task.masterId === masterId);
}

function taskLine(task) {
  const end = task.finishedAt ?? Date.now();
  return `${task.botName}:${task.status}(${fmtMs(end - task.startedAt)}${task.error ? `, erro: ${task.error.slice(0, 120)}` : ""})`;
}

function lastAssistantText(state, botId) {
  const items = state?.conversations?.[botId]?.items ?? [];
  const last = [...items].reverse().find((item) => item.kind === "assistant" || item.kind === "error");
  return last ? `${last.kind}: ${last.text.slice(0, 300)}` : "(nada)";
}

function overlappingPairs(tasks) {
  const now = Date.now();
  const pairs = [];
  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      const a = tasks[i];
      const b = tasks[j];
      if (a.botId === b.botId) continue;
      const overlap = Math.min(a.finishedAt ?? now, b.finishedAt ?? now) - Math.max(a.startedAt, b.startedAt);
      if (overlap > 0) pairs.push({ a: a.botName, b: b.botName, overlapMs: overlap });
    }
  }
  return pairs;
}

/** The live team the parallel and steer scenarios start from (API: these
 * are preconditions, not what is under test). */
async function setupTeam(ctx) {
  await installProfile(ctx);
  const accounts = await ctx.ev("window.headTerminal.bots.getAccounts()", true);
  ctx.rec.counts.codex = accounts?.codex ?? null;
  if (!accounts?.codex?.available) {
    throw fatal(`Codex sem login (~/.codex/auth.json): getAccounts() = ${JSON.stringify(accounts)}`);
  }
  const project = await addProjectApi(ctx, ctx.projectDir);
  const now = Date.now();
  const master = {
    id: randomUUID(), name: "Diretor", parentId: null, engine: "claude", accountId: PROFILE_ID,
    model: MASTER_MODEL, instructions: "", permission: PERMISSION, cwd: project.path, createdAt: now,
  };
  const modelagem = {
    id: randomUUID(), name: "Modelagem", parentId: master.id, engine: "claude", accountId: PROFILE_ID,
    model: "haiku", instructions: MODELAGEM_INSTRUCTIONS, permission: PERMISSION, createdAt: now + 1,
  };
  const texturas = {
    id: randomUUID(), name: "Texturas", parentId: master.id, engine: "codex", accountId: "default",
    model: "", effort: "low", instructions: TEXTURAS_INSTRUCTIONS, permission: PERMISSION, createdAt: now + 2,
  };
  for (const bot of [master, modelagem, texturas]) await saveBotApi(ctx, bot);
  ctx.rec.counts.team = Object.fromEntries(
    [master, modelagem, texturas].map((bot) => [bot.name, { id: bot.id, engine: bot.engine, model: bot.model, effort: bot.effort ?? "" }]),
  );
  return { project, master, modelagem, texturas };
}

/** Opens Bots on a team built through the API: every row shows, the panel
 * starts closed (nothing ever opened it in this profile), the master's chat
 * is on screen. */
async function openTeamOnMaster(ctx, team) {
  await openBotsView(ctx);
  for (const bot of [team.master, team.modelagem, team.texturas].filter(Boolean)) {
    await ctx.waitVisible(T("bot-row", { botId: bot.id }), `bot-row de ${bot.name} na árvore`);
  }
  if ((await ctx.count(T("bot-panel"))) > 0) {
    throw fatal("Abrindo Bots num time pronto, o bot-panel já estava no DOM: o painel devia começar fechado");
  }
  await selectBotRow(ctx, team.master.id, team.master.name);
}

const WATCH_PROMPT =
  "Delegue ao Modelagem: um personagem low poly em models/heroi.obj com UVs. Espere ele terminar.";
const WATCH_MODELAGEM_INSTRUCTIONS = [
  "Você faz modelagem 3D.",
  "Escreva arquivos Wavefront .obj em models/ com vértices (v), coordenadas de textura (vt) e faces (f);",
  "gere por script quando ajudar e confira no fim que o arquivo existe.",
].join(" ");

/** The watch scenario's team: a master and one Claude child on high
 * reasoning, so its task runs long enough to be followed. */
async function setupWatchTeam(ctx) {
  await installProfile(ctx);
  const project = await addProjectApi(ctx, ctx.projectDir);
  const now = Date.now();
  const master = {
    id: randomUUID(), name: "Diretor", parentId: null, engine: "claude", accountId: PROFILE_ID,
    model: MASTER_MODEL, instructions: "", permission: PERMISSION, cwd: project.path, createdAt: now,
  };
  const modelagem = {
    id: randomUUID(), name: "Modelagem", parentId: master.id, engine: "claude", accountId: PROFILE_ID,
    model: "sonnet", effort: "high", instructions: WATCH_MODELAGEM_INSTRUCTIONS, permission: PERMISSION,
    createdAt: now + 1,
  };
  for (const bot of [master, modelagem]) await saveBotApi(ctx, bot);
  ctx.rec.counts.team = Object.fromEntries(
    [master, modelagem].map((bot) => [bot.name, { id: bot.id, engine: bot.engine, model: bot.model, effort: bot.effort ?? "" }]),
  );
  return { project, master, modelagem };
}

/** Activity text without clocks ("12s", "1:05"), so a ticking timer does
 * not count as the activity changing. */
function normActivity(text) {
  if (!text) return "";
  return text
    .replace(/\s*·\s*(?:\d+h\d{2}m|\d+m\d{2}s|\d+s)\s*$/u, "")
    .replace(/\b\d+:\d{2}(?::\d{2})?\b/gu, "#")
    .replace(/\b(?:\d+h\d{2}m|\d+m\d{2}s)\b/gu, "#")
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:ms|s|seg|min|m|h)\b/giu, "#")
    .replace(/\s+/gu, " ")
    .trim();
}

function countChanges(values) {
  let changes = 0;
  let previous = null;
  for (const value of values) {
    if (!value) continue;
    if (previous !== null && value !== previous) changes += 1;
    previous = value;
  }
  return changes;
}

/** Screenshots every `everyMs` until stopped (watch-01, watch-02…). */
function startPeriodicShots(ctx, prefix, everyMs) {
  let count = 0;
  let chain = Promise.resolve();
  const timer = setInterval(() => {
    count += 1;
    const name = `${prefix}-${String(count).padStart(2, "0")}`;
    chain = chain.then(() => ctx.shot(name, { dump: false })).catch(() => undefined);
  }, everyMs);
  return async () => {
    clearInterval(timer);
    await chain;
  };
}

// ─── Scenarios ──────────────────────────────────────────────────────────────

async function scenarioUi(ctx) {
  const { rec } = ctx;
  const base = await ctx.step("medir o terminal (Terminais)", () => terminalBaseline(ctx));
  rec.counts.terminal = { cols: base.cols, rows: base.rows, source: base.source };
  const checks = [];

  await ctx.step("abrir Bots", async () => {
    await openBotsView(ctx);
    checks.push(await assertTerminalUnchanged(ctx, base, "Terminais → Bots"));
    await ctx.shot("bots-sem-projeto");
  });

  const project = await ctx.step("abrir projeto (addProject) e escolher no project-picker", async () => {
    const added = await addProjectApi(ctx, ctx.projectDir);
    await ctx.waitVisible(T("project-picker"), "project-picker depois de addProject");
    await ctx.click(T("project-picker"));
    const options = await ctx.waitFor(
      `project-option com data-path=${added.path}`,
      `__all(${S(T("project-option", {}, { visible: true }))}).map((el) => el.getAttribute("data-path"))`,
      { predicate: (paths) => Array.isArray(paths) && paths.some((path) => normPath(path) === normPath(added.path)) },
    );
    rec.counts.projectOptions = options.length;
    await ctx.waitVisible(T("project-open"), "project-open (Abrir pasta…) no menu do projeto");
    await ctx.shot("menu-de-projetos");
    await ctx.click(T("project-option", { path: options.find((path) => normPath(path) === normPath(added.path)) }));
    await ctx.waitGone(T("project-option"), "menu de projetos fechado depois de escolher");
    return added;
  });

  const accounts = await ctx.ev("window.headTerminal.bots.getAccounts()", true);
  const codexAvailable = accounts?.codex?.available === true;
  rec.counts.codexAvailable = codexAvailable;

  const master = await ctx.step("o projeto já vem com o master", async () => {
    const found = await projectMaster(ctx, project.path);
    if (found.name !== "Master" || found.engine !== "claude") {
      throw fatal(`O master padrão veio como ${found.name}/${found.engine}; esperava Master/claude`);
    }
    if ((await ctx.count(T("new-master"))) > 0) throw fatal("Ainda há um botão new-master: o master é criado sozinho");
    await ctx.waitVisible(T("bot-chat", { botId: found.id }), "bot-chat do master padrão");
    // An empty master chat offers things to try.
    const suggestions = await ctx.count(T("chat-suggestion", {}, { visible: true }));
    if (suggestions < 2) ctx.warn(`o chat vazio do master mostrou ${suggestions} chat-suggestion (esperava ≥2)`);
    await ctx.shot("master-padrao");
    return found;
  });
  const childClaude = await ctx.step("criar filho Claude pela UI", () =>
    createBotViaUi(ctx, { parentId: master.id, name: "Filho Claude" }));
  const childCodex = await ctx.step("criar filho Codex pela UI", async () => {
    if (!codexAvailable) {
      ctx.warn("Codex sem login: o segundo filho fica em Claude (editor-engine codex:default indisponível)");
    }
    return createBotViaUi(ctx, {
      parentId: master.id,
      name: "Filho Codex",
      engineValue: codexAvailable ? "codex:default" : null,
      instructions: "Gera texturas para o projeto.",
    });
  });
  if (codexAvailable && childCodex.engine !== "codex") {
    throw fatal(`Escolhi codex:default no editor-engine mas o bot salvou engine=${childCodex.engine}`);
  }

  await ctx.step("conferir a árvore", async () => {
    const st = await ctx.state();
    const expected = [master, childClaude, childCodex].map((bot) => st.bots.find((item) => item.id === bot.id));
    const rows = await ctx.ev(`__all(${S(T("bot-row", {}, { visible: true }))}).map((el) => ({
      id: el.getAttribute("data-bot-id"), name: el.getAttribute("data-bot-name"),
      engine: el.getAttribute("data-bot-engine"), tone: el.getAttribute("data-bot-tone"),
      selected: el.getAttribute("data-selected"),
    }))`);
    rec.counts.treeRows = rows;
    if (rows.length !== 3) throw fatal(`Esperava 3 bot-row (master + 2 filhos); vi ${rows.length}: ${JSON.stringify(rows)}`);
    for (const bot of expected) {
      const row = rows.find((item) => item.id === bot.id);
      if (!row) throw fatal(`bot-row de ${bot.name} ausente: ${JSON.stringify(rows)}`);
      if (row.name !== bot.name || row.engine !== bot.engine) {
        throw fatal(`bot-row de ${bot.name} diz name=${row.name} engine=${row.engine}; o estado diz ${bot.name}/${bot.engine}`);
      }
      if (row.tone !== "idle") throw fatal(`bot-row de ${bot.name} com data-bot-tone=${row.tone}; nada rodou, esperava idle`);
    }
    await ctx.waitVisible(T("new-child", { masterId: master.id }), "new-child do master");
    await ctx.shot("arvore-com-3-bots");
  });

  await ctx.step("painel: fechado fica fechado; abre, troca de bot, fecha com X e Esc", async () => {
    // Creating opened it (the form needs it). The X closes it, and closed it
    // stays while the user picks bots.
    await closePanelIfOpen(ctx);
    await ctx.click(T("bot-row", { botId: master.id }), { label: "bot-row do master" });
    await ctx.waitVisible(T("bot-chat", { botId: master.id }), "chat do master");
    if (await panelOpen(ctx)) throw fatal("Com o painel fechado, selecionar o master na árvore abriu o bot-panel");
    const leftovers = await ctx.count(T("bot-panel"));
    if (leftovers > 0) {
      throw fatal(`bot-panel fechado mas ainda no DOM (${leftovers}x, oculto); o contrato diz que só existe aberto`);
    }

    const panelName = `(__one(${S(T("editor-name", {}, { within: T("bot-panel"), visible: true }))}) || {}).value`;
    await ctx.click(T("bot-panel-toggle"));
    await ctx.waitVisible(T("bot-panel"), "bot-panel aberto depois de bot-panel-toggle");
    await ctx.waitFor(`editor-name do painel com o nome do master ("${master.name}")`, panelName, {
      predicate: (value) => value === master.name,
    });
    const pressed = await ctx.ev(`(__one(${S(T("bot-panel-toggle", {}, { visible: true }))}) || { getAttribute: () => null }).getAttribute("aria-pressed")`);
    if (pressed !== "true") ctx.warn(`bot-panel-toggle com o painel aberto tem aria-pressed=${pressed}`);
    await ctx.shot("painel-aberto");

    // Open, it follows the bot picked in the tree. In a narrow window it is
    // a drawer over the tree: then there is nothing to click past it.
    const childRow = T("bot-row", { botId: childClaude.id });
    const reachable = await ctx.probeClick(childRow);
    if (reachable?.ok) {
      await ctx.click(childRow, { label: "bot-row do Filho Claude com o painel aberto" });
      await ctx.waitFor(`painel ainda aberto, agora com "${childClaude.name}"`, panelName, {
        predicate: (value) => value === childClaude.name,
      });
      await ctx.click(T("bot-row", { botId: master.id }), { label: "bot-row do master com o painel aberto" });
      await ctx.waitFor(`painel de volta ao master`, panelName, { predicate: (value) => value === master.name });
      rec.counts.panelLayout = "coluna";
    } else {
      rec.counts.panelLayout = `gaveta (${reachable?.why})`;
      ctx.warn(`com o painel aberto a árvore não é clicável (${reachable?.why}): troca de bot com painel aberto não testada`);
    }

    // Esc inside a field keeps the half-typed form; from elsewhere it closes.
    await ctx.click(T("editor-name", {}, { within: T("bot-panel") }), { label: "editor-name (foco no campo)" });
    await ctx.key("Escape");
    const closedFromField = await ctx.tryWait(`__all(${S(T("bot-panel", {}, { visible: true }))}).length`, {
      predicate: (n) => n === 0,
      timeout: 1_000,
    });
    if (closedFromField.ok) {
      throw fatal("Esc com o foco no editor-name fechou o painel (devia só fechar de fora do formulário)");
    }
    await ctx.click(T("bot-panel-close"));
    await ctx.waitGone(T("bot-panel"), "bot-panel fechado depois de bot-panel-close (X)");
    await ctx.click(T("bot-panel-toggle"));
    await ctx.waitVisible(T("bot-panel"), "bot-panel aberto de novo");
    await ctx.key("Escape");
    await ctx.waitGone(T("bot-panel"), "bot-panel fechado com Esc (foco no bot-panel-toggle que o abriu)");
    const stored = await ctx.ev(`localStorage.getItem("head-terminal.bots.panel-open")`);
    if (stored !== "0") ctx.warn(`depois de fechar, head-terminal.bots.panel-open=${stored}`);
  });

  await ctx.step("seletor de modelo: esforço muda e persiste", async () => {
    const chat = T("bot-chat", { botId: master.id }, { visible: true });
    const picker = T("model-picker", {}, { within: chat });
    const effortSpec = T("model-picker-effort", {}, { visible: true });
    await ctx.click(picker, { label: "model-picker do composer" });
    await ctx.waitVisible(effortSpec, "slider model-picker-effort no popover do seletor");
    const sliderExpr = `(() => {
      const host = __one(${S(effortSpec)});
      const input = host && (host.matches('input[type="range"]') ? host : host.querySelector('input[type="range"]'));
      if (!input) return null;
      const r = input.getBoundingClientRect();
      return { value: Number(input.value), min: Number(input.min), max: Number(input.max),
        inView: r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth };
    })()`;
    const before = await ctx.waitFor("input range dentro de model-picker-effort", sliderExpr, { predicate: Boolean });
    if (!before.inView) ctx.warn("o slider de esforço está (parte) fora da janela: popover cortado?");
    const stateBefore = (await ctx.state()).bots.find((bot) => bot.id === master.id);
    const goRight = before.value < before.max;
    const nextIndex = goRight ? before.value + 1 : before.value - 1;
    await ctx.ev(`(() => {
      const host = __one(${S(effortSpec)});
      const input = host.matches('input[type="range"]') ? host : host.querySelector('input[type="range"]');
      input.focus();
      return document.activeElement === input;
    })()`);
    await ctx.key(goRight ? "ArrowRight" : "ArrowLeft");
    const expected = before.max === CLAUDE_EFFORTS.length - 1 ? CLAUDE_EFFORTS[nextIndex] : null;
    const saved = await ctx.waitFor(
      expected
        ? `effort do master salvo como "${expected}" (slider ${before.value}→${nextIndex})`
        : `effort do master salvo com outro valor (era "${stateBefore?.effort ?? ""}")`,
      `window.headTerminal.bots.getState().then((s) => (s.bots.find((b) => b.id === ${JSON.stringify(master.id)}) || {}).effort || "")`,
      {
        awaitPromise: true,
        timeout: 10_000,
        predicate: (effort) => (expected ? effort === expected : Boolean(effort) && effort !== (stateBefore?.effort ?? "")),
      },
    );
    rec.counts.effort = { from: stateBefore?.effort ?? "", to: saved, slider: [before.value, nextIndex] };
    await ctx.waitFor(`slider em ${nextIndex}`, sliderExpr, { predicate: (value) => value?.value === nextIndex, timeout: 5_000 });
    await ctx.shot("seletor-de-modelo");

    const haiku = T("model-picker-option", { model: "haiku" }, { visible: true });
    if ((await ctx.count(haiku)) > 0) {
      await ctx.click(haiku);
      const after = await ctx.waitFor(
        "model do master = haiku depois de model-picker-option[data-model=haiku]",
        `window.headTerminal.bots.getState().then((s) => s.bots.find((b) => b.id === ${JSON.stringify(master.id)}) || null)`,
        { awaitPromise: true, timeout: 10_000, predicate: (bot) => bot?.model === "haiku" },
      );
      if ((after.effort ?? "") !== saved) {
        ctx.warn(`trocar o modelo para haiku mudou o esforço de "${saved}" para "${after.effort ?? ""}"`);
      }
      rec.counts.model = after.model;
    } else {
      ctx.warn("model-picker-option[data-model=haiku] não apareceu no seletor do composer");
    }

    if ((await ctx.count(effortSpec)) > 0) {
      await ctx.click(picker, { label: "model-picker do composer (fechar)" });
      await ctx.waitGone(T("model-picker-effort"), "popover do seletor fechado ao clicar de novo no model-picker");
    }
    await ctx.click(picker, { label: "model-picker do composer (reabrir)" });
    await ctx.waitFor(
      `slider reaberto ainda em ${nextIndex} (o esforço ficou no bot)`,
      sliderExpr,
      { predicate: (value) => value?.value === nextIndex, timeout: 5_000 },
    );
    await ctx.click(picker, { label: "model-picker do composer (fechar)" });
    await ctx.waitGone(T("model-picker-effort"), "popover do seletor fechado");
  });

  await ctx.step("painel de uso lista contas", async () => {
    // A row shows only once its account's usage was read (signed-out or
    // never-read accounts have none): Claude "default" and Codex here.
    const accountsShown = await ctx.waitFor(
      "usage-panel com ao menos um usage-account (contas com uso lido: Claude default / Codex)",
      `({
        panels: __all(${S(T("usage-panel"))}).length,
        visiblePanels: __all(${S(T("usage-panel", {}, { visible: true }))}).length,
        accounts: __all(${S(T("usage-account"))}).map((el) => ({
          provider: el.getAttribute("data-provider"), accountId: el.getAttribute("data-account-id"),
          visible: __visible(el), text: __text(el).slice(0, 80),
        })),
      })`,
      { predicate: (value) => value.panels >= 1 && value.accounts.length >= 1, timeout: 45_000 },
    );
    rec.counts.usage = accountsShown;
    if (accountsShown.visiblePanels === 0) ctx.warn("usage-panel existe mas não está visível");
    for (const account of accountsShown.accounts) {
      if (!account.provider || !account.accountId) {
        ctx.warn(`usage-account sem data-provider/data-account-id: ${JSON.stringify(account)}`);
      }
    }
    const botUsage = await ctx.count(T("bot-usage"));
    rec.counts.botUsage = botUsage;
    if (botUsage === 0) ctx.warn("nenhum bot-usage na tela (uso por bot)");
    await ctx.shot("uso");
  });

  await ctx.step("rotinas: agendar pelo painel, pausar e excluir", async () => {
    await selectBotRow(ctx, childClaude.id, childClaude.name);
    await ctx.click(T("bot-panel-toggle"));
    const panel = T("bot-panel", {}, { visible: true });
    await ctx.waitVisible(T("schedule-add", {}, { within: panel }), "schedule-add no painel do filho");
    await ctx.click(T("schedule-add", {}, { within: panel }));
    await ctx.waitVisible(T("schedule-editor", {}, { within: panel }), "formulário da rotina");
    await ctx.type(T("schedule-title", {}, { within: panel }), "Vigiar PRs");
    await ctx.type(
      T("schedule-prompt", {}, { within: panel }),
      "Liste os PRs abertos com gh pr list e avise dos que estão com CI falhando.",
    );
    // Daily, not "every 30 min": an interval routine runs at once when saved,
    // and this scenario must not start a real CLI.
    await ctx.click(T("schedule-kind-daily", {}, { within: panel }));
    await ctx.shot("rotina-formulario");
    await ctx.click(T("schedule-save", {}, { within: panel }));
    const saved = await ctx.waitFor(
      "rotina salva no main",
      `window.headTerminal.bots.getState().then((s) => (s.schedules || []).find((r) => r.title === "Vigiar PRs") || null)`,
      { awaitPromise: true, predicate: Boolean, timeout: 10_000 },
    );
    if (saved.botId !== childClaude.id || saved.cadence?.kind !== "daily" || saved.cadence?.time !== "09:00") {
      throw fatal(`Rotina salva diferente do formulário: ${JSON.stringify(saved)}`);
    }
    if (saved.lastRun) throw fatal(`A rotina diária rodou ao ser salva: ${JSON.stringify(saved.lastRun)}`);
    await ctx.waitVisible(T("schedule-card", {}, { within: panel }), "cartão da rotina");
    await ctx.shot("rotina-salva");
    await ctx.click(T("schedule-toggle", {}, { within: panel }));
    await ctx.waitFor(
      "rotina pausada",
      `window.headTerminal.bots.getState().then((s) => ((s.schedules || []).find((r) => r.title === "Vigiar PRs") || {}).enabled)`,
      { awaitPromise: true, predicate: (enabled) => enabled === false, timeout: 10_000 },
    );
    await ctx.waitVisible(T("chat-routines"), "chip de rotinas no cabeçalho do chat");
    await ctx.shot("rotina-pausada");
    await ctx.click(T("schedule-delete", {}, { within: panel }));
    await ctx.waitFor(
      "diálogo de confirmação aberto",
      `Boolean(document.querySelector(".confirm-dialog"))`,
      { predicate: Boolean, timeout: 5_000 },
    );
    await ctx.ev(`(document.querySelector(".confirm-dialog__actions button:last-child").click(), true)`);
    await ctx.waitFor(
      "rotina excluída",
      `window.headTerminal.bots.getState().then((s) => (s.schedules || []).length)`,
      { awaitPromise: true, predicate: (count) => count === 0, timeout: 10_000 },
    );
    await closePanelIfOpen(ctx);
  });

  await ctx.step("clicar num filho abre o chat dele", async () => {
    await selectBotRow(ctx, childClaude.id, childClaude.name);
    if (await panelOpen(ctx)) throw fatal("Selecionar o filho deixou o bot-panel aberto; devia começar fechado");
    const selected = await ctx.ev(`__all(${S(T("bot-row", { selected: "true" }, { visible: true }))}).map((el) => el.getAttribute("data-bot-name"))`);
    if (selected.length !== 1) throw fatal(`Esperava 1 bot-row com data-selected=true (Filho Claude); vi ${JSON.stringify(selected)}`);
    const otherChats = await ctx.ev(`__all(${S(T("bot-chat", {}, { visible: true }))}).map((el) => el.getAttribute("data-bot-id"))`);
    if (otherChats.length !== 1) throw fatal(`Esperava só o bot-chat do filho na tela; vi ${JSON.stringify(otherChats)}`);
    await ctx.shot("chat-do-filho");
  });

  await ctx.step("trocar de visão não muda o terminal", async () => {
    await openTerminalsView(ctx);
    checks.push(await assertTerminalUnchanged(ctx, base, "Bots → Terminais"));
    await ctx.shot("de-volta-aos-terminais");
    await openBotsView(ctx);
    checks.push(await assertTerminalUnchanged(ctx, base, "Terminais → Bots (2ª vez)"));
    await ctx.waitVisible(
      T("bot-chat", { botId: childClaude.id }),
      "a visão Bots voltou com o chat do Filho Claude ainda aberto (a visão fica montada)",
    );
  });

  rec.counts.terminalChecks = checks;
  rec.counts.bots = { master: master.id, childClaude: childClaude.id, childCodex: childCodex.id, project: project.path };
}

async function scenarioTeam(ctx) {
  const { rec } = ctx;
  await ctx.step("registrar o perfil Claude", () => installProfile(ctx));
  await ctx.step("abrir Bots e o projeto", async () => {
    await openBotsView(ctx);
    await addProjectApi(ctx, ctx.projectDir);
  });
  const master = await ctx.step("o master do projeto, na conta e no modelo do teste", async () => {
    const found = await projectMaster(ctx, ctx.projectDir);
    const tuned = { ...found, accountId: PROFILE_ID, model: MASTER_MODEL };
    await saveBotApi(ctx, tuned);
    return tuned;
  });
  await selectBotRow(ctx, master.id, master.name);
  rec.counts.master = { id: master.id, model: master.model, accountId: master.accountId };

  await ctx.step("pedir o time", () => sendMessage(ctx, master.id, TEAM_PROMPT));
  await ctx.shot("pedido-enviado");

  const chat = T("bot-chat", { botId: master.id }, { visible: true });
  const result = await ctx.step("esperar ≥2 filhos e o aviso 'criou o bot'", async () => {
    const started = Date.now();
    let idleSince = null;
    let lastLog = 0;
    let errors = 0;
    for (;;) {
      try {
        const st = await ctx.state();
        const children = st.bots.filter((bot) => bot.parentId === master.id);
        const dom = await ctx.ev(`(() => {
          const ids = ${JSON.stringify(children.map((bot) => bot.id))};
          const rows = __all({ testid: "bot-row", visible: true }).map((el) => ({
            id: el.getAttribute("data-bot-id"), name: el.getAttribute("data-bot-name"), engine: el.getAttribute("data-bot-engine"),
          }));
          const chat = __one(${S(chat)});
          const notices = chat
            ? __all({ testid: "chat-item", attrs: { "data-kind": "notice" }, within: ${S(chat)} }).map((el) => __text(el))
            : [];
          return { rows: rows.filter((row) => ids.includes(row.id)), notices, running: chat ? chat.getAttribute("data-running") : null };
        })()`);
        errors = 0;
        const created = dom.notices.filter((text) => text.includes("criou o bot"));
        if (children.length >= 2 && dom.rows.length >= 2 && created.length >= 1) {
          return { st, children, dom, created };
        }
        const running = Boolean(st.conversations[master.id]?.running);
        if (!running) {
          idleSince ??= Date.now();
          if (Date.now() - idleSince > 20_000) {
            throw fatal(
              `O master terminou o turno sem montar o time: filhos no estado=${children.length} (${children.map((bot) => bot.name).join(", ")}), `
              + `bot-row deles na árvore=${dom.rows.length}, avisos "criou o bot"=${created.length}. `
              + `Último texto: ${lastAssistantText(st, master.id)}\nTela: ${await ctx.dumpSummary()}`,
            );
          }
        } else {
          idleSince = null;
        }
        if (Date.now() - lastLog > 15_000) {
          lastLog = Date.now();
          debug(`[team] t=${fmtMs(Date.now() - started)} filhos=${children.length} linhas=${dom.rows.length} avisos=${created.length} running=${dom.running}`);
        }
      } catch (error) {
        if (error.fatal) throw error;
        errors += 1;
        debug(`[team] leitura falhou (${errors}): ${error.message}`);
        if (errors > 10) throw error;
      }
      if (Date.now() - started > TEAM_TIMEOUT_MS) {
        const st = await ctx.state().catch(() => null);
        throw fatal(
          `Em ${fmtMs(TEAM_TIMEOUT_MS)} a árvore não chegou a ≥2 filhos novos com o aviso "criou o bot". `
          + `Filhos: ${JSON.stringify((st?.bots ?? []).filter((bot) => bot.parentId === master.id).map((bot) => bot.name))}. `
          + `Último texto: ${lastAssistantText(st, master.id)}\nTela: ${await ctx.dumpSummary()}`,
        );
      }
      await delay(1_000);
    }
  });

  for (const child of result.children) {
    const row = result.dom.rows.find((item) => item.id === child.id);
    if (row && row.engine !== child.engine) {
      throw fatal(`bot-row de ${child.name} diz engine=${row.engine}, o estado diz ${child.engine}`);
    }
  }
  rec.counts.children = result.children.map((bot) => ({
    name: bot.name, engine: bot.engine, accountId: bot.accountId, model: bot.model, effort: bot.effort ?? "",
  }));
  rec.counts.notices = result.created;
  const delegated = tasksOf(result.st, master.id);
  rec.counts.tasks = delegated.length;
  if (delegated.length > 0) ctx.warn(`o master delegou ${delegated.length} tarefa(s) apesar de "não delegue nada ainda"`);
  await ctx.shot("time-criado");
  const settled = await ctx.tryWait(`(__one(${S(chat)}) || { getAttribute: () => null }).getAttribute("data-running")`, {
    predicate: (value) => value === "false",
    timeout: 120_000,
    interval: 1_000,
  });
  if (!settled.ok) ctx.warn("o master ainda trabalhava 2 min depois de montar o time");
  await ctx.shot("time-final");
}

/** In the child's chat while its task runs: the delegation opens it and the
 * bot's own items (same data-task-id) show up live. */
async function liveCheck(ctx, team, taskId) {
  const out = { taskId, delegation: 0, firstOthers: null, maxOthers: 0, whileRunning: 0, grew: false, headerCard: false, kinds: [] };
  await selectBotRow(ctx, team.texturas.id, team.texturas.name);
  const chat = T("bot-chat", { botId: team.texturas.id }, { visible: true });
  await ctx.shot("texturas-abrindo");
  const probe = `(() => {
    const TASK = ${JSON.stringify(taskId)};
    const chat = __one(${S(chat)});
    if (!chat) return null;
    const items = __all({ testid: "chat-item", within: ${S(chat)} }).filter((el) => el.getAttribute("data-task-id") === TASK);
    return {
      delegation: items.filter((el) => el.getAttribute("data-kind") === "delegation").length,
      others: items.filter((el) => el.getAttribute("data-kind") !== "delegation").length,
      kinds: items.map((el) => el.getAttribute("data-kind")),
      headerCard: __all({ testid: "task-card", within: ${S(chat)} })
        .some((el) => el.getAttribute("data-task-id") === TASK && el.getAttribute("data-variant") === "header"),
    };
  })()`;
  const started = Date.now();
  while (Date.now() - started < 90_000) {
    const sample = await ctx.ev(probe);
    const task = (await ctx.state()).tasks[taskId];
    const running = task?.status === "running";
    if (sample) {
      out.delegation = Math.max(out.delegation, sample.delegation);
      out.headerCard = out.headerCard || sample.headerCard;
      out.kinds = sample.kinds;
      if (out.firstOthers === null) out.firstOthers = sample.others;
      out.maxOthers = Math.max(out.maxOthers, sample.others);
      if (running) out.whileRunning = Math.max(out.whileRunning, sample.others);
      if (sample.others > out.firstOthers && running) out.grew = true;
    }
    if (!running) {
      out.endedDuringCheck = true;
      break;
    }
    if (out.delegation > 0 && out.whileRunning > 0 && (out.grew || Date.now() - started > 20_000)) break;
    await delay(1_000);
  }
  out.observedMs = Date.now() - started;
  await ctx.shot("texturas-ao-vivo");
  debug(`[${ctx.rec.id}] liveCheck ${JSON.stringify(out)}`);
  return out;
}

/**
 * "Acompanhar", on: with the Texturas chat open, the dock closed and the
 * keyboard in its composer, the image its task makes comes up in the dock
 * by itself, and the keyboard stays where it was. Waits in that chat until
 * the task ends (or `deadline`).
 */
async function followOnCheck(ctx, team, taskId, deadline) {
  const out = { taskId };
  const chat = T("bot-chat", { botId: team.texturas.id }, { visible: true });
  out.followWasOn = await ctx
    .ev(`import("/src/core/preview-store.ts").then((m) => m.usePreviewStore.getState().follow)`, true)
    .catch(() => null);
  if (out.followWasOn === false) {
    ctx.warn("o Acompanhar estava desligado no começo do parallel; liguei pelo preview-follow");
    await openDock(ctx);
    await ctx.click(T("preview-follow", {}, { within: DOCK }));
  }
  if ((await ctx.count(DOCK)) > 0) {
    await ctx.click(T("bot-preview-toggle", {}, { within: chat }), { label: "bot-preview-toggle (fechar o dock)" });
    await ctx.waitGone(T("preview-dock"), "dock fechado antes de o Texturas terminar");
  }
  await ctx.click(T("composer-input", {}, { within: chat }), { label: "compositor do Texturas (foco)" });
  out.composerFocusedBefore = (await ctx.ev(`document.activeElement && document.activeElement.getAttribute("data-testid")`)) === "composer-input";
  // Where the keyboard is, every second while the task runs: if it leaves
  // the composer, this says when and to what (the dock opening, or before).
  out.focusTrail = [];
  const focusNow = `(() => { const a = document.activeElement; return a ? (a.getAttribute("data-testid") || a.tagName) : null; })()`;
  while (Date.now() < deadline) {
    const focusAt = await ctx.ev(focusNow).catch(() => null);
    if (out.focusTrail.at(-1)?.focus !== focusAt) out.focusTrail.push({ t: Date.now(), focus: focusAt });
    const task = (await ctx.state()).tasks[taskId];
    if (task && task.status !== "running") {
      out.taskStatus = task.status;
      out.taskFiles = task.files.map((file) => `${file.kind}:${basename(file.path)}`);
      break;
    }
    await delay(1_000);
  }
  if (!out.taskStatus) {
    out.timedOut = true;
    return out;
  }
  const endedAt = Date.now();
  const probe = `(() => {
    const tab = __all({ testid: "preview-tab" }).find((el) => el.getAttribute("data-active") === "true");
    const img = __one({ testid: "preview-image", visible: true });
    const active = document.activeElement;
    return {
      dock: __all(${S(DOCK)}).length > 0,
      kind: tab ? tab.getAttribute("data-kind") : null,
      follow: tab ? tab.getAttribute("data-follow") : null,
      title: tab ? tab.getAttribute("data-title") : null,
      image: img ? { complete: img.complete, w: img.naturalWidth } : null,
      focus: active ? active.getAttribute("data-testid") || __desc(active) : null,
    };
  })()`;
  const opened = await ctx.tryWait(probe, {
    predicate: (value) => value.dock && value.kind === "image" && value.image?.complete && value.image.w > 0,
    timeout: 15_000,
    interval: 250,
  });
  out.opened = opened.ok ? opened.value : await ctx.ev(probe);
  out.openedOk = opened.ok;
  out.afterTaskMs = Date.now() - endedAt;
  await ctx.shot("acompanhar-abriu");
  return out;
}

/** "Acompanhar", off: on the master's chat (it follows the whole team), the
 * switch off and the dock closed, before Modelagem's file comes. */
async function armFollowOff(ctx, team) {
  const masterChat = T("bot-chat", { botId: team.master.id }, { visible: true });
  await selectBotRow(ctx, team.master.id, team.master.name);
  await openDock(ctx);
  const follow = T("preview-follow", {}, { within: DOCK });
  const pressed = `(__one(${S({ ...follow, visible: true })}) || { getAttribute: () => null }).getAttribute("aria-pressed")`;
  if ((await ctx.ev(pressed)) !== "false") await ctx.click(follow, { label: "preview-follow (desligar)" });
  await ctx.waitFor("preview-follow desligado (aria-pressed=false)", pressed, { predicate: (value) => value === "false", timeout: 3_000 });
  await ctx.click(T("bot-preview-toggle", {}, { within: masterChat }), { label: "bot-preview-toggle (fechar o dock)" });
  await ctx.waitGone(T("preview-dock"), "dock fechado com o Acompanhar desligado");
  return { armedAt: Date.now() };
}

/** With "Acompanhar" off, the file that just came must not open the dock. */
async function verifyFollowOff(ctx) {
  const opened = await ctx.tryWait(`__all(${S(DOCK)}).length > 0`, { timeout: 10_000, interval: 250 });
  if (opened.ok) await ctx.shot("acompanhar-desligado-abriu");
  return { verified: true, openedAnyway: opened.ok, tabs: opened.ok ? await tabSummary(ctx) : null };
}

async function scenarioParallel(ctx) {
  const { rec } = ctx;
  const team = await ctx.step("montar o time (API)", () => setupTeam(ctx));
  await ctx.step("abrir Bots no master", () => openTeamOnMaster(ctx, team));
  await ctx.shot("time-pronto");
  await ctx.step("pedir o personagem", () => sendMessage(ctx, team.master.id, PARALLEL_PROMPT));
  const masterChat = T("bot-chat", { botId: team.master.id }, { visible: true });

  const run = await ctx.step("acompanhar as tarefas (sonda de 1 s)", async () => {
    const started = Date.now();
    let maxDom = 0;
    let domParallel = null;
    let live = null;
    let follow = null;
    let followOff = null;
    let idleSince = null;
    let lastLog = 0;
    let errors = 0;
    let st = null;
    for (;;) {
      try {
        st = await ctx.state();
        const tasks = tasksOf(st, team.master.id);
        const dom = await ctx.ev(`(() => {
          const chat = __one(${S(masterChat)});
          if (!chat) return { shown: false };
          return {
            shown: true,
            running: chat.getAttribute("data-running"),
            cards: __all({ testid: "task-card", within: ${S(masterChat)} }).map((el) => ({
              id: el.getAttribute("data-task-id"), status: el.getAttribute("data-status"),
              bot: el.getAttribute("data-bot-name"), variant: el.getAttribute("data-variant"),
            })),
          };
        })()`);
        errors = 0;
        if (dom.shown) {
          const runningCards = dom.cards.filter((card) => card.variant === "compact" && card.status === "running");
          if (runningCards.length > maxDom) maxDom = runningCards.length;
          if (runningCards.length >= 2 && !domParallel) {
            domParallel = { atMs: Date.now() - started, cards: runningCards };
            debug(`[parallel] ${runningCards.length} task-card compact running ao mesmo tempo`);
            await ctx.shot("duas-tarefas-rodando");
          }
        }
        const texRunning = tasks.find((task) => task.botId === team.texturas.id && task.status === "running");
        if (!live && texRunning && (maxDom >= 2 || Date.now() - texRunning.startedAt >= 8_000)) {
          live = await liveCheck(ctx, team, texRunning.id);
          follow = await followOnCheck(ctx, team, texRunning.id, started + PARALLEL_TIMEOUT_MS);
          await selectBotRow(ctx, team.master.id, team.master.name);
          continue;
        }
        const modelagemRunning = tasks.some((task) => task.botId === team.modelagem.id && task.status === "running");
        if (follow && !followOff && modelagemRunning) {
          followOff = await armFollowOff(ctx, team);
          continue;
        }
        const finished = (botId) => {
          const list = tasks.filter((task) => task.botId === botId);
          return list.some((task) => task.status === "done") && !list.some((task) => task.status === "running");
        };
        if (finished(team.modelagem.id) && finished(team.texturas.id)) {
          if (followOff && !followOff.verified) Object.assign(followOff, await verifyFollowOff(ctx));
          return { tasks, maxDom, domParallel, live, follow, followOff, ms: Date.now() - started };
        }
        const busy = Boolean(st.conversations[team.master.id]?.running) || tasks.some((task) => task.status === "running");
        if (!busy) {
          idleSince ??= Date.now();
          if (Date.now() - idleSince > 15_000) {
            throw fatal(
              `O master parou sem as duas tarefas done. Tarefas: ${tasks.map(taskLine).join(", ") || "nenhuma"}. `
              + `Último texto: ${lastAssistantText(st, team.master.id)}`,
            );
          }
        } else {
          idleSince = null;
        }
        if (Date.now() - lastLog > 15_000) {
          lastLog = Date.now();
          debug(`[parallel] t=${fmtMs(Date.now() - started)} tarefas=[${tasks.map(taskLine).join(", ")}] maxDom=${maxDom} master=${dom.running ?? "(fora da tela)"}`);
        }
      } catch (error) {
        if (error.fatal) throw error;
        errors += 1;
        debug(`[parallel] leitura falhou (${errors}): ${error.message}`);
        if (errors > 10) throw error;
      }
      if (Date.now() - started > PARALLEL_TIMEOUT_MS) {
        throw fatal(
          `Em ${fmtMs(PARALLEL_TIMEOUT_MS)} as tarefas de Modelagem e Texturas não terminaram done. `
          + `Tarefas: ${tasksOf(st, team.master.id).map(taskLine).join(", ") || "nenhuma"}. Último texto: ${lastAssistantText(st, team.master.id)}`,
        );
      }
      await delay(1_000);
    }
  });

  const overlap = overlappingPairs(run.tasks);
  rec.counts.tasks = run.tasks.map((task) => ({
    bot: task.botName, status: task.status, ms: (task.finishedAt ?? Date.now()) - task.startedAt,
    files: task.files.map((file) => `${file.kind}:${basename(file.path)}`), outputPath: task.outputPath ?? null,
  }));
  rec.counts.maxRunningCardsAtOnce = run.maxDom;
  rec.counts.domParallel = run.domParallel;
  rec.counts.stateOverlap = overlap;
  rec.counts.liveCheck = run.live;
  rec.counts.runMs = run.ms;
  rec.counts.follow = run.follow;
  rec.counts.followOff = run.followOff;

  await ctx.step("Acompanhar (ligado e desligado)", async () => {
    const follow = run.follow;
    if (!follow) {
      ctx.expect(false, "Acompanhar: não deu para observar o Texturas terminar com o chat dele aberto");
    } else if (follow.timedOut) {
      ctx.expect(false, "Acompanhar: a tarefa do Texturas não terminou a tempo");
    } else {
      ctx.expect(
        follow.openedOk,
        `Acompanhar ligado: a tarefa do Texturas terminou (${follow.taskStatus}, arquivos ${JSON.stringify(follow.taskFiles)}) `
        + `e o dock não abriu sozinho com a imagem carregada em 15 s: ${JSON.stringify(follow.opened)}`,
      );
      if (follow.openedOk && follow.opened.follow !== "true") {
        ctx.warn(`a aba aberta pelo Acompanhar não tem data-follow=true (título ${follow.opened.title})`);
      }
      if (follow.composerFocusedBefore) {
        ctx.expect(
          follow.opened.focus === "composer-input",
          `o foco saiu do compositor quando o dock abriu sozinho (foco: ${follow.opened.focus})`,
        );
      } else {
        ctx.warn("o clique no compositor do Texturas não deu foco a ele: a checagem de foco não vale");
      }
    }
    if (!run.followOff) {
      ctx.warn("não sobrou tarefa do Modelagem rodando depois do Texturas: o Acompanhar desligado não foi testado");
    } else {
      ctx.expect(
        !run.followOff.openedAnyway,
        `Acompanhar desligado: o dock abriu sozinho mesmo assim quando o Modelagem terminou (abas: ${JSON.stringify(run.followOff.tabs)})`,
      );
    }
  });

  await ctx.step("paralelismo", async () => {
    if (run.maxDom < 2 && overlap.length === 0) {
      throw fatal(
        `Esperava ≥2 task-card[data-variant=compact][data-status=running] ao mesmo tempo no chat do master, ou duas tarefas sobrepostas no estado; `
        + `vi no máximo ${run.maxDom} card(s) rodando e nenhuma sobreposição: ${run.tasks.map(taskLine).join(", ")}`,
      );
    }
    if (run.maxDom < 2) {
      ctx.warn(`o estado teve tarefas sobrepostas (${JSON.stringify(overlap)}) mas o chat do master nunca mostrou 2 cards running juntos`);
    }
  });

  await ctx.step("log ao vivo no chat do Texturas", async () => {
    const live = run.live;
    if (!live) {
      const tex = run.tasks.filter((task) => task.botId === team.texturas.id);
      throw fatal(
        `Não consegui abrir o chat do Texturas com a tarefa dele rodando (durou ${tex.map((task) => fmtMs((task.finishedAt ?? Date.now()) - task.startedAt)).join(", ")})`,
      );
    }
    if (live.delegation === 0) {
      throw fatal(`O chat do Texturas não mostrou chat-item[data-kind=delegation][data-task-id=${live.taskId}] (vi: ${JSON.stringify(live.kinds)})`);
    }
    if (live.whileRunning === 0) {
      if (live.maxOthers > 0) {
        ctx.warn(`os itens da tarefa só apareceram no chat do Texturas depois que ela terminou (${live.maxOthers})`);
      } else {
        throw fatal(
          `Nenhum chat-item com data-task-id=${live.taskId} (além da delegação) apareceu no chat do Texturas enquanto a tarefa rodava: sem log ao vivo. Vi: ${JSON.stringify(live)}`,
        );
      }
    }
    if (!live.grew) ctx.warn(`o log do Texturas não cresceu durante os ${fmtMs(live.observedMs)} observados (${live.firstOthers} item(s))`);
    if (!live.headerCard) ctx.warn("o chat do Texturas não mostrou task-card[data-variant=header] da tarefa");
  });

  await ctx.step("cartões done no chat do master", async () => {
    await ctx.waitFor(
      "task-card compact done de Modelagem e de Texturas no chat do master",
      `__all({ testid: "task-card", within: ${S(masterChat)} }).map((el) => ({
        bot: el.getAttribute("data-bot-name"), status: el.getAttribute("data-status"), variant: el.getAttribute("data-variant"),
      }))`,
      {
        timeout: 15_000,
        predicate: (cards) => ["Modelagem", "Texturas"].every((name) =>
          cards.some((card) => card.bot === name && card.status === "done" && card.variant === "compact")),
      },
    );
    const link = await ctx.count(T("task-card-bot", {}, { within: masterChat }));
    if (link === 0) ctx.warn("nenhum task-card-bot (link para o chat do bot) nos cartões do master");
    await ctx.shot("tarefas-concluidas");
  });

  await ctx.step("imagem do Texturas na tela", async () => {
    await selectBotRow(ctx, team.texturas.id, team.texturas.name);
    const texChat = T("bot-chat", { botId: team.texturas.id }, { visible: true });
    const imageInChat = T("chat-file", { kind: "image" }, { within: texChat });
    let where = null;
    let spec = imageInChat;
    if ((await ctx.tryWait(`__all(${S(imageInChat)}).length`, { predicate: (n) => n >= 1, timeout: 20_000 })).ok) {
      where = "chat do Texturas";
    } else {
      await selectBotRow(ctx, team.master.id, team.master.name);
      const inCard = T("chat-file", { kind: "image" }, { within: T("task-card", { botName: "Texturas" }, { within: masterChat }) });
      if ((await ctx.tryWait(`__all(${S(inCard)}).length`, { predicate: (n) => n >= 1, timeout: 10_000 })).ok) {
        where = "cartão no chat do master";
        spec = inCard;
      }
    }
    const stateFiles = run.tasks
      .filter((task) => task.botId === team.texturas.id)
      .flatMap((task) => task.files);
    rec.counts.textureFilesInState = stateFiles;
    if (!where) {
      throw fatal(
        `Nenhum chat-file[data-kind=image] no chat do Texturas nem no cartão dele. Arquivos das tarefas no estado: ${JSON.stringify(stateFiles)}\nTela: ${await ctx.dumpSummary()}`,
      );
    }
    rec.counts.imageShownIn = where;
    const rendered = await ctx.tryWait(`(() => {
      const file = __one(${S(spec)});
      if (!file) return false;
      file.scrollIntoView({ block: "center" });
      const img = file.querySelector("img");
      return Boolean(img && img.complete && img.naturalWidth > 0);
    })()`, { timeout: 10_000, interval: 300 });
    if (!rendered.ok) ctx.warn(`o chat-file de imagem (${where}) não carregou a miniatura (img sem naturalWidth)`);
    await ctx.shot("imagem-da-textura");
  });

  const files = { obj: [], png: [] };
  for (const [folder, ext, key] of [["models", ".obj", "obj"], ["textures", ".png", "png"]]) {
    try {
      files[key] = (await readdir(join(team.project.path, folder))).filter((name) => name.toLowerCase().endsWith(ext));
    } catch {
      files[key] = [];
    }
  }
  rec.counts.projectFiles = files;
  if (files.obj.length === 0) ctx.warn("nenhum .obj em models/ no projeto");
  if (files.png.length === 0) ctx.warn("nenhum .png em textures/ no projeto");
}

async function scenarioSteer(ctx) {
  const { rec } = ctx;
  const team = await ctx.step("montar o time (API)", () => setupTeam(ctx));
  await ctx.step("abrir Bots no master", () => openTeamOnMaster(ctx, team));
  const chat = T("bot-chat", { botId: team.master.id }, { visible: true });
  await ctx.step("primeira mensagem", () => sendMessage(ctx, team.master.id, STEER_FIRST));
  await ctx.step("master trabalhando", async () => {
    await ctx.waitFor(
      "bot-chat do master com data-running=true",
      `(__one(${S(chat)}) || { getAttribute: () => null }).getAttribute("data-running")`,
      { predicate: (value) => value === "true", timeout: 120_000, interval: 250 },
    );
    if ((await ctx.count(T("chat-stop", {}, { within: chat, visible: true }))) === 0) {
      ctx.warn("chat-stop não apareceu com o master trabalhando");
    }
    await ctx.shot("master-trabalhando");
  });

  await ctx.step("segunda mensagem com o master trabalhando", async () => {
    await ctx.type(T("composer-input", {}, { within: chat }), STEER_SECOND);
    await ctx.click(T("composer-send", {}, { within: chat }), {
      label: "composer-send com o master trabalhando (dar direção no meio do turno exige que ele fique habilitado)",
    });
  });
  const sentAt = Date.now();

  const obs = await ctx.step("acompanhar a mensagem pendente e a reação", async () => {
    const o = {
      itemSeenMs: null, pendingDomMs: null, pendingStateMs: null, deliveredMs: null,
      runningAtDelivery: null, stoppedBeforeDelivery: false, stoppedForMsAtDelivery: null,
      modelagemTaskMs: null, texturasAtModelagem: null, modelagemTask: null,
    };
    let stoppedSince = null;
    let lastState = 0;
    let lastLog = 0;
    let idleSince = null;
    let errors = 0;
    const deadline = sentAt + STEER_TIMEOUT_MS;
    const at = () => Date.now() - sentAt;
    for (;;) {
      try {
        const dom = await ctx.ev(`(() => {
          const chat = __one(${S(chat)});
          if (!chat) return null;
          const item = __all({ testid: "chat-item", attrs: { "data-kind": "user" }, within: ${S(chat)} })
            .filter((el) => __text(el).includes(${JSON.stringify(STEER_NEEDLE)})).pop();
          return { running: chat.getAttribute("data-running"), found: Boolean(item), pending: item ? item.getAttribute("data-pending") : null };
        })()`);
        const now = Date.now();
        if (dom) {
          if (dom.running === "true") stoppedSince = null;
          else stoppedSince ??= now;
          if (dom.found) {
            o.itemSeenMs ??= at();
            if (dom.pending === "true") {
              if (o.pendingDomMs === null) {
                o.pendingDomMs = at();
                await ctx.shot("segunda-mensagem-pendente");
              }
            } else if (o.deliveredMs === null) {
              o.deliveredMs = at();
              o.runningAtDelivery = dom.running === "true";
              o.stoppedForMsAtDelivery = stoppedSince ? now - stoppedSince : 0;
              await ctx.shot("segunda-mensagem-entregue");
            }
          }
          if (o.deliveredMs === null && stoppedSince) o.stoppedBeforeDelivery = true;
        }
        if (now - lastState >= 1_000) {
          lastState = now;
          const st = await ctx.state();
          const item = (st.conversations[team.master.id]?.items ?? [])
            .find((entry) => entry.kind === "user" && entry.text.includes(STEER_NEEDLE));
          if (item?.pending === true) o.pendingStateMs ??= at();
          const tasks = tasksOf(st, team.master.id);
          const mod = tasks.filter((task) => task.botId === team.modelagem.id);
          if (mod.length > 0 && o.modelagemTaskMs === null) {
            o.modelagemTaskMs = at();
            o.modelagemTask = { id: mod[0].id, task: mod[0].task.slice(0, 200), outputPath: mod[0].outputPath ?? null };
            o.texturasAtModelagem = tasks.filter((task) => task.botId === team.texturas.id).map((task) => task.status);
          }
          if (o.deliveredMs !== null && o.modelagemTaskMs !== null) return o;
          const busy = Boolean(st.conversations[team.master.id]?.running) || tasks.some((task) => task.status === "running");
          if (!busy) {
            idleSince ??= now;
            if (o.deliveredMs === null && now - idleSince > 60_000) {
              throw fatal(
                `A segunda mensagem continua pendente 60 s depois que o master e as tarefas pararam. Observado: ${JSON.stringify(o)}`,
              );
            }
            if (o.deliveredMs !== null && o.modelagemTaskMs === null && now - idleSince > 30_000) {
              throw fatal(
                `O master recebeu a segunda mensagem mas parou sem criar tarefa para o Modelagem. Tarefas: ${tasks.map(taskLine).join(", ")}. `
                + `Último texto: ${lastAssistantText(st, team.master.id)}`,
              );
            }
          } else {
            idleSince = null;
          }
          if (now - lastLog > 15_000) {
            lastLog = now;
            debug(`[steer] t=${fmtMs(at())} dom=${JSON.stringify(dom)} tarefas=[${tasks.map(taskLine).join(", ")}] obs=${JSON.stringify(o)}`);
          }
        }
        errors = 0;
      } catch (error) {
        if (error.fatal) throw error;
        errors += 1;
        debug(`[steer] leitura falhou (${errors}): ${error.message}`);
        if (errors > 10) throw error;
      }
      if (Date.now() > deadline) {
        throw fatal(`Em ${fmtMs(STEER_TIMEOUT_MS)} não houve entrega + tarefa do Modelagem. Observado: ${JSON.stringify(o)}\nTela: ${await ctx.dumpSummary()}`);
      }
      await delay(o.itemSeenMs === null || o.deliveredMs === null ? 100 : 300);
    }
  });
  rec.counts.steer = obs;

  await ctx.step("a mensagem apareceu pendente", async () => {
    if (obs.pendingDomMs === null) {
      ctx.expect(
        false,
        obs.pendingStateMs !== null
          ? `O estado teve a mensagem com pending=true (em ${fmtMs(obs.pendingStateMs)}), mas a tela nunca mostrou chat-item[data-pending=true]`
          : `Nunca vi a segunda mensagem com data-pending=true (nem no estado): ou ela não foi enfileirada, ou foi entregue em menos de 100 ms. Observado: ${JSON.stringify(obs)}`,
      );
    }
  });

  await ctx.step("a mensagem foi entregue no meio do turno", async () => {
    if (!obs.runningAtDelivery && obs.stoppedForMsAtDelivery > 15_000) {
      ctx.expect(
        false,
        `A segunda mensagem só deixou de ser pendente ${fmtMs(obs.stoppedForMsAtDelivery)} depois que o master parou (esperava durante o turno ou logo depois do passo)`,
      );
    }
    if (obs.stoppedBeforeDelivery) {
      ctx.warn("o master parou antes de a mensagem ser entregue: ela virou um turno novo em vez de entrar no meio do turno");
    }
    if (!obs.texturasAtModelagem?.includes("running")) {
      ctx.warn(`a tarefa do Modelagem começou com o Texturas em ${JSON.stringify(obs.texturasAtModelagem)}, não durante a espera`);
    }
  });

  await ctx.step("cartão do Modelagem no chat do master", async () => {
    await ctx.waitVisible(
      T("task-card", { botName: "Modelagem" }, { within: chat }),
      "task-card[data-bot-name=Modelagem] no chat do master (o estado já tem a tarefa)",
      15_000,
    );
    await ctx.shot("reacao-modelagem");
  });

  // A question in the middle of the work gets an answer within a minute,
  // while the work goes on (it used to be ignored until the end).
  await ctx.step(`pergunta "${STEER_QUESTION}" respondida em 60 s, no meio do trabalho`, async () => {
    const busy = (st) => Boolean(st.conversations[team.master.id]?.running)
      || tasksOf(st, team.master.id).some((task) => task.status === "running");
    const before = await ctx.state();
    if (!busy(before)) {
      ctx.warn("o master e as tarefas já tinham terminado: a pergunta no meio do trabalho não foi testada");
      return;
    }
    const known = new Set((before.conversations[team.master.id]?.items ?? []).map((item) => item.id));
    const assistantsOnScreen = `__all({ testid: "chat-item", attrs: { "data-kind": "assistant" }, within: ${S(chat)} }).length`;
    const domBefore = await ctx.ev(assistantsOnScreen);
    await ctx.type(T("composer-input", {}, { within: chat }), STEER_QUESTION);
    await ctx.click(T("composer-send", {}, { within: chat }), { label: "composer-send (pergunta com o master trabalhando)" });
    const askedAt = Date.now();
    let answer = null;
    let busyAtAnswer = null;
    let question = null;
    while (Date.now() - askedAt < 60_000) {
      const st = await ctx.state();
      const items = st.conversations[team.master.id]?.items ?? [];
      const index = items.findIndex((item) => item.kind === "user" && !known.has(item.id) && item.text.includes(STEER_QUESTION));
      if (index >= 0) {
        question = items[index];
        answer = items.slice(index + 1).find((item) => item.kind === "assistant" && !known.has(item.id)) ?? null;
        if (answer) {
          busyAtAnswer = busy(st);
          break;
        }
      }
      await delay(500);
    }
    const result = {
      answeredMs: answer ? Date.now() - askedAt : null,
      answer: answer?.text.slice(0, 400) ?? null,
      busyAtAnswer,
      questionPending: question?.pending ?? null,
    };
    rec.counts.steerQuestion = result;
    await ctx.shot("pergunta-no-meio");
    if (!answer) {
      ctx.expect(false, `o master não respondeu "${STEER_QUESTION}" em 60 s: seguiu trabalhando sem responder`);
      return;
    }
    ctx.expect(busyAtAnswer, `a resposta à pergunta só veio quando o trabalho todo já tinha acabado (${fmtMs(result.answeredMs)})`);
    const shown = await ctx.tryWait(assistantsOnScreen, { predicate: (n) => n > domBefore, timeout: 5_000 });
    ctx.expect(shown.ok, "o estado tem a resposta do master, mas nenhum chat-item[data-kind=assistant] novo apareceu na tela");
  });
}

/**
 * "The bot runs but there is no following what it does": a delegated task
 * must say what it is doing, on the master's card and on the child's own
 * chat, and keep saying it as it changes; the master must say it waits.
 * Collects (a)–(e) and fails with all of them, not at the first.
 */
async function scenarioWatch(ctx) {
  const { rec } = ctx;
  const team = await ctx.step("montar master + Modelagem (API)", () => setupWatchTeam(ctx));
  await ctx.step("abrir Bots no master", () => openTeamOnMaster(ctx, team));
  const masterChat = T("bot-chat", { botId: team.master.id }, { visible: true });
  const childChat = T("bot-chat", { botId: team.modelagem.id }, { visible: true });
  const results = {};
  const series = { master: [], child: [] };
  rec.counts.watch = { results, series };
  let masterTexts = [];
  const stopShots = startPeriodicShots(ctx, "watch", 5_000);
  try {
    await ctx.step("pedir a delegação", () => sendMessage(ctx, team.master.id, WATCH_PROMPT));
    const sentAt = Date.now();

    const MASTER_PROBE = `(() => {
      const chat = __one(${S(masterChat)});
      if (!chat) return { shown: false };
      const activity = chat.querySelector('[data-testid="bot-activity"]');
      return {
        shown: true,
        running: chat.getAttribute("data-running"),
        botActivity: activity ? __text(activity.querySelector(".bot-activity__text") || activity) : null,
        botActivityFull: activity ? __text(activity) : null,
        botActivityVisible: activity ? __visible(activity) : false,
        cards: __all({ testid: "task-card", within: ${S(masterChat)} })
          .filter((el) => el.getAttribute("data-variant") === "compact")
          .map((el) => {
            const act = el.querySelector('[data-testid="task-activity"]');
            return {
              id: el.getAttribute("data-task-id"), bot: el.getAttribute("data-bot-name"),
              status: el.getAttribute("data-status"),
              activity: act ? __text(act.querySelector(".bot-activity__text") || act) : null,
              activityFull: act ? __text(act) : null,
              activityVisible: act ? __visible(act) : false,
            };
          }),
      };
    })()`;

    // (a) and (d): the master's chat, from the card's appearance up to 15 s
    // into the task.
    const task = await ctx.step("(a) atividade no cartão do master e (d) bot-activity", async () => {
      let found = null;
      let lastSample = 0;
      let lastState = 0;
      let idleSince = null;
      for (;;) {
        const now = Date.now();
        const probe = await ctx.ev(MASTER_PROBE);
        if (!found && probe.shown) {
          const card = probe.cards.find((item) => item.bot === team.modelagem.name);
          if (card) {
            const st = await ctx.state();
            const stateTask = st.tasks[card.id];
            if (stateTask) {
              found = stateTask;
              rec.counts.watch.taskId = found.id;
              rec.counts.watch.cardSeenAfterStartMs = now - found.startedAt;
              debug(`[watch] cartão ${found.id} visto ${fmtMs(now - found.startedAt)} depois do início da tarefa`);
              await ctx.shot("watch-cartao", { dump: false });
            }
          }
        }
        const card = found ? probe.cards?.find((item) => item.id === found.id) : null;
        if (now - lastSample >= 1_000) {
          lastSample = now;
          const st = await ctx.state().catch(() => null);
          series.master.push({
            t: now - sentAt,
            sinceTaskMs: found ? now - found.startedAt : null,
            card: card?.activity ?? null,
            botActivity: probe.botActivity ?? null,
            running: probe.running ?? null,
            stateTaskActivity: found ? (st?.tasks?.[found.id]?.activity?.text ?? null) : null,
            stateMasterActivity: st?.conversations?.[team.master.id]?.activity?.text ?? null,
          });
        }
        if (found) {
          const since = now - found.startedAt;
          if (!results.a && card?.activity) {
            results.a = { ok: since <= 10_000, ms: since, text: card.activity, visible: card.activityVisible };
          }
          if (!results.d && probe.botActivity) {
            results.d = { ok: true, ms: since, text: probe.botActivity, visible: probe.botActivityVisible };
          }
          if ((results.a && results.d) || since > 15_000) return found;
        } else {
          if (now - lastState >= 1_000) {
            lastState = now;
            const st = await ctx.state();
            if (!st.conversations[team.master.id]?.running && !tasksOf(st, team.master.id).length) {
              idleSince ??= now;
              if (now - idleSince > 20_000) {
                throw fatal(`O master parou sem delegar ao Modelagem. Último texto: ${lastAssistantText(st, team.master.id)}`);
              }
            } else {
              idleSince = null;
            }
          }
          if (now - sentAt > 4 * 60_000) {
            throw fatal(
              `Em 4 min nenhum task-card[data-variant=compact] do Modelagem apareceu no chat do master. Cartões: ${JSON.stringify(probe.cards ?? null)}\nTela: ${await ctx.dumpSummary()}`,
            );
          }
        }
        await delay(250);
      }
    });
    const cardTexts = [...new Set(series.master.map((sample) => sample.card).filter(Boolean))];
    masterTexts = [...new Set(series.master.map((sample) => sample.botActivity).filter(Boolean))];
    results.a ??= { ok: false, ms: null, text: null };
    results.a.seen = cardTexts;
    results.d ??= { ok: false, ms: null, text: null };
    results.d.seen = masterTexts;

    // (b): the child's chat, through the card's bot link (the bot row if the
    // link does not get there).
    const HEADER_PROBE = `(() => {
      const TASK = ${JSON.stringify(task.id)};
      const chat = __one(${S(childChat)});
      if (!chat) return { shown: false };
      const header = __all({ testid: "task-card", within: ${S(childChat)} })
        .find((el) => el.getAttribute("data-task-id") === TASK && el.getAttribute("data-variant") === "header");
      const act = header ? header.querySelector('[data-testid="task-activity"]') : null;
      const items = __all({ testid: "chat-item", within: ${S(childChat)} })
        .filter((el) => el.getAttribute("data-task-id") === TASK);
      return {
        shown: true,
        header: Boolean(header),
        headerStatus: header ? header.getAttribute("data-status") : null,
        activity: act ? __text(act.querySelector(".bot-activity__text") || act) : null,
        activityFull: act ? __text(act) : null,
        activityVisible: act ? __visible(act) : false,
        delegation: items.filter((el) => el.getAttribute("data-kind") === "delegation").length,
        others: items.filter((el) => el.getAttribute("data-kind") !== "delegation").length,
      };
    })()`;
    await ctx.step("(b) abrir o chat do Modelagem pelo cartão", async () => {
      const clickedAt = Date.now();
      let via = "task-card-bot";
      const card = T("task-card", { taskId: task.id, variant: "compact" }, { within: masterChat });
      await ctx.click(T("task-card-bot", {}, { within: card }), { label: "task-card-bot do cartão do Modelagem" });
      const reached = await ctx.tryWait(`__all(${S(childChat)}).length`, { predicate: (n) => n >= 1, timeout: 3_000 });
      if (!reached.ok) {
        via = "bot-row";
        ctx.warn("task-card-bot não abriu o chat do Modelagem em 3 s; usei a bot-row");
        await ctx.click(T("bot-row", { botId: team.modelagem.id }), { label: "bot-row do Modelagem" });
      }
      const header = await ctx.tryWait(HEADER_PROBE, {
        predicate: (value) => value?.shown && value.header && Boolean(value.activity),
        timeout: Math.max(1_000, clickedAt + 10_000 - Date.now()),
        interval: 250,
      });
      const last = header.ok ? header.value : await ctx.ev(HEADER_PROBE);
      results.b = { ok: header.ok, via, ms: Date.now() - clickedAt, last };
      await ctx.shot("watch-chat-do-modelagem", { dump: false });
    });

    // (c) and (e): 30 s in the child's chat, one sample a second.
    await ctx.step("(c) atividade muda e (e) log ao vivo, 30 s no chat do Modelagem", async () => {
      const started = Date.now();
      for (let i = 0; i < 30; i += 1) {
        const probe = await ctx.ev(HEADER_PROBE);
        const st = await ctx.state();
        const stateTask = st.tasks[task.id];
        series.child.push({
          t: Date.now() - started,
          activity: probe?.activity ?? null,
          norm: normActivity(probe?.activity),
          shown: probe?.shown ?? false,
          header: probe?.header ?? false,
          others: probe?.others ?? 0,
          status: stateTask?.status ?? null,
          stateActivity: stateTask?.activity?.text ?? null,
          steps: stateTask?.steps.length ?? 0,
          lastStep: stateTask?.steps.at(-1)?.slice(0, 90) ?? null,
        });
        if (stateTask?.status !== "running") break;
        await delay(Math.max(0, started + (i + 1) * 1_000 - Date.now()));
      }
      const changes = countChanges(series.child.map((sample) => sample.norm));
      const changesIgnoringNumbers = countChanges(series.child.map((sample) => sample.norm.replace(/\d+/gu, "#")));
      const stateChanges = countChanges(series.child.map((sample) => normActivity(sample.stateActivity)));
      const stepsFrom = series.child[0]?.steps ?? 0;
      const stepsTo = series.child.at(-1)?.steps ?? 0;
      const ended = series.child.at(-1)?.status !== "running";
      results.c = {
        ok: changes >= 2,
        changes,
        changesIgnoringNumbers,
        stateChanges,
        samples: series.child.length,
        distinct: [...new Set(series.child.map((sample) => sample.activity).filter(Boolean))],
        stateStepsDuring: stepsTo - stepsFrom,
        taskEndedMs: ended ? series.child.at(-1)?.t : null,
      };
      const running = series.child.filter((sample) => sample.status === "running");
      results.e = {
        ok: running.some((sample) => sample.others > 0),
        maxWhileRunning: Math.max(0, ...running.map((sample) => sample.others)),
        maxOverall: Math.max(0, ...series.child.map((sample) => sample.others)),
      };
    });
  } finally {
    await stopShots();
    await ctx.shot("watch-fim");
  }

  const lines = [];
  const mark = (ok) => (ok ? "ok" : "FALHOU");
  const a = results.a;
  lines.push(
    `(a) task-activity no cartão compacto em ≤10 s: ${mark(a.ok)} — `
    + (a.text ? `primeiro texto em ${fmtMs(a.ms)}: "${a.text}"` : "nunca teve texto em 15 s")
    + `; textos vistos: ${JSON.stringify(a.seen)}`,
  );
  const b = results.b ?? { ok: false, last: null };
  lines.push(
    `(b) chat do filho com task-card[header] e task-activity em ≤10 s (via ${b.via ?? "?"}): ${mark(b.ok)} — último: ${JSON.stringify(b.last)}`,
  );
  const c = results.c ?? { ok: false };
  lines.push(
    `(c) atividade muda ≥2x em 30 s: ${mark(c.ok)} — ${c.changes ?? 0} mudança(s) em ${c.samples ?? 0} amostras; `
    + `${c.changesIgnoringNumbers ?? 0} sem contar números; no estado do main a atividade mudou ${c.stateChanges ?? "?"}x e houve ${c.stateStepsDuring ?? "?"} passo(s) novo(s)`
    + `${c.taskEndedMs != null ? `; a tarefa terminou em ${fmtMs(c.taskEndedMs)}` : ""}; `
    + `textos: ${JSON.stringify(c.distinct ?? [])}`,
  );
  const d = results.d;
  lines.push(
    `(d) bot-activity no chat do master enquanto espera: ${mark(d.ok)} — `
    + (d.text ? `"${d.text}" em ${fmtMs(d.ms)}` : "ausente ou vazio") + `; vistos: ${JSON.stringify(d.seen)}`,
  );
  const e = results.e ?? { ok: false };
  lines.push(
    `(e) chat-item com o data-task-id no chat do filho antes do fim: ${mark(e.ok)} — máx. ${e.maxWhileRunning ?? 0} com a tarefa rodando (${e.maxOverall ?? 0} no total)`,
  );
  rec.counts.watch.summary = lines;
  for (const line of lines) debug(`[watch] ${line}`);
  if (c.ok && c.changesIgnoringNumbers < 2) {
    ctx.warn(`a atividade só mudou nos números (contador de tokens?): ${JSON.stringify(c.distinct)}`);
  }
  const headerText = results.b?.last?.activity;
  if (headerText && /^trabalhando/iu.test(headerText)) {
    ctx.warn(`o cabeçalho do filho mostrava o texto padrão "${headerText}" (o main ainda não tinha mandado atividade)`);
  }
  if (c.ok && d.ok && masterTexts.length === 1 && /come[cç]/iu.test(masterTexts[0])) {
    ctx.warn(`o bot-activity do master nunca saiu de "${masterTexts[0]}"`);
  }
  const failed = ["a", "b", "c", "d", "e"].filter((key) => !(results[key]?.ok));
  if (failed.length > 0) {
    throw fatal(`Acompanhamento ao vivo falhou em ${failed.map((key) => `(${key})`).join(" ")}:\n${lines.join("\n")}`);
  }
}

// ─── Live view of a working bot ─────────────────────────────────────────────

/** The live view's text as a user sees it, clocks out: what counts as "the
 * screen changed". `numbers: false` also drops numbers (a token counter). */
function liveSignature(sample, { numbers = true } = {}) {
  if (!sample?.shown) return "(fora da tela)";
  const clean = (text) => {
    const value = normActivity(text ?? "");
    return numbers ? value : value.replace(/\d+/gu, "#");
  };
  return [
    sample.live ? `${sample.live.phase ?? ""}|${clean(sample.live.text)}` : "(sem bot-live)",
    ...sample.items.map((item) => `${item.kind}|${clean(item.text)}`),
  ].join("\n");
}

/** The longest stretch, while the task ran, with no change of `signature`. */
function longestSilence(samples, signature) {
  const running = samples.filter((sample) => sample.status === "running");
  if (running.length === 0) return { ms: null };
  let lastChange = running[0].t;
  let previous = signature(running[0]);
  let longest = { ms: 0, fromMs: running[0].t, toMs: running[0].t };
  for (const sample of running.slice(1)) {
    const current = signature(sample);
    if (current !== previous) {
      if (sample.t - lastChange > longest.ms) longest = { ms: sample.t - lastChange, fromMs: lastChange, toMs: sample.t };
      lastChange = sample.t;
      previous = current;
    }
  }
  const end = running[running.length - 1].t;
  if (end - lastChange > longest.ms) longest = { ms: end - lastChange, fromMs: lastChange, toMs: end, untilEnd: true };
  return longest;
}

/**
 * The live view of a bot that thinks for minutes (Opus, high reasoning):
 * the master's team-live row shows up and moves; in the child's chat,
 * sampled every 500 ms, bot-live is there, the screen never stays still
 * long, the thinking, the file being written and the command show, and
 * thought / output items are left in the log. Collects every check.
 */
async function scenarioLiveview(ctx) {
  const { rec } = ctx;
  const team = await ctx.step("montar master + Modelagem opus/alto (API)", async () => {
    await installProfile(ctx);
    const project = await addProjectApi(ctx, ctx.projectDir);
    const now = Date.now();
    const master = {
      id: randomUUID(), name: "Diretor", parentId: null, engine: "claude", accountId: PROFILE_ID,
      model: MASTER_MODEL, instructions: "", permission: PERMISSION, cwd: project.path, createdAt: now,
    };
    const modelagem = {
      id: randomUUID(), name: "Modelagem", parentId: master.id, engine: "claude", accountId: PROFILE_ID,
      model: "opus", effort: "high", instructions: LIVEVIEW_MODELAGEM_INSTRUCTIONS, permission: PERMISSION,
      createdAt: now + 1,
    };
    for (const bot of [master, modelagem]) await saveBotApi(ctx, bot);
    rec.counts.team = { master: master.id, modelagem: modelagem.id, model: "opus", effort: "high" };
    return { project, master, modelagem };
  });
  await ctx.step("abrir Bots no master", () => openTeamOnMaster(ctx, team));
  const masterChat = T("bot-chat", { botId: team.master.id }, { visible: true });
  const childChat = T("bot-chat", { botId: team.modelagem.id }, { visible: true });
  const series = { team: [], child: [] };
  const live = { series, phasesSeen: [] };
  rec.counts.liveview = live;
  const stopShots = startPeriodicShots(ctx, "liveview", 10_000);
  const deadline = Date.now() + 20 * 60_000;
  try {
    await ctx.step("pedir a delegação", () => sendMessage(ctx, team.master.id, LIVEVIEW_PROMPT));
    const sentAt = Date.now();

    const task = await ctx.step("esperar a tarefa do Modelagem", async () => {
      for (;;) {
        const st = await ctx.state();
        const found = tasksOf(st, team.master.id).find((item) => item.botId === team.modelagem.id);
        if (found) return found;
        if (Date.now() - sentAt > 4 * 60_000) {
          throw fatal(`Em 4 min o master não delegou ao Modelagem. Último texto: ${lastAssistantText(st, team.master.id)}`);
        }
        await delay(500);
      }
    });
    live.taskId = task.id;

    await ctx.step("team-live no chat do master", async () => {
      const probe = `(() => {
        const chat = __one(${S(masterChat)});
        if (!chat) return null;
        return {
          panel: __all({ testid: "team-live", within: ${S(masterChat)} }).length > 0,
          rows: __all({ testid: "team-live-row", within: ${S(masterChat)} }).map((el) => ({
            bot: el.getAttribute("data-bot-name"), text: (el.innerText || "").trim().slice(0, 300), visible: __visible(el),
          })),
        };
      })()`;
      let appearedMs = null;
      let changes = 0;
      let previous = null;
      for (;;) {
        const now = Date.now();
        const sample = await ctx.ev(probe);
        const row = sample?.rows.find((item) => item.bot === team.modelagem.name);
        series.team.push({ t: now - task.startedAt, panel: sample?.panel ?? false, row: row ? row.text : null });
        if (row && appearedMs === null) {
          appearedMs = now - task.startedAt;
          await ctx.shot("liveview-team-live", { dump: false });
        }
        const current = row ? normActivity(row.text) : null;
        if (current && previous !== null && current !== previous) changes += 1;
        if (current) previous = current;
        const since = now - task.startedAt;
        if ((appearedMs !== null && changes >= 2) || since > 30_000) break;
        await delay(500);
      }
      live.teamLive = { appearedMs, changes, distinct: [...new Set(series.team.map((item) => item.row).filter(Boolean))].slice(0, 12) };
      ctx.expect(
        appearedMs !== null && appearedMs <= 10_000,
        appearedMs === null
          ? "team-live: nenhuma team-live-row do Modelagem no chat do master em 30 s de tarefa"
          : `team-live: a linha do Modelagem só apareceu ${fmtMs(appearedMs)} depois do início da tarefa (meta: 10 s)`,
      );
      ctx.expect(changes >= 1, `team-live: a linha do Modelagem não mudou em ${fmtMs(30_000)} de tarefa (${JSON.stringify(live.teamLive.distinct)})`);
    });

    await ctx.step("chat do Modelagem ao vivo (amostra de 500 ms)", async () => {
      await selectBotRow(ctx, team.modelagem.id, team.modelagem.name);
      const probe = `(() => {
        const TASK = ${JSON.stringify(task.id)};
        const chat = __one(${S(childChat)});
        if (!chat) return { shown: false };
        const part = (id) => {
          const el = chat.querySelector('[data-testid="' + id + '"]');
          return el && __visible(el) ? (el.innerText || "").trim() : null;
        };
        const panel = chat.querySelector('[data-testid="bot-live"]');
        return {
          shown: true,
          live: panel && __visible(panel) ? { phase: panel.getAttribute("data-phase"), text: (panel.innerText || "").trim().slice(-3000) } : null,
          thought: part("bot-live-thought"),
          code: part("bot-live-code"),
          codeFile: (chat.querySelector('[data-testid="bot-live-code"]') || { getAttribute: () => null }).getAttribute("data-file"),
          command: part("bot-live-command"),
          items: __all({ testid: "chat-item", within: ${S(childChat)} })
            .filter((el) => el.getAttribute("data-task-id") === TASK && __visible(el))
            .map((el) => ({ kind: el.getAttribute("data-kind"), text: (el.innerText || "").trim().slice(-500) })),
        };
      })()`;
      const started = Date.now();
      let status = "running";
      let lastState = 0;
      for (;;) {
        const now = Date.now();
        if (now - lastState >= 1_000) {
          lastState = now;
          status = (await ctx.state()).tasks[task.id]?.status ?? "missing";
        }
        const sample = await ctx.ev(probe);
        const entry = {
          t: now - started,
          status,
          shown: sample.shown,
          phase: sample.live?.phase ?? null,
          live: sample.live,
          thought: sample.thought,
          code: sample.code,
          codeFile: sample.codeFile ?? null,
          command: sample.command,
          items: sample.items ?? [],
        };
        series.child.push(entry);
        if (entry.phase && !live.phasesSeen.includes(entry.phase)) {
          live.phasesSeen.push(entry.phase);
          await ctx.shot(`liveview-fase-${entry.phase}`, { dump: false });
        }
        if (status !== "running") break;
        if (now > deadline) throw fatal(`A tarefa do Modelagem ainda rodava depois de 20 min (${series.child.length} amostras)`);
        await delay(Math.max(0, started + series.child.length * 500 - Date.now()));
      }
      live.taskStatus = status;
      live.runMs = Date.now() - started;
    });
  } finally {
    await stopShots();
    await ctx.shot("liveview-fim");
  }

  // ── Measures ────────────────────────────────────────────────────────────
  const samples = series.child;
  const running = samples.filter((sample) => sample.status === "running");
  const withLive = running.filter((sample) => sample.live);
  const silence = longestSilence(samples, (sample) => liveSignature(sample));
  const silenceNoNumbers = longestSilence(samples, (sample) => liveSignature(sample, { numbers: false }));
  const thoughts = running.filter((sample) => sample.thought);
  const codes = samples.filter((sample) => sample.code);
  let codeGrew = 0;
  for (let i = 1; i < samples.length; i += 1) {
    const before = samples[i - 1].code?.length ?? 0;
    const now = samples[i].code?.length ?? 0;
    if (samples[i].code && samples[i - 1].code && now > before) codeGrew += 1;
  }
  const codeNamesFile = codes.some((sample) => /gerar_heroi|\.py\b/iu.test(`${sample.codeFile ?? ""} ${sample.code} ${sample.live?.text ?? ""}`));
  const codeFiles = [...new Set(codes.map((sample) => sample.codeFile).filter(Boolean))];
  const commands = samples.filter((sample) => sample.command);
  const outputs = samples.some((sample) => sample.items.some((item) => item.kind === "output"));
  const finalThoughts = await ctx.ev(
    `__all({ testid: "chat-item", attrs: { "data-kind": "thought" }, within: ${S(childChat)} }).length`,
  ).catch(() => 0);
  const st = await ctx.state();
  const stateThoughts = (st.conversations[team.modelagem.id]?.items ?? []).filter((item) => item.kind === "thought").length;
  const files = {
    py: existsSync(join(team.project.path, "models", "gerar_heroi.py")),
    obj: existsSync(join(team.project.path, "models", "heroi.obj")),
  };
  Object.assign(live, {
    samples: samples.length,
    runningSamples: running.length,
    liveCoverage: running.length ? Number((withLive.length / running.length).toFixed(3)) : null,
    longestSilenceMs: silence.ms,
    longestSilence: silence,
    longestSilenceIgnoringNumbersMs: silenceNoNumbers.ms,
    thoughtSamples: thoughts.length,
    thoughtExample: thoughts[0]?.thought?.slice(0, 200) ?? null,
    codeSamples: codes.length,
    codeGrowth: codeGrew,
    codeNamesFile,
    codeFiles,
    commandSamples: commands.length,
    commandExample: commands[0]?.command?.slice(0, 200) ?? null,
    outputItems: outputs,
    thoughtItemsAtEnd: { dom: finalThoughts, state: stateThoughts },
    files,
  });
  // The series in the report: compact, one line per sample.
  live.series.child = samples.map((sample) => ({
    t: sample.t,
    status: sample.status,
    phase: sample.phase,
    sig: createHash("sha1").update(liveSignature(sample)).digest("hex").slice(0, 8),
    thought: sample.thought ? sample.thought.length : 0,
    code: sample.code ? sample.code.length : 0,
    command: sample.command ? sample.command.slice(0, 60) : null,
    items: sample.items.map((item) => item.kind).join(","),
  }));
  debug(`[liveview] medidas ${JSON.stringify({ ...live, series: undefined })}`);

  ctx.expect(live.taskStatus === "done", `a tarefa do Modelagem terminou como ${live.taskStatus}`);
  ctx.expect(
    live.liveCoverage !== null && live.liveCoverage >= 0.8,
    `(a) bot-live visível em só ${Math.round((live.liveCoverage ?? 0) * 100)}% das ${running.length} amostras com a tarefa rodando`,
  );
  ctx.expect(
    silence.ms !== null && silence.ms < 15_000,
    `(b) maior silêncio de ${fmtMs(silence.ms)} (de ${fmtMs(silence.fromMs)} a ${fmtMs(silence.toMs)}${silence.untilEnd ? ", até o fim" : ""}) sem nenhuma mudança visível no bot-live nem no log (meta < 15 s); sem contar números: ${fmtMs(silenceNoNumbers.ms)}`,
  );
  ctx.expect(thoughts.length > 0, "(c) bot-live-thought nunca apareceu com texto enquanto a tarefa rodava");
  ctx.expect(
    codes.length > 0 && codeGrew > 0 && codeNamesFile,
    `(d) bot-live-code: ${codes.length} amostra(s) com código, cresceu ${codeGrew}x, nome do .py ${codeNamesFile ? "visível" : "ausente"}`,
  );
  ctx.expect(outputs || commands.length > 0, "(e) nem chat-item[data-kind=output] depois de rodar, nem bot-live-command durante a execução");
  ctx.expect(finalThoughts > 0, `(f) nenhum chat-item[data-kind=thought] no fim (no estado: ${stateThoughts})`);
  if (!files.py || !files.obj) ctx.warn(`arquivos no projeto: gerar_heroi.py ${files.py ? "ok" : "ausente"}, heroi.obj ${files.obj ? "ok" : "ausente"}`);
  if (silence.ms !== null && silence.ms < 15_000 && silenceNoNumbers.ms >= 15_000) {
    ctx.warn(`o silêncio só fica abaixo de 15 s por causa de números (contador de tokens?): sem eles, ${fmtMs(silenceNoNumbers.ms)}`);
  }
  for (const phase of ["thinking", "writing", "running"]) {
    if (!live.phasesSeen.includes(phase)) ctx.warn(`a fase ${phase} nunca apareceu em bot-live[data-phase]`);
  }
}

// ─── Viewer (preview dock) ──────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A solid-colour 8-bit RGB PNG, built by hand. */
function makeSolidPng(width, height, [r, g, b]) {
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = r;
    row[2 + x * 3] = g;
    row[3 + x * 3] = b;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Decodes an 8-bit, non-interlaced PNG (grey, grey+alpha, RGB, RGBA) —
 * what Chromium's screenshots and Electron's capturePage write. */
function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error("não é PNG");
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (pos + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString("ascii", pos + 4, pos + 8);
    const data = buffer.subarray(pos + 8, pos + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + length;
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (depth !== 8 || interlace !== 0 || !channels) {
    throw new Error(`PNG não suportado (profundidade ${depth}, cor ${colorType}, entrelaçado ${interlace})`);
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const current = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? current[x - channels] : 0;
      const b = previous[x];
      const c = x >= channels ? previous[x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      current[x] = value & 0xff;
    }
    previous = current;
  }
  return { width, height, channels, data: out };
}

/** How varied an image is: its dominant colour, the share of pixels far
 * from it, and how many are red (the test page's square). */
function pixelStats(image) {
  const { width, height, channels, data } = image;
  const total = width * height;
  const rgb = (index) => {
    const offset = index * channels;
    return channels <= 2
      ? [data[offset], data[offset], data[offset]]
      : [data[offset], data[offset + 1], data[offset + 2]];
  };
  const counts = new Map();
  for (let i = 0; i < total; i += 1) {
    const [r, g, b] = rgb(i);
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let dominantKey = 0;
  let dominantCount = 0;
  for (const [key, count] of counts) {
    if (count > dominantCount) {
      dominantKey = key;
      dominantCount = count;
    }
  }
  const dominant = [((dominantKey >> 10) & 31) << 3, ((dominantKey >> 5) & 31) << 3, (dominantKey & 31) << 3];
  let differing = 0;
  let red = 0;
  for (let i = 0; i < total; i += 1) {
    const [r, g, b] = rgb(i);
    if (Math.abs(r - dominant[0]) > 24 || Math.abs(g - dominant[1]) > 24 || Math.abs(b - dominant[2]) > 24) differing += 1;
    if (r > 180 && g < 80 && b < 80) red += 1;
  }
  return {
    width,
    height,
    colors: counts.size,
    dominant,
    dominantShare: Number((dominantCount / total).toFixed(4)),
    differingRatio: Number((differing / total).toFixed(4)),
    redRatio: Number((red / total).toFixed(4)),
    hash: createHash("sha1").update(data).digest("hex").slice(0, 12),
  };
}

const PREVIEW_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>E2E Preview</title></head>
<body style="margin:0;background:#ffffff;font-family:sans-serif">
<canvas id="quadro" width="480" height="480" style="display:block"></canvas>
<p style="padding:8px"><a id="segunda" href="/segunda" target="_blank">Abrir a segunda página</a></p>
<script>
const g = document.getElementById("quadro").getContext("2d");
g.fillStyle = "#ff0000";
g.fillRect(40, 40, 400, 400);
</script>
</body></html>`;
const PREVIEW_SECOND_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>E2E Segunda</title></head>
<body style="font-family:sans-serif"><h1>Segunda</h1></body></html>`;

/** The test pages, on 127.0.0.1 and a free port; every request is logged. */
async function startPreviewServer() {
  const requests = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    requests.push({ path, at: Date.now() });
    const send = (status, body, type = "text/html; charset=utf-8") => {
      response.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      response.end(body);
    };
    if (path.startsWith("/segunda")) send(200, PREVIEW_SECOND_PAGE);
    else if (path === "/" || path.startsWith("/?") || path.startsWith("/terminal")) send(200, PREVIEW_PAGE);
    else if (path.startsWith("/favicon")) send(204, "");
    else send(404, "não existe", "text/plain; charset=utf-8");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  return {
    port,
    origin,
    url: `${origin}/`,
    requests,
    hits: (prefix) => requests.filter((item) => item.path === prefix || item.path.startsWith(`${prefix}?`)).length,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const CUBE_OBJ = [
  "# Cubo E2E com UVs",
  "o Cubo",
  "v -1 -1 1", "v 1 -1 1", "v 1 1 1", "v -1 1 1",
  "v -1 -1 -1", "v 1 -1 -1", "v 1 1 -1", "v -1 1 -1",
  "vt 0 0", "vt 1 0", "vt 1 1", "vt 0 1",
  "f 1/1 2/2 3/3 4/4", "f 6/1 5/2 8/3 7/4", "f 5/1 1/2 4/3 8/4",
  "f 2/1 6/2 7/3 3/4", "f 4/1 3/2 7/3 8/4", "f 5/1 6/2 2/3 1/4",
  "",
].join("\n");
const TEXT_MARKER = "Visualizador E2E: texto de teste";

async function writePreviewFiles(dir) {
  await mkdir(dir, { recursive: true });
  const image = join(dir, "imagem.png");
  const model = join(dir, "cubo.obj");
  const text = join(dir, "notas.txt");
  await writeFile(image, makeSolidPng(64, 48, [30, 90, 220]));
  await writeFile(model, CUBE_OBJ);
  await writeFile(text, `${TEXT_MARKER}\nsegunda linha: ação, café, 123\n`);
  return { image, model, text };
}

/**
 * Nothing this test clicks may leave the app: window.open (what xterm's web
 * links do by default, and main turns into the system browser), the
 * viewer's "open outside" and the bots' "open with the system app" are
 * replaced by recorders. Returns which could be replaced.
 */
async function guardExternal(ctx) {
  const result = await ctx.ev(`(() => {
    const log = window.__e2eExternal = window.__e2eExternal || [];
    const result = { windowOpen: false, openExternal: false, openPath: false, frozen: {} };
    try {
      const original = window.open;
      window.open = (...args) => { log.push({ via: "window.open", args: args.map(String) }); return null; };
      result.windowOpen = window.open !== original;
    } catch (error) { result.windowOpenError = String(error); }
    for (const [name, group, method] of [["openExternal", "preview", "openExternal"], ["openPath", "bots", "openPath"]]) {
      try {
        const api = window.headTerminal && window.headTerminal[group];
        if (!api) continue;
        result.frozen[group] = Object.isFrozen(api);
        const original = api[method];
        api[method] = (...args) => { log.push({ via: group + "." + method, args: args.map(String) }); return Promise.resolve(); };
        result[name] = api[method] !== original;
      } catch (error) { result[name + "Error"] = String(error); }
    }
    return result;
  })()`);
  debug(`[${ctx.rec.id}] guarda externa ${JSON.stringify(result)}`);
  return result;
}

async function externalCalls(ctx) {
  return ctx.ev("window.__e2eExternal || []");
}

const DOCK = T("preview-dock", {}, { visible: true });
const DOCK_WIDTH = `(() => { const el = __one(${S(DOCK)}); return el ? Math.round(el.getBoundingClientRect().width) : 0; })()`;
const ACTIVE_WEBVIEW = `(() => {
  const wv = __all({ testid: "preview-webview", visible: true })[0];
  return wv ? { url: wv.getAttribute("data-url"), id: wv.getAttribute("data-webcontents-id") } : null;
})()`;
const TAB_LIST = `__all({ testid: "preview-tab" }).map((el) => ({
  kind: el.getAttribute("data-kind"), title: el.getAttribute("data-title"), active: el.getAttribute("data-active"),
}))`;

function sameUrl(a, b) {
  const clean = (value) => String(value ?? "").replace(/\/+$/u, "");
  return Boolean(a) && clean(a) === clean(b);
}

async function dockTabs(ctx) {
  return ctx.ev(TAB_LIST);
}

async function tabSummary(ctx) {
  return (await dockTabs(ctx)).map((tab) => `${tab.kind}:${tab.title}`);
}

async function webviewEval(ctx, code, { userGesture = false } = {}) {
  return ctx.ev(
    `(() => {
      const wv = __all({ testid: "preview-webview", visible: true })[0];
      if (!wv) throw new Error("nenhum preview-webview visível");
      return wv.executeJavaScript(${JSON.stringify(code)}, ${userGesture ? "true" : "false"});
    })()`,
    true,
  );
}

/** The tab's page stopped loading (reload is "stop" meanwhile). */
async function waitBrowserIdle(ctx, timeout = 10_000) {
  return ctx.tryWait(
    `(__one({ testid: "preview-reload", visible: true }) || { getAttribute: () => "false" }).getAttribute("data-loading") !== "true"`,
    { timeout, interval: 150 },
  );
}

async function waitWebviewUrl(ctx, url, timeout = 15_000) {
  return ctx.waitFor(`preview-webview visível com data-url=${url}`, ACTIVE_WEBVIEW, {
    predicate: (webview) => sameUrl(webview?.url, url),
    timeout,
  });
}

async function openDock(ctx) {
  if ((await ctx.count(DOCK)) === 0) {
    await ctx.click(T("preview-toggle"));
    await ctx.waitVisible(T("preview-dock"), "preview-dock visível depois de preview-toggle");
  }
}

/** Opens a local file through the viewer's own store, as the app does. */
async function openFileInPreview(ctx, path) {
  const result = await ctx.ev(
    `import("/src/core/preview-store.ts").then(async (m) => {
      const store = m.usePreviewStore && m.usePreviewStore.getState ? m.usePreviewStore.getState() : null;
      const open = typeof m.openPreview === "function" ? m.openPreview : store && store.openPreview;
      if (typeof open !== "function") return { ok: false, exports: Object.keys(m), store: store ? Object.keys(store) : null };
      await open({ kind: "file", path: ${JSON.stringify(path)} });
      return { ok: true };
    })`,
    true,
  );
  if (!result?.ok) {
    throw fatal(`/src/core/preview-store.ts não tem openPreview (exports: ${JSON.stringify(result?.exports)}, store: ${JSON.stringify(result?.store)})`);
  }
}

/** The tab on screen is of `kind` and shows no preview-error. */
async function expectActiveTab(ctx, kind, label) {
  const state = await ctx.waitFor(
    `aba ativa do dock com data-kind=${kind}${label ? ` (${label})` : ""}`,
    `({
      tabs: ${TAB_LIST},
      error: (() => { const el = __one({ testid: "preview-error", visible: true }); return el ? __text(el) : null; })(),
      dock: __all(${S(DOCK)}).length,
    })`,
    {
      predicate: (value) => value.error !== null || (value.dock > 0 && value.tabs.some((tab) => tab.active === "true" && tab.kind === kind)),
      timeout: 10_000,
    },
  );
  if (state.error !== null) throw fatal(`O dock mostrou preview-error ao abrir ${label ?? kind}: "${state.error}"`);
  const active = state.tabs.find((tab) => tab.active === "true");
  if (label && !String(active?.title ?? "").includes(label)) {
    ctx.warn(`a aba ativa (${active?.title}) não tem "${label}" no data-title`);
  }
  return active;
}

async function expectImageLoaded(ctx, width) {
  const image = await ctx.waitFor(
    "preview-image carregada (naturalWidth > 0)",
    `(() => {
      const el = __one({ testid: "preview-image", visible: true });
      const img = el && (el.tagName === "IMG" ? el : el.querySelector("img"));
      return img ? { complete: img.complete, w: img.naturalWidth, h: img.naturalHeight, src: String(img.currentSrc || img.src || "").slice(0, 90) } : null;
    })()`,
    { predicate: (value) => value?.complete && value.w > 0, timeout: 10_000 },
  );
  if (width && image.w !== width) ctx.warn(`preview-image com naturalWidth=${image.w}, o PNG tem ${width}`);
  if (!image.src.startsWith("ht-preview:")) ctx.warn(`preview-image não vem de ht-preview:// (${image.src})`);
  return image;
}

/** Screenshots the model's canvas until it is not one flat colour (three
 * drew something) or 8 s pass; returns the last crop and its stats. */
async function modelRender(ctx) {
  const rectExpr = `(() => {
    const host = __one({ testid: "preview-model", visible: true });
    const el = host && (host.querySelector("canvas") || host);
    if (!el) return null;
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height, canvas: el.tagName === "CANVAS" };
  })()`;
  const deadline = Date.now() + 8_000;
  let last = null;
  for (;;) {
    const rect = await ctx.ev(rectExpr);
    if (rect && rect.width > 10 && rect.height > 10) {
      const png = await ctx.cropShot(rect);
      const stats = pixelStats(decodePng(png));
      last = { rect, stats, png };
      if (stats.differingRatio >= 0.005 && stats.colors >= 2) return last;
    }
    if (Date.now() > deadline) return last;
    await delay(300);
  }
}

/** Types a URL into the active pane's shell, then Ctrl+clicks it with the
 * real mouse over its cells (position from xterm's buffer and the screen
 * element), like a user would. */
async function terminalLinkCtrlClick(ctx, url) {
  // The terminal on screen: found through React on the visible pane (as
  // e2e-fit-guard does), the registry as a fallback. Kept on window so every
  // later read is about the same instance.
  const found = await ctx.ev(
    `(async () => {
      const pane = document.querySelector(".session-workspace--visible .terminal-pane") || document.querySelector(".terminal-pane");
      const key = pane ? Object.keys(pane).find((name) => name.startsWith("__reactFiber$")) : null;
      let fiber = key ? pane[key] : null;
      let live = null;
      while (fiber && !live) {
        let hook = fiber.memoizedState;
        while (hook) {
          const value = hook.memoizedState;
          if (value && typeof value === "object" && value.terminal && value.fitAddon) { live = value.terminal; break; }
          hook = hook.next;
        }
        fiber = fiber.return;
      }
      let registered = null;
      try {
        const sm = await import("/src/core/session-manager.ts");
        const reg = await import("/src/core/terminal-registry.ts");
        const paneId = sm.useSessionStore.getState().activePaneId;
        registered = paneId ? (reg.getTerminal(paneId) || {}).terminal || null : null;
      } catch (error) {}
      const t = live || registered;
      window.__e2eTerm = t;
      if (!t) return { ok: false, why: "nenhum terminal (fibra nem registro)" };
      const screen = t.element && t.element.querySelector(".xterm-screen");
      const r = screen ? screen.getBoundingClientRect() : null;
      return {
        ok: Boolean(r && r.width > 0), source: live ? "fibra" : "registro", sameAsRegistry: live === registered,
        connected: Boolean(t.element && t.element.isConnected),
        x: r ? Math.round(r.left + r.width / 2) : 0, y: r ? Math.round(r.top + Math.min(r.height - 4, 40)) : 0,
      };
    })()`,
    true,
  );
  if (!found?.ok) throw fatal(`Não achei o terminal na tela: ${JSON.stringify(found)}`);
  // Focus it the way a user does: a click on the terminal.
  await ctx.mouse("mouseMoved", found.x, found.y);
  await ctx.mouse("mousePressed", found.x, found.y, { button: "left", buttons: 1, clickCount: 1 });
  await ctx.mouse("mouseReleased", found.x, found.y, { button: "left", buttons: 0, clickCount: 1 });
  const focusedTerminal = await ctx.ev(`Boolean(window.__e2eTerm && document.activeElement === window.__e2eTerm.textarea)`);
  if (!focusedTerminal) {
    ctx.warn(`clicar no terminal não deu foco ao textarea do xterm (foco: ${await ctx.ev("__desc(document.activeElement)")}); foquei por t.focus()`);
    await ctx.ev("(window.__e2eTerm.focus(), true)");
  }
  const focused = { ok: true, terminal: found };
  const command = `echo ${url}`;
  const TERMINAL = `const t = window.__e2eTerm || null;`;
  // Logical lines: a row xterm wrapped continues the one above.
  const LINES = `const logical = [];
    const buffer = t.buffer.active;
    for (let y = Math.max(0, buffer.length - 300); y < buffer.length; y += 1) {
      const line = buffer.getLine(y);
      if (!line) continue;
      const text = line.translateToString(false);
      if (line.isWrapped && logical.length > 0) logical[logical.length - 1].text += text;
      else logical.push({ y, text });
    }
    for (const entry of logical) entry.text = entry.text.replace(/\\s+$/, "");`;
  const typedExpr = `(async () => { ${TERMINAL} if (!t) return false; ${LINES}
    return logical.some((entry) => entry.text.includes(${JSON.stringify(command)})); })()`;
  const focusNow = async () => ctx.ev("__desc(document.activeElement)");
  await ctx.typeKeys(command);
  const typed = await ctx.tryWait(typedExpr, { awaitPromise: true, timeout: 4_000 });
  let typing = "teclas";
  if (!typed.ok) {
    typing = "xterm.input()";
    ctx.warn(`as teclas digitadas não chegaram ao terminal em 4 s (foco: ${await focusNow()}); mandei o comando por terminal.input(), a entrada de usuário do xterm`);
    await ctx.ev(`(async () => { ${TERMINAL} t.input(${JSON.stringify(command)}, true); return true; })()`, true);
  }
  await ctx.key("Enter");
  const locate = `(async () => {
    ${TERMINAL}
    if (!t) return { found: false, why: "sem terminal" };
    t.scrollToBottom();
    const URL_TEXT = ${JSON.stringify(url)};
    ${LINES}
    let pick = null;
    for (let i = logical.length - 1; i >= 0; i -= 1) {
      const col = logical[i].text.lastIndexOf(URL_TEXT);
      if (col < 0) continue;
      const candidate = { y: logical[i].y, col, text: logical[i].text, echoed: logical[i].text.slice(0, col).toLowerCase().includes("echo") };
      if (!candidate.echoed) { pick = candidate; break; }
      pick = pick || candidate;
    }
    if (!pick) {
      return { found: false, why: "a URL não apareceu no buffer",
        tail: logical.map((entry) => entry.text).filter(Boolean).slice(-6) };
    }
    // A character in the middle of the URL, wherever wrapping put it.
    const index = pick.col + Math.min(10, Math.floor(URL_TEXT.length / 2));
    const row = pick.y + Math.floor(index / t.cols) - buffer.viewportY;
    const column = index % t.cols;
    if (row < 0 || row >= t.rows) return { found: false, why: "linha fora da área visível", row };
    const screen = t.element && t.element.querySelector(".xterm-screen");
    if (!screen) return { found: false, why: "sem .xterm-screen" };
    const r = screen.getBoundingClientRect();
    const cellW = r.width / t.cols;
    const cellH = r.height / t.rows;
    return {
      found: true, echoed: pick.echoed, row, col: column, line: pick.text.slice(0, 160),
      x: Math.round(r.left + (column + 0.5) * cellW), y: Math.round(r.top + (row + 0.5) * cellH),
      cellW: Number(cellW.toFixed(2)), cellH: Number(cellH.toFixed(2)),
    };
  })()`;
  const spot = await ctx.waitFor(`a URL ecoada no terminal (${url})`, locate, {
    awaitPromise: true,
    predicate: (value) => value?.found === true && value.echoed === false,
    timeout: 15_000,
  });
  const tabsBefore = await dockTabs(ctx);
  await ctx.mouse("mouseMoved", spot.x - 4, spot.y);
  await ctx.mouse("mouseMoved", spot.x, spot.y, { modifiers: 2 });
  const hovered = await ctx.tryWait(`Boolean(document.querySelector(".xterm-cursor-pointer"))`, {
    timeout: 3_000,
    interval: 100,
  });
  await ctx.mouse("mousePressed", spot.x, spot.y, { button: "left", buttons: 1, clickCount: 1, modifiers: 2 });
  await ctx.mouse("mouseReleased", spot.x, spot.y, { button: "left", buttons: 0, clickCount: 1, modifiers: 2 });
  const opened = await ctx.tryWait(
    `(() => { const wv = __all({ testid: "preview-webview", visible: true })[0]; return wv ? wv.getAttribute("data-url") : null; })()`,
    { predicate: (value) => sameUrl(value, url), timeout: 8_000 },
  );
  return {
    typing,
    terminal: focused.terminal,
    spot,
    hovered: hovered.ok,
    openedInDock: opened.ok,
    tabsBefore: tabsBefore.length,
    tabsAfter: (await dockTabs(ctx)).length,
    external: await externalCalls(ctx),
  };
}

/** Types `echo <marker>` into the terminal on screen (clicking it first)
 * and waits for the marker on a line of its own: the shell answered. */
async function terminalEcho(ctx, marker, timeout = 15_000) {
  await ctx.ev(`(() => {
    const pane = document.querySelector(".session-workspace--visible .terminal-pane") || document.querySelector(".terminal-pane");
    const key = pane ? Object.keys(pane).find((name) => name.startsWith("__reactFiber$")) : null;
    let fiber = key ? pane[key] : null;
    let live = null;
    while (fiber && !live) {
      let hook = fiber.memoizedState;
      while (hook) {
        const value = hook.memoizedState;
        if (value && typeof value === "object" && value.terminal && value.fitAddon) { live = value.terminal; break; }
        hook = hook.next;
      }
      fiber = fiber.return;
    }
    window.__e2eTerm = live;
    return Boolean(live);
  })()`);
  const spot = await ctx.ev(`(() => {
    const screen = window.__e2eTerm && window.__e2eTerm.element.querySelector(".xterm-screen");
    if (!screen) return null;
    const r = screen.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height - 4, 40)) };
  })()`);
  if (!spot) throw fatal("Não achei o terminal na tela");
  await ctx.mouse("mouseMoved", spot.x, spot.y);
  await ctx.mouse("mousePressed", spot.x, spot.y, { button: "left", buttons: 1, clickCount: 1 });
  await ctx.mouse("mouseReleased", spot.x, spot.y, { button: "left", buttons: 0, clickCount: 1 });
  await ctx.typeKeys(`echo ${marker}`);
  await ctx.key("Enter");
  return ctx.tryWait(
    `(() => {
      const t = window.__e2eTerm;
      if (!t) return false;
      const b = t.buffer.active;
      for (let y = Math.max(0, b.length - 80); y < b.length; y += 1) {
        const line = b.getLine(y);
        if (line && line.translateToString(true).trim() === ${JSON.stringify(marker)}) return true;
      }
      return false;
    })()`,
    { timeout, interval: 250 },
  );
}

async function scenarioPreview(ctx) {
  const { rec } = ctx;
  await ctx.step("o terminal responde antes do navegador", async () => {
    const answered = await terminalEcho(ctx, "e2e-antes-do-navegador", 30_000);
    if (!answered.ok) throw fatal("O shell do terminal não respondeu a echo em 30 s, antes mesmo de abrir o dock");
    rec.counts.shellsAtStart = await shellsUnder(ctx.appPid).catch(() => null);
  });
  const server = await startPreviewServer();
  ctx.cleanup.push(() => server.close());
  rec.counts.server = server.origin;
  const files = await writePreviewFiles(join(ctx.dir, "arquivos"));
  rec.counts.files = files;
  rec.counts.externalGuard = await guardExternal(ctx);
  const checks = [];

  await ctx.step("(a) preview-toggle abre o dock", async () => {
    await ctx.waitVisible(T("preview-toggle"), "preview-toggle na barra do app");
    if ((await ctx.count(DOCK)) > 0) {
      ctx.warn("o dock já começou aberto num perfil novo");
      await ctx.click(T("preview-toggle"));
      await ctx.waitGone(T("preview-dock"), "dock fechado antes do teste");
    }
    await ctx.click(T("preview-toggle"));
    await ctx.waitVisible(T("preview-dock"), "preview-dock visível depois de preview-toggle");
    rec.counts.dockWidthOpened = await ctx.ev(DOCK_WIDTH);
    await ctx.shot("dock-aberto");
  });

  await ctx.step("(b) nova aba, endereço + Enter", async () => {
    const before = (await dockTabs(ctx)).length;
    await ctx.click(T("preview-new-tab"));
    await ctx.waitFor(`uma preview-tab a mais (eram ${before})`, `__all({ testid: "preview-tab" }).length`, {
      predicate: (n) => n === before + 1,
      timeout: 5_000,
    });
    await ctx.type(T("preview-address", {}, { within: DOCK }), server.url);
    await ctx.key("Enter");
    await waitWebviewUrl(ctx, server.url);
    await ctx.waitVisible(
      T("preview-tab", { active: "true", title: "E2E Preview" }),
      'aba ativa com data-title="E2E Preview"',
      15_000,
    );
    const title = await webviewEval(ctx, "document.title");
    if (title !== "E2E Preview") throw fatal(`document.title dentro da webview = ${JSON.stringify(title)}; esperava "E2E Preview"`);
    const pixel = await webviewEval(
      ctx,
      `(() => { const c = document.getElementById("quadro"); return Array.from(c.getContext("2d").getImageData(c.width / 2, c.height / 2, 1, 1).data); })()`,
    );
    rec.counts.canvasPixel = pixel;
    if (!(pixel?.[0] > 200 && pixel[1] < 60 && pixel[2] < 60)) {
      throw fatal(`O canvas da página não está vermelho no centro: ${JSON.stringify(pixel)}`);
    }
    if (server.hits("/") === 0) throw fatal("O servidor local não recebeu GET / (a webview carregou de onde?)");
    await ctx.shot("pagina-no-navegador");
  });

  await ctx.step("(c) link target=_blank abre outra aba", async () => {
    const before = await dockTabs(ctx);
    await webviewEval(ctx, `(document.getElementById("segunda").click(), true)`, { userGesture: true });
    const after = await ctx.waitFor('uma preview-tab nova com data-title="E2E Segunda"', TAB_LIST, {
      predicate: (tabs) => tabs.length === before.length + 1 && tabs.some((tab) => tab.title === "E2E Segunda"),
      timeout: 15_000,
    });
    rec.counts.tabsAfterBlank = after;
    if (server.hits("/segunda") === 0) ctx.warn("o servidor não recebeu GET /segunda");
    const external = await externalCalls(ctx);
    if (external.length > 0) throw fatal(`O link _blank também tentou abrir fora do app: ${JSON.stringify(external)}`);
    await ctx.shot("segunda-aba");
  });

  await ctx.step("fechar a aba pelo preview-tab-close", async () => {
    const tab = T("preview-tab", { title: "E2E Segunda" });
    const probe = await ctx.probeClick(tab);
    if (probe?.ok) await ctx.mouse("mouseMoved", probe.x, probe.y);
    await ctx.click(T("preview-tab-close", {}, { within: tab }), { label: "preview-tab-close da aba E2E Segunda" });
    await ctx.waitFor('aba "E2E Segunda" fechada', TAB_LIST, {
      predicate: (tabs) => !tabs.some((item) => item.title === "E2E Segunda"),
      timeout: 5_000,
    });
  });

  await ctx.step("voltar, avançar e recarregar", async () => {
    await ctx.click(T("preview-tab", { title: "E2E Preview" }), { label: "aba E2E Preview" });
    await waitWebviewUrl(ctx, server.url);
    const second = `${server.origin}/segunda`;
    await ctx.type(T("preview-address", {}, { within: DOCK }), second);
    await ctx.key("Enter");
    await waitWebviewUrl(ctx, second);
    await waitBrowserIdle(ctx);
    await ctx.click(T("preview-back", {}, { within: DOCK }));
    await waitWebviewUrl(ctx, server.url);
    await waitBrowserIdle(ctx);
    await ctx.click(T("preview-forward", {}, { within: DOCK }));
    await waitWebviewUrl(ctx, second);
    await waitBrowserIdle(ctx);
    await ctx.click(T("preview-back", {}, { within: DOCK }));
    await waitWebviewUrl(ctx, server.url);
    await waitBrowserIdle(ctx);
    const activeTitle = `(${TAB_LIST}).find((tab) => tab.active === "true")?.title ?? null`;
    // Read once the page is done and has had a moment: right after the
    // navigation the old title is still there, the reset to the host comes
    // with did-navigate.
    const settledTitle = async () => {
      await waitBrowserIdle(ctx);
      await ctx.tryWait(activeTitle, { predicate: () => false, timeout: 1_500, interval: 500, quiet: true });
      return ctx.tryWait(activeTitle, { predicate: (title) => title === "E2E Preview", timeout: 4_000 });
    };
    const afterBack = await settledTitle();
    ctx.expect(
      afterBack.ok,
      `depois de preview-back a aba ficou com data-title=${JSON.stringify(await ctx.ev(activeTitle))}, não "E2E Preview" (a página é a mesma)`,
    );
    const hitsBefore = server.hits("/");
    const idle = await waitBrowserIdle(ctx);
    if (!idle.ok) ctx.warn("a página não parou de carregar em 10 s: preview-reload ainda é 'parar'");
    await ctx.click(T("preview-reload", {}, { within: DOCK }));
    const deadline = Date.now() + 10_000;
    while (server.hits("/") === hitsBefore && Date.now() < deadline) await delay(200);
    if (server.hits("/") === hitsBefore) throw fatal("preview-reload não pediu a página de novo ao servidor (10 s)");
    const afterReload = await settledTitle();
    ctx.expect(
      afterReload.ok,
      `depois de preview-reload a aba ficou com data-title=${JSON.stringify(await ctx.ev(activeTitle))}, não "E2E Preview"`,
    );
    rec.counts.titleAfterHistory = { back: afterBack.ok, reload: afterReload.ok };
    for (const id of ["preview-devtools", "preview-external"]) {
      if ((await ctx.count(T(id, {}, { within: DOCK, visible: true }))) === 0) ctx.warn(`${id} não está visível na barra do navegador`);
    }
  });

  await ctx.step("captura do navegador (preview.capture)", async () => {
    const webview = await ctx.ev(ACTIVE_WEBVIEW);
    const id = Number(webview?.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw fatal(`preview-webview sem data-webcontents-id numérico: ${JSON.stringify(webview)}`);
    }
    const result = await ctx.ev(`window.headTerminal.preview.capture(${id})`, true);
    const path = result?.path;
    const info = path ? await stat(path).catch(() => null) : null;
    if (!info?.isFile()) throw fatal(`preview.capture(${id}) devolveu ${JSON.stringify(result)}, e o arquivo não existe`);
    if (info.size <= 1024) throw fatal(`A captura ${path} tem só ${info.size} bytes`);
    const bytes = await readFile(path);
    const stats = pixelStats(decodePng(bytes));
    rec.counts.capture = { path, bytes: info.size, ...stats };
    await ctx.saveImage("captura-do-navegador", bytes);
    if (stats.redRatio < 0.05) {
      throw fatal(`A captura não mostra o quadrado vermelho da página (${(stats.redRatio * 100).toFixed(1)}% de pixels vermelhos): ${JSON.stringify(stats)}`);
    }
  });

  await ctx.step("link no terminal abre no dock (Ctrl+clique)", async () => {
    const linkUrl = `${server.origin}/terminal`;
    const alive = await terminalEcho(ctx, "e2e-depois-do-navegador", 10_000);
    if (!alive.ok) {
      const now = await shellsUnder(ctx.appPid).catch(() => null);
      const gone = (rec.counts.shellsAtStart ?? []).filter((shell) => !(now ?? []).includes(shell) && !/^cmd\.exe/iu.test(shell));
      rec.counts.shellsAfterBrowser = now;
      ctx.expect(
        false,
        "o terminal parou de responder depois que a página carregou no navegador do dock "
        + `(echo antes: ok; depois: nada em 10 s). Shells do app antes: ${JSON.stringify(rec.counts.shellsAtStart)}, agora: ${JSON.stringify(now)}`
        + (gone.length > 0 ? ` — o shell do terminal (${gone.join(", ")}) MORREU, e o renderer não recebeu exit` : ""),
      );
      await ctx.shot("terminal-sem-shell");
      return;
    }
    let result;
    try {
      result = await terminalLinkCtrlClick(ctx, linkUrl);
    } catch (error) {
      ctx.expect(false, `link no terminal: ${error instanceof Error ? error.message.split("\nTela:")[0] : error}`);
      return;
    }
    rec.counts.terminalLink = result;
    await ctx.shot("link-do-terminal");
    if (result.external.length > 0) {
      ctx.expect(false, `Ctrl+clique no link do terminal abriu FORA do app: ${JSON.stringify(result.external)}`);
      return;
    }
    if (!result.openedInDock && !result.hovered) {
      // The mouse never made xterm see a link: the click proves nothing
      // either way. The routing itself is still checked, by the real module.
      const routed = await ctx.ev(
        `import("/src/core/preview-bridge.ts").then((m) => {
          if (typeof m.openWebLink !== "function") return { ok: false, exports: Object.keys(m) };
          m.openWebLink(${JSON.stringify(linkUrl)});
          return { ok: true };
        })`,
        true,
      );
      if (!routed?.ok) throw fatal(`preview-bridge.ts sem openWebLink (exports: ${JSON.stringify(routed?.exports)})`);
      await waitWebviewUrl(ctx, linkUrl, 10_000);
      const external = await externalCalls(ctx);
      if (external.length > 0) throw fatal(`openWebLink(${linkUrl}) abriu fora do app: ${JSON.stringify(external)}`);
      rec.counts.terminalLink.fallback = "openWebLink";
      ctx.warn(
        `o Ctrl+clique real não foi verificado (o xterm não reconheceu o link sob o mouse em ${result.spot.x},${result.spot.y}); `
        + "o roteamento foi testado por openWebLink() do preview-bridge e abriu no dock",
      );
      return;
    }
    if (!result.openedInDock) {
      ctx.expect(
        false,
        `Ctrl+clique no link do terminal não abriu ${linkUrl} no dock em 8 s. `
        + `Mouse em (${result.spot.x}, ${result.spot.y}) sobre "${result.spot.line}"; `
        + (result.hovered
          ? "o xterm reconheceu o link (cursor de mão), então o clique chegou e o roteamento não abriu no dock."
          : "o xterm não mostrou o cursor de mão sobre o link: pode ser a posição do mouse (o script) ou o link não ser detectado.")
        + ` Abas antes/depois: ${result.tabsBefore}/${result.tabsAfter}.`,
      );
      return;
    }
    if (server.hits("/terminal") === 0) ctx.warn("o servidor não recebeu GET /terminal");
  });

  await ctx.step("arquivos: imagem, texto e modelo 3D pelo store", async () => {
    await openFileInPreview(ctx, files.image);
    await expectActiveTab(ctx, "image", "imagem.png");
    rec.counts.image = await expectImageLoaded(ctx, 64);
    await ctx.shot("arquivo-imagem");

    await openFileInPreview(ctx, files.text);
    await expectActiveTab(ctx, "text", "notas.txt");
    await ctx.waitFor(
      "preview-text com o conteúdo do .txt",
      `__text(__one({ testid: "preview-text", visible: true }))`,
      { predicate: (text) => typeof text === "string" && text.includes(TEXT_MARKER), timeout: 10_000 },
    );
    await ctx.shot("arquivo-texto");

    await openFileInPreview(ctx, files.model);
    await expectActiveTab(ctx, "model", "cubo.obj");
    const model = await ctx.waitFor(
      "preview-model[data-loaded=true] com data-meshes>=1 e data-vertices>=8",
      `(() => {
        const el = __one({ testid: "preview-model", visible: true });
        return el ? {
          loaded: el.getAttribute("data-loaded"), meshes: Number(el.getAttribute("data-meshes")),
          vertices: Number(el.getAttribute("data-vertices")), error: el.getAttribute("data-error"),
        } : null;
      })()`,
      {
        predicate: (value) => Boolean(value?.error) || (value?.loaded === "true" && value.meshes >= 1 && value.vertices >= 8),
        timeout: 20_000,
      },
    );
    rec.counts.model = model;
    if (model.error) throw fatal(`preview-model com data-error="${model.error}"`);
    const render = await modelRender(ctx);
    if (!render) throw fatal("Não achei a área do preview-model para recortar");
    await ctx.saveImage("modelo-recorte", render.png);
    rec.counts.modelRender = { rect: render.rect, ...render.stats };
    if (render.stats.differingRatio < 0.005 || render.stats.colors < 2) {
      throw fatal(`O recorte do modelo é uma cor só (o three não desenhou o cubo): ${JSON.stringify(render.stats)}`);
    }
    await ctx.shot("arquivo-modelo");
    const wireframe = T("preview-model-wireframe", {}, { visible: true });
    if ((await ctx.count(wireframe)) > 0) {
      await ctx.click(wireframe);
      const deadline = Date.now() + 5_000;
      let changed = null;
      while (Date.now() < deadline) {
        const next = await modelRender(ctx);
        if (next && next.stats.hash !== render.stats.hash) {
          changed = next;
          break;
        }
        await delay(250);
      }
      if (changed) await ctx.saveImage("modelo-wireframe", changed.png);
      else ctx.warn("preview-model-wireframe não mudou o desenho do modelo em 5 s");
      rec.counts.wireframeChanged = Boolean(changed);
      await ctx.click(wireframe);
    } else {
      ctx.warn("preview-model-wireframe não está visível");
    }
    if ((await ctx.count(T("preview-model-texture", {}, { visible: true }))) === 0) {
      ctx.warn("preview-model-texture não está visível");
    }
  });

  await ctx.step("arrastar preview-resize muda a largura", async () => {
    const start = await ctx.ev(DOCK_WIDTH);
    await ctx.drag(T("preview-resize"), -160, 0);
    const wider = await ctx.tryWait(DOCK_WIDTH, { predicate: (width) => width - start >= 100, timeout: 3_000 });
    if (wider.ok) {
      rec.counts.resize = { from: start, to: wider.value, drag: -160 };
    } else {
      const middle = await ctx.ev(DOCK_WIDTH);
      await ctx.drag(T("preview-resize"), 160, 0);
      const narrower = await ctx.tryWait(DOCK_WIDTH, { predicate: (width) => middle - width >= 100, timeout: 3_000 });
      if (!narrower.ok) {
        throw fatal(
          `Arrastar preview-resize 160 px para os dois lados não mudou a largura do dock: ${start} → ${middle} → ${await ctx.ev(DOCK_WIDTH)}`,
        );
      }
      rec.counts.resize = { from: middle, to: narrower.value, drag: 160 };
    }
    await ctx.shot("dock-redimensionado");
  });

  await ctx.step("fechar e abrir pelo preview-toggle preserva as abas", async () => {
    const before = await tabSummary(ctx);
    const width = await ctx.ev(DOCK_WIDTH);
    await ctx.click(T("preview-toggle"));
    await ctx.waitGone(T("preview-dock"), "dock fechado pelo preview-toggle");
    await ctx.click(T("preview-toggle"));
    await ctx.waitVisible(T("preview-dock"), "dock reaberto pelo preview-toggle");
    const after = await tabSummary(ctx);
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      throw fatal(`As abas mudaram ao fechar e abrir o dock: antes ${JSON.stringify(before)}, depois ${JSON.stringify(after)}`);
    }
    const reopened = await ctx.ev(DOCK_WIDTH);
    if (Math.abs(reopened - width) > 4) ctx.warn(`a largura do dock não voltou igual (${width} → ${reopened})`);
  });

  await ctx.step("preview-close fecha o dock", async () => {
    const before = await tabSummary(ctx);
    await ctx.click(T("preview-close", {}, { within: DOCK }));
    await ctx.waitGone(T("preview-dock"), "dock fechado pelo preview-close");
    await ctx.click(T("preview-toggle"));
    await ctx.waitVisible(T("preview-dock"), "dock reaberto depois do preview-close");
    const after = await tabSummary(ctx);
    rec.counts.tabsAroundClose = { before, after };
    if (JSON.stringify(after) !== JSON.stringify(before)) ctx.warn(`preview-close mudou as abas: ${JSON.stringify({ before, after })}`);
  });

  await ctx.step("trocar de visão com o dock aberto não muda o terminal", async () => {
    const base = await terminalBaseline(ctx);
    rec.counts.terminalWithDock = { cols: base.cols, rows: base.rows };
    const tabs = await tabSummary(ctx);
    await openBotsView(ctx);
    await ctx.waitVisible(T("preview-dock"), "dock continua aberto na visão Bots");
    checks.push(await assertTerminalUnchanged(ctx, base, "Terminais → Bots com o dock aberto"));
    const inBots = await tabSummary(ctx);
    if (JSON.stringify(inBots) !== JSON.stringify(tabs)) ctx.warn(`na visão Bots o dock tem outras abas: ${JSON.stringify(inBots)}`);
    await ctx.shot("dock-na-visao-bots");
    await openTerminalsView(ctx);
    await ctx.waitVisible(T("preview-dock"), "dock continua aberto de volta aos Terminais");
    checks.push(await assertTerminalUnchanged(ctx, base, "Bots → Terminais com o dock aberto"));
  });
  rec.counts.terminalChecks = checks;

  const external = await externalCalls(ctx);
  rec.counts.external = external;
  if (external.length > 0) throw fatal(`Algo tentou abrir fora do app durante o cenário: ${JSON.stringify(external)}`);
}

/** preview-bots needs a finished task with an image, which only an LLM
 * makes: the bots' saved state is written before the app starts instead
 * (the same file main loads, user-data/bots/bots.v1.json). */
async function seedPreviewBots({ dir, userData }) {
  const project = join(dir, "project");
  await mkdir(join(project, "textures"), { recursive: true });
  const png = join(project, "textures", "pedra.png");
  await writeFile(png, makeSolidPng(96, 96, [120, 110, 100]));
  const now = Date.now();
  const at = (ago) => now - ago;
  const master = {
    id: randomUUID(), name: "Diretor", parentId: null, engine: "claude", accountId: "default", model: "",
    instructions: "", permission: "auto", cwd: project, createdAt: at(60_000),
  };
  const child = {
    id: randomUUID(), name: "Texturas", parentId: master.id, engine: "claude", accountId: "default", model: "",
    instructions: "Gera texturas.", permission: "auto", createdAt: at(59_000),
  };
  const task = {
    id: randomUUID(), masterId: master.id, botId: child.id, botName: child.name, engine: "claude",
    task: "Gere uma textura de pedra em textures/pedra.png.", outputPath: "textures/pedra.png", status: "done",
    startedAt: at(50_000), finishedAt: at(20_000), steps: ["Gerando a textura"],
    result: "Pronto: textures/pedra.png", files: [{ path: png, kind: "image" }], costUsd: null,
  };
  const state = {
    version: 1,
    projects: [{ path: project, name: basename(project), addedAt: at(60_000) }],
    bots: [master, child],
    conversations: {
      [master.id]: {
        botId: master.id,
        running: false,
        items: [
          { id: randomUUID(), kind: "user", text: "Faça uma textura de pedra.", at: at(55_000) },
          { id: randomUUID(), kind: "delegation", taskId: task.id, at: at(50_000) },
          { id: randomUUID(), kind: "assistant", text: "O Texturas gerou textures/pedra.png.", at: at(19_000) },
        ],
      },
      [child.id]: {
        botId: child.id,
        running: false,
        items: [
          { id: randomUUID(), kind: "delegation", taskId: task.id, at: at(50_000) },
          { id: randomUUID(), kind: "step", text: "Gerando a textura", at: at(40_000), taskId: task.id },
          { id: randomUUID(), kind: "files", files: [{ path: png, kind: "image" }], at: at(21_000), taskId: task.id },
          { id: randomUUID(), kind: "assistant", text: "Pronto: textures/pedra.png", at: at(20_000), taskId: task.id },
        ],
      },
    },
    tasks: { [task.id]: task },
    childSessions: {},
  };
  await mkdir(join(userData, "bots"), { recursive: true });
  await writeFile(join(userData, "bots", "bots.v1.json"), `${JSON.stringify(state)}\n`);
  return { project, png, master, child, task, summary: { master: master.id, child: child.id, task: task.id, png } };
}

/** The dock came up on an image tab showing the file. */
async function expectImageTabOpened(ctx, name, width) {
  const opened = await ctx.tryWait(`__all(${S(DOCK)}).length`, { predicate: (n) => n > 0, timeout: 5_000 });
  if (!opened.ok) {
    const external = await externalCalls(ctx);
    throw fatal(
      `Clicar no arquivo não abriu o preview-dock em 5 s.${
        external.length > 0 ? ` Em vez disso o app chamou: ${JSON.stringify(external)} (abre fora do app).` : ""
      }\nTela: ${await ctx.dumpSummary()}`,
    );
  }
  await expectActiveTab(ctx, "image", name);
  return expectImageLoaded(ctx, width);
}

async function scenarioPreviewBots(ctx) {
  const { rec, seed } = ctx;
  rec.counts.externalGuard = await guardExternal(ctx);
  await ctx.step("abrir Bots no time pré-gravado", async () => {
    await openBotsView(ctx);
    const rows = await ctx.tryWait(`__all({ testid: "bot-row" }).length`, { predicate: (n) => n >= 2, timeout: 10_000 });
    if (!rows.ok) {
      throw fatal(
        `O app não mostrou o time gravado em user-data/bots/bots.v1.json (formato ou versão do estado mudou?).\nTela: ${await ctx.dumpSummary()}`,
      );
    }
    await selectBotRow(ctx, seed.master.id, seed.master.name);
  });
  const masterChat = T("bot-chat", { botId: seed.master.id }, { visible: true });

  await ctx.step("arquivos que já existiam não abrem sozinhos", async () => {
    // "Acompanhar" only reacts to files that are new to it.
    const opened = await ctx.tryWait(
      `__all({ testid: "preview-tab" }).some((el) => el.getAttribute("data-follow") === "true") || __all(${S(DOCK)}).length > 0`,
      { timeout: 3_000, interval: 250 },
    );
    ctx.expect(!opened.ok, "o dock abriu sozinho com um arquivo que já existia ao abrir o app (o Acompanhar só devia reagir a arquivos novos)");
  });

  await ctx.step("bot-preview-toggle abre e fecha o dock; Acompanhar ligado por padrão", async () => {
    const toggle = T("bot-preview-toggle", {}, { within: masterChat });
    await ctx.click(toggle, { label: "bot-preview-toggle no cabeçalho do chat" });
    await ctx.waitVisible(T("preview-dock"), "dock aberto pelo bot-preview-toggle");
    const pressed = await ctx.ev(`(__one(${S({ ...toggle, visible: true })}) || { getAttribute: () => null }).getAttribute("aria-pressed")`);
    ctx.expect(pressed === "true", `bot-preview-toggle com o dock aberto tem aria-pressed=${pressed}`);
    const follow = await ctx.ev(`(() => { const el = __one({ testid: "preview-follow", visible: true }); return el ? el.getAttribute("aria-pressed") : "ausente"; })()`);
    rec.counts.followDefault = follow;
    ctx.expect(follow === "true", `preview-follow devia vir ligado por padrão (aria-pressed=true), veio ${follow}`);
    await ctx.shot("dock-pelo-botao-do-chat");
    await ctx.click(toggle, { label: "bot-preview-toggle (fechar)" });
    await ctx.waitGone(T("preview-dock"), "dock fechado pelo bot-preview-toggle");
  });

  await ctx.step("miniatura no cartão do master abre o dock", async () => {
    const card = T("task-card", { taskId: seed.task.id, variant: "compact" }, { within: masterChat });
    const file = T("chat-file", { kind: "image" }, { within: card });
    await ctx.waitVisible(file, "chat-file de imagem no cartão compacto do master");
    await ctx.click({ ...file, inner: ".bot-file__thumb" }, { label: "miniatura do chat-file no cartão do master" });
    rec.counts.fromCard = await expectImageTabOpened(ctx, "pedra.png", 96);
    await ctx.shot("dock-pelo-cartao");
  });

  await ctx.step("arquivo no chat do filho abre o dock", async () => {
    await ctx.click(T("preview-toggle"));
    await ctx.waitGone(T("preview-dock"), "dock fechado antes do segundo clique");
    await selectBotRow(ctx, seed.child.id, seed.child.name);
    const childChat = T("bot-chat", { botId: seed.child.id }, { visible: true });
    const file = T("chat-file", { kind: "image" }, { within: childChat });
    await ctx.waitVisible(file, "chat-file de imagem no chat do Texturas");
    await ctx.click({ ...file, inner: ".bot-file__thumb" }, { label: "miniatura do chat-file no chat do Texturas" });
    rec.counts.fromChildChat = await expectImageTabOpened(ctx, "pedra.png", 96);
    await ctx.shot("dock-pelo-chat-do-filho");
  });

  await ctx.step("galeria lista o arquivo com o bot certo e abre a aba", async () => {
    await selectBotRow(ctx, seed.master.id, seed.master.name);
    await ctx.click(T("bot-preview-gallery", {}, { within: masterChat }), { label: "bot-preview-gallery (Arquivos) no cabeçalho do chat" });
    await ctx.waitVisible(T("preview-gallery-view"), "a galeria do projeto no dock");
    const items = await ctx.waitFor(
      "preview-gallery-item do pedra.png",
      `__all({ testid: "preview-gallery-item", visible: true }).map((el) => ({
        kind: el.getAttribute("data-kind"), bot: el.getAttribute("data-bot"), path: el.getAttribute("data-path"),
      }))`,
      { predicate: (list) => list.some((item) => normPath(item.path) === normPath(seed.png)), timeout: 10_000 },
    );
    rec.counts.galleryItems = items;
    const item = items.find((entry) => normPath(entry.path) === normPath(seed.png));
    ctx.expect(item.kind === "image", `o item da galeria tem data-kind=${item.kind}, esperava image`);
    ctx.expect(item.bot === seed.child.name, `o item da galeria tem data-bot=${item.bot}, esperava ${seed.child.name}`);
    await ctx.shot("galeria");
    await ctx.click(T("preview-gallery-item", { path: item.path }), { label: "item pedra.png da galeria" });
    rec.counts.fromGallery = await expectImageTabOpened(ctx, "pedra.png", 96);
    // The dock's own button shows the gallery too.
    const dockGallery = T("preview-gallery", {}, { within: DOCK });
    if ((await ctx.count({ ...dockGallery, visible: true })) > 0) {
      await ctx.click(dockGallery, { label: "preview-gallery do dock" });
      const shown = await ctx.tryWait(`__all({ testid: "preview-gallery-view", visible: true }).length`, { predicate: (n) => n > 0, timeout: 5_000 });
      ctx.expect(shown.ok, "o botão preview-gallery do dock não mostrou a galeria");
    } else {
      ctx.expect(false, "preview-gallery não está no dock");
    }
  });

  const external = await externalCalls(ctx);
  rec.counts.external = external;
  if (external.length > 0) {
    throw fatal(`Algo tentou abrir fora do app: ${JSON.stringify(external)}`);
  }
}

const CAPTURE_PATTERN = /captur|print|screenshot|capture_preview|foto da p/iu;

async function scenarioPreviewLive(ctx) {
  const { rec } = ctx;
  await ctx.step("registrar o perfil Claude", () => installProfile(ctx));
  const server = await startPreviewServer();
  ctx.cleanup.push(() => server.close());
  rec.counts.server = server.origin;
  const master = await ctx.step("projeto e master (API)", async () => {
    const project = await addProjectApi(ctx, ctx.projectDir);
    await mkdir(join(project.path, "models"), { recursive: true });
    await writeFile(join(project.path, "models", "cubo.obj"), CUBE_OBJ);
    const bot = {
      id: randomUUID(), name: "Diretor", parentId: null, engine: "claude", accountId: PROFILE_ID,
      model: MASTER_MODEL, instructions: "", permission: PERMISSION, cwd: project.path, createdAt: Date.now(),
    };
    await saveBotApi(ctx, bot);
    return bot;
  });
  await ctx.step("abrir Bots no master", () => openTeamOnMaster(ctx, { master }));
  rec.counts.externalGuard = await guardExternal(ctx);
  const chat = T("bot-chat", { botId: master.id }, { visible: true });
  const prompt = `Abra no visualizador a página ${server.url}, tire um print dela e me diga de que cor é o quadrado grande.`;
  await ctx.step("pedir print da página", () => sendMessage(ctx, master.id, prompt));

  const observed = { dockUrlAtMs: null, activities: [], steps: [], sawRunning: false };
  const sentAt = Date.now();
  await ctx.step("esperar o master abrir, capturar e responder", async () => {
    let stoppedSince = null;
    let lastLog = 0;
    for (;;) {
      const dom = await ctx.ev(`(() => {
        const chat = __one(${S(chat)});
        const activity = chat && chat.querySelector('[data-testid="bot-activity"]');
        return {
          running: chat ? chat.getAttribute("data-running") : null,
          activity: activity ? __text(activity.querySelector(".bot-activity__text") || activity) : null,
          webviews: __all({ testid: "preview-webview" }).map((el) => el.getAttribute("data-url")),
          dock: __all(${S(DOCK)}).length,
        };
      })()`);
      const now = Date.now();
      if (dom.activity && !observed.activities.includes(dom.activity)) observed.activities.push(dom.activity);
      if (observed.dockUrlAtMs === null && dom.dock > 0 && dom.webviews.some((url) => String(url ?? "").startsWith(server.origin))) {
        observed.dockUrlAtMs = now - sentAt;
        await ctx.shot("dock-aberto-pelo-master");
      }
      if (dom.running === "true") {
        observed.sawRunning = true;
        stoppedSince = null;
      } else if (observed.sawRunning) {
        stoppedSince ??= now;
        if (now - stoppedSince > 3_000) return;
      }
      if (now - lastLog > 15_000) {
        lastLog = now;
        debug(`[preview-live] t=${fmtMs(now - sentAt)} ${JSON.stringify(dom)}`);
      }
      if (now - sentAt > 6 * 60_000) {
        throw fatal(`Em 6 min o master não terminou. Observado: ${JSON.stringify(observed)}\nTela: ${await ctx.dumpSummary()}`);
      }
      await delay(1_000);
    }
  });

  const st = await ctx.state();
  const items = st.conversations[master.id]?.items ?? [];
  const askIndex = items.findIndex((item) => item.kind === "user" && item.text.includes(server.url));
  const after = askIndex >= 0 ? items.slice(askIndex + 1) : items;
  observed.steps = after.filter((item) => item.kind === "step").map((item) => item.text);
  const answer = [...after].reverse().find((item) => item.kind === "assistant")?.text ?? "";
  const domAnswers = await ctx.ev(
    `__all({ testid: "chat-item", attrs: { "data-kind": "assistant" }, within: ${S(chat)} }).map((el) => __text(el))`,
  );
  observed.answer = answer.slice(0, 400);
  observed.pageHits = server.hits("/");
  observed.external = await externalCalls(ctx);
  rec.counts.previewLive = observed;
  await ctx.shot("resposta-do-master");

  const failures = [];
  if (observed.dockUrlAtMs === null) {
    failures.push(`open_preview: o dock nunca mostrou uma aba de navegador em ${server.origin} (webview data-url)`);
  }
  if (!/vermelh/iu.test(answer)) {
    failures.push(`resposta: a última resposta do master não diz "vermelh": ${JSON.stringify(answer.slice(0, 300))}`);
  } else if (!domAnswers.some((text) => /vermelh/iu.test(text))) {
    failures.push('resposta: o estado tem "vermelh" mas nenhum chat-item[data-kind=assistant] na tela mostra');
  }
  const captureEvidence = [...observed.steps, ...observed.activities].filter((text) => CAPTURE_PATTERN.test(text));
  if (captureEvidence.length === 0) {
    failures.push(`captura: nenhum step nem bot-activity fala de captura (steps: ${JSON.stringify(observed.steps.slice(-8))}; atividades: ${JSON.stringify(observed.activities)})`);
  }
  if (observed.external.length > 0) failures.push(`algo tentou abrir fora do app: ${JSON.stringify(observed.external)}`);
  if (failures.length > 0) throw fatal(`preview-live falhou:\n${failures.join("\n")}`);

  // Optional: a model file by its project path.
  await ctx.step("(opcional) abrir models/cubo.obj pelo master", async () => {
    await sendMessage(ctx, master.id, "Abra no visualizador o arquivo models/cubo.obj");
    const model = await ctx.tryWait(
      `(() => {
        const tab = __all({ testid: "preview-tab" }).find((el) => el.getAttribute("data-kind") === "model");
        const viewer = __one({ testid: "preview-model", visible: true });
        return { tab: Boolean(tab), loaded: viewer ? viewer.getAttribute("data-loaded") : null };
      })()`,
      { predicate: (value) => value.tab && value.loaded === "true", timeout: 3 * 60_000, interval: 1_000 },
    );
    rec.counts.previewLiveModel = model.ok ? model.value : String(model.error?.message ?? "").slice(0, 300);
    if (!model.ok) ctx.warn("o master não abriu models/cubo.obj numa aba de modelo carregada em 3 min");
    await ctx.shot("modelo-pelo-master");
  });
}

/** Prepared before the app starts (its userData is still empty). */
const BEFORE_BOOT = {
  "preview-bots": seedPreviewBots,
};

const RUNNERS = {
  ui: scenarioUi,
  team: scenarioTeam,
  parallel: scenarioParallel,
  steer: scenarioSteer,
  watch: scenarioWatch,
  liveview: scenarioLiveview,
  preview: scenarioPreview,
  "preview-bots": scenarioPreviewBots,
  "preview-live": scenarioPreviewLive,
};

// ─── Runner ─────────────────────────────────────────────────────────────────

async function writeReport() {
  await writeFile(join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}

async function runScenario(id) {
  const rec = {
    id,
    status: "running",
    startedAt: new Date().toISOString(),
    t0: Date.now(),
    durationMs: null,
    reason: null,
    steps: [],
    counts: {},
    warnings: [],
    failures: [],
    screenshots: [],
    testidsSeen: [],
    testidsNotSeen: [],
  };
  report.scenarios.push(rec);
  if (LIVE.has(id) && !PROFILE_ID) {
    rec.status = "skipped";
    rec.reason = "HT_BOTS_E2E_PROFILE não definido (cenário ao vivo)";
    rec.durationMs = 0;
    console.warn(`AVISO: pulando "${id}": ${rec.reason}`);
    debug(`[${id}] SKIP ${rec.reason}`);
    await writeReport();
    return;
  }

  const dir = join(OUT, id);
  await mkdir(dir, { recursive: true });
  const userData = join(dir, "user-data");
  const logPath = join(dir, "app.log");
  debug(`[${id}] === início (userData=${userData}) ===`);

  let app = null;
  let cdp = null;
  let ctx = null;
  let seed = null;
  try {
    await assertNoOtherApp();
    if (BEFORE_BOOT[id]) {
      seed = await BEFORE_BOOT[id]({ rec, dir, userData });
      debug(`[${id}] preparado antes do boot: ${JSON.stringify(seed?.summary ?? null)}`);
    }
    app = spawnDev({ userData, logPath, cdpPort: PORT });
    currentApp = { cdp: null, child: app.child, state: app.state };
    cdp = await connectRenderer({ child: app.child, state: app.state, debug, cdpPort: PORT });
    currentApp.cdp = cdp;
    await assertOwnVite(rec, app.child.pid);
    debug(`[${id}] renderer ${rec.counts.rendererUrl} vite=${JSON.stringify(rec.counts.vite ?? null)}`);
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch((error) => {
      debug(`[${id}] setFocusEmulationEnabled falhou: ${error.message}`);
    });
    await waitForPtySpawn(cdp);
    const pageId = (await cdpPageIds().catch(() => []))[0] ?? null;
    ctx = makeCtx({ rec, cdp, dir, logPath, pageId });
    ctx.seed = seed;
    ctx.appPid = app.child.pid;
    rec.counts.viewport = await ctx.ev("[innerWidth, innerHeight, devicePixelRatio]");
    rec.bootMs = Date.now() - rec.t0;
    debug(`[${id}] app pronto em ${fmtMs(rec.bootMs)} viewport=${JSON.stringify(rec.counts.viewport)}`);
    await RUNNERS[id](ctx);
    if (rec.failures.length > 0) {
      throw fatal(`${rec.failures.length} verificação(ões) falharam:\n- ${rec.failures.join("\n- ")}`);
    }
    rec.status = "passed";
  } catch (error) {
    rec.status = "failed";
    rec.reason = error instanceof Error ? error.message : String(error);
    const pending = rec.failures.filter((item) => !rec.reason.includes(item));
    if (pending.length > 0) rec.reason += `\nAntes disso, também falharam:\n- ${pending.join("\n- ")}`;
    debug(`[${id}] FALHOU ${error instanceof Error ? error.stack ?? error.message : error}`);
    if (ctx) {
      await ctx.shot("FALHA");
      const notes = await diagnoseApp(ctx);
      if (notes.length > 0) {
        rec.diagnosis = notes;
        rec.reason += `\nDiagnóstico: ${notes.join("; ")}`;
      }
      try {
        const st = await ctx.state();
        rec.finalState = {
          projects: st.projects.map((project) => project.path),
          bots: st.bots.map((bot) => ({ id: bot.id, name: bot.name, parentId: bot.parentId, engine: bot.engine, model: bot.model, effort: bot.effort ?? "" })),
          running: Object.values(st.conversations).filter((c) => c.running).map((c) => c.botId),
          tasks: Object.values(st.tasks).map(taskLine),
        };
      } catch {
        // renderer gone
      }
    }
    try {
      const log = await readFile(logPath, "utf8");
      debug(`[${id}] app.log (últimos 4k):\n${log.slice(-4_000)}`);
    } catch {
      // no log
    }
  } finally {
    rec.durationMs = Date.now() - rec.t0;
    for (const task of ctx?.cleanup ?? []) {
      await Promise.resolve()
        .then(task)
        .catch((error) => debug(`[${id}] limpeza falhou: ${error instanceof Error ? error.message : error}`));
    }
    if (ctx) {
      rec.testidsSeen = [...ctx.seen].sort();
      rec.testidsNotSeen = (SCENARIO_CONTRACT[id] ?? []).filter((testid) => !ctx.seen.has(testid));
    }
    if (app) {
      await stopApp({ cdp, child: app.child, state: app.state }).catch((error) => {
        debug(`[${id}] stopApp falhou: ${error.message}`);
      });
      await waitPortGone();
      app.log.close();
    }
    currentApp = null;
    if (rec.status === "passed") {
      await rm(userData, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }).catch((error) => {
        debug(`[${id}] não apaguei ${userData}: ${error.message}`);
      });
    }
    delete rec.t0;
    debug(`[${id}] === ${rec.status} em ${fmtMs(rec.durationMs)} ===`);
    await writeReport();
  }
}

function printSummary() {
  const label = { passed: "PASSOU", failed: "FALHOU", skipped: "PULADO" };
  const lines = ["", "──────── E2E Bots — resumo ────────"];
  for (const rec of report.scenarios) {
    const head = `${rec.id.padEnd(9)} ${(label[rec.status] ?? rec.status).padEnd(7)} ${fmtMs(rec.durationMs).padStart(7)}`;
    lines.push(head);
    if (rec.reason) {
      const reason = rec.reason.split("\n").slice(0, 7).join("\n            ");
      lines.push(`            ${reason.slice(0, 1_600)}`);
    }
    for (const warning of rec.warnings.slice(0, 8)) lines.push(`            aviso: ${warning.slice(0, 200)}`);
    if (rec.warnings.length > 8) lines.push(`            (+${rec.warnings.length - 8} avisos no report.json)`);
  }
  const ran = report.scenarios.filter((rec) => rec.status !== "skipped");
  if (ran.length > 0) {
    const covering = (testid) => ran.filter((rec) => (SCENARIO_CONTRACT[rec.id] ?? []).includes(testid));
    const notSeen = [...new Set(ran.flatMap((rec) => SCENARIO_CONTRACT[rec.id] ?? []))]
      .filter((testid) => covering(testid).every((rec) => rec.testidsNotSeen.includes(testid)));
    if (notSeen.length > 0) lines.push(`data-testid nunca vistos: ${notSeen.join(", ")}`);
  }
  lines.push(`Saída: ${OUT}`);
  lines.push(`       report.json, debug.log, ${report.scenarios.reduce((n, rec) => n + rec.screenshots.length, 0)} screenshot(s)`);
  console.log(lines.join("\n"));
}

async function main() {
  if (process.platform !== "win32") {
    console.log("SKIP e2e-bots: só Windows");
    return;
  }
  if (!existsSync(join(PROJECT_DIR, "package.json")) || !existsSync(join(PROJECT_DIR, "src", "components", "bots"))) {
    console.error(`Rode da raiz do worktree (cwd atual: ${PROJECT_DIR})`);
    process.exitCode = 2;
    return;
  }
  const only = parseOnly();
  const unknown = (only ?? []).filter((id) => !SCENARIOS.includes(id));
  if (unknown.length > 0) {
    console.error(`Cenário desconhecido: ${unknown.join(", ")} (válidos: ${SCENARIOS.join(", ")})`);
    process.exitCode = 2;
    return;
  }
  debug(`out=${OUT} cenários=${(only ?? SCENARIOS).join(",")} perfil=${PROFILE_ID ?? "(nenhum)"} modelo=${MASTER_MODEL}`);

  process.once("SIGINT", () => {
    debug("SIGINT: parando o app");
    const app = currentApp;
    const stop = app ? stopApp(app).catch(() => undefined) : Promise.resolve();
    void stop.then(writeReport).finally(() => process.exit(130));
  });

  for (const id of SCENARIOS) {
    if (only && !only.includes(id)) continue;
    await runScenario(id);
  }
  report.finishedAt = new Date().toISOString();
  await writeReport();
  printSummary();
  if (report.scenarios.some((rec) => rec.status === "failed")) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  debug(`erro fora dos cenários: ${error instanceof Error ? error.stack : error}`);
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
