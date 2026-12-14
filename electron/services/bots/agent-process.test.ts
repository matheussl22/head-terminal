import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { AgentProcessLauncher, type SpawnFn } from "./agent-process";

class FakeChild extends EventEmitter {
  pid = 4242;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn(() => true);
}

function launcherWith(child: FakeChild, killTree = vi.fn(async () => undefined)) {
  const spawn: SpawnFn = () => child as never;
  return {
    killTree,
    launcher: new AgentProcessLauncher({
      homeDir: "C:\\Users\\eu",
      platform: "win32",
      env: {},
      spawn,
      resolveWindowsCommand: async () => ["C:\\bin\\claude.exe"],
      killTree,
    }),
  };
}

describe("AgentProcessLauncher", () => {
  it("decodes a multibyte character split across chunks", async () => {
    const child = new FakeChild();
    const { launcher } = launcherWith(child);
    const lines: string[] = [];
    const running = await launcher.start({
      cli: "claude", args: ["-p"], stdin: "oi", cwd: "C:\\proj", onLine: (line) => lines.push(line), timeoutMs: 60_000,
    });
    const bytes = Buffer.from("ação\n", "utf8");
    child.stdout.write(bytes.subarray(0, 2)); // "a" + first byte of "ç"
    child.stdout.write(bytes.subarray(2));
    child.stdout.end();
    child.emit("exit", 0);
    child.emit("close", 0);
    await expect(running.done).resolves.toMatchObject({ code: 0, stopped: null });
    expect(lines).toEqual(["ação"]);
  });

  it("ends when the CLI exits even if a grandchild keeps its stdout open", async () => {
    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      const { launcher, killTree } = launcherWith(child);
      const lines: string[] = [];
      const running = await launcher.start({
        cli: "codex", args: ["exec"], stdin: "x", cwd: "C:\\proj", onLine: (line) => lines.push(line), timeoutMs: 60_000,
      });
      child.stdout.write('{"type":"turn.completed"}\n');
      child.emit("exit", 0); // no `close`: the pipe is still held open
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(running.done).resolves.toMatchObject({ code: 0 });
      expect(lines).toEqual(['{"type":"turn.completed"}']);
      // Gone already: stopping must not signal a pid that may be reused.
      await running.stop();
      expect(killTree).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the whole tree and reports the cancel", async () => {
    const child = new FakeChild();
    const { launcher, killTree } = launcherWith(child);
    const running = await launcher.start({
      cli: "claude", args: ["-p"], stdin: "", cwd: "C:\\proj", onLine: () => undefined, timeoutMs: 60_000,
    });
    await running.stop();
    expect(killTree).toHaveBeenCalledWith(4242);
    child.emit("exit", null);
    child.emit("close", null);
    await expect(running.done).resolves.toMatchObject({ stopped: "cancelled" });
  });

  it("refuses unsafe arguments for a .cmd shim", async () => {
    const launcher = new AgentProcessLauncher({
      homeDir: "C:\\Users\\eu",
      platform: "win32",
      env: {},
      resolveWindowsCommand: async () => ["C:\\npm\\claude.cmd"],
    });
    await expect(launcher.resolve("claude", ["--append-system-prompt", "texto com espaço"])).rejects.toThrow(/\.exe/);
    await expect(launcher.resolve("claude", ["-p", "--verbose"])).resolves.toEqual({
      command: '"C:\\npm\\claude.cmd"',
      shell: true,
    });
  });
});
