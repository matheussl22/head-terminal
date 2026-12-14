import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import {
  PREVIEW_SCHEME,
  previewFileKind,
  type PreviewFileGrant,
  type PreviewOpenRequest,
  type PreviewWebviewInfo,
} from "../../../src/types/preview";

/**
 * The viewer's main side (see src/types/preview.ts): local files reach the
 * renderer through `ht-preview://f/<token>/<path>`, where the token stands
 * for ONE folder some file was opened from, so a model's relative
 * references (its `.mtl`, its textures) load too — read-only, and never
 * outside that folder. Only the app's own session has the scheme: the
 * browser tabs run in their own partition and cannot reach it.
 *
 * Also: screenshots of a browser tab (what a master bot looks at with
 * `capture_preview`) and the "open this" requests a bot sends the renderer.
 */

const TOKEN = /^[a-f0-9]{32}$/u;
const MAX_WEBVIEWS = 32;
const CAPTURE_DIR = path.join("previews", "captures");

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  avif: "image/avif",
  ico: "image/x-icon",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/aac",
  gltf: "model/gltf+json",
  glb: "model/gltf-binary",
  stl: "model/stl",
  json: "application/json",
};

/** Served as plain text whatever the extension: the renderer only reads
 * these, and an `.html` must never become a page of the app's origin. */
function mimeOf(file: string): string {
  const extension = path.extname(file).slice(1).toLowerCase();
  return MIME[extension] ?? "text/plain; charset=utf-8";
}

