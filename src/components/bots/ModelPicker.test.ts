// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetBotsStoreForTests } from "../../core/bots-store";
import type { BotEngine, BotModelCatalog } from "../../types/bots";
import { ModelPicker, type ModelChoice } from "./ModelPicker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CODEX: BotModelCatalog = {
  defaultModel: "gpt-6.3-astra",
  defaultEffort: "medium",
  models: [
    {
      id: "gpt-6.3-astra",
      label: "GPT-6.3-Astra",
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      defaultEffort: "high",
    },
    { id: "gpt-6-mini", label: "GPT-6 mini", efforts: ["minimal", "low", "medium"] },
  ],
};

describe("ModelPicker", () => {
  let host: HTMLDivElement;
  let root: Root;
  let listModels: ReturnType<typeof vi.fn>;
  let changes: ModelChoice[];

  beforeEach(() => {
    changes = [];
    listModels = vi.fn(async () => CODEX);
    vi.stubGlobal("headTerminal", {
      bots: { listModels },
      diagnostics: { appendEvent: () => undefined, appendCheckpoint: () => undefined },
    });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    });
    resetBotsStoreForTests();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetBotsStoreForTests();
    vi.unstubAllGlobals();
  });

  /** The picker as a form uses it: the parent keeps the choice. */
  function Harness({ initial, engine }: { initial: ModelChoice; engine: BotEngine }) {
    const [choice, setChoice] = useState(initial);
    return createElement(
      "div",
      null,
      createElement(ModelPicker, {
        engine,
        accountId: "default",
        model: choice.model,
        effort: choice.effort,
        onChange: (next: ModelChoice) => {
          changes.push(next);
          setChoice(next);
        },
      }),
      createElement("button", { type: "button", className: "outside" }, "fora"),
    );
  }

  async function settle() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function render(initial: ModelChoice = { model: "", effort: "" }, engine: BotEngine = "codex") {
    await act(async () => {
      root.render(createElement(Harness, { initial, engine }));
    });
    await settle();
  }

  const trigger = () => host.querySelector<HTMLButtonElement>(".model-picker__trigger")!;
  const popover = () => host.querySelector(".model-picker__popover");
  const rows = () =>
    Array.from(host.querySelectorAll<HTMLButtonElement>(".model-picker__row")).map((row) => ({
      title: row.querySelector(".model-picker__row-title")?.textContent,
      detail: row.querySelector(".model-picker__row-detail")?.textContent ?? null,
      selected: row.getAttribute("aria-checked") === "true",
      row,
    }));
  const slider = () => host.querySelector<HTMLInputElement>(".model-picker__slider")!;
  const level = () => host.querySelector(".model-picker__level")?.textContent;
  const defaultChip = () => host.querySelector<HTMLButtonElement>(".model-picker__default-chip")!;

  async function click(element: Element) {
    await act(async () => {
      (element as HTMLElement).click();
    });
    await settle();
  }

  async function open() {
    await click(trigger());
  }

  async function slide(to: number) {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(slider(), String(to));
      slider().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("says what runs, defaults spelled out, on the trigger", async () => {
    await render();
    expect(trigger().textContent).toBe("Padrão (GPT-6.3-Astra) · Alto");

    await act(async () => {
      root.render(createElement(Harness, { initial: { model: "gpt-6-mini", effort: "low" }, engine: "codex" }));
    });
    await settle();
    expect(listModels).toHaveBeenCalledWith("codex", "default");
  });

  it("lists the account default first, then the account's models, then Outro…", async () => {
    await render({ model: "gpt-6.3-astra", effort: "high" });
    expect(trigger().textContent).toBe("GPT-6.3-Astra · Alto");
    await open();

    expect(rows().map(({ title, detail, selected }) => [title, detail, selected])).toEqual([
      ["Padrão da conta", "GPT-6.3-Astra", false],
      ["GPT-6.3-Astra", "gpt-6.3-astra", true],
      ["GPT-6 mini", "gpt-6-mini", false],
      ["Outro…", null, false],
    ]);
  });

  it("rests the slider on the default level, dimmed, until it is moved", async () => {
    await render();
    await open();

    expect(level()).toBe("Padrão (Alto)");
    expect(slider().value).toBe("2");
    expect(host.querySelector(".model-picker__effort--default")).not.toBeNull();
    expect(defaultChip().getAttribute("aria-pressed")).toBe("true");
    const ends = Array.from(host.querySelectorAll(".model-picker__ends span")).map((end) => end.textContent);
    expect(ends).toEqual(["Baixo", "Persistente"]);

    await slide(4);
    expect(changes.at(-1)).toEqual({ model: "", effort: "max" });
    expect(level()).toBe("Máximo");
    expect(host.querySelector(".model-picker__effort--default")).toBeNull();
    expect(defaultChip().getAttribute("aria-pressed")).toBe("false");

    await click(defaultChip());
    expect(changes.at(-1)).toEqual({ model: "", effort: "" });
    expect(level()).toBe("Padrão (Alto)");
  });

  it("drops a level the new model doesn't take, and keeps one it does", async () => {
    await render({ model: "gpt-6.3-astra", effort: "ultra" });
    await open();

    await click(rows()[2].row);
    expect(changes.at(-1)).toEqual({ model: "gpt-6-mini", effort: "" });
    expect(level()).toBe("Padrão (Médio)");
    expect(Array.from(host.querySelectorAll(".model-picker__ends span")).map((end) => end.textContent)).toEqual([
      "Mínimo",
      "Médio",
    ]);

    await slide(1);
    expect(changes.at(-1)).toEqual({ model: "gpt-6-mini", effort: "low" });
    await click(rows()[1].row);
    expect(changes.at(-1)).toEqual({ model: "gpt-6.3-astra", effort: "low" });
  });

  it("takes a model typed under Outro…, checked against the id pattern", async () => {
    await render({ model: "", effort: "high" });
    await open();
    await click(rows()[3].row);

    const input = host.querySelector<HTMLInputElement>(".model-picker__other input")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const type = async (value: string) => {
      await act(async () => {
        setValue.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    await type("bad model");
    await click(host.querySelector(".model-picker__other button")!);
    expect(host.querySelector(".model-picker__models .bot-inline-error")?.textContent).toContain(
      "Use só letras",
    );
    expect(changes).toEqual([]);

    await type("gpt-7-preview");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => {
      input.dispatchEvent(enter);
    });
    await settle();
    // An unknown Codex model lists no levels: the level goes back to default.
    expect(changes.at(-1)).toEqual({ model: "gpt-7-preview", effort: "" });
    expect(enter.defaultPrevented).toBe(true);
    expect(rows().find((row) => row.title === "gpt-7-preview")).toMatchObject({
      detail: "personalizado",
      selected: true,
    });
  });

  it("closes on Esc and on a click outside", async () => {
    await render();
    await open();
    expect(popover()).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(trigger());

    await open();
    await act(async () => {
      host.querySelector(".outside")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(popover()).toBeNull();
  });

  it("still takes a typed model, and Claude's levels, when the list can't be read", async () => {
    listModels.mockRejectedValue(new Error("sem settings.json"));
    await render({ model: "", effort: "" }, "claude");
    await open();

    expect(popover()?.textContent).toContain("sem settings.json");
    expect(rows().map((row) => row.title)).toEqual(["Padrão da conta", "Outro…"]);
    expect(Array.from(host.querySelectorAll(".model-picker__ends span")).map((end) => end.textContent)).toEqual([
      "Baixo",
      "Máximo",
    ]);
  });
});
