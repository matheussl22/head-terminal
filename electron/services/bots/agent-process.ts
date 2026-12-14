import { spawn as nodeSpawn } from "node:child_process";
import path from "node:path";

import { msg } from "../../../src/i18n";
import { runCommand } from "../command-runner";
import { killWindowsProcessTree } from "../windows-shell";

/**
 * Starts an agent CLI headless — `claude -p` or `codex exec` — for the bots:
 * prompt on stdin, one JSON event per stdout line handed to `onLine` as it
 * arrives, and a `stop()` that takes the whole process tree down (the CLIs
 * start their own children: shells, ripgrep, node). Same launch rules as the
 * voice brainstorm (live-brainstorm-service.ts): on Windows the `.exe` the
 * PATH resolves to, never a shell, unless only an npm `.cmd` shim exists.
 */

export type AgentCli = "claude" | "codex";

/** Only what `cmd.exe` passes through untouched may reach a `.cmd` shim. */
const SHELL_SAFE_ARG = /^[\w.,:=[\]-]+$/u;
const STDERR_TAIL_CHARS = 4_000;
/** One stdout line longer than this is not an event worth parsing. */
const MAX_LINE_CHARS = 2 * 1024 * 1024;
const POSIX_KILL_GRACE_MS = 3_000;
/** How long the output of an exited CLI may keep draining. */
const EXIT_DRAIN_MS = 1_500;

interface OutputStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  setEncoding?(encoding: BufferEncoding): unknown;
  destroy?(): unknown;
}

interface ChildLike {
  pid?: number;
  stdin: NodeJS.WritableStream & { on(event: "error", listener: () => void): unknown } | null;
  stdout: OutputStream | null;
  stderr: OutputStream | null;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit" | "close", listener: (code: number | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: boolean;
    windowsHide: true;
    detached: boolean;
  },
) => ChildLike;

export interface AgentProcessRequest {
  cli: AgentCli;
  args: string[];
  stdin: string;
  cwd: string;
  /** Added over the app's own environment. */
  env?: Record<string, string>;
  onLine(line: string): void;
  timeoutMs: number;
}

export interface AgentProcessResult {
  code: number | null;
  stderr: string;
  /** Why the process did not end on its own, if it did not. */
  stopped: "cancelled" | "timeout" | null;
}

export interface RunningAgentProcess {
  readonly done: Promise<AgentProcessResult>;
  stop(): Promise<void>;
}

export interface AgentProcessLauncherOptions {
  homeDir: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: SpawnFn;
  /** `where.exe` lookup, injected so tests never search the real PATH. */
  resolveWindowsCommand?: (name: string) => Promise<string[]>;
  killTree?: (pid: number) => Promise<void>;
  killGroup?: (pid: number, signal: NodeJS.Signals) => void;
}

