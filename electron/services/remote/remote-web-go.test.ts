// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `#/go/<address>`: the tab the page opens for a link the Claude app would
 * otherwise take (see browserLink in web/app.js). It must move on to that
 * address by itself and do nothing else — and only ever to claude.ai, so
 * the address of this server cannot be used to send someone anywhere.
 */

const web = (name: string) => readFileSync(path.join(__dirname, "web", name), "utf8");
const ARTIFACT = "https://claude.ai/artifact/1wQ1aHyNgEcqHB";

const fetched: string[] = [];
const streams: string[] = [];
/** jsdom cannot leave the page; that the page tried to is all it can say. */
const complaints: string[] = [];
const triedToLeave = () => complaints.some((message) => /navigation/iu.test(message));
const onJsdomError = (error: Error) => complaints.push(String(error.message));
const virtualConsole = (globalThis as unknown as { jsdom: { virtualConsole: NodeJS.EventEmitter } }).jsdom
  .virtualConsole;
/** Vitest's own listeners, which print every such report: set aside meanwhile. */
let printers: Array<(...args: unknown[]) => void> = [];

function load(hash: string): void {
  window.location.hash = hash;
  document.body.innerHTML = /<body>([\s\S]*)<\/body>/u.exec(web("index.html"))![1];
  (0, eval)(web("markdown.js"));
  (0, eval)(web("app.js"));
}

beforeEach(() => {
  fetched.length = 0;
  streams.length = 0;
  complaints.length = 0;
  printers = virtualConsole.listeners("jsdomError") as typeof printers;
  virtualConsole.removeAllListeners("jsdomError");
  virtualConsole.on("jsdomError", onJsdomError);
  vi.useFakeTimers();
  Object.defineProperty(navigator, "language", { value: "pt-BR", configurable: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      fetched.push(url);
      return { ok: false, status: 401, json: async () => ({ error: "unauthorized" }), headers: { get: () => null } };
    }),
  );
  vi.stubGlobal(
    "EventSource",
    class {
      constructor(url: string) {
        streams.push(url);
      }
      addEventListener() {}
      close() {}
    },
  );
  window.scrollTo = () => undefined;
});

afterEach(() => {
  virtualConsole.off("jsdomError", onJsdomError);
  for (const printer of printers) virtualConsole.on("jsdomError", printer);
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("phone remote page: #/go", () => {
  it("only moves on to the address: no pairing, no sessions, no stream", () => {
    load(`#/go/${encodeURIComponent(ARTIFACT)}`);

    expect(document.getElementById("screen-boot")!.hidden).toBe(false);
    expect(document.getElementById("boot-text")!.textContent).toBe("Abrindo…");
    expect(fetched).toEqual([]);
    expect(streams).toEqual([]);
    // The move is made later, from a timer, not while the tap that opened
    // the tab is being handled: that is what keeps the link out of the app.
    expect(triedToLeave()).toBe(false);
    vi.advanceTimersByTime(60);
    expect(triedToLeave()).toBe(true);
    expect(fetched).toEqual([]);
  });

  it.each([
    ["another site", `#/go/${encodeURIComponent("https://evil.example/claude.ai")}`],
    ["a lookalike host", `#/go/${encodeURIComponent("https://claude.ai.evil.example/artifact/x")}`],
    ["plain http", `#/go/${encodeURIComponent("http://claude.ai/artifact/x")}`],
    ["a script", `#/go/${encodeURIComponent("javascript:alert(1)")}`],
    ["garbage", "#/go/%E0%A4%A"],
  ])("goes nowhere for %s: it is the page as usual", async (_what, hash) => {
    load(hash);
    await vi.advanceTimersByTimeAsync(200);

    expect(triedToLeave()).toBe(false);
    expect(fetched).toContain("/api/me");
    expect(window.location.hash).toBe("");
    expect(document.getElementById("screen-pair")!.hidden).toBe(false);
  });
});
