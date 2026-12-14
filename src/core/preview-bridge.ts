import type { PreviewWebviewInfo } from "../types/preview";
import { logError } from "./logger";
import {
  isHttpUrl,
  isLocalUrl,
  openPreview,
  tabAddress,
  usePreviewStore,
} from "./preview-store";

/**
 * The viewer's side of main: what main asks the dock to show, the browser
 * tabs main is kept informed of (so a master bot can capture the page the
 * user is looking at), and where a link clicked in the app goes.
 */

function previewApi() {
  return typeof window === "undefined" ? undefined : window.headTerminal?.preview;
}

/**
 * A web link clicked in the app (a terminal, a bot's message): a page on
 * this machine — the game's dev server — opens in the dock; anything else in
 * the system browser, as before.
 */
export function openWebLink(url: string): void {
  if (isLocalUrl(url)) {
    openPreview({ kind: "url", url });
    return;
  }
  const api = previewApi();
  if (!api) {
    return;
  }
  void api.openExternal(url).catch((error: unknown) => {
    logError("preview.open_external_failed", error);
  });
}

// --- browser tabs reported to main ------------------------------------------

/** Tab id → its `<webview>`'s webContents, once the page is attached. */
const webContentsByTab = new Map<string, number>();
let lastReport: string | null = null;
let watchingStore = false;

/** Every browser tab whose page is up, in tab order. `active`: the one on
 * screen — the active tab of an open dock. */
export function currentWebviewReport(): PreviewWebviewInfo[] {
  const { tabs, activeTabId, open } = usePreviewStore.getState();
  const report: PreviewWebviewInfo[] = [];
  for (const tab of tabs) {
    const webContentsId = webContentsByTab.get(tab.id);
    if (webContentsId === undefined) {
      continue;
    }
    report.push({
      webContentsId,
      url: tabAddress(tab),
      title: tab.title,
      active: open && tab.id === activeTabId,
    });
  }
  return report;
}

/** Sends the list when it differs from the last one sent: a title that
 * didn't change, or a file tab opening, costs no IPC. */
function reportWebviews(): void {
  const report = currentWebviewReport();
  const key = JSON.stringify(report);
  if (key === lastReport) {
    return;
  }
  lastReport = key;
  previewApi()?.reportWebviews(report);
}

function watchStore(): void {
  if (watchingStore) {
    return;
  }
  watchingStore = true;
  // URL, title, the active tab, the dock opening or closing, a tab closed.
  usePreviewStore.subscribe((state, previous) => {
    if (
      state.tabs !== previous.tabs ||
      state.activeTabId !== previous.activeTabId ||
      state.open !== previous.open
    ) {
      reportWebviews();
    }
  });
}

/** A browser tab's page is attached (`dom-ready`): main may capture it. */
export function registerWebview(tabId: string, webContentsId: number): void {
  watchStore();
  if (webContentsByTab.get(tabId) === webContentsId) {
    return;
  }
  webContentsByTab.set(tabId, webContentsId);
  reportWebviews();
}

/** The tab's `<webview>` is gone (tab closed, app unmounting). */
export function unregisterWebview(tabId: string): void {
  if (webContentsByTab.delete(tabId)) {
    reportWebviews();
  }
}

export function resetPreviewBridgeForTests(): void {
  webContentsByTab.clear();
  lastReport = null;
}

// --- main → dock -------------------------------------------------------------

/**
 * Listens for what main asks the dock to do: a master bot's `open_preview`
 * (opens the tab, marked with who asked) and a page asking for a new window
 * (a new browser tab). Started once, by the always-mounted AppShell.
 */
export function startPreviewBridge(): () => void {
  const api = previewApi();
  if (!api) {
    return () => undefined;
  }
  watchStore();
  const offOpen = api.onOpenRequest((request) => {
    const opened = openPreview(request.source, {
      title: request.title,
      requestedBy: request.requestedBy,
      pinnedFromBot: Boolean(request.requestedBy),
    });
    if (!opened) {
      logError("preview.open_request_refused", new Error("unsupported source"), {
        kind: request.source.kind,
      });
    }
  });
  const offNewWindow = api.onNewWindow(({ url }) => {
    if (isHttpUrl(url)) {
      usePreviewStore.getState().newBrowserTab(url);
    }
  });
  return () => {
    offOpen();
    offNewWindow();
  };
}
