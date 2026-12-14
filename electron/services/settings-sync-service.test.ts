import { execFileSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AppSettingsSnapshot } from "../../src/types/settings-sync";
import { SettingsSyncService, isSafeExtraRoot, isSyncedPath } from "./settings-sync-service";

const cleanup: string[] = [];

afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Two machines and the repo between them; nothing touches the real home. */
async function world() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ht-sync-")));
  cleanup.push(root);
  const remote = join(root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "--initial-branch=main", remote]);
  let clock = Date.parse("2026-10-07T12:00:00Z");
  const machine = async (name: string, options: { maxFileBytes?: number; busyMs?: number } = {}) => {
    const home = join(root, name, "home");
    const userData = join(root, name, "user-data");
    await mkdir(home, { recursive: true });
    await mkdir(userData, { recursive: true });
    const service = new SettingsSyncService({
      home,
      userDataPath: userData,
      hostname: name,
      now: () => (clock += 1000),
      // Files written by the test a moment ago are not a running session.
      busyMs: options.busyMs ?? 0,
      ...(options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {}),
    });
    await service.init();
    const put = async (file: string, text: string) => {
      await mkdir(dirname(join(home, file)), { recursive: true });
      await writeFile(join(home, file), text);
    };
    const read = (file: string) => readFile(join(home, file), "utf8");
    const link = async (target: string, file: string) => {
      await mkdir(dirname(join(home, file)), { recursive: true });
      await symlink(join(home, target), join(home, file));
    };
    return { home, userData, service, put, read, link };
  };
  const remoteFiles = () =>
    execFileSync("git", ["--git-dir", remote, "ls-tree", "-r", "--name-only", "main"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .sort();
  return { root, remote, machine, remoteFiles };
}

const input = (remote: string, winner?: "repo" | "local") => ({
  repoUrl: remote,
  branch: "main",
  intervalMinutes: 15,
  ...(winner ? { winner } : {}),
});

const settings = (values: Record<string, string>): AppSettingsSnapshot => ({ version: 1, localStorage: values });
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const PROFILE = ".head-terminal/claude-profiles/p1";

describe("SettingsSyncService", () => {
  it("sends the settings of ~/.claude and every profile, never conversations, history or logins", async () => {
    const { remote, machine, remoteFiles } = await world();
    const a = await machine("a");
    // Settings.
    await a.put(`${PROFILE}/settings.json`, json({ model: "opus" }));
    await a.put(`${PROFILE}/claude-hud.json`, json({ display: {} }));
    await a.put(".claude/settings.json", json({ theme: "dark" }));
    await a.put(".claude/CLAUDE.md", "# me\n");
    await a.put(".claude/keybindings.json", "[]\n");
    await a.put(".claude/skills/grill/SKILL.md", "# grill");
    await a.put(".claude/commands/seed.md", "seed");
    await a.put(".claude/plugins/installed_plugins.json", json({ plugins: {} }));
    await a.put(".claude/plugins/known_marketplaces.json", json({}));
    await a.put(".harnesses-shared/skills/chirp/SKILL.md", "# chirp");
    await a.link(".claude/skills/grill", `${PROFILE}/skills/grill`);
    await a.link(".harnesses-shared/skills/chirp", `${PROFILE}/skills/chirp`);
    await a.link(".claude/plugins", `${PROFILE}/plugins`);
    await a.put(`${PROFILE}/.claude.json`, json({ editorMode: "vim", oauthAccount: { email: "me@x" }, projects: { "/x": {} } }));
    await a.put(".claude.json", json({ autoUpdates: false, mcpServers: { s: { command: "x" } }, userID: "secret" }));
    // Not settings.
    await a.put(`${PROFILE}/projects/-x/chat.jsonl`, '{"chat":1}\n');
    await a.put(`${PROFILE}/history.jsonl`, '{"prompt":1}\n');
    await a.put(`${PROFILE}/sessions/1.json`, "{}");
    await a.put(`${PROFILE}/file-history/1/x`, "x");
    await a.put(`${PROFILE}/todos/1.json`, "[]");
    await a.put(`${PROFILE}/shell-snapshots/s.sh`, "x");
    await a.put(`${PROFILE}/settings.json.bak`, "{}");
    await a.put(".claude/projects/-y/chat.jsonl", '{"chat":2}\n');
    await a.put(".claude/history.jsonl", '{"prompt":2}\n');
    await a.put(".claude/config.json", json({ customApiKeyResponses: {} }));
    await a.put(".claude/skills/synced/from-claude-ai/SKILL.md", "per account");
    await a.put(".claude/plugins/marketplaces/m/README.md", "clone");
    await a.put(".claude/plugins/cache/x", "cache");
    await a.put(".claude/profile-sync/sync.py", "print()");
    await a.put(".claude/skills/grill/.DS_Store", "x");
    await a.put(".ssh/id_ed25519", "never");

    const preview = await a.service.preview(input(remote));
    expect(preview.remoteHasSettings).toBe(false);
    expect(preview.roots).toEqual([".claude", PROFILE, ".harnesses-shared/skills/chirp"]);

    const connected = await a.service.connect(input(remote), settings({ "head-terminal.theme": "nord" }));
    expect(connected.needsWinner).toBe(false);
    expect(connected.status.config?.repoUrl).toBe(remote);

    expect(remoteFiles()).toEqual(
      [
        ".claude/CLAUDE.md",
        ".claude/commands/seed.md",
        ".claude/keybindings.json",
        ".claude/plugins/installed_plugins.json",
        ".claude/plugins/known_marketplaces.json",
        ".claude/settings.json",
        ".claude/skills/grill/SKILL.md",
        ".harnesses-shared/skills/chirp/SKILL.md",
        ".head-terminal/app-settings.json",
        ".head-terminal/claude-preferences/claude-home.json",
        ".head-terminal/claude-preferences/p1.json",
        `${PROFILE}/claude-hud.json`,
        `${PROFILE}/plugins`,
        `${PROFILE}/settings.json`,
        `${PROFILE}/skills/chirp`,
        `${PROFILE}/skills/grill`,
        ".head-terminal/sync-roots.json",
      ].sort(),
    );
    // Only the /config preferences of .claude.json, never the account or the projects.
    expect(JSON.parse(await a.read(".head-terminal/claude-preferences/p1.json"))).toEqual({ editorMode: "vim" });
    expect(JSON.parse(await a.read(".head-terminal/claude-preferences/claude-home.json"))).toEqual({
      autoUpdates: false,
      mcpServers: { s: { command: "x" } },
    });
  });

  it("brings a second machine in line, the repo winning where both had the same file", async () => {
    const { remote, machine } = await world();
    const a = await machine("a");
    await a.put(".claude/settings.json", json({ model: "opus", theme: "dark" }));
    await a.put(".claude/CLAUDE.md", "from a\n");
    await a.put(".claude.json", json({ editorMode: "vim" }));
    await a.service.connect(input(remote), settings({ "head-terminal.theme": "nord" }));

    const b = await machine("b");
    await b.put(".claude/settings.json", json({ model: "haiku", voice: true }));
    await b.put(".claude/CLAUDE.md", "from b\n");
    await b.put(".claude/commands/only-b.md", "b");
    await b.put(".claude.json", json({ editorMode: "normal", oauthAccount: { email: "b@x" } }));
    const preview = await b.service.preview(input(remote));
    expect(preview.remoteHasSettings).toBe(true);

    const result = await b.service.connect(input(remote, "repo"), settings({ "head-terminal.theme": "light" }));
    expect(result.needsWinner).toBe(false);
    expect(JSON.parse(await b.read(".claude/settings.json"))).toEqual({ model: "opus", theme: "dark", voice: true });
    expect(await b.read(".claude/CLAUDE.md")).toBe("from a\n");
    expect(await b.read(".claude/commands/only-b.md")).toBe("b");
    expect(result.appSettings?.localStorage["head-terminal.theme"]).toBe("nord");
    // The preference came over; b's login stayed.
    expect(JSON.parse(await b.read(".claude.json"))).toEqual({ editorMode: "vim", oauthAccount: { email: "b@x" } });
    // b's own CLAUDE.md is kept aside, not lost.
    const backups = execFileSync("find", [join(b.home, ".head-terminal/sync-conflicts"), "-name", "CLAUDE.md"], {
      encoding: "utf8",
    });
    expect(await readFile(backups.trim(), "utf8")).toBe("from b\n");

    // a picks up what b had.
    const back = await a.service.sync(settings({ "head-terminal.theme": "nord" }));
    expect(back.status.lastError).toBeNull();
    expect(await a.read(".claude/commands/only-b.md")).toBe("b");
    expect(JSON.parse(await a.read(".claude/settings.json"))).toEqual({ model: "opus", theme: "dark", voice: true });
  });

  it("asks whose settings win before merging into a repo that already has some", async () => {
    const { remote, machine } = await world();
    const a = await machine("a");
    await a.put(".claude/CLAUDE.md", "a\n");
    await a.service.connect(input(remote), null);
    const b = await machine("b");
    await b.put(".claude/CLAUDE.md", "b\n");

    const result = await b.service.connect(input(remote), null);

    expect(result.needsWinner).toBe(true);
    expect(result.status.config).toBeNull();
    expect(await b.read(".claude/CLAUDE.md")).toBe("b\n");
  });

  it("lets this machine win when the user says so", async () => {
    const { remote, machine } = await world();
    const a = await machine("a");
    await a.put(".claude/settings.json", json({ model: "opus" }));
    await a.service.connect(input(remote), null);
    const b = await machine("b");
    await b.put(".claude/settings.json", json({ model: "haiku" }));

    await b.service.connect(input(remote, "local"), null);
    await a.service.sync(null);

    expect(JSON.parse(await a.read(".claude/settings.json"))).toEqual({ model: "haiku" });
  });

  it("merges what both machines changed meanwhile: keys, and an edit against a deletion", async () => {
    const { remote, machine } = await world();
    const a = await machine("a");
    await a.put(".claude/settings.json", json({ model: "opus", env: { A: "1" } }));
    await a.put(".claude/commands/doomed.md", "v1");
    await a.service.connect(input(remote), null);
    const b = await machine("b");
    await b.service.connect(input(remote, "repo"), null);

    await a.put(".claude/settings.json", json({ model: "sonnet", env: { A: "1" } }));
    await rm(join(a.home, ".claude/commands/doomed.md"));
    await a.service.sync(null);

    await b.put(".claude/settings.json", json({ model: "opus", env: { A: "1", B: "2" } }));
    await b.put(".claude/commands/doomed.md", "v2");
    const run = await b.service.sync(null);

    expect(run.status.lastError).toBeNull();
    expect(run.status.lastResult?.conflicts).toBeGreaterThan(0);
    expect(JSON.parse(await b.read(".claude/settings.json"))).toEqual({ model: "sonnet", env: { A: "1", B: "2" } });
    expect(await b.read(".claude/commands/doomed.md")).toBe("v2");

    await a.service.sync(null);
    expect(JSON.parse(await a.read(".claude/settings.json"))).toEqual({ model: "sonnet", env: { A: "1", B: "2" } });
    expect(await a.read(".claude/commands/doomed.md")).toBe("v2");
  });

  it("follows a deletion nobody contested", async () => {
    const { remote, machine } = await world();
    const a = await machine("a");
    await a.put(".claude/agents/old.md", "x");
    await a.put(`${PROFILE}/settings.json`, json({}));
    await a.service.connect(input(remote), null);
    const b = await machine("b");
    await b.service.connect(input(remote, "repo"), null);
    expect(await b.read(".claude/agents/old.md")).toBe("x");

    await rm(join(a.home, ".claude/agents"), { recursive: true });
    await rm(join(a.home, PROFILE), { recursive: true });
    await a.service.sync(null);
    await b.service.sync(null);

    await expect(lstat(join(b.home, ".claude/agents/old.md"))).rejects.toThrow();
    await expect(lstat(join(b.home, `${PROFILE}/settings.json`))).rejects.toThrow();
  });

  it("hands the renderer the app settings only when the repo changed them", async () => {
    const { remote, machine } = await world();
    const a = await machine("a");
    await a.service.connect(input(remote), settings({ "head-terminal.font-size": "13" }));
    const b = await machine("b");
    const first = await b.service.connect(input(remote, "repo"), settings({ "head-terminal.font-size": "12" }));
    expect(first.appSettings?.localStorage["head-terminal.font-size"]).toBe("13");

    const quiet = await b.service.sync(settings({ "head-terminal.font-size": "13" }));
    expect(quiet.appSettings).toBeUndefined();

    await a.service.sync(settings({ "head-terminal.font-size": "15" }));
    const changed = await b.service.sync(settings({ "head-terminal.font-size": "13" }));
    expect(changed.appSettings?.localStorage["head-terminal.font-size"]).toBe("15");
  });

  // Git for Windows checks links out as plain files, and modes are not POSIX.
  it.skipIf(process.platform === "win32")("keeps links as links, and a 0600 .claude.json private when a preference arrives", async () => {
    const { remote, machine } = await world();
    const a = await machine("a");
    await a.put(".claude/skills/x/SKILL.md", "x");
    await a.link(".claude/skills/x", `${PROFILE}/skills/x`);
    await a.put(`${PROFILE}/.claude.json`, json({ diffTool: "auto" }));
    await a.service.connect(input(remote), null);

    const b = await machine("b");
    await b.put(`${PROFILE}/.claude.json`, json({ userID: "b" }));
    await chmod(join(b.home, `${PROFILE}/.claude.json`), 0o600);
    await b.service.connect(input(remote, "repo"), null);

    const link = join(b.home, `${PROFILE}/skills/x`);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readlink(link)).toBe(join(a.home, ".claude/skills/x"));
    expect(JSON.parse(await b.read(`${PROFILE}/.claude.json`))).toEqual({ userID: "b", diffTool: "auto" });
    expect((await stat(join(b.home, `${PROFILE}/.claude.json`))).mode & 0o777).toBe(0o600);
  });

  it("waits for a quiet .claude.json, and never sends the old preferences back meanwhile", async () => {
    const { remote, machine } = await world();
    const a = await machine("a");
    await a.put(".claude.json", json({ editorMode: "vim" }));
    await a.service.connect(input(remote), null);

    // A session on b wrote its .claude.json just now.
    const b = await machine("b", { busyMs: 60_000 });
    await b.put(".claude.json", json({ editorMode: "normal", userID: "b" }));
    await b.service.connect(input(remote, "repo"), null);
    expect(JSON.parse(await b.read(".claude.json")).editorMode).toBe("normal");

    // Still busy: the repo keeps vim.
    await b.service.sync(null);
    const inRepo = () =>
      JSON.parse(
        execFileSync("git", ["--git-dir", remote, "show", "main:.head-terminal/claude-preferences/claude-home.json"], {
          encoding: "utf8",
        }),
      ) as { editorMode?: string };
    expect(inRepo().editorMode).toBe("vim");

    // Quiet for a while: it lands, the login stays.
    const past = new Date(Date.now() - 120_000);
    await utimes(join(b.home, ".claude.json"), past, past);
    await b.service.sync(null);
    expect(JSON.parse(await b.read(".claude.json"))).toEqual({ editorMode: "vim", userID: "b" });
    expect(inRepo().editorMode).toBe("vim");
  });

  it("leaves out a file too big for a git host, and says so", async () => {
    const { remote, machine, remoteFiles } = await world();
    const a = await machine("a", { maxFileBytes: 64 });
    await a.put(".claude/skills/x/huge.bin", "x".repeat(65));
    await a.put(".claude/skills/x/SKILL.md", "x");

    const result = await a.service.connect(input(remote), null);

    expect(result.status.lastResult?.skipped).toEqual([".claude/skills/x/huge.bin"]);
    expect(remoteFiles()).toContain(".claude/skills/x/SKILL.md");
    expect(remoteFiles()).not.toContain(".claude/skills/x/huge.bin");
  });

  it("refuses a repo that would write anything but settings", async () => {
    for (const intruder of [".zshrc", ".claude/projects/-x/chat.jsonl"]) {
      const { root, remote, machine } = await world();
      const seed = join(root, "seed");
      execFileSync("git", ["clone", "-q", remote, seed], { stdio: "ignore" });
      await mkdir(dirname(join(seed, intruder)), { recursive: true });
      await writeFile(join(seed, intruder), "x\n");
      execFileSync("git", ["-C", seed, "add", "-f", intruder]);
      execFileSync("git", ["-C", seed, "-c", "user.name=x", "-c", "user.email=x", "commit", "-qm", "x"]);
      execFileSync("git", ["-C", seed, "push", "-q", "origin", "HEAD:main"], { stdio: "ignore" });

      const b = await machine("b");
      await expect(b.service.connect(input(remote, "repo"), null)).rejects.toThrow(intruder.split("/")[0]);
      await expect(lstat(join(b.home, intruder))).rejects.toThrow();
    }
  });

  it("turns a picked folder into the repo to sync with", async () => {
    const { root, remote, machine } = await world();
    const a = await machine("a");
    const clone = join(root, "clone");
    execFileSync("git", ["clone", "-q", remote, clone], { stdio: "ignore" });
    const lone = join(root, "lone");
    execFileSync("git", ["init", "-q", lone]);
    const plain = join(root, "plain");
    await mkdir(plain);

    expect(await a.service.repoUrlFromFolder(clone)).toBe(remote);
    // Its .git folder too: still the clone, so still its origin.
    expect(await a.service.repoUrlFromFolder(join(clone, ".git"))).toBe(remote);
    expect(await a.service.repoUrlFromFolder(remote)).toBe(remote);
    await expect(a.service.repoUrlFromFolder(lone)).rejects.toThrow(/origin/);
    await expect(a.service.repoUrlFromFolder(plain)).rejects.toThrow(/git/);
  });

  it("validates what it is told to connect to", async () => {
    const { machine } = await world();
    const a = await machine("a");
    await expect(a.service.connect({ repoUrl: "--upload-pack=x", branch: "main", intervalMinutes: 15 }, null)).rejects.toThrow();
    await expect(a.service.connect({ repoUrl: "ext::sh -c x", branch: "main", intervalMinutes: 15 }, null)).rejects.toThrow();
    await expect(a.service.connect({ repoUrl: "/tmp/x", branch: "../x", intervalMinutes: 15 }, null)).rejects.toThrow();
    await expect(a.service.connect({ repoUrl: "/tmp/x", branch: "main", intervalMinutes: 7 }, null)).rejects.toThrow();
  });

  it("remembers the connection and the interval across restarts", async () => {
    const { remote, machine } = await world();
    const a = await machine("a");
    await a.service.connect(input(remote), null);
    await a.service.setIntervalMinutes(60);

    const again = new SettingsSyncService({ home: a.home, userDataPath: a.userData, hostname: "a" });
    await again.init();
    expect(again.status().config).toEqual({ repoUrl: remote, branch: "main", intervalMinutes: 60 });

    await again.disconnect();
    const after = new SettingsSyncService({ home: a.home, userDataPath: a.userData, hostname: "a" });
    await after.init();
    expect(after.status().config).toBeNull();
  });
});

