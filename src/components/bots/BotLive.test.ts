// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { plainThought, teamActivityLine, useTypewriter } from "./BotLive";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Typed({ text, stream }: { text: string; stream: number }) {
  return createElement("p", null, useTypewriter(text, stream));
}

describe("useTypewriter", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    // Motion allowed: the text types itself out.
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const shown = () => host.textContent ?? "";
  const show = (text: string, stream = 1) => act(() => root.render(createElement(Typed, { text, stream })));

  it("shows what is there at once, then types what comes, catching up fast", () => {
    show("I'm working out");
    expect(shown()).toBe("I'm working out");

    show("I'm working out a polygon budget of about 800 triangles");
    expect(shown()).toBe("I'm working out");
    act(() => vi.advanceTimersByTime(32));
    expect(shown().length).toBeGreaterThan("I'm working out".length);
    expect(shown().length).toBeLessThan(55);
    act(() => vi.advanceTimersByTime(400));
    expect(shown()).toBe("I'm working out a polygon budget of about 800 triangles");
  });

  it("follows a summary whose start slid away, and starts over on a new stretch", () => {
    show("Alpha beta gamma delta epsilon zeta");
    show("gamma delta epsilon zeta eta theta");
    // Picks up after what was already shown, where it now sits.
    expect(shown()).toBe("gamma delta epsilon zeta");
    act(() => vi.advanceTimersByTime(400));
    expect(shown()).toBe("gamma delta epsilon zeta eta theta");

    // Nothing in common: all of it at once, not retyped.
    show("Something else entirely, longer");
    expect(shown()).toBe("Something else entirely, longer");

    show("A new thought", 2);
    expect(shown()).toBe("");
    act(() => vi.advanceTimersByTime(400));
    expect(shown()).toBe("A new thought");
  });

  it("does not animate where motion is reduced", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    show("one");
    show("one two three");
    expect(shown()).toBe("one two three");
  });
});

describe("live text", () => {
  it("drops the Markdown marks of a thinking summary", () => {
    expect(plainThought("**Planning the mesh**\n\n## Budget\nAbout __800__ tris")).toBe(
      "Planning the mesh\n\nBudget\nAbout 800 tris",
    );
  });

  it("says in one line what a team member is on", () => {
    expect(teamActivityLine(null)).toBe("trabalhando");
    expect(
      teamActivityLine({ text: "pensando", since: 1, phase: "thinking", detail: "Fine. **Now** the hinge goes here" }),
    ).toBe("Now the hinge goes here");
    expect(teamActivityLine({ text: "escrevendo heroi.py", since: 1, phase: "writing", file: "heroi.py" })).toBe(
      "heroi.py",
    );
    expect(teamActivityLine({ text: "rodando", since: 1, phase: "running", detail: "npm test\n--run" })).toBe(
      "$ npm test",
    );
    expect(teamActivityLine({ text: "acompanhando Texturas", since: 1, phase: "waiting" })).toBe(
      "acompanhando Texturas",
    );
  });
});
