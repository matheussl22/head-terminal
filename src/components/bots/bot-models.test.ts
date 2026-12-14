import { afterEach, describe, expect, it } from "vitest";

import { setLocale } from "../../i18n";
import { CLAUDE_EFFORTS, type BotModelCatalog } from "../../types/bots";
import {
  botModelSummary,
  defaultEffortFor,
  effortLabel,
  effortsFor,
  modelLabel,
  reconcileEffort,
} from "./bot-models";
import { appendTranscript, formatRecordingTime } from "./useComposerVoice";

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

const CLAUDE: BotModelCatalog = {
  defaultModel: null,
  defaultEffort: null,
  models: ["opus", "sonnet", "haiku", "fable"].map((id) => ({
    id,
    label: id,
    efforts: [...CLAUDE_EFFORTS],
  })),
};

afterEach(() => {
  setLocale("pt-BR");
});

describe("effortLabel", () => {
  it("names every known level, in both languages, and shows an unknown one raw", () => {
    expect(
      ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"].map(effortLabel),
    ).toEqual(["Mínimo", "Baixo", "Médio", "Alto", "Muito alto", "Máximo", "Ultra", "Persistente"]);
    expect(effortLabel("turbo")).toBe("turbo");

    setLocale("en");
    expect(effortLabel("xhigh")).toBe("Very high");
    expect(effortLabel("turbo")).toBe("turbo");
  });
});

describe("effortsFor", () => {
  it("offers the levels of the chosen model", () => {
    expect(effortsFor(CODEX, "codex", "gpt-6-mini")).toEqual(["minimal", "low", "medium"]);
  });

  it("takes the account's default model for the default choice", () => {
    expect(effortsFor(CODEX, "codex", "")).toEqual(CODEX.models[0].efforts);
  });

  it("falls back to Claude's fixed levels without a catalog entry", () => {
    expect(effortsFor(CLAUDE, "claude", "")).toEqual([...CLAUDE_EFFORTS]);
    expect(effortsFor(null, "claude", "opus[1m]")).toEqual([...CLAUDE_EFFORTS]);
  });

  it("has nothing to offer for a Codex model it doesn't know", () => {
    expect(effortsFor(CODEX, "codex", "gpt-custom")).toEqual([]);
    expect(effortsFor(null, "codex", "")).toEqual([]);
  });
});

describe("defaultEffortFor", () => {
  it("prefers the model's own default, then the account's", () => {
    expect(defaultEffortFor(CODEX, "gpt-6.3-astra")).toBe("high");
    expect(defaultEffortFor(CODEX, "")).toBe("high");
    expect(defaultEffortFor(CODEX, "gpt-6-mini")).toBe("medium");
    expect(defaultEffortFor(CLAUDE, "opus")).toBeNull();
    expect(defaultEffortFor(null, "")).toBeNull();
  });
});

describe("reconcileEffort", () => {
  it("goes back to the default when the new model doesn't take the level", () => {
    const astra = effortsFor(CODEX, "codex", "gpt-6.3-astra");
    const mini = effortsFor(CODEX, "codex", "gpt-6-mini");
    expect(reconcileEffort("ultra", astra)).toBe("ultra");
    expect(reconcileEffort("ultra", mini)).toBe("");
    expect(reconcileEffort("low", mini)).toBe("low");
    expect(reconcileEffort("", mini)).toBe("");
  });
});

describe("botModelSummary", () => {
  it("shows the model and the level when set, nothing on defaults", () => {
    expect(botModelSummary({ model: "opus", effort: "high" })).toBe("opus · Alto");
    expect(botModelSummary({ model: "gpt-6.3-astra", effort: "" }, CODEX)).toBe("GPT-6.3-Astra");
    expect(botModelSummary({ model: "", effort: "xhigh" })).toBe("Muito alto");
    expect(botModelSummary({ model: "", effort: undefined })).toBe("");
    expect(modelLabel(CODEX, "unknown-id")).toBe("unknown-id");
  });
});

describe("dictation helpers", () => {
  it("appends the transcript after what was typed", () => {
    expect(appendTranscript("", "  olá  ")).toBe("olá");
    expect(appendTranscript("Crie o baú", "e o som")).toBe("Crie o baú e o som");
    expect(appendTranscript("linha\n", "nova")).toBe("linha\nnova");
    expect(appendTranscript("fim ", "mais")).toBe("fim mais");
    expect(appendTranscript("nada muda", "   ")).toBe("nada muda");
  });

  it("formats the recording clock", () => {
    expect(formatRecordingTime(0)).toBe("0:00");
    expect(formatRecordingTime(7_400)).toBe("0:07");
    expect(formatRecordingTime(65_000)).toBe("1:05");
  });
});
