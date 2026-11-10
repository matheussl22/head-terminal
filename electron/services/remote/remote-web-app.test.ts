// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeAll, describe, expect, it, vi } from "vitest";

import type { RemoteChat, RemoteChatItem, RemoteScreen, RemoteSnapshot } from "../../../src/types/remote";

/**
 * The phone's page, run the way the phone runs it: index.html's body, then
 * markdown.js and app.js as plain scripts. The server is played by a fake
 * `fetch` and a fake EventSource the tests push events through. One page
 * for the whole file, like one phone: each test starts where the last left.
 */

// Not `import.meta.url`: under jsdom, URL is the page's, not Node's.
const web = (name: string) => readFileSync(path.join(__dirname, "web", name), "utf8");

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, Array<(event: { data: string }) => void>>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  addEventListener(type: string, listener: (event: { data: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.readyState = 2;
  }
  emit(type: string, data: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
  }
}

const requests: Array<{ url: string; body: any }> = [];
const fakeFetch = vi.fn(async (url: string, init?: { body?: string }) => {
  requests.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
  const data = url === "/api/me" ? { device: { id: "d1", name: "Pixel 8" } } : { ok: true };
  return { ok: true, status: 200, json: async () => data, headers: { get: () => null } };
});
const stream = () => FakeEventSource.instances.at(-1)!;
const flush = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};
const el = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const shown = (id: string) => !document.getElementById(id)!.hidden;
const commands = () => requests.filter((request) => request.url === "/api/command").map((request) => request.body);

function snapshot(
  pane: Partial<RemoteSnapshot["sessions"][number]["panes"][number]> = {},
  session: Partial<RemoteSnapshot["sessions"][number]> = {},
): RemoteSnapshot {
  return {
    updatedAt: Date.now(),
    sessions: [
      {
        sessionId: "s1",
        title: "head-terminal",
        cwd: "C:/Users/me/head-terminal",
        agentProfileId: "claude",
        agentLabel: "Claude Code",
        active: true,
        pinned: false,
        state: "live",
        panes: [
          {
            paneId: "p1",
            index: 1,
            title: "Refatorar o mobile",
            agentProfileId: "claude",
            activity: "idle",
            done: false,
            activitySince: Date.now() - 120_000,
            chat: true,
            ...pane,
          },
        ],
        ...session,
      },
    ],
  };
}

const ARTIFACT_URL = "https://claude.ai/code/artifact/310eb313-5078";
const ANSWER = [
  "Pronto, **refatorei** o remoto. Veja o [plano](https://example.com/plano).",
  "",
  "- primeiro",
  "- segundo",
  "",
  "```ts",
  "const a = 1;",
  "```",
  "",
  "| Arquivo | Linhas |",
  "|---|--:|",
  "| app.js | 10 |",
].join("\n");

const tool = (id: string, name: string, detail: string, state: "running" | "ok" | "error" = "ok"): RemoteChatItem => ({
  id,
  kind: "tool",
  name,
  detail,
  state,
});

function chat(items: RemoteChatItem[], extra: Partial<RemoteChat> = {}): RemoteChat {
  return { paneId: "p1", conversationId: "conv-1", items, truncated: false, at: Date.now(), ...extra };
}

const CONVERSATION: RemoteChatItem[] = [
  { id: "u1", kind: "user", text: "Refatora o mobile\ne veja https://example.com/issue" },
  tool("t1", "Read", "…/web/app.js"),
  tool("t2", "Edit", "…/web/app.js"),
  tool("t3", "Bash", "npm test", "error"),
  {
    id: "t4",
    kind: "tool",
    name: "Artifact",
    detail: "novidades.html",
    state: "ok",
    link: { url: ARTIFACT_URL, title: "Novidades v1.2.9" },
  },
  { id: "a1", kind: "assistant", text: ANSWER },
];

function screen(lines: string[]): RemoteScreen {
  return {
    paneId: "p1",
    cols: 80,
    rows: 24,
    lines: lines.map((line) => [[line, 0]]),
    styles: [""],
    theme: { background: "#0b0c0e", foreground: "#e6e7ea" },
    at: Date.now(),
  };
}