function folderKey(folder: string): string {
  return process.platform === "linux" ? folder : folder.toLowerCase();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `bytes=start-end` of a file of `size` bytes; null when absent or unusable. */
export function parseRange(header: string | null, size: number): { start: number; end: number } | null {
  const match = header ? /^bytes=(\d*)-(\d*)$/u.exec(header.trim()) : null;
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  let start: number;
  let end: number;
  if (!match[1]) {
    // `bytes=-500`: the last 500.
    const suffix = Number(match[2]);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
  return { start, end };
}

export interface PreviewServiceOptions {
  userDataPath: string;
  /** PNG of a webview's page; null when the id is not one of the app's
   * browser tabs. Injected: it needs Electron's webContents. */
  capturePage(webContentsId: number): Promise<Buffer | null>;
  openExternal(url: string): Promise<void>;
  now?: () => number;
}

type Listener<T> = (value: T) => void;

export class PreviewService {
  private readonly userDataPath: string;
  private readonly capturePage: (webContentsId: number) => Promise<Buffer | null>;
  private readonly openExternalImpl: (url: string) => Promise<void>;
  private readonly now: () => number;
  /** token → folder, and back, so one folder keeps one token. */
  private readonly folders = new Map<string, string>();
  private readonly tokens = new Map<string, string>();
  private webviews: PreviewWebviewInfo[] = [];
  private readonly openListeners = new Set<Listener<PreviewOpenRequest>>();
  private readonly newWindowListeners = new Set<Listener<{ url: string; fromWebContentsId: number }>>();

  constructor(options: PreviewServiceOptions) {
    this.userDataPath = options.userDataPath;
    this.capturePage = options.capturePage;
    this.openExternalImpl = options.openExternal;
    this.now = options.now ?? Date.now;
  }

  /** Where captures are saved: a master bot is allowed to read this folder. */
  get capturesDir(): string {
    return path.join(this.userDataPath, CAPTURE_DIR);
  }

  async grantFile(target: string): Promise<PreviewFileGrant> {
    const file = path.resolve(target);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) throw new Error(`Arquivo não encontrado: ${file}`);
    const folder = path.dirname(file);
    let token = this.tokens.get(folderKey(folder));
    if (!token) {
      token = randomBytes(16).toString("hex");
      this.tokens.set(folderKey(folder), token);
      this.folders.set(token, folder);
    }
    const name = path.basename(file);
    return {
      url: `${PREVIEW_SCHEME}://f/${token}/${encodeURIComponent(name)}`,
      kind: previewFileKind(name),
      name,
      bytes: info.size,
      modifiedAt: info.mtimeMs,
    };
  }

  /** The `ht-preview:` protocol handler (protocol.handle). */
  async handle(request: { url: string; headers: { get(name: string): string | null } }): Promise<Response> {
    const refuse = (status: number) => new Response(null, { status, headers: { "Access-Control-Allow-Origin": "*" } });
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return refuse(400);
    }
    const [token, ...rest] = url.pathname.replace(/^\/+/u, "").split("/");
    const folder = url.hostname === "f" && TOKEN.test(token ?? "") ? this.folders.get(token) : undefined;
    if (!folder || rest.length === 0) return refuse(404);
    let relative: string;
    try {
      relative = rest.map((segment) => decodeURIComponent(segment)).join(path.sep);
    } catch {
      return refuse(400);
    }
    const file = path.resolve(folder, relative);
    const inside = path.relative(folder, file);
    if (!inside || inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return refuse(403);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return refuse(404);

    const headers: Record<string, string> = {
      "Content-Type": mimeOf(file),
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
      "Access-Control-Allow-Origin": "*",
      "X-Content-Type-Options": "nosniff",
    };
    const range = parseRange(request.headers.get("range"), info.size);
    if (range) {
      const stream = createReadStream(file, { start: range.start, end: range.end });
      return new Response(Readable.toWeb(stream) as ReadableStream, {
        status: 206,
        headers: {
          ...headers,
          "Content-Range": `bytes ${range.start}-${range.end}/${info.size}`,
          "Content-Length": String(range.end - range.start + 1),
        },
      });
    }
    return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, {
      status: 200,
      headers: { ...headers, "Content-Length": String(info.size) },
    });
  }

  reportWebviews(list: PreviewWebviewInfo[]): void {
    this.webviews = list.slice(0, MAX_WEBVIEWS);
  }

  get openWebviews(): readonly PreviewWebviewInfo[] {
    return this.webviews;
  }

  /** A PNG of a browser tab, saved under the app's data. */
  async capture(webContentsId: number): Promise<{ path: string }> {
    const png = await this.capturePage(webContentsId);
    if (!png || png.length === 0) throw new Error("Essa aba não é um navegador do visualizador.");
    await mkdir(this.capturesDir, { recursive: true });
    const file = path.join(this.capturesDir, `captura-${this.now()}-${randomBytes(3).toString("hex")}.png`);
    await writeFile(file, png);
    return { path: file };
  }

  /**
   * For a master bot: the tab showing `urlContains` (waiting up to
   * `timeoutMs` for one to report it, as right after `open_preview`), else
   * the tab on screen, else the newest. Null when there is no browser tab.
   */
  async captureFor(
    urlContains: string | undefined,
    settleMs: number,
    timeoutMs: number,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ): Promise<{ path: string; url: string; title: string } | null> {
    const deadline = this.now() + timeoutMs;
    const pick = () => {
      const needle = urlContains?.trim().toLowerCase();
      if (needle) return this.webviews.find((item) => item.url.toLowerCase().includes(needle)) ?? null;
      return this.webviews.find((item) => item.active) ?? this.webviews.at(-1) ?? null;
    };
    let target = pick();
    while (!target && this.now() < deadline) {
      await sleep(250);
      target = pick();
    }
    if (!target) return null;
    // Let the page paint (a 3D scene takes a frame or two after load).
    await sleep(settleMs);
    const refreshed = this.webviews.find((item) => item.webContentsId === target?.webContentsId) ?? target;
    const { path: file } = await this.capture(refreshed.webContentsId);
    return { path: file, url: refreshed.url, title: refreshed.title };
  }

  async openExternal(url: string): Promise<void> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("URL inválida.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("Só http(s).");
    await this.openExternalImpl(parsed.toString());
  }

  /** Asks the renderer to show something (a master bot's `open_preview`). */
  requestOpen(request: PreviewOpenRequest): void {
    for (const listener of this.openListeners) {
      try {
        listener(request);
      } catch (error) {
        console.warn("preview.open_listener_failed", errorMessage(error));
      }
    }
  }

  onOpenRequest(listener: Listener<PreviewOpenRequest>): () => void {
    this.openListeners.add(listener);
    return () => {
      this.openListeners.delete(listener);
    };
  }

  /** A page in a browser tab asked for a new window: it becomes a tab. */
  notifyNewWindow(request: { url: string; fromWebContentsId: number }): void {
    for (const listener of this.newWindowListeners) {
      try {
        listener(request);
      } catch (error) {
        console.warn("preview.new_window_listener_failed", errorMessage(error));
      }
    }
  }

  onNewWindow(listener: Listener<{ url: string; fromWebContentsId: number }>): () => void {
    this.newWindowListeners.add(listener);
    return () => {
      this.newWindowListeners.delete(listener);
    };
  }
}
