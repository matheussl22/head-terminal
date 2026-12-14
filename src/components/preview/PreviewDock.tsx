import { useEffect, useRef, useState, type ReactNode } from "react";

import {
  clampPreviewWidth,
  PREVIEW_DEFAULT_WIDTH,
  previewTabKind,
  tabFilePath,
  usePreviewStore,
  type PreviewTab,
  type PreviewTabKind,
} from "../../core/preview-store";
import { msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import {
  IconAudio,
  IconBot,
  IconClose,
  IconFile,
  IconFileText,
  IconFollow,
  IconGallery,
  IconGlobe,
  IconImage,
  IconModel,
  IconPlus,
  IconVideo,
} from "../ui/Icons";
import { BrowserTab } from "./BrowserTab";
import { FileTab } from "./FileTab";
import { ProjectGallery } from "./ProjectGallery";

const RESIZE_KEY_STEP = 24;
/** The dev server most game projects start (Vite's default port). */
const DEFAULT_DEV_SERVER = "http://localhost:5173/";

function TabIcon({ kind }: { kind: PreviewTabKind }) {
  const icons: Record<PreviewTabKind, ReactNode> = {
    url: <IconGlobe size={13} />,
    image: <IconImage size={13} />,
    video: <IconVideo size={13} />,
    audio: <IconAudio size={13} />,
    model: <IconModel size={13} />,
    text: <IconFileText size={13} />,
    other: <IconFile size={13} />,
    gallery: <IconGallery size={13} />,
  };
  return <span className="preview-tab__icon">{icons[kind]}</span>;
}

function tabTitle(tab: PreviewTab): string {
  if (tab.followBot !== undefined) {
    return msg.preview.dock.following(tab.followBot);
  }
  if (tab.source.kind === "gallery") {
    return msg.preview.dock.gallery;
  }
  return tab.title || msg.preview.dock.newTabTitle;
}

/** The strip over a tab a bot put there: who asked, or whose work it
 * follows. */
function tabOrigin(tab: PreviewTab): string | null {
  if (tab.followBot !== undefined) {
    const file = tab.title;
    const who = tab.producedBy
      ? msg.preview.dock.followingFrom(tab.followBot, tab.producedBy)
      : msg.preview.dock.following(tab.followBot);
    return file ? `${who} — ${file}` : who;
  }
  return tab.requestedBy ? msg.preview.dock.openedBy(tab.requestedBy) : null;
}

function TabButton({ tab, active }: { tab: PreviewTab; active: boolean }) {
  const kind = previewTabKind(tab);
  const title = tabTitle(tab);
  const hint = [
    tab.source.kind === "file" ? tab.source.path : tab.url || title,
    tab.followBot === undefined && tab.requestedBy
      ? msg.preview.dock.openedBy(tab.requestedBy)
      : null,
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <div
      className={`preview-tab${active ? " preview-tab--active" : ""}${
        tab.followBot !== undefined ? " preview-tab--follow" : ""
      }`}
      data-testid="preview-tab"
      data-kind={kind}
      data-follow={tab.followBot !== undefined ? "true" : undefined}
      data-active={active ? "true" : "false"}
      data-title={title}
      data-tab-id={tab.id}
      onAuxClick={(event) => {
        // Middle click closes, like a browser's tab.
        if (event.button === 1) {
          event.preventDefault();
          usePreviewStore.getState().closeTab(tab.id);
        }
      }}
    >
      <button
        type="button"
        role="tab"
        aria-selected={active}
        aria-label={`${msg.preview.dock.kind[kind]}: ${title}`}
        className="preview-tab__main"
        title={hint}
        onClick={() => usePreviewStore.getState().setActive(tab.id)}
      >
        <TabIcon kind={kind} />
        <span className="preview-tab__title">{title}</span>
        {(tab.pinnedFromBot || tab.followBot !== undefined) && (
          <span
            className="preview-tab__bot"
            aria-label={
              tab.requestedBy ? msg.preview.dock.openedBy(tab.requestedBy) : msg.preview.dock.fromBot
            }
          >
            <IconBot size={11} />
          </span>
        )}
      </button>
      <button
        type="button"
        className="preview-tab__close"
        data-testid="preview-tab-close"
        title={msg.preview.dock.closeTab(title)}
        aria-label={msg.preview.dock.closeTab(title)}
        onClick={() => usePreviewStore.getState().closeTab(tab.id)}
      >
        <IconClose size={11} />
      </button>
    </div>
  );
}

function EmptyDock() {
  const newBrowserTab = usePreviewStore((state) => state.newBrowserTab);
  return (
    <div className="preview-center">
      <div className="preview-card">
        <strong className="preview-card__title">{msg.preview.dock.emptyTitle}</strong>
        <span className="preview-card__detail">{msg.preview.dock.emptyHint}</span>
        <div className="preview-card__actions">
          <button
            type="button"
            className="preview-button preview-button--primary"
            onClick={() => newBrowserTab(DEFAULT_DEV_SERVER)}
          >
            <IconGlobe size={13} />
            <span>{msg.preview.dock.emptyLocal("localhost:5173")}</span>
          </button>
          <button type="button" className="preview-button" onClick={() => newBrowserTab()}>
            <IconPlus size={13} />
            <span>{msg.preview.dock.newTab}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * The viewer: a dock on the right of the window, in both views, with tabs —
 * web pages in the embedded browser and local files. Dragging its left edge
 * resizes it (and, like opening or closing it, refits the terminals beside
 * it; switching views never does).
 *
 * Mounted the first time it opens and kept after that: closing it only
 * hides it, so the pages in its browser tabs keep running, like inactive
 * tabs do. File tabs render only while in front.
 */
export function PreviewDock() {
  useLocale();
  const open = usePreviewStore((state) => state.open);
  const width = usePreviewStore((state) => state.width);
  const follow = usePreviewStore((state) => state.follow);
  const tabs = usePreviewStore((state) => state.tabs);
  const activeTabId = usePreviewStore((state) => state.activeTabId);
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) {
    setMounted(true);
  }
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const dragStart = useRef<{ x: number; width: number } | null>(null);
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  const origin = activeTab ? tabOrigin(activeTab) : null;

  // While dragging: the cursor everywhere, and no text selected on the way.
  const resizing = dragWidth !== null;
  useEffect(() => {
    if (!resizing) return;
    document.body.classList.add("preview-resizing");
    return () => document.body.classList.remove("preview-resizing");
  }, [resizing]);

  if (!mounted) {
    return null;
  }

  const finishResize = (finalWidth: number) => {
    dragStart.current = null;
    setDragWidth(null);
    usePreviewStore.getState().setWidth(finalWidth);
  };

  const targetWidth = (clientX: number): number | null => {
    const start = dragStart.current;
    // The handle is on the left edge: moving left widens the dock.
    return start ? clampPreviewWidth(start.width + start.x - clientX) : null;
  };

  return (
    <aside
      className={`preview-dock${open ? "" : " preview-dock--closed"}${
        resizing ? " preview-dock--resizing" : ""
      }`}
      data-testid="preview-dock"
      data-open={open ? "true" : "false"}
      aria-label={msg.preview.dock.ariaLabel}
      aria-hidden={!open}
      inert={!open}
      style={{ width: dragWidth ?? width }}
    >
      <div
        className="preview-dock__resize"
        data-testid="preview-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label={msg.preview.dock.resizeAria}
        aria-valuenow={dragWidth ?? width}
        title={msg.preview.dock.resizeHint}
        tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          // Captured, the drag stays with the handle over a terminal (which
          // would take the motion as mouse reports) or a page.
          event.currentTarget.setPointerCapture?.(event.pointerId);
          // What is on screen (CSS may hold it under the stored width).
          const current = event.currentTarget.parentElement?.getBoundingClientRect().width || width;
          dragStart.current = { x: event.clientX, width: current };
          setDragWidth(current);
        }}
        onPointerMove={(event) => {
          const next = targetWidth(event.clientX);
          if (next !== null) setDragWidth(next);
        }}
        onPointerUp={(event) => {
          const next = targetWidth(event.clientX);
          if (next !== null) finishResize(next);
        }}
        onLostPointerCapture={() => {
          // Cancelled by the system, without a pointerup: keep where it got.
          if (dragStart.current) finishResize(dragWidth ?? width);
        }}
        onDoubleClick={() => finishResize(PREVIEW_DEFAULT_WIDTH)}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            const step = event.key === "ArrowLeft" ? RESIZE_KEY_STEP : -RESIZE_KEY_STEP;
            usePreviewStore.getState().setWidth(width + step);
          }
        }}
      />
      <div className="preview-dock__tabs">
        <div className="preview-dock__tablist" role="tablist" aria-label={msg.preview.dock.tabsAria}>
          {tabs.map((tab) => (
            <TabButton key={tab.id} tab={tab} active={tab.id === activeTabId} />
          ))}
          <button
            type="button"
            className="preview-icon-button preview-dock__new"
            data-testid="preview-new-tab"
            title={msg.preview.dock.newTab}
            aria-label={msg.preview.dock.newTab}
            onClick={() => usePreviewStore.getState().newBrowserTab()}
          >
            <IconPlus size={14} />
          </button>
        </div>
        <button
          type="button"
          className="preview-icon-button"
          data-testid="preview-gallery"
          title={msg.preview.dock.galleryHint}
          aria-label={msg.preview.dock.gallery}
          onClick={() => usePreviewStore.getState().openGallery()}
        >
          <IconGallery size={14} />
        </button>
        <button
          type="button"
          className={`preview-follow${follow ? " preview-follow--on" : ""}`}
          data-testid="preview-follow"
          aria-pressed={follow}
          title={msg.preview.dock.followHint}
          onClick={() => usePreviewStore.getState().setFollow(!follow)}
        >
          <IconFollow size={13} />
          <span className="preview-follow__label">{msg.preview.dock.follow}</span>
        </button>
        <button
          type="button"
          className="preview-icon-button preview-dock__close"
          data-testid="preview-close"
          title={msg.preview.dock.close}
          aria-label={msg.preview.dock.close}
          onClick={() => usePreviewStore.getState().setOpen(false)}
        >
          <IconClose size={14} />
        </button>
      </div>
      {origin && (
        <div className="preview-dock__origin" data-testid="preview-origin">
          <IconBot size={12} />
          <span>{origin}</span>
        </div>
      )}
      <div className="preview-dock__content">
        {tabs.length === 0 && <EmptyDock />}
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          if (tab.source.kind === "url") {
            // Browser tabs stay mounted behind the one in front: hidden, a
            // page keeps its state and never reloads.
            return (
              <div
                key={tab.id}
                className={`preview-dock__pane${active ? "" : " preview-dock__pane--hidden"}`}
                role="tabpanel"
              >
                <BrowserTab tab={tab} active={active && open} />
              </div>
            );
          }
          if (!active) {
            return null;
          }
          return (
            <div key={tab.id} className="preview-dock__pane" role="tabpanel">
              {tab.source.kind === "gallery" ? (
                <ProjectGallery />
              ) : (
                // Keyed by the file too: the follow tab changes file in place.
                <FileTab key={tabFilePath(tab)} tab={tab} visible={open} />
              )}
            </div>
          );
        })}
      </div>
      {/* Over everything while dragging, pages included: a <webview> would
          otherwise swallow the pointer as it crosses it. */}
      {resizing && <div className="preview-dock__drag-shield" />}
    </aside>
  );
}
