/**
 * The viewer: a dock beside the terminals and the bots, with tabs that show
 * a web page (an embedded browser — a 3D dev server on localhost, a site),
 * an image, a video or audio file, a 3D model, or text. Bots feed it too:
 * the files they generate open in it, and a master bot can open something
 * for the user (`open_preview`) or look at what a page renders
 * (`capture_preview`).
 *
 * Shared by main (electron/services/preview/) and the renderer
 * (src/components/preview/, src/core/preview-store.ts).
 */

/** What a viewer tab shows. */
export type PreviewSource =
  /** An http(s) page in the embedded browser. */
  | { kind: "url"; url: string }
  /** A local file, by absolute path. */
  | { kind: "file"; path: string };

export type PreviewFileKind = "image" | "video" | "audio" | "model" | "text" | "other";

/** File extensions by the viewer that shows them. */
export const PREVIEW_FILE_PATTERNS: Record<Exclude<PreviewFileKind, "other">, RegExp> = {
  image: /\.(png|jpe?g|webp|gif|bmp|svg|avif|ico)$/iu,
  video: /\.(mp4|webm|mov|m4v|ogv)$/iu,
  audio: /\.(mp3|wav|ogg|oga|flac|m4a|aac|opus)$/iu,
  model: /\.(obj|glb|gltf|fbx|stl)$/iu,
  text: /\.(txt|md|json|ya?ml|toml|ini|cfg|log|csv|xml|html?|css|s?js|mjs|cjs|tsx?|jsx|py|rs|go|java|kt|cs|cpp|cc|c|h|hpp|lua|gd|gdshader|glsl|hlsl|shader|wgsl|sh|ps1|bat|mtl|sql)$/iu,
};

export function previewFileKind(path: string): PreviewFileKind {
  for (const [kind, pattern] of Object.entries(PREVIEW_FILE_PATTERNS)) {
    if (pattern.test(path)) return kind as PreviewFileKind;
  }
  return "other";
}

/** A local file the renderer may load, for this app run. */
export interface PreviewFileGrant {
  /**
   * `ht-preview://f/<token>/<name>`: loadable by `<img>`, `<video>`, `fetch`
   * and the three.js loaders. The token stands for the file's FOLDER, so a
   * model's relative references (`model.mtl`, `wood.png`) resolve too —
   * read-only, never outside that folder.
   */
  url: string;
  kind: PreviewFileKind;
  name: string;
  bytes: number;
  /** Last change (epoch ms): a viewer reloads when it moves. */
  modifiedAt: number;
}

/** Main → renderer: open this in the viewer (a master bot's
 * `open_preview`). */
export interface PreviewOpenRequest {
  source: PreviewSource;
  title?: string;
  /** Who asked, for the tab ("Diretor"). */
  requestedBy?: string;
}

/** A browser tab as the renderer reports it, so main can capture the one
 * the user is looking at. */
export interface PreviewWebviewInfo {
  /** `webview.getWebContentsId()`. */
  webContentsId: number;
  url: string;
  title: string;
  /** The tab on screen in the viewer. */
  active: boolean;
}

/** `window.headTerminal.preview`. */
export interface PreviewApi {
  /** Lets the renderer load a local file (and its siblings) for this run.
   * Rejects for a path that does not exist or is not a file. */
  grantFile(path: string): Promise<PreviewFileGrant>;
  /** The browser tabs open now; sent whenever they change. */
  reportWebviews(webviews: PreviewWebviewInfo[]): void;
  /** A PNG of what a browser tab shows, saved under the app's data; resolves
   * with its path. */
  capture(webContentsId: number): Promise<{ path: string }>;
  /** Opens an http(s) URL in the system browser. */
  openExternal(url: string): Promise<void>;
  /** A master bot (or main) asks to show something. */
  onOpenRequest(callback: (request: PreviewOpenRequest) => void): () => void;
  /** A page in a browser tab tried to open a new window: the renderer opens
   * it as a new tab. */
  onNewWindow(callback: (request: { url: string; fromWebContentsId: number }) => void): () => void;
}

/** The custom scheme local files are served under. */
export const PREVIEW_SCHEME = "ht-preview";
/** The session (partition) every browser tab runs in: separate from the
 * app's, so a page never reaches the app's own scheme or storage. */
export const PREVIEW_PARTITION = "persist:ht-preview";