function whereExe(name: string): Promise<string[]> {
  return runCommand("where.exe", [name], { timeoutMs: 5_000, maxBuffer: 64 * 1024 }).then(
    ({ stdout }) => stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean),
    () => [],
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class AgentProcessLauncher {
  private readonly homeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnFn: SpawnFn;
  private readonly resolveWindowsCommand: (name: string) => Promise<string[]>;
  private readonly killTree: (pid: number) => Promise<void>;
  private readonly killGroup: (pid: number, signal: NodeJS.Signals) => void;
  /** A CLI's location does not change while the app runs; an empty answer
   * is asked again (it may be installing). */
  private readonly lookups = new Map<string, Promise<string[]>>();

  constructor(options: AgentProcessLauncherOptions) {
    this.homeDir = options.homeDir;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.spawnFn = options.spawn ?? (nodeSpawn as unknown as SpawnFn);
    this.resolveWindowsCommand = options.resolveWindowsCommand ?? whereExe;
    this.killTree = options.killTree ?? killWindowsProcessTree;
    this.killGroup = options.killGroup ?? ((pid, signal) => process.kill(-pid, signal));
  }

  /** The command to start, and whether it needs a shell. Throws a message
   * for the user when the CLI is missing or only reachable through a shim
   * that cannot take these arguments. */
  async resolve(cli: AgentCli, args: readonly string[]): Promise<{ command: string; shell: boolean }> {
    if (this.platform !== "win32") return { command: cli, shell: false };
    const found = await this.lookup(cli);
    const exe = found.find((candidate) => /\.exe$/iu.test(candidate));
    if (exe) return { command: exe, shell: false };
    const script = found.find((candidate) => /\.(cmd|bat)$/iu.test(candidate));
    if (!script) throw new Error(msg.main.bots.cliNotFound(cli));
    if (!args.every((arg) => SHELL_SAFE_ARG.test(arg))) {
      throw new Error(msg.main.bots.cliNeedsExe(cli));
    }
    return { command: `"${script}"`, shell: true };
  }

  async start(request: AgentProcessRequest): Promise<RunningAgentProcess> {
    const { command, shell } = await this.resolve(request.cli, request.args);
    const env: NodeJS.ProcessEnv = { ...this.env, NO_COLOR: "1", ...request.env };
    if (this.platform !== "win32") {
      // A desktop launch skips the login shell's rc files, which is where
      // ~/.local/bin (the CLIs' default install) usually joins PATH.
      const userBin = path.join(this.homeDir, ".local", "bin");
      env.PATH = env.PATH ? `${userBin}${path.delimiter}${env.PATH}` : userBin;
    }

    let child: ChildLike;
    try {
      child = this.spawnFn(command, request.args, {
        cwd: request.cwd,
        env,
        shell,
        windowsHide: true,
        // POSIX: the agent leads its own process group, so stopping it takes
        // its children along.
        detached: this.platform !== "win32",
      });
    } catch (error) {
      throw new Error(msg.main.bots.startFailed(request.cli, errorMessage(error)));
    }

    let stopped: AgentProcessResult["stopped"] = null;
    /** The CLI itself is gone: stopping it again would signal a pid the
     * system may already have handed to another process. */
    let exited = false;
    const terminate = () => (exited ? Promise.resolve() : this.terminate(child));

    const done = new Promise<AgentProcessResult>((resolve, reject) => {
      let stderr = "";
      let partial = "";
      let settled = false;
      let exitCode: number | null = null;
      let exitTimer: ReturnType<typeof setTimeout> | null = null;
      const timeout = setTimeout(() => {
        stopped = "timeout";
        void terminate();
      }, request.timeoutMs);
      timeout.unref?.();

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (exitTimer) clearTimeout(exitTimer);
        if (partial) emit(partial);
        partial = "";
        resolve({ code, stderr, stopped });
      };

      const emit = (line: string) => {
        if (!line.trim()) return;
        try {
          request.onLine(line);
        } catch {
          // A listener must never take the run down with it.
        }
      };

      // Decoded as a stream, so a multibyte character split across two
      // chunks ("ção", "árvore.png") arrives whole.
      child.stdout?.setEncoding?.("utf8");
      child.stderr?.setEncoding?.("utf8");
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const text = partial + chunk.toString();
        const lines = text.split(/\r?\n/u);
        partial = lines.pop() ?? "";
        if (partial.length > MAX_LINE_CHARS) partial = "";
        for (const line of lines) emit(line);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_CHARS);
      });
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        exited = true;
        clearTimeout(timeout);
        reject(new Error(msg.main.bots.startFailed(request.cli, error.message)));
      });
      // `close` waits for stdout/stderr to close too, which never happens
      // while a grandchild that inherited them lives on (a dev server the bot
      // started). The CLI's own exit is the end of the run: its output gets a
      // moment to drain, then the streams are let go.
      child.once("exit", (code) => {
        exited = true;
        exitCode = code;
        exitTimer = setTimeout(() => {
          child.stdout?.destroy?.();
          child.stderr?.destroy?.();
          finish(exitCode);
        }, EXIT_DRAIN_MS);
        exitTimer.unref?.();
      });
      child.once("close", (code) => {
        exited = true;
        finish(code ?? exitCode);
      });

      // EPIPE when the CLI exits before reading its prompt; `close` reports it.
      child.stdin?.on("error", () => undefined);
      child.stdin?.write(request.stdin);
      child.stdin?.end();
    });

    return {
      done,
      stop: async () => {
        stopped ??= "cancelled";
        await terminate();
      },
    };
  }

  private lookup(name: string): Promise<string[]> {
    let pending = this.lookups.get(name);
    if (!pending) {
      pending = this.resolveWindowsCommand(name).then((found) => {
        if (found.length === 0) this.lookups.delete(name);
        return found;
      });
      this.lookups.set(name, pending);
    }
    return pending;
  }

  private async terminate(child: ChildLike): Promise<void> {
    try {
      if (this.platform === "win32" && child.pid) {
        await this.killTree(child.pid);
        return;
      }
      if (child.pid) {
        const pid = child.pid;
        this.signalGroup(pid, "SIGTERM");
        const grace = setTimeout(() => this.signalGroup(pid, "SIGKILL"), POSIX_KILL_GRACE_MS);
        grace.unref?.();
      }
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
  }

  private signalGroup(pid: number, signal: NodeJS.Signals): void {
    try {
      this.killGroup(pid, signal);
    } catch {
      // ESRCH: the group already exited.
    }
  }
}

/** The last line of stderr worth showing; Codex logs housekeeping with a
 * timestamp prefix, which is never the reason a run failed. */
export function lastMeaningfulLine(stderr: string): string | null {
  const lines = stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !/^\d{4}-\d{2}-\d{2}T\S+\s+(ERROR|WARN|INFO|DEBUG)\b/u.test(line));
  return lines.at(-1) ?? null;
}
