import { useCallback, useEffect, useRef, useState } from "react";

import { logError } from "../../core/logger";
import { registerWebview, unregisterWebview } from "../../core/preview-bridge";
import {
  hostLabel,
  normalizeAddress,
  tabAddress,
  usePreviewStore,
  type PreviewTab,
} from "../../core/preview-store";
import { msg } from "../../i18n";
import { PREVIEW_PARTITION } from "../../types/preview";
import {
  IconArrowLeft,
  IconArrowRight,
  IconClose,
  IconDevtools,
  IconExternal,
  IconGlobe,
  IconReload,
} from "../ui/Icons";

/** Electron reads `allowpopups` by its presence; React drops a boolean on an
 * attribute it doesn't know (and the tag's types only take a boolean), so
 * it goes in as a string. With it, `window.open` and `target=_blank` reach
 * main's window-open handler, which denies the window and hands the URL
 * back as a new tab (onNewWindow). */
const WEBVIEW_POPUPS = { allowpopups: "true" } as unknown as { allowpopups: boolean };

/** Chromium's ERR_ABORTED: a load replaced by another (a click while the
 * page was still loading). Not a failure to show. */
const ERR_ABORTED = -3;

interface LoadFailure {
  code: number;
  description: string;
  url: string;
}

type WebviewEvent = Event & {
  url?: string;
  title?: string;
  isMainFrame?: boolean;
  isInPlace?: boolean;
  errorCode?: number;
  errorDescription?: string;
  validatedURL?: string;
};

/**
 * One tab of the embedded browser: a `<webview>` in the viewer's own
 * session (PREVIEW_PARTITION — never the app's cookies, storage or scheme),
 * with back/forward, reload/stop, the address field, the page's DevTools and
 * "open in the system browser". Stays mounted while another tab is in front
 * (see PreviewDock), so a game's dev server keeps its state.
 *
 * The `src` it renders is only where it started: React must never touch it
 * again, or every re-render would reload the page. Navigation after that
 * goes through `loadURL`.
 */
