// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetPreviewStoreForTests, usePreviewStore } from "../../core/preview-store";
import { Markdown } from "./Markdown";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Markdown links", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    resetPreviewStoreForTests();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function clickLink(text: string): MouseEvent {
    const link = Array.from(host.querySelectorAll("a")).find((anchor) => anchor.textContent === text)!;
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => {
      link.dispatchEvent(event);
    });
    return event;
  }

  it("opens a local page in the viewer, and leaves any other to the system browser", () => {
    act(() =>
      root.render(
        createElement(Markdown, {
          text: "Rodando em [o jogo](http://localhost:5173/) — docs: https://threejs.org/docs",
        }),
      ),
    );

    const local = clickLink("o jogo");
    expect(local.defaultPrevented).toBe(true);
    expect(usePreviewStore.getState().open).toBe(true);
    expect(usePreviewStore.getState().tabs).toEqual([
      expect.objectContaining({ source: { kind: "url", url: "http://localhost:5173/" } }),
    ]);

    // target=_blank: main's window-open handler takes it to the system browser.
    const external = clickLink("https://threejs.org/docs");
    expect(external.defaultPrevented).toBe(false);
    expect(usePreviewStore.getState().tabs).toHaveLength(1);
  });
});
