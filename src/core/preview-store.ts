import { create } from "zustand";

import {
  previewFileKind,
  type PreviewFileKind,
  type PreviewSource,
} from "../types/preview";

/**
 * The viewer dock (src/components/preview/): whether it is open, how wide,
 * and its tabs — web pages in the embedded browser and local files. Kept in
 * localStorage, so the dock comes back as it was: the same tabs, at the
 * address each browser tab had reached. A file tab asks main for its file
 * again on the next run (see FileTab), and says so when it is gone.
 *
 * Free of React and of the preload API on purpose: the terminal factory and
 * the bots' Markdown import it for their link routing.
 */

export const PREVIEW_STORAGE_KEY = "head-terminal.preview";
export const PREVIEW_MIN_WIDTH = 320;
/** Of the window: the terminals or the bots always keep the rest. */
export const PREVIEW_MAX_WIDTH_RATIO = 0.7;
export const PREVIEW_DEFAULT_WIDTH = 560;

/** What a tab shows, for its icon and the E2E's `data-kind`. */
export type PreviewTabKind = "url" | PreviewFileKind | "gallery";

/** A tab's content: a page or a file (the contract with main), or the
 * gallery of the project's bot files, which only the renderer knows. */
export type PreviewTabSource = PreviewSource | { kind: "gallery" };

export interface PreviewTab {
  id: string;
  /** What the tab was opened with. A browser tab's `source.url` is where it
   * started (empty for a blank tab); `url` is where it is now. */
  source: PreviewTabSource;
  /** The page's title or the file's name; empty until there is one (the UI
   * then says "Nova aba"). */
  title: string;
  /** Who asked for it — a master bot's name ("Diretor"). */
  requestedBy?: string;
  /** Opened from something a bot made — its file clicked in the chat or the
   * gallery, its master's request: a tab of its own, which "Acompanhar"
   * never takes over. */
  pinnedFromBot?: boolean;
  /** The "Acompanhando <bot>" tab (one at most): it shows the newest file
   * of the bot whose chat is open, and changes file as new ones come. */
  followBot?: string;
  /** Follow tab: the bot that made the file on it (a child of the master
   * being followed, or that master). */
  producedBy?: string;
  /** Browser tab: the address on screen now. */
  url?: string;
  /** Bumped each time the tab is asked for again: a file tab reads its file
   * anew (a bot may have rewritten it), a browser tab goes to `navigateTo`.
   * Not persisted. */
  revision: number;
  /** Browser tab, with `revision`: where it was asked to go. */
  navigateTo?: string;
}

export interface OpenPreviewOptions {
  title?: string;
  requestedBy?: string;
  pinnedFromBot?: boolean;
}

interface PreviewState {
  open: boolean;
  /** "Acompanhar": in the Bots view, a file the open bot (or, for a master,
   * its team) makes comes up in the follow tab by itself. */
  follow: boolean;
  /** Px. Clamped to [PREVIEW_MIN_WIDTH, 70% of the window] when set; CSS
   * keeps the 70% when the window shrinks afterwards. */
  width: number;
  tabs: PreviewTab[];
  activeTabId: string | null;
  /** Opens the dock on this page or file: the tab that already shows it
   * (by its starting URL, its current one, or the file's path) or a new
   * one; either way the active one. Null for a source the viewer refuses
   * (not http(s), no path). */
  openPreview: (source: PreviewSource, options?: OpenPreviewOptions) => string | null;
  /** A browser tab — blank, waiting for an address, without `url`. */
  newBrowserTab: (url?: string) => string;
  /** Puts a bot's new file in the follow tab — the one there is, else a new
   * one — and in front. */
  showFollowed: (path: string, origin: { followBot: string; producedBy?: string }) => string;
  /** The project's bot files ("Arquivos do projeto"): one tab, focused. */
  openGallery: () => string;
  setFollow: (follow: boolean) => void;
  closeTab: (tabId: string) => void;
  setActive: (tabId: string) => void;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  setWidth: (width: number) => void;
  /** What a browser tab reports as it navigates. */
  updateTab: (tabId: string, patch: Partial<Pick<PreviewTab, "title" | "url">>) => void;
}

