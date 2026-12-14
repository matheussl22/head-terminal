#!/usr/bin/env node
// Windows E2E of the Bots view: drives the real dev app (npm run dev) through
// CDP like a user would — real mouse clicks at the element's centre (after
// checking nothing covers it), real key presses, text typed with
// Input.insertText. Store/API access is only for reading state and for the
// preconditions the UI cannot automate (a project folder comes from a native
// dialog; the live teams are built with saveBot).
//
//   node --experimental-websocket scripts/e2e-bots-win.mjs [--only=ui,team,parallel,steer,watch] [--force-alongside]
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
// (<out>/<scenario>/project). Bot names are unique across the whole app, and
// parallel and steer both need "Modelagem"/"Texturas" by name (the prompts
// say so); a fresh app also means a master still running from one scenario
// cannot leak into the next, and "the panel starts closed" / empty states
// are deterministic. The extra boot (~30–60 s) is small next to the live runs.
//
// Output: %TEMP%\head-terminal-e2e-bots-<timestamp>\ with NN-<scenario>-<step>.png
// screenshots, report.json, debug.log, and per scenario its app.log and the
// project folder (what the bots produced). userData is deleted when the
// scenario passed and kept when it failed.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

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

const SCENARIOS = ["ui", "team", "parallel", "steer", "watch"];
const LIVE = new Set(["team", "parallel", "steer", "watch"]);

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

/** Every data-testid of the contract; each scenario reports which it never saw. */
const CONTRACT = [
  "view-switch-terminals", "view-switch-bots",
  "project-picker", "project-option", "project-open",
  "bot-row", "new-master", "new-child",
  "bot-chat", "chat-item", "task-card", "task-card-bot", "chat-file",
  "composer-input", "composer-send", "composer-mic", "chat-stop", "chat-new",
  "model-picker", "model-picker-effort", "model-picker-option",
  "bot-panel", "bot-panel-toggle", "bot-panel-close",
  "editor-name", "editor-engine", "editor-instructions", "editor-save", "editor-delete",
  "usage-panel", "usage-account", "bot-usage",
  "task-activity", "bot-activity",
];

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
    const el = __one(${S(visibleSpec)});
    if (!el) return { ok: false, why: "não encontrado ou invisível" };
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
      window.__e2eClickSpec = ${S(visibleSpec)};
      window.__e2eClickEl = el;
      window.__e2eClickHit = null;
      if (window.__e2eClickListener) document.removeEventListener("click", window.__e2eClickListener, true);
      window.__e2eClickListener = (event) => { window.__e2eClickHit = event.target; };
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

    warn(message) {
      rec.warnings.push(message);
      debug(`[${rec.id}] AVISO ${message}`);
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
        const same = (node) => node && hit && (node === hit || node.contains(hit));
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
      const KEYS = { Escape: 27, ArrowRight: 39, ArrowLeft: 37, ArrowUp: 38, ArrowDown: 40 };
      const vk = KEYS[key];
      if (!vk) throw new Error(`tecla sem mapa: ${key}`);
      const base = { key, code: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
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

/** The editor, through the UI: "+ master" or "+ bot" on a master, name,
 * engine/account, optional model and instructions, "Salvar". */
async function createBotViaUi(ctx, { parentId = null, name, engineValue = null, model = null, instructions = null }) {
  await closePanelIfOpen(ctx);
  if (parentId) {
    await ctx.click(T("new-child", { masterId: parentId }), { label: `new-child do master ${parentId}` });
  } else {
    await ctx.click(T("new-master"));
  }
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

  const master = await ctx.step("criar master pela UI", () => createBotViaUi(ctx, { name: "Mestre E2E" }));
  await ctx.waitVisible(T("bot-chat", { botId: master.id }), "bot-chat do master recém-criado");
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
    await ctx.waitVisible(T("new-master"), "new-master no projeto vazio");
  });
  const master = await ctx.step("criar o master pela UI", async () => {
    const created = await createBotViaUi(ctx, {
      name: "Diretor",
      engineValue: PROFILE_ID === "default" ? null : `claude:${PROFILE_ID}`,
      model: MASTER_MODEL,
    });
    if (created.accountId !== PROFILE_ID) {
      throw fatal(`O master foi salvo na conta ${created.accountId}, não na ${PROFILE_ID} escolhida no editor-engine`);
    }
    if (created.model !== MASTER_MODEL) {
      ctx.warn(`o editor salvou model="${created.model}"; acerto para "${MASTER_MODEL}" pela API`);
      await saveBotApi(ctx, { ...created, model: MASTER_MODEL });
      return { ...created, model: MASTER_MODEL };
    }
    return created;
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
          await selectBotRow(ctx, team.master.id, team.master.name);
          continue;
        }
        const finished = (botId) => {
          const list = tasks.filter((task) => task.botId === botId);
          return list.some((task) => task.status === "done") && !list.some((task) => task.status === "running");
        };
        if (finished(team.modelagem.id) && finished(team.texturas.id)) {
          return { tasks, maxDom, domParallel, live, ms: Date.now() - started };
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
      throw fatal(
        obs.pendingStateMs !== null
          ? `O estado teve a mensagem com pending=true (em ${fmtMs(obs.pendingStateMs)}), mas a tela nunca mostrou chat-item[data-pending=true]`
          : `Nunca vi a segunda mensagem com data-pending=true (nem no estado): ou ela não foi enfileirada, ou foi entregue em menos de 100 ms. Observado: ${JSON.stringify(obs)}`,
      );
    }
  });

  await ctx.step("a mensagem foi entregue no meio do turno", async () => {
    if (!obs.runningAtDelivery && obs.stoppedForMsAtDelivery > 15_000) {
      throw fatal(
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

const RUNNERS = {
  ui: scenarioUi,
  team: scenarioTeam,
  parallel: scenarioParallel,
  steer: scenarioSteer,
  watch: scenarioWatch,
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
  try {
    await assertNoOtherApp();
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
    rec.counts.viewport = await ctx.ev("[innerWidth, innerHeight, devicePixelRatio]");
    rec.bootMs = Date.now() - rec.t0;
    debug(`[${id}] app pronto em ${fmtMs(rec.bootMs)} viewport=${JSON.stringify(rec.counts.viewport)}`);
    await RUNNERS[id](ctx);
    rec.status = "passed";
  } catch (error) {
    rec.status = "failed";
    rec.reason = error instanceof Error ? error.message : String(error);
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
    if (ctx) {
      rec.testidsSeen = [...ctx.seen].sort();
      rec.testidsNotSeen = CONTRACT.filter((testid) => !ctx.seen.has(testid));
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
    const notSeen = CONTRACT.filter((testid) => ran.every((rec) => rec.testidsNotSeen.includes(testid)));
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
