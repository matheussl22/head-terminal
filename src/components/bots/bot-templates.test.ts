import { describe, expect, it } from "vitest";

import { msg } from "../../i18n";
import { BOT_NAME_MAX_LENGTH } from "../../types/bots";
import {
  applyTemplate,
  botFromForm,
  emptyBotForm,
  formFromBot,
  formsEqual,
  validateBotForm,
} from "./bot-form";
import { templatesFor, uniqueBotName } from "./bot-templates";

describe("templatesFor", () => {
  it("offers the Diretor to masters and the team to children, blank to both", () => {
    expect(templatesFor("master").map((template) => template.id)).toEqual(["director", "blank"]);
    expect(templatesFor("child").map((template) => template.id)).toEqual([
      "programmer",
      "textures",
      "audio",
      "reviewer",
      "blank",
    ]);
  });
});

describe("uniqueBotName", () => {
  it("numbers a taken name, case-insensitively", () => {
    expect(uniqueBotName("Diretor", [])).toBe("Diretor");
    expect(uniqueBotName("Diretor", ["diretor"])).toBe("Diretor 2");
    expect(uniqueBotName("Diretor", ["Diretor", "Diretor 2"])).toBe("Diretor 3");
  });

  it("stays within the name limit", () => {
    const long = "x".repeat(BOT_NAME_MAX_LENGTH);
    const name = uniqueBotName(long, [long]);
    expect(name).toHaveLength(BOT_NAME_MAX_LENGTH);
    expect(name.endsWith(" 2")).toBe(true);
  });
});

describe("bot form", () => {
  it("round-trips a child, without a folder", () => {
    const form = emptyBotForm("m1", "default");
    const filled = { ...form, name: "  Texturas ", engineAccount: "codex:default", model: " gpt-6 " };
    const bot = botFromForm(filled, { id: "b1", createdAt: 5 });

    expect(bot).toEqual({
      id: "b1",
      name: "Texturas",
      parentId: "m1",
      engine: "codex",
      accountId: "default",
      model: "gpt-6",
      instructions: "",
      permission: "auto",
      createdAt: 5,
    });
    expect(formsEqual(formFromBot(bot!), { ...filled, name: "Texturas", model: "gpt-6" })).toBe(true);
  });

  it("gives a new master the project on screen as its folder, and a child none", () => {
    expect(emptyBotForm(null, "default", "C:\\games\\chest").cwd).toBe("C:\\games\\chest");
    expect(emptyBotForm("m1", "default", "C:\\games\\chest").cwd).toBe("");
  });

  it("keeps a master on Claude, with its folder", () => {
    const bot = botFromForm(
      { ...emptyBotForm(null, "default"), name: "Diretor", cwd: " /game ", engineAccount: "codex:default" },
      { id: "m", createdAt: 1 },
    );
    expect(bot).toMatchObject({ engine: "claude", cwd: "/game", parentId: null });
  });

  it("fills a form from a template, keeping the chosen Claude profile and master", () => {
    const form = { ...emptyBotForm("m1", "work"), cwd: "" };
    const programmer = applyTemplate(form, "programmer", {
      takenNames: ["Programador"],
      claudeAccountId: "default",
    });
    expect(programmer).toMatchObject({
      name: "Programador 2",
      engineAccount: "claude:work",
      parentId: "m1",
      instructions: msg.bots.templates.programmer.instructions,
    });

    const textures = applyTemplate(programmer, "textures", { takenNames: [], claudeAccountId: "default" });
    expect(textures.engineAccount).toBe("codex:default");

    const back = applyTemplate(textures, "reviewer", { takenNames: [], claudeAccountId: "default" });
    expect(back.engineAccount).toBe("claude:default");
  });

  it("keeps the reasoning level, and leaves it out when it is the default", () => {
    const form = { ...emptyBotForm("m1", "default"), name: "Bot", effort: "xhigh" };
    const bot = botFromForm(form, { id: "b", createdAt: 0 });
    expect(bot?.effort).toBe("xhigh");
    expect(formFromBot(bot!).effort).toBe("xhigh");

    const plain = botFromForm({ ...form, effort: "" }, { id: "b", createdAt: 0 });
    expect(plain && "effort" in plain).toBe(false);
    expect(formFromBot(plain!).effort).toBe("");

    expect(applyTemplate(form, "reviewer", { takenNames: [], claudeAccountId: "default" }).effort).toBe(
      "",
    );
  });

  it("checks the name and the model before asking main", () => {
    const base = { ...emptyBotForm("m1", "default"), name: "Bot" };
    expect(validateBotForm(base)).toBeNull();
    expect(validateBotForm({ ...base, name: "   " })).toBe(msg.bots.editor.nameRequired);
    expect(validateBotForm({ ...base, model: "opus[1m]" })).toBeNull();
    expect(validateBotForm({ ...base, model: "bad model" })).toBe(msg.bots.editor.modelInvalid);
    expect(validateBotForm({ ...base, model: "-x" })).toBe(msg.bots.editor.modelInvalid);
    expect(validateBotForm({ ...base, effort: "persistent" })).toBeNull();
    expect(validateBotForm({ ...base, effort: "Hi Gh" })).toBe(msg.bots.editor.effortInvalid);
  });
});