// --- addresses -------------------------------------------------------------

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]"]);
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const SEARCH_URL = "https://duckduckgo.com/?q=";

function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    LOCAL_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    // The whole loopback block: 127.0.0.2 is this machine as much as .1.
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host)
  );
}

/**
 * A page on this machine — a dev server (`localhost:5173`, `game.localhost`,
 * `127.0.0.1:8080`, `[::1]:3000`). These open in the dock; any other link
 * goes to the system browser.
 */
export function isLocalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isLocalHostname(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/** An http(s) URL, the only kind a browser tab loads. */
export function isHttpUrl(url: string): boolean {
  return asHttpUrl(url) !== null;
}

function asHttpUrl(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * What the address field means, as a URL the browser tab may load, or null
 * for one it must not (another scheme: `file:`, `javascript:`):
 * - `localhost:5173` → `http://localhost:5173/` (a dev server has no TLS);
 * - `exemplo.com` → `https://exemplo.com/`;
 * - words, or anything with a space → a DuckDuckGo search.
 */
export function normalizeAddress(input: string): string | null {
  const text = input.trim();
  if (!text) {
    return null;
  }
  if (/\s/u.test(text)) {
    return SEARCH_URL + encodeURIComponent(text);
  }
  if (/^https?:\/\//iu.test(text)) {
    return asHttpUrl(text) ?? SEARCH_URL + encodeURIComponent(text);
  }
  // `host:port` reads like a scheme to the URL parser (`localhost:` would be
  // the protocol): a number after the colon is a port, anything else a
  // scheme the browser tab never loads.
  const hostPort = /^(\[[^\]]+\]|[^\s/:?#]+)(?::(\d+))?(?:[/?#]|$)/u.exec(text);
  if (!hostPort && /^[a-z][a-z\d+.-]*:/iu.test(text)) {
    return null;
  }
  if (!hostPort) {
    return SEARCH_URL + encodeURIComponent(text);
  }
  const hostname = hostPort[1];
  if (isLocalHostname(hostname) || IPV4.test(hostname) || hostname.startsWith("[")) {
    return asHttpUrl(`http://${text}`);
  }
  // A name with a dot is a site (`threejs.org`); a single word (`vite`) is
  // something to look up.
  if (hostname.includes(".") && !hostname.endsWith(".")) {
    return asHttpUrl(`https://${text}`) ?? SEARCH_URL + encodeURIComponent(text);
  }
  return SEARCH_URL + encodeURIComponent(text);
}

/** Same page, however it was spelled: `http://localhost:5173` and
 * `http://localhost:5173/` are one; a fragment is still on that page. */
export function sameUrl(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) {
    return false;
  }
  const normalize = (value: string) => {
    try {
      const parsed = new URL(value);
      parsed.hash = "";
      return parsed.href;
    } catch {
      return value;
    }
  };
  return normalize(a) === normalize(b);
}

/** Same file: separators never matter, case only off Windows (a drive
 * letter or a backslash says it is a Windows path). */
export function sameFilePath(a: string, b: string): boolean {
  const windows = /^[a-z]:/iu.test(a) || a.includes("\\");
  const normalize = (value: string) => {
    const unified = value.replace(/[\\/]+/gu, "/").replace(/\/$/u, "");
    return windows ? unified.toLowerCase() : unified;
  };
  return normalize(a) === normalize(b);
}

/** `C:\\g\\chest.png` → `chest.png`. */
export function fileName(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** What a browser tab is called before its page has a title. */
export function hostLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || url;
  } catch {
    return url;
  }
}

export function previewTabKind(tab: Pick<PreviewTab, "source">): PreviewTabKind {
  switch (tab.source.kind) {
    case "url":
      return "url";
    case "gallery":
      return "gallery";
    default:
      return previewFileKind(tab.source.path);
  }
}

/** The address a browser tab shows now. */
export function tabAddress(tab: Pick<PreviewTab, "source" | "url">): string {
  if (tab.url) {
    return tab.url;
  }
  return tab.source.kind === "url" ? tab.source.url : "";
}

/** The file a tab shows, or "" for a page or the gallery. */
export function tabFilePath(tab: Pick<PreviewTab, "source">): string {
  return tab.source.kind === "file" ? tab.source.path : "";
}

// --- persistence -----------------------------------------------------------

interface PersistedPreview {
  open: boolean;
  follow: boolean;
  width: number;
  activeTabId: string | null;
  tabs: Array<Omit<PreviewTab, "revision" | "navigateTo">>;
}

function storageGet(key: string): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, value);
    }
  } catch {
    // A dock that opens closed next time is harmless.
  }
}