describe("isSyncedPath", () => {
  it("is settings, and only settings", () => {
    for (const file of [
      ".claude/settings.json",
      ".claude/skills/x/SKILL.md",
      `${PROFILE}/CLAUDE.md`,
      `${PROFILE}/plugins`,
      ".head-terminal/claude-preferences/p1.json",
      ".head-terminal/app-settings.json",
    ]) {
      expect(isSyncedPath(file), file).toBe(true);
    }
    for (const file of [
      ".claude/projects/-x/1.jsonl",
      ".claude/history.jsonl",
      `${PROFILE}/.claude.json`,
      `${PROFILE}/sessions/1.json`,
      ".claude/skills/synced/x/SKILL.md",
      ".claude/plugins",
      ".claude/config.json",
      ".zshrc",
    ]) {
      expect(isSyncedPath(file), file).toBe(false);
    }
  });
});

describe("isSafeExtraRoot", () => {
  it("takes a folder a skill links to, never secrets or shell startup files", () => {
    expect(isSafeExtraRoot(".harnesses-shared/skills/chirp")).toBe(true);
    expect(isSafeExtraRoot(".ssh/keys")).toBe(false);
    expect(isSafeExtraRoot(".config/gh")).toBe(false);
    expect(isSafeExtraRoot(".zshrc")).toBe(false);
    expect(isSafeExtraRoot("Documents/notes")).toBe(false);
    expect(isSafeExtraRoot(".x/../.ssh")).toBe(false);
  });
});
