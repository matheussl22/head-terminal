import { describe, expect, it } from "vitest";

import {
  AGENT_FALLBACK_OSC,
  AGENT_RESUME_FALLBACK_OSC,
  CODEX_TITLE_OVERRIDE,
  WINDOWS_SHELL_COMMAND,
  WSL_SHELL_COMMAND,
} from "./agents-shared";
import {
  WINDOWS_ORNITH_DEFAULT_GGUF,
  buildWindowsAgentProfiles,
  decodePowerShellCommand,
  encodePowerShellCommand,
  quoteWindowsGgufPath,
  sanitizeWindowsGgufPath,
} from "./agents-windows";

const AGENTS = ["claude", "cursor", "codex", "antigravity", "ollama", "ornith", "qwen27"];

function scriptOf(args: string[]): string {
  const index = args.indexOf("-EncodedCommand");
  expect(index).toBeGreaterThan(-1);
  return decodePowerShellCommand(args[index + 1]);
}

describe("Windows agent profiles", () => {
  it("runs every agent in a PowerShell that stays open after the agent exits", () => {
    const profiles = buildWindowsAgentProfiles({});
    for (const id of AGENTS) {
      const profile = profiles[id];
      expect(profile.command).toBe(WINDOWS_SHELL_COMMAND);
      expect(profile.args).toContain("-NoExit");
      // cursor-agent ships as a .ps1; the default policy would refuse it.
      expect(profile.args.slice(profile.args.indexOf("-ExecutionPolicy"), 2 + profile.args.indexOf("-ExecutionPolicy")))
        .toEqual(["-ExecutionPolicy", "Bypass"]);
      expect(scriptOf(profile.args)).toContain(
        `__ht_osc ${AGENT_FALLBACK_OSC} "agent-exited:$LASTEXITCODE"`,
      );
      expect(scriptOf(profile.args)).toContain("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8");
    }
  });

  it("round-trips the script through UTF-16LE base64, accents included", () => {
    const script = "Write-Host 'não encontrado — $x'";
    expect(decodePowerShellCommand(encodePowerShellCommand(script))).toBe(script);
  });

  it("calls the Windows CLIs by their PATH names and explains a missing one", () => {
    const profiles = buildWindowsAgentProfiles({});
    const claude = scriptOf(profiles.claude.args);
    expect(claude).toContain("if (Get-Command claude -ErrorAction SilentlyContinue) { claude }");
    expect(claude).toContain("winget install Anthropic.ClaudeCode");
    expect(scriptOf(profiles.cursor.args)).toContain("Get-Command cursor-agent");
    expect(scriptOf(profiles.cursor.args)).not.toContain("ht_unix_cmd");
    expect(scriptOf(profiles.codex.args)).toContain("winget install OpenAI.Codex");
    expect(scriptOf(profiles.antigravity.args)).toContain("Get-Command agy");
  });

  it("appends --continue for claude and cursor when restoring", () => {
    const profiles = buildWindowsAgentProfiles({ continueConversation: true });
    expect(scriptOf(profiles.claude.args)).toContain("{ claude --continue }");
    expect(scriptOf(profiles.cursor.args)).toContain("{ cursor-agent --continue }");
    expect(scriptOf(profiles.codex.args)).not.toContain("--continue");
  });

  it("resumes by id and starts fresh when the resume dies on startup", () => {
    const id = "33c584af-842d-4f34-914e-103047398416";
    const profiles = buildWindowsAgentProfiles({ resumeSessionId: id, continueConversation: true });
    const claude = scriptOf(profiles.claude.args);
    expect(claude).toContain(`claude --resume ${id}`);
    expect(claude).not.toContain("--continue");
    expect(claude).toContain(`__ht_osc ${AGENT_RESUME_FALLBACK_OSC} "resume-failed:$__ht_c"; claude }`);
    expect(claude).toContain("-lt 30");
    expect(scriptOf(profiles.codex.args)).toContain(`${CODEX_TITLE_OVERRIDE} resume ${id}`);
    expect(scriptOf(profiles.cursor.args)).toContain(`cursor-agent --resume ${id}`);
  });

  it("launches every claude with the status hooks settings, fallback included", () => {
    const path = "C:\\Users\\me\\AppData\\Roaming\\Head Terminal\\agent-hooks\\claude-status-hooks.json";
    const id = "33c584af-842d-4f34-914e-103047398416";
    const settings = `--settings '${path}'`;

    expect(scriptOf(buildWindowsAgentProfiles({ claudeSettingsPath: path }).claude.args))
      .toContain(`{ claude ${settings} }`);
    expect(
      scriptOf(
        buildWindowsAgentProfiles({ claudeSettingsPath: path, continueConversation: true }).claude.args,
      ),
    ).toContain(`{ claude --continue ${settings} }`);
    const resumed = scriptOf(
      buildWindowsAgentProfiles({ claudeSettingsPath: path, resumeSessionId: id }).claude.args,
    );
    expect(resumed).toContain(`claude --resume ${id} ${settings};`);
    expect(resumed).toContain(`"resume-failed:$__ht_c"; claude ${settings} }`);
    // Only Claude takes them, and nothing changes without them.
    expect(scriptOf(buildWindowsAgentProfiles({ claudeSettingsPath: path }).codex.args))
      .not.toContain("--settings");
    expect(scriptOf(buildWindowsAgentProfiles({}).claude.args)).not.toContain("--settings");
  });

  it("starts every claude in bypassPermissions when asked, resume fallback included", () => {
    const id = "33c584af-842d-4f34-914e-103047398416";
    const flag = "--permission-mode bypassPermissions";
    expect(scriptOf(buildWindowsAgentProfiles({ claudeBypassPermissions: true }).claude.args))
      .toContain(`{ claude ${flag} }`);
    const resumed = scriptOf(
      buildWindowsAgentProfiles({ claudeBypassPermissions: true, resumeSessionId: id }).claude.args,
    );
    expect(resumed).toContain(`claude --resume ${id} ${flag};`);
    expect(resumed).toContain(`"resume-failed:$__ht_c"; claude ${flag} }`);
    expect(scriptOf(buildWindowsAgentProfiles({}).claude.args)).not.toContain("--permission-mode");
  });

  it("quotes a settings path for PowerShell and drops one with control characters", () => {
    const quoted = scriptOf(
      buildWindowsAgentProfiles({ claudeSettingsPath: "C:\\it's $here\\hooks.json" }).claude.args,
    );
    expect(quoted).toContain("claude --settings 'C:\\it''s $here\\hooks.json'");
    const dropped = scriptOf(
      buildWindowsAgentProfiles({ claudeSettingsPath: "C:\\x.json\nRemove-Item" }).claude.args,
    );
    expect(dropped).not.toContain("--settings");
    expect(dropped).not.toContain("Remove-Item");
  });

  it("pins codex's run-state title on every launch, fallback included", () => {
    const id = "33c584af-842d-4f34-914e-103047398416";
    expect(CODEX_TITLE_OVERRIDE).toBe(`-c "tui.terminal_title=['activity','run-state']"`);
    expect(scriptOf(buildWindowsAgentProfiles({}).codex.args))
      .toContain(`{ codex ${CODEX_TITLE_OVERRIDE} }`);
    const resumed = scriptOf(buildWindowsAgentProfiles({ resumeSessionId: id }).codex.args);
    // The override goes before the subcommand: that spelling was verified
    // against codex 0.155.1 to apply on resume.
    expect(resumed).toContain(`codex ${CODEX_TITLE_OVERRIDE} resume ${id};`);
    expect(resumed).toContain(`"resume-failed:$__ht_c"; codex ${CODEX_TITLE_OVERRIDE} }`);
  });

  it("pins the pane's Claude account after the user's $PROFILE ran", () => {
    const dir = "C:\\Users\\me\\.head-terminal\\claude-profiles\\default";
    const claude = scriptOf(buildWindowsAgentProfiles({ claudeConfigDir: dir }).claude.args);
    // Set inside the script (i.e. after $PROFILE) and before the CLI runs, so
    // a profile that exports its own CLAUDE_CONFIG_DIR can't move the pane.
    expect(claude).toMatch(
      /\$env:CLAUDE_CONFIG_DIR = 'C:\\Users\\me\\\.head-terminal\\claude-profiles\\default'; if \(Get-Command claude/u,
    );
    expect(scriptOf(buildWindowsAgentProfiles({}).claude.args)).not.toContain("CLAUDE_CONFIG_DIR");
    // Other agents never see it; the PTY env already carries it for them.
    expect(scriptOf(buildWindowsAgentProfiles({ claudeConfigDir: dir }).codex.args)).not.toContain(
      "CLAUDE_CONFIG_DIR",
    );
  });

  it("quotes a hostile config dir and drops one with control characters", () => {
    const quoted = scriptOf(
      buildWindowsAgentProfiles({ claudeConfigDir: "C:\\it's\\here" }).claude.args,
    );
    expect(quoted).toContain("$env:CLAUDE_CONFIG_DIR = 'C:\\it''s\\here'");
    const dropped = scriptOf(
      buildWindowsAgentProfiles({ claudeConfigDir: "C:\\x\nRemove-Item" }).claude.args,
    );
    expect(dropped).not.toContain("CLAUDE_CONFIG_DIR");
    expect(dropped).not.toContain("Remove-Item");
  });

  it("ignores an implausible resume id", () => {
    const profiles = buildWindowsAgentProfiles({ resumeSessionId: "x; Remove-Item -Recurse" });
    expect(scriptOf(profiles.claude.args)).not.toContain("Remove-Item");
    expect(scriptOf(profiles.claude.args)).not.toContain("--resume");
  });

  it("runs the chosen ollama model, thinking off when asked", () => {
    const on = scriptOf(buildWindowsAgentProfiles({ ollamaModel: "qwen3:8b" }).ollama.args);
    expect(on).toContain("{ ollama run qwen3:8b }");
    const off = scriptOf(
      buildWindowsAgentProfiles({ ollamaModel: "qwen3:8b", ollamaThinkOff: true }).ollama.args,
    );
    expect(off).toContain("ollama run qwen3:8b --think=false");
    const none = scriptOf(buildWindowsAgentProfiles({}).ollama.args);
    expect(none).not.toContain("ollama run");
    expect(none).toContain("Nenhum modelo Ollama");
  });

  it("points llama-cli at a Windows GGUF and checks it exists first", () => {
    const ornith = scriptOf(buildWindowsAgentProfiles({}).ornith.args);
    expect(WINDOWS_ORNITH_DEFAULT_GGUF).toBe(
      "D:\\models\\ornith-1.5-35b\\Ornith-1.5-35B-Q4_K_M.gguf",
    );
    expect(ornith).toContain(`Test-Path -LiteralPath '${WINDOWS_ORNITH_DEFAULT_GGUF}'`);
    expect(ornith).toContain(`llama-cli -m '${WINDOWS_ORNITH_DEFAULT_GGUF}' -cnv -ngl 99 --cpu-moe`);
    expect(ornith).toContain("Get-Command llama-cli");

    const custom = scriptOf(
      buildWindowsAgentProfiles({ ggufPath: "E:/llm/it's.gguf" }).qwen27.args,
    );
    expect(custom).toContain("llama-cli -m 'E:\\llm\\it''s.gguf' -cnv --fit on");
  });

  it("gives a plain shell pane an interactive UTF-8 PowerShell", () => {
    const shell = buildWindowsAgentProfiles({}).shell;
    expect(shell.command).toBe(WINDOWS_SHELL_COMMAND);
    expect(shell.args).toContain("-NoExit");
    expect(scriptOf(shell.args)).toContain("[Console]::OutputEncoding");
    expect(scriptOf(shell.args)).not.toContain("__ht_osc 7770");
  });

  it("opens a plain shell pane on the chosen WSL distribution", () => {
    const profiles = buildWindowsAgentProfiles({ wslDistro: "Ubuntu-24.04" });
    expect(profiles.shell.command).toBe(WSL_SHELL_COMMAND);
    expect(profiles.shell.args).toEqual(["-d", "Ubuntu-24.04"]);
    // Only the plain shell moves; the agents stay on PowerShell.
    expect(profiles.claude.command).toBe(WINDOWS_SHELL_COMMAND);
  });

  it("stays on PowerShell when the distribution name is not one", () => {
    for (const wslDistro of ["", "Ubuntu --exec rm", "-e", "Ubuntu;ls"]) {
      expect(buildWindowsAgentProfiles({ wslDistro }).shell.command).toBe(
        WINDOWS_SHELL_COMMAND,
      );
    }
  });
});

describe("sanitizeWindowsGgufPath", () => {
  it("keeps a drive path and normalises the separator", () => {
    expect(sanitizeWindowsGgufPath("D:\\models\\a.gguf")).toBe("D:\\models\\a.gguf");
    expect(sanitizeWindowsGgufPath("d:/models/a.GGUF")).toBe("d:\\models\\a.GGUF");
  });

  it("translates a WSL-era mount path", () => {
    expect(sanitizeWindowsGgufPath("/mnt/d/models/a.gguf")).toBe("D:\\models\\a.gguf");
    expect(sanitizeWindowsGgufPath("/home/m/a.gguf")).toBeUndefined();
  });

  it("accepts a profile-relative path and quotes it through $env:USERPROFILE", () => {
    expect(sanitizeWindowsGgufPath("~/models/a.gguf")).toBe("~\\models\\a.gguf");
    expect(quoteWindowsGgufPath("~\\models\\a.gguf")).toBe('"$env:USERPROFILE\\models\\a.gguf"');
    expect(quoteWindowsGgufPath("D:\\it's.gguf")).toBe("'D:\\it''s.gguf'");
  });

  it("rejects anything that is not an absolute .gguf", () => {
    expect(sanitizeWindowsGgufPath("models\\a.gguf")).toBeUndefined();
    expect(sanitizeWindowsGgufPath("D:\\models\\a.bin")).toBeUndefined();
    expect(sanitizeWindowsGgufPath("D:\\models\\a.gguf\nrm")).toBeUndefined();
    expect(sanitizeWindowsGgufPath("")).toBeUndefined();
  });
});