export function BrowserTab({ tab, active }: { tab: PreviewTab; active: boolean }) {
  const updateTab = usePreviewStore((state) => state.updateTab);
  const webviewRef = useRef<HTMLWebViewElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** The page is attached: the webview's methods work. */
  const readyRef = useRef(false);
  /** The webview's `src` and a key that remounts it: set at birth, and
   * again only when there is no attached page to call `loadURL` on. */
  const [mount, setMount] = useState(() => ({ src: tabAddress(tab), key: 0 }));
  const [webContentsId, setWebContentsId] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [navState, setNavState] = useState({ back: false, forward: false });
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const address = tabAddress(tab);
  const addressRef = useRef(address);
  addressRef.current = address;
  const tabId = tab.id;
  const hasWebview = mount.src !== "";

  const syncNavState = useCallback(() => {
    const view = webviewRef.current;
    if (!view || !readyRef.current) return;
    try {
      setNavState({ back: view.canGoBack(), forward: view.canGoForward() });
    } catch {
      // Detached meanwhile (the tab closing).
    }
  }, []);

  const load = useCallback(
    (url: string) => {
      setFailure(null);
      const view = webviewRef.current;
      if (view && readyRef.current) {
        // A failed load rejects too; did-fail-load already shows it.
        view.loadURL(url).catch(() => undefined);
        return;
      }
      // A blank tab, or a page that never got attached: a webview born at
      // this address.
      readyRef.current = false;
      setWebContentsId(null);
      setMount((current) => ({ src: url, key: current.key + 1 }));
      updateTab(tabId, { url, title: hostLabel(url) });
    },
    [tabId, updateTab],
  );

  // The page's own events. Listeners, not props: React doesn't route custom
  // events of an element it doesn't know.
  useEffect(() => {
    const view = webviewRef.current;
    if (!view) return;
    const onDomReady = () => {
      readyRef.current = true;
      try {
        const id = view.getWebContentsId();
        setWebContentsId(id);
        registerWebview(tabId, id);
      } catch (error) {
        logError("preview.webview_id_failed", error);
      }
      syncNavState();
    };
    const onStartLoading = () => setLoading(true);
    const onStopLoading = () => {
      setLoading(false);
      syncNavState();
      // A reload of the same page sends no page-title-updated (the title did
      // not change), so the host name did-navigate put on the tab would stay:
      // the title is read back from the page once it has loaded.
      try {
        const title = view.getTitle();
        if (title) updateTab(tabId, { title });
      } catch {
        // Not attached yet.
      }
    };
    const onStartNavigation = (event: WebviewEvent) => {
      if (event.isMainFrame && !event.isInPlace) setFailure(null);
    };
    const onFailLoad = (event: WebviewEvent) => {
      if (!event.isMainFrame || event.errorCode === ERR_ABORTED) return;
      const url = event.validatedURL || addressRef.current;
      setFailure({
        code: event.errorCode ?? 0,
        description: event.errorDescription || msg.preview.browser.loadFailed,
        url,
      });
      setLoading(false);
      if (url) updateTab(tabId, { url, title: hostLabel(url) });
    };
    const onNavigate = (event: WebviewEvent) => {
      if (!event.url) return;
      // Until the new page names itself, the tab shows where it is.
      updateTab(tabId, { url: event.url, title: hostLabel(event.url) });
      syncNavState();
    };
    const onNavigateInPage = (event: WebviewEvent) => {
      if (!event.url || event.isMainFrame === false) return;
      updateTab(tabId, { url: event.url });
      syncNavState();
    };
    const onTitle = (event: WebviewEvent) => {
      if (event.title) updateTab(tabId, { title: event.title });
    };
    const listeners: Array<[string, (event: WebviewEvent) => void]> = [
      ["dom-ready", onDomReady],
      ["did-start-loading", onStartLoading],
      ["did-stop-loading", onStopLoading],
      ["did-start-navigation", onStartNavigation],
      ["did-fail-load", onFailLoad],
      ["did-navigate", onNavigate],
      ["did-navigate-in-page", onNavigateInPage],
      ["page-title-updated", onTitle],
    ];
    for (const [name, listener] of listeners) {
      view.addEventListener(name, listener as EventListener);
    }
    return () => {
      for (const [name, listener] of listeners) {
        view.removeEventListener(name, listener as EventListener);
      }
      readyRef.current = false;
      unregisterWebview(tabId);
    };
  }, [mount, syncNavState, tabId, updateTab]);

  // Asked for again (openPreview on a tab that moved on): go back there.
  const lastRevision = useRef(tab.revision);
  useEffect(() => {
    if (tab.revision === lastRevision.current) return;
    lastRevision.current = tab.revision;
    if (tab.navigateTo) load(tab.navigateTo);
  }, [load, tab.navigateTo, tab.revision]);

  // A blank tab in front: the address field is where the keyboard goes.
  useEffect(() => {
    if (active && !hasWebview) inputRef.current?.focus();
  }, [active, hasWebview]);

  const submit = () => {
    const url = normalizeAddress(draft ?? address);
    if (!url) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setDraft(null);
    inputRef.current?.blur();
    load(url);
  };

  const call = (action: (view: HTMLWebViewElement) => void) => {
    const view = webviewRef.current;
    if (!view || !readyRef.current) return;
    try {
      action(view);
    } catch (error) {
      logError("preview.webview_call_failed", error);
    }
  };

  return (
    <div className="preview-browser">
      <div className="preview-browser__bar">
        <button
          type="button"
          className="preview-icon-button"
          data-testid="preview-back"
          title={msg.preview.browser.back}
          aria-label={msg.preview.browser.back}
          disabled={!navState.back}
          onClick={() => call((view) => view.goBack())}
        >
          <IconArrowLeft size={14} />
        </button>
        <button
          type="button"
          className="preview-icon-button"
          data-testid="preview-forward"
          title={msg.preview.browser.forward}
          aria-label={msg.preview.browser.forward}
          disabled={!navState.forward}
          onClick={() => call((view) => view.goForward())}
        >
          <IconArrowRight size={14} />
        </button>
        <button
          type="button"
          className="preview-icon-button"
          data-testid="preview-reload"
          data-loading={loading ? "true" : "false"}
          title={loading ? msg.preview.browser.stop : msg.preview.browser.reload}
          aria-label={loading ? msg.preview.browser.stop : msg.preview.browser.reload}
          disabled={!hasWebview}
          onClick={() =>
            failure
              ? load(failure.url)
              : call((view) => (loading ? view.stop() : view.reload()))
          }
        >
          {loading ? <IconClose size={14} /> : <IconReload size={14} />}
        </button>
        <label className={`preview-address${invalid ? " preview-address--invalid" : ""}`}>
          <IconGlobe size={12} className="preview-address__icon" />
          <input
            ref={inputRef}
            className="preview-address__input"
            data-testid="preview-address"
            aria-label={msg.preview.browser.address}
            aria-invalid={invalid}
            title={invalid ? msg.preview.browser.invalidAddress : undefined}
            placeholder={msg.preview.browser.addressPlaceholder}
            spellCheck={false}
            autoComplete="off"
            value={draft ?? address}
            onFocus={(event) => {
              setDraft(event.currentTarget.value);
              event.currentTarget.select();
            }}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              setInvalid(false);
            }}
            onBlur={() => setDraft(null)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setDraft(null);
                setInvalid(false);
                event.currentTarget.blur();
              }
            }}
          />
        </label>
        <button
          type="button"
          className="preview-icon-button"
          data-testid="preview-devtools"
          title={msg.preview.browser.devtools}
          aria-label={msg.preview.browser.devtools}
          disabled={webContentsId === null}
          onClick={() => call((view) => view.openDevTools())}
        >
          <IconDevtools size={14} />
        </button>
        <button
          type="button"
          className="preview-icon-button"
          data-testid="preview-external"
          title={msg.preview.browser.external}
          aria-label={msg.preview.browser.external}
          disabled={!address}
          onClick={() => {
            void window.headTerminal.preview.openExternal(address).catch((error: unknown) => {
              logError("preview.open_external_failed", error);
            });
          }}
        >
          <IconExternal size={14} />
        </button>
      </div>
      <div
        className={`preview-browser__progress${loading ? " preview-browser__progress--on" : ""}`}
        role="progressbar"
        aria-hidden={!loading}
        aria-label={msg.preview.browser.loading}
      />
      {invalid && (
        <p className="preview-notice" role="alert">
          {msg.preview.browser.invalidAddress}
        </p>
      )}
      <div className="preview-browser__page">
        {hasWebview ? (
          <webview
            key={mount.key}
            ref={webviewRef}
            className="preview-browser__webview"
            data-testid="preview-webview"
            data-url={address}
            data-webcontents-id={webContentsId ?? undefined}
            src={mount.src}
            partition={PREVIEW_PARTITION}
            {...WEBVIEW_POPUPS}
          />
        ) : (
          <div className="preview-center">
            <p className="preview-placeholder">{msg.preview.browser.blankHint}</p>
          </div>
        )}
        {failure && (
          <div className="preview-browser__failure" data-testid="preview-error" role="alert">
            <div className="preview-card preview-card--error">
              <strong className="preview-card__title">{msg.preview.browser.loadFailed}</strong>
              <span className="preview-card__detail">{failure.url}</span>
              <span className="preview-card__meta">
                {msg.preview.browser.loadFailedDetail(failure.description, failure.code)}
              </span>
              <button type="button" className="preview-button" onClick={() => load(failure.url)}>
                {msg.preview.browser.retry}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