export function clampPreviewWidth(width: number, windowWidth?: number): number {
  const available =
    windowWidth ?? (typeof window === "undefined" ? undefined : window.innerWidth);
  const max =
    available && available > 0
      ? Math.max(PREVIEW_MIN_WIDTH, Math.floor(available * PREVIEW_MAX_WIDTH_RATIO))
      : Number.POSITIVE_INFINITY;
  const value = Number.isFinite(width) ? Math.round(width) : PREVIEW_DEFAULT_WIDTH;
  return Math.min(max, Math.max(PREVIEW_MIN_WIDTH, value));
}

function validSource(value: unknown): PreviewTabSource | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const source = value as Partial<{ kind: string; url: string; path: string }>;
  if (source.kind === "gallery") {
    return { kind: "gallery" };
  }
  if (source.kind === "url" && typeof source.url === "string") {
    // Empty: a blank tab, still waiting for an address.
    return source.url === "" || asHttpUrl(source.url) ? { kind: "url", url: source.url } : null;
  }
  if (source.kind === "file" && typeof source.path === "string" && source.path) {
    return { kind: "file", path: source.path };
  }
  return null;
}

function restoreTab(value: unknown): PreviewTab | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const source = validSource(raw.source);
  if (typeof raw.id !== "string" || !raw.id || !source) {
    return null;
  }
  const tab: PreviewTab = {
    id: raw.id,
    source,
    title: typeof raw.title === "string" ? raw.title : "",
    revision: 0,
  };
  if (typeof raw.requestedBy === "string" && raw.requestedBy) {
    tab.requestedBy = raw.requestedBy;
  }
  if (raw.pinnedFromBot === true) {
    tab.pinnedFromBot = true;
  }
  if (source.kind === "file" && typeof raw.followBot === "string" && raw.followBot) {
    tab.followBot = raw.followBot;
    if (typeof raw.producedBy === "string" && raw.producedBy) {
      tab.producedBy = raw.producedBy;
    }
  }
  if (source.kind === "url" && typeof raw.url === "string" && asHttpUrl(raw.url)) {
    tab.url = raw.url;
  }
  return tab;
}

/** What localStorage holds, checked field by field: a broken entry costs
 * that tab, never the dock. */
export function loadPersistedPreview(): Pick<
  PreviewState,
  "open" | "follow" | "width" | "tabs" | "activeTabId"
> {
  const fallback = {
    open: false,
    // On unless the user turned it off: following the bots is the point.
    follow: true,
    width: PREVIEW_DEFAULT_WIDTH,
    tabs: [],
    activeTabId: null,
  };
  const raw = storageGet(PREVIEW_STORAGE_KEY);
  if (!raw) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedPreview>;
    const seen = new Set<string>();
    let followTab = false;
    let galleryTab = false;
    const tabs = (Array.isArray(parsed.tabs) ? parsed.tabs : [])
      .map(restoreTab)
      .filter((tab): tab is PreviewTab => {
        if (!tab || seen.has(tab.id)) {
          return false;
        }
        // One follow tab and one gallery, whatever storage says.
        if (tab.followBot !== undefined) {
          if (followTab) return false;
          followTab = true;
        }
        if (tab.source.kind === "gallery") {
          if (galleryTab) return false;
          galleryTab = true;
        }
        seen.add(tab.id);
        return true;
      });
    const activeTabId =
      tabs.find((tab) => tab.id === parsed.activeTabId)?.id ?? tabs[0]?.id ?? null;
    return {
      open: parsed.open === true,
      follow: parsed.follow !== false,
      width:
        typeof parsed.width === "number"
          ? Math.max(PREVIEW_MIN_WIDTH, Math.round(parsed.width))
          : PREVIEW_DEFAULT_WIDTH,
      tabs,
      activeTabId,
    };
  } catch {
    return fallback;
  }
}

