// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PaneDropZone, PaneRect } from "../../core/session-layout";
import { PaneDragLayer } from "./PaneDragLayer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A on top, B below, on a 1000×800 canvas.
const RECTS: PaneRect[] = [
  { paneId: "a", top: 0, left: 0, width: 100, height: 50 },
  { paneId: "b", top: 50, left: 0, width: 100, height: 50 },
];

function pointer(type: string, clientX: number, clientY: number): MouseEvent {
  // jsdom's MouseEvent carries what the layer reads (button, clientX/Y).
  return new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY });
}

describe("PaneDragLayer", () => {
  let host: HTMLDivElement;
  let root: Root;
  let onDrop: ReturnType<
    typeof vi.fn<(sourcePaneId: string, targetPaneId: string, zone: PaneDropZone) => void>
  >;

  async function render(enabled = true) {
    function Workspace() {
      const canvasRef = useRef<HTMLDivElement>(null);
      return createElement(
        "div",
        { ref: canvasRef, className: "session-workspace__canvas" },
        ...RECTS.map((rect) =>
          createElement(
            "div",
            { key: rect.paneId, "data-pane-shell": rect.paneId },
            createElement(
              "div",
              { className: "terminal-pane-header" },
              createElement("span", { className: "terminal-pane-header__name" }, rect.paneId),
              createElement("button", { type: "button" }, "split"),
            ),
          ),
        ),
        createElement(PaneDragLayer, { canvasRef, rects: RECTS, enabled, onDrop }),
      );
    }
    await act(async () => {
      root.render(createElement(Workspace));
    });
    const canvas = host.querySelector<HTMLElement>(".session-workspace__canvas")!;
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800 }) as DOMRect;
  }

  const nameOf = (paneId: string) =>
    host.querySelector(`[data-pane-shell="${paneId}"] .terminal-pane-header__name`)!;

  async function dispatch(target: EventTarget, event: Event) {
    await act(async () => {
      target.dispatchEvent(event);
    });
  }

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    onDrop = vi.fn();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.body.className = "";
  });

  it("moves the bottom pane to the right of the top one", async () => {
    await render();

    await dispatch(nameOf("b"), pointer("pointerdown", 100, 420));
    await dispatch(window, pointer("pointermove", 900, 200));

    // While dragging: the right half of A is previewed, B is dimmed.
    const preview = host.querySelector(".pane-drop-preview");
    expect(preview?.className).toContain("pane-drop-preview--right");
    expect(preview?.getAttribute("style")).toContain("calc(50% + (var(--pane-gap) / 2))");
    expect(host.querySelector(".pane-drag-source")).not.toBeNull();
    expect(document.body.classList.contains("pane-dragging")).toBe(true);

    await dispatch(window, pointer("pointerup", 900, 200));

    expect(onDrop).toHaveBeenCalledWith("b", "a", "right");
    expect(host.querySelector(".pane-drop-preview")).toBeNull();
    expect(document.body.classList.contains("pane-dragging")).toBe(false);
  });

  it("swaps when dropped in the middle of the other pane", async () => {
    await render();

    await dispatch(nameOf("a"), pointer("pointerdown", 100, 20));
    await dispatch(window, pointer("pointermove", 500, 600));
    await dispatch(window, pointer("pointerup", 500, 600));

    expect(onDrop).toHaveBeenCalledWith("a", "b", "center");
  });

  it("treats a press that barely moves as a click", async () => {
    await render();

    await dispatch(nameOf("b"), pointer("pointerdown", 100, 420));
    await dispatch(window, pointer("pointermove", 102, 421));
    await dispatch(window, pointer("pointerup", 102, 421));

    expect(onDrop).not.toHaveBeenCalled();
    expect(document.body.classList.contains("pane-dragging")).toBe(false);
  });

  it("does nothing when released over the dragged pane itself", async () => {
    await render();

    await dispatch(nameOf("b"), pointer("pointerdown", 100, 420));
    await dispatch(window, pointer("pointermove", 500, 700));
    expect(host.querySelector(".pane-drop-preview")).toBeNull();
    await dispatch(window, pointer("pointerup", 500, 700));

    expect(onDrop).not.toHaveBeenCalled();
  });

  it("leaves the header's buttons alone", async () => {
    await render();

    const button = host.querySelector('[data-pane-shell="b"] button')!;
    await dispatch(button, pointer("pointerdown", 100, 420));
    await dispatch(window, pointer("pointermove", 900, 200));
    await dispatch(window, pointer("pointerup", 900, 200));

    expect(onDrop).not.toHaveBeenCalled();
  });

  it("cancels on Escape", async () => {
    await render();

    await dispatch(nameOf("b"), pointer("pointerdown", 100, 420));
    await dispatch(window, pointer("pointermove", 900, 200));
    await dispatch(
      window,
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(host.querySelector(".pane-drop-preview")).toBeNull();
    await dispatch(window, pointer("pointerup", 900, 200));

    expect(onDrop).not.toHaveBeenCalled();
  });

  it("is off while disabled (one pane on screen, or one zoomed)", async () => {
    await render(false);

    await dispatch(nameOf("b"), pointer("pointerdown", 100, 420));
    await dispatch(window, pointer("pointermove", 900, 200));
    await dispatch(window, pointer("pointerup", 900, 200));

    expect(onDrop).not.toHaveBeenCalled();
  });
});
