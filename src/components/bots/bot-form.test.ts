import { describe, expect, it } from "vitest";

import { msg } from "../../i18n";
import {
  botFromForm,
  emptyBotForm,
  formFromBot,
  formsEqual,
  validateBotForm,
} from "./bot-form";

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
      { ...emptyBotForm(null, "default"), name: "Master", cwd: " /game ", engineAccount: "codex:default" },
      { id: "m", createdAt: 1 },
    );
    expect(bot).toMatchObject({ engine: "claude", cwd: "/game", parentId: null });
  });

  it("keeps the reasoning level, and leaves it out when it is the default", () => {
    const form = { ...emptyBotForm("m1", "default"), name: "Bot", effort: "xhigh" };
    const bot = botFromForm(form, { id: "b", createdAt: 0 });
    expect(bot?.effort).toBe("xhigh");
    expect(formFromBot(bot!).effort).toBe("xhigh");

    const plain = botFromForm({ ...form, effort: "" }, { id: "b", createdAt: 0 });
    expect(plain && "effort" in plain).toBe(false);
    expect(formFromBot(plain!).effort).toBe("");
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