function persistedSnapshot(state: PreviewState): string {
  const snapshot: PersistedPreview = {
    open: state.open,
    follow: state.follow,
    width: state.width,
    activeTabId: state.activeTabId,
    tabs: state.tabs.map((tab) => {
      const kept: PersistedPreview["tabs"][number] = {
        id: tab.id,
        source: tab.source,
        title: tab.title,
      };
      if (tab.requestedBy) kept.requestedBy = tab.requestedBy;
      if (tab.pinnedFromBot) kept.pinnedFromBot = true;
      if (tab.followBot !== undefined) kept.followBot = tab.followBot;
      if (tab.producedBy) kept.producedBy = tab.producedBy;
      if (tab.url) kept.url = tab.url;
      return kept;
    }),
  };
  return JSON.stringify(snapshot);
}

// --- store -----------------------------------------------------------------

let tabSeq = 0;

function newTabId(): string {
  tabSeq += 1;
  return `tab-${Date.now().toString(36)}-${tabSeq.toString(36)}`;
}

function cleanSource(source: PreviewSource): PreviewSource | null {
  if (source.kind === "url") {
    const url = asHttpUrl(source.url);
    return url ? { kind: "url", url } : null;
  }
  return source.path ? { kind: "file", path: source.path } : null;
}

/** The tab already showing this page or file. Never the follow tab: its
 * file is about to change, so a file opened on purpose gets a tab of its
 * own (the follow tab's file "pinned"). */
function findTabShowing(tabs: PreviewTab[], source: PreviewSource): PreviewTab | undefined {
  return tabs.find((tab) => {
    if (tab.followBot !== undefined) {
      return false;
    }
    if (source.kind === "url") {
      return (
        tab.source.kind === "url" &&
        (sameUrl(tab.source.url, source.url) || sameUrl(tab.url, source.url))
      );
    }
    return tab.source.kind === "file" && sameFilePath(tab.source.path, source.path);
  });
}