beforeAll(async () => {
  Object.defineProperty(navigator, "language", { value: "pt-BR", configurable: true });
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", fakeFetch);
  // jsdom lays nothing out: these only have to exist.
  Element.prototype.scrollTo = () => undefined;
  window.scrollTo = () => undefined;
  window.confirm = () => true;
  if (!window.requestAnimationFrame) {
    window.requestAnimationFrame = (callback) => window.setTimeout(() => callback(0), 0);
  }

  document.body.innerHTML = /<body>([\s\S]*)<\/body>/u.exec(web("index.html"))![1];
  (0, eval)(web("markdown.js"));
  (0, eval)(web("app.js"));
  await flush();
});

describe("phone remote page", () => {
  it("lists the sessions and opens a pane, waiting for its conversation", async () => {
    expect(stream().url).toBe("/api/events");
    stream().emit("state", snapshot());
    expect(shown("screen-sessions")).toBe(true);
    expect(el(".card-title-text").textContent).toBe("head-terminal");

    el(".pane-row").click();
    expect(stream().url).toBe("/api/events?pane=p1");
    stream().emit("state", snapshot());
    expect(shown("screen-terminal")).toBe(true);
    expect(el("#term-title").textContent).toBe("1 · Refatorar o mobile");
    // The pane has a conversation: no terminal flashes by while it loads.
    expect(shown("term-empty")).toBe(true);
    expect(el("#term-empty").textContent).toContain("Carregando a conversa");
    expect(shown("view-switch")).toBe(false);
  });

  it("shows the conversation: prose rendered, tool calls folded, the terminal one tap away", () => {
    stream().emit("chat", chat(CONVERSATION));
    stream().emit("screen", screen(["$ claude", "veja https://example.com/log (aqui)"]));

    expect(shown("term-empty")).toBe(false);
    expect(shown("chat")).toBe(true);
    expect(shown("term")).toBe(false);
    expect(shown("view-switch")).toBe(true);
    expect(el("#view-chat").getAttribute("aria-selected")).toBe("true");
    // An idle conversation needs no keys, no dock, no strip: just the composer.
    expect(shown("keys")).toBe(false);
    expect(shown("ask")).toBe(false);
    expect(shown("busy")).toBe(false);
    expect(shown("composer")).toBe(true);

    // What the user typed: text as it was, its URL a link.
    const user = el(".msg-user .msg-body");
    expect(user.textContent).toBe("Refatora o mobilee veja https://example.com/issue");
    expect(user.querySelector("br")).not.toBeNull();
    expect(user.querySelector("a")!.getAttribute("href")).toBe("https://example.com/issue");

    // What the agent wrote: Markdown as elements.
    const answer = el(".msg-ai .md");
    expect(answer.querySelector("strong")!.textContent).toBe("refatorei");
    expect(all(".msg-ai .md li").map((item) => item.textContent)).toEqual(["primeiro", "segundo"]);
    expect(answer.querySelector(".md-code pre")!.textContent).toBe("const a = 1;");
    expect(answer.querySelector(".md-code-lang")!.textContent).toBe("ts");
    expect(answer.querySelector("[data-copy-code]")!.textContent).toBe("Copiar");
    expect(all(".md-table th").map((cell) => cell.textContent)).toEqual(["Arquivo", "Linhas"]);
    expect(el(".md-table td.al-right").textContent).toBe("10");
    const link = answer.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://example.com/plano");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");

    // Three tool calls are one line until opened.
    expect(all(".acts")).toHaveLength(1);
    expect(el(".acts-title").textContent).toBe("3 ações");
    expect(el(".acts-sub").textContent).toBe("Read · Edit · Bash");
    // It ended on a failure, and says how many there were.
    expect(el(".acts-head .act-state").className).toContain("is-error");
    expect(el(".acts-fail").textContent).toBe("1 erro");
    expect(document.querySelector(".acts-list")).toBeNull();
    el(".acts-head").click();
    expect(all(".acts-list .act").map((row) => row.textContent)).toEqual([
      "Read…/web/app.js",
      "Edit…/web/app.js",
      "Bashnpm test",
    ]);
    expect(el(".acts-head").getAttribute("aria-expanded")).toBe("true");
    el(".acts-head").click();
    expect(document.querySelector(".acts-list")).toBeNull();
  });

  it("gives a published artifact a card that opens it in another tab or copies its link", async () => {
    expect(el(".artifact-title").textContent).toBe("Novidades v1.2.9");
    expect(el(".artifact-sub").textContent).toBe("Artefato · claude.ai");
    const open = el<HTMLAnchorElement>(".artifact-actions a");
    expect(open.textContent).toBe("Abrir");
    // Not claude.ai itself, which a phone would hand to the Claude app: a
    // tab on this origin that moves on to it, and so stays in the browser.
    expect(open.getAttribute("href")).toBe(`/#/go/${encodeURIComponent(ARTIFACT_URL)}`);
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");

    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    el(".artifact-actions button").click();
    await flush();
    expect(writeText).toHaveBeenCalledWith(ARTIFACT_URL);
    expect(el("#toast").textContent).toBe("Link copiado.");

    // A link that is not http(s) never becomes a card: it stays a tool line.
    stream().emit(
      "chat",
      chat([
        ...CONVERSATION.slice(0, 4),
        { id: "t4", kind: "tool", name: "Artifact", detail: "x.html", state: "ok", link: { url: "javascript:alert(1)", title: "x" } },
      ]),
    );
    expect(document.querySelector(".artifact")).toBeNull();
    expect(el(".acts-title").textContent).toBe("4 ações");
    stream().emit("chat", chat(CONVERSATION));
    expect(all(".artifact")).toHaveLength(1);
  });

  it("keeps one card per artifact, where it was last published", () => {
    const again: RemoteChatItem = {
      id: "t9",
      kind: "tool",
      name: "Artifact",
      detail: "novidades.html",
      state: "ok",
      link: { url: ARTIFACT_URL, title: "Novidades v1.3.0" },
    };
    stream().emit("chat", chat([...CONVERSATION, { id: "u2", kind: "user", text: "Atualiza o artefato" }, again]));
    expect(all(".artifact-title").map((title) => title.textContent)).toEqual(["Novidades v1.3.0"]);
    // The earlier publish is one more tool call of its run.
    expect(all(".acts-title").map((title) => title.textContent)).toEqual(["4 ações"]);
    expect(el(".chat-items").lastElementChild!.className).toBe("artifact");

    stream().emit("chat", chat(CONVERSATION));
    expect(all(".artifact-title").map((title) => title.textContent)).toEqual(["Novidades v1.2.9"]);
  });

  it("opens a claude.ai link written in a message through the same detour, any other link as it is", () => {
    const open = vi.fn();
    vi.stubGlobal("open", open);
    // jsdom cannot follow a link: the page's own handler has had its say by then.
    const stop = (event: Event) => event.preventDefault();
    window.addEventListener("click", stop);
    stream().emit(
      "chat",
      chat([
        ...CONVERSATION,
        { id: "a9", kind: "assistant", text: "Publiquei: https://claude.ai/artifact/1wQ1aHyNgEcq e veja https://example.com/doc" },
      ]),
    );
    const [artifact, other] = all(".msg-ai:last-child a");
    // The address shown, copied on a long press, is still the real one.
    expect(artifact.getAttribute("href")).toBe("https://claude.ai/artifact/1wQ1aHyNgEcq");

    artifact.click();
    expect(open).toHaveBeenCalledExactlyOnceWith(
      `/#/go/${encodeURIComponent("https://claude.ai/artifact/1wQ1aHyNgEcq")}`,
      "_blank",
      "noopener",
    );
    other.click();
    el(".artifact-actions a").click();
    expect(open).toHaveBeenCalledOnce();

    window.removeEventListener("click", stop);
    vi.unstubAllGlobals();
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", fakeFetch);
    stream().emit("chat", chat(CONVERSATION));
  });

  it("copies a code block", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const button = el("[data-copy-code]");
    button.click();
    await flush();
    expect(writeText).toHaveBeenCalledWith("const a = 1;");
    expect(button.textContent).toBe("Copiado");
  });

  it("keeps a message it already drew when the conversation grows", () => {
    const before = el(".msg-ai");
    stream().emit("chat", chat([...CONVERSATION, { id: "u2", kind: "user", text: "Valeu" }]));
    expect(el(".msg-ai")).toBe(before);
    expect(all(".msg-user")).toHaveLength(2);
    stream().emit("chat", chat(CONVERSATION));
    expect(all(".msg-user")).toHaveLength(1);
    expect(el(".msg-ai")).toBe(before);
  });

  it("says what the agent is doing while it works, with a way to stop it", async () => {
    const running = [...CONVERSATION, tool("t5", "Grep", "publishState"), tool("t6", "Bash", "Roda os testes", "running")];
    stream().emit("state", snapshot({ activity: "working" }));
    stream().emit("chat", chat(running));

    expect(shown("busy")).toBe(true);
    expect(el("#busy-status").textContent).toContain("Executando");
    expect(shown("keys")).toBe(false);
    const live = el(".acts.is-live");
    expect(live.querySelector(".acts-title")!.textContent).toBe("2 ações");
    expect(live.querySelector(".acts-sub")!.textContent).toBe("Bash · Roda os testes");
    expect(live.querySelector(".act-state")!.className).toContain("is-running");

    el("#busy-stop").click();
    await flush();
    expect(commands().at(-1)).toEqual({ type: "send-key", paneId: "p1", key: "escape" });

    stream().emit("state", snapshot());
    stream().emit("chat", chat(CONVERSATION));
    expect(shown("busy")).toBe(false);
    expect(document.querySelector(".acts.is-live")).toBeNull();
  });

  it("docks what the terminal is asking under the conversation, with the keys to answer", async () => {
    stream().emit(
      "screen",
      screen([
        "● Vou rodar os testes",
        "",
        "─".repeat(40),
        " Bash command",
        "",
        "   npm test",
        "",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
        "",
      ]),
    );
    stream().emit(
      "state",
      snapshot({ activity: "waiting_input", blockedReason: "approval", blockedDetail: "Bash" }),
    );

    expect(shown("chat")).toBe(true);
    expect(shown("ask")).toBe(true);
    expect(el("#ask-status").textContent).toBe("Aprovação · Bash");
    // Only the dialog: not the separator above it, nor what came before.
    expect(all("#ask-screen .l").map((line) => line.textContent)).toEqual([
      " Bash command",
      "",
      "   npm test",
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
    ]);
    expect(shown("keys")).toBe(true);
    expect(all(".key.is-hot").map((key) => key.textContent)).toEqual(["1", "2", "3", "y", "n"]);

    el('.key[data-key="1"]').click();
    await flush();
    expect(commands().at(-1)).toEqual({ type: "send-key", paneId: "p1", key: "1" });

    // "Ver terminal" is the whole screen.
    el("#ask-open").click();
    expect(shown("term")).toBe(true);
    expect(shown("chat")).toBe(false);
    expect(shown("ask")).toBe(false);
    expect(all("#term-lines .l")).toHaveLength(11);
    expect(JSON.parse(localStorage.getItem("ht.remote.view")!)).toBe("term");

    stream().emit("state", snapshot());
  });

  it("shows the terminal as it is, its URLs made links", () => {
    stream().emit("screen", screen(["$ claude", "veja https://example.com/log (aqui)"]));
    expect(shown("term")).toBe(true);
    expect(shown("keys")).toBe(true);
    expect(all("#term-lines .l").map((line) => line.textContent)).toEqual([
      "$ claude",
      "veja https://example.com/log (aqui)",
    ]);
    const link = el("#term-lines a");
    expect(link.textContent).toBe("https://example.com/log");
    expect(link.getAttribute("href")).toBe("https://example.com/log");
    expect(link.getAttribute("target")).toBe("_blank");

    // A URL cut across styled runs, the cursor sitting on it, is still one link.
    stream().emit("screen", {
      ...screen([]),
      lines: [
        [
          ["abra https://exa", 0],
          ["mple.com/a?b=1", 1],
          [", e http://x.dev/", 0],
        ],
      ],
      styles: ["", "font-weight:700"],
      cursor: { line: 0, col: 8 },
    });
    expect(el("#term-lines .l").textContent).toBe("abra https://example.com/a?b=1, e http://x.dev/");
    expect(all("#term-lines a").map((anchor) => [anchor.textContent, anchor.getAttribute("href")])).toEqual([
      ["https://example.com/a?b=1", "https://example.com/a?b=1"],
      ["http://x.dev/", "http://x.dev/"],
    ]);
    expect(el("#term-lines a .cur").textContent).toBe("p");

    el("#view-chat").click();
    expect(shown("chat")).toBe(true);
    expect(shown("term")).toBe(false);
    expect(JSON.parse(localStorage.getItem("ht.remote.view")!)).toBe("chat");
  });

  it("shows a message sent from here at once, until the transcript has it", async () => {
    const input = el<HTMLTextAreaElement>("#composer-input");
    input.value = "Agora roda o lint";
    el<HTMLFormElement>("#composer").dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();

    expect(commands().at(-1)).toEqual({ type: "send-text", paneId: "p1", text: "Agora roda o lint", submit: true });
    expect(input.value).toBe("");
    expect(all(".msg-user")).toHaveLength(2);
    expect(el(".msg-user.is-pending .msg-body").textContent).toBe("Agora roda o lint");
    expect(el(".msg-user.is-pending .msg-note").textContent).toBe("enviando…");

    stream().emit("chat", chat([...CONVERSATION, { id: "u2", kind: "user", text: "Agora roda o lint" }]));
    expect(document.querySelector(".is-pending")).toBeNull();
    expect(all(".msg-user")).toHaveLength(2);
  });

  it("falls back to the terminal for a conversation with nothing in it", () => {
    stream().emit("chat", chat([], { conversationId: "conv-2" }));
    expect(shown("term")).toBe(true);
    expect(shown("chat")).toBe(false);
    expect(shown("view-switch")).toBe(false);
    expect(shown("keys")).toBe(true);

    stream().emit("chat", chat([{ id: "u1", kind: "user", text: "Nova conversa" }], { conversationId: "conv-2" }));
    expect(shown("chat")).toBe(true);
    expect(all(".msg").map((message) => message.textContent)).toEqual(["Nova conversa"]);
  });

  it("lets a sleeping session's conversation be read, and wakes it from there", async () => {
    stream().emit("state", snapshot({ activity: "idle" }, { state: "hibernated", hibernatedAt: Date.now() - 60_000 }));
    expect(shown("chat")).toBe(true);
    expect(shown("view-switch")).toBe(false);
    expect(shown("composer")).toBe(false);
    expect(shown("keys")).toBe(false);
    expect(shown("wake-bar")).toBe(true);
    expect(el(".wake-bar-text").textContent).toBe("Sessão hibernada");

    el("#wake-bar button").click();
    await flush();
    expect(commands().at(-1)).toEqual({ type: "wake-session", sessionId: "s1" });

    stream().emit("state", snapshot());
    expect(shown("wake-bar")).toBe(false);
    expect(shown("composer")).toBe(true);
  });

  it("shows the terminal once the agent left the pane to a shell, the conversation on request", () => {
    // What is typed now would go to that shell: it has to be in sight.
    stream().emit("state", snapshot({ activity: "agent_fallback" }));
    expect(shown("term")).toBe(true);
    expect(shown("chat")).toBe(false);
    expect(shown("view-switch")).toBe(true);
    expect(shown("keys")).toBe(true);

    el("#view-chat").click();
    expect(shown("chat")).toBe(true);
    stream().emit("state", snapshot({ activity: "agent_fallback" }));
    expect(shown("chat")).toBe(true);

    stream().emit("state", snapshot());
    expect(shown("chat")).toBe(true);
  });

  it("is only a terminal for a pane with no conversation", () => {
    stream().emit("state", snapshot({ chat: false, agentProfileId: "shell" }));
    expect(shown("term")).toBe(true);
    expect(shown("chat")).toBe(false);
    expect(shown("view-switch")).toBe(false);
    expect(shown("keys")).toBe(true);
    expect(shown("composer")).toBe(true);
  });
});
