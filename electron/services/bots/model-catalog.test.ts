import { describe, expect, it } from "vitest";

import { claudeCatalogFrom, codexCatalogFrom } from "./model-catalog";

describe("claudeCatalogFrom", () => {
  it("offers the aliases with every effort and the profile's defaults", () => {
    const catalog = claudeCatalogFrom(JSON.stringify({
      model: "opus",
      modelSettings: { "claude-opus-5-5": { effortLevel: "xhigh" }, "claude-sonnet-5-5": { effortLevel: "low" } },
    }));
    expect(catalog.defaultModel).toBe("opus");
    expect(catalog.defaultEffort).toBe("xhigh");
    expect(catalog.models.map((model) => model.id)).toEqual(["opus", "fable", "sonnet", "haiku"]);
    expect(catalog.models[0]).toMatchObject({ efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "xhigh" });
    expect(catalog.models[2].defaultEffort).toBe("low");
  });

  it("works without settings", () => {
    expect(claudeCatalogFrom(null)).toMatchObject({ defaultModel: null, defaultEffort: null });
    expect(claudeCatalogFrom("not json").models).toHaveLength(4);
  });
});

describe("codexCatalogFrom", () => {
  const cache = JSON.stringify({
    models: [
      {
        slug: "gpt-6.3-astra",
        display_name: "GPT-6.3-Astra",
        visibility: "list",
        default_reasoning_level: "low",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "ultra" }],
      },
      { slug: "codex-auto-review", display_name: "Codex Auto Review", visibility: "hide", supported_reasoning_levels: [] },
    ],
  });
  const config = 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n\n[features]\nmodel = "nope"\n';

  it("reads Codex's own model list and config defaults", () => {
    expect(codexCatalogFrom(cache, config)).toEqual({
      defaultModel: "gpt-6.3-astra",
      defaultEffort: "high",
      // config.toml's level wins over the model's own default.
      models: [{ id: "gpt-6.3-astra", label: "GPT-6.3-Astra", efforts: ["low", "high", "ultra"], defaultEffort: "high" }],
    });
    expect(codexCatalogFrom(cache, "").models[0].defaultEffort).toBe("low");
  });

  it("is empty, not broken, without the files", () => {
    expect(codexCatalogFrom(null, null)).toEqual({ defaultModel: null, defaultEffort: null, models: [] });
  });
});