export const usePreviewStore = create<PreviewState>((set, get) => ({
  ...loadPersistedPreview(),

  openPreview: (requested, options = {}) => {
    const source = cleanSource(requested);
    if (!source) {
      return null;
    }
    const { tabs } = get();
    const existing = findTabShowing(tabs, source);
    if (existing) {
      const patch: Partial<PreviewTab> = { revision: existing.revision + 1 };
      if (source.kind === "url" && !sameUrl(tabAddress(existing), source.url)) {
        // It started there but has moved on: take it back to what was asked.
        patch.navigateTo = source.url;
      } else {
        patch.navigateTo = undefined;
      }
      if (options.requestedBy) patch.requestedBy = options.requestedBy;
      if (options.pinnedFromBot) patch.pinnedFromBot = true;
      if (options.title && source.kind === "file") patch.title = options.title;
      set({
        open: true,
        activeTabId: existing.id,
        tabs: tabs.map((tab) => (tab.id === existing.id ? { ...tab, ...patch } : tab)),
      });
      return existing.id;
    }
    const tab: PreviewTab = {
      id: newTabId(),
      source,
      title:
        options.title ??
        (source.kind === "url" ? hostLabel(source.url) : fileName(source.path)),
      revision: 0,
    };
    if (source.kind === "url") tab.url = source.url;
    if (options.requestedBy) tab.requestedBy = options.requestedBy;
    if (options.pinnedFromBot) tab.pinnedFromBot = true;
    set({ open: true, activeTabId: tab.id, tabs: [...tabs, tab] });
    return tab.id;
  },

  newBrowserTab: (url) => {
    const address = url ? asHttpUrl(url) : null;
    const tab: PreviewTab = {
      id: newTabId(),
      source: { kind: "url", url: address ?? "" },
      title: address ? hostLabel(address) : "",
      revision: 0,
    };
    if (address) tab.url = address;
    set((state) => ({ open: true, activeTabId: tab.id, tabs: [...state.tabs, tab] }));
    return tab.id;
  },

  showFollowed: (path, origin) => {
    const { tabs } = get();
    const existing = tabs.find((tab) => tab.followBot !== undefined);
    const shown: Pick<PreviewTab, "source" | "title" | "followBot" | "producedBy"> = {
      source: { kind: "file", path },
      title: fileName(path),
      followBot: origin.followBot,
      producedBy: origin.producedBy,
    };
    if (existing) {
      set({
        open: true,
        activeTabId: existing.id,
        tabs: tabs.map((tab) =>
          tab.id === existing.id ? { ...tab, ...shown, revision: tab.revision + 1 } : tab,
        ),
      });
      return existing.id;
    }
    const tab: PreviewTab = { id: newTabId(), ...shown, revision: 0 };
    set({ open: true, activeTabId: tab.id, tabs: [...tabs, tab] });
    return tab.id;
  },

  openGallery: () => {
    const { tabs } = get();
    const existing = tabs.find((tab) => tab.source.kind === "gallery");
    if (existing) {
      set({
        open: true,
        activeTabId: existing.id,
        tabs: tabs.map((tab) =>
          tab.id === existing.id ? { ...tab, revision: tab.revision + 1 } : tab,
        ),
      });
      return existing.id;
    }
    const tab: PreviewTab = { id: newTabId(), source: { kind: "gallery" }, title: "", revision: 0 };
    set({ open: true, activeTabId: tab.id, tabs: [...tabs, tab] });
    return tab.id;
  },

  setFollow: (follow) => set({ follow }),

  closeTab: (tabId) => {
    const { tabs, activeTabId } = get();
    const index = tabs.findIndex((tab) => tab.id === tabId);
    if (index === -1) {
      return;
    }
    const rest = tabs.filter((tab) => tab.id !== tabId);
    // The neighbour on the right takes its place, like a browser's tabs.
    const nextActive =
      activeTabId === tabId ? (rest[index] ?? rest[index - 1])?.id ?? null : activeTabId;
    set({ tabs: rest, activeTabId: nextActive });
  },

  setActive: (tabId) => {
    if (get().tabs.some((tab) => tab.id === tabId)) {
      set({ activeTabId: tabId });
    }
  },

  setOpen: (open) => set({ open }),

  toggle: () => set((state) => ({ open: !state.open })),

  setWidth: (width) => set({ width: clampPreviewWidth(width) }),

  updateTab: (tabId, patch) =>
    set((state) => {
      const current = state.tabs.find((tab) => tab.id === tabId);
      if (
        !current ||
        ((patch.title === undefined || patch.title === current.title) &&
          (patch.url === undefined || patch.url === current.url))
      ) {
        return state;
      }
      return {
        tabs: state.tabs.map((tab) => (tab.id === tabId ? { ...tab, ...patch } : tab)),
      };
    }),
}));

let lastPersisted = persistedSnapshot(usePreviewStore.getState());
usePreviewStore.subscribe((state) => {
  const snapshot = persistedSnapshot(state);
  if (snapshot !== lastPersisted) {
    lastPersisted = snapshot;
    storageSet(PREVIEW_STORAGE_KEY, snapshot);
  }
});

/** Opens (or focuses) a viewer tab: the one call links, bots and main use. */
export function openPreview(source: PreviewSource, options?: OpenPreviewOptions): string | null {
  return usePreviewStore.getState().openPreview(source, options);
}

/** Tests: the store as a fresh run would load it from localStorage now. */
export function resetPreviewStoreForTests(): void {
  const loaded = loadPersistedPreview();
  lastPersisted = persistedSnapshot({ ...usePreviewStore.getState(), ...loaded });
  usePreviewStore.setState(loaded);
}
