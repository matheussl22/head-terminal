import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";

import { COMMAND_PALETTE_SHORTCUT, PREVIEW_SHORTCUT } from "../../config/toolbar";
import { revealPane } from "../../core/pane-minimize";
import { basenamePath } from "../../core/path-utils";
import { usePreviewStore } from "../../core/preview-store";
import { useSessionStore } from "../../core/session-manager";
import { formatShortcut } from "../../core/shortcuts";
import { msg } from "../../i18n";
import { IconCommand, IconFolder, IconSettings, IconViewer } from "../ui/Icons";
import {
  findPanesInTone,
  StatusDot,
  useTerminalStatusCounts,
  type PaneInTone,
} from "../ui/StatusDot";
import { Tooltip } from "../ui/Tooltip";
import { useDismiss } from "./ProjectSwitcher";
import { ViewSwitch } from "./ViewSwitch";

interface AgentToolbarProps {
  onOpenCommandPalette: () => void;
  onOpenSettings: () => void;
}

/** The terminals under their session, sessions in sidebar order. */
function groupBySession(panes: PaneInTone[]): PaneInTone[][] {
  const groups = new Map<string, PaneInTone[]>();
  for (const pane of panes) {
    const group = groups.get(pane.sessionId);
    if (group) {
      group.push(pane);
    } else {
      groups.set(pane.sessionId, [pane]);
    }
  }
  return [...groups.values()];
}

/**
 * A status chip that takes you to the terminals in that state — the way to
 * answer "who is waiting for me?" with ten terminals over five sessions. With
 * one it goes straight there; with more it opens a menu to pick which, out of
 * the dock or from behind a zoomed sibling too, keyboard included.
 */
function StatusJumpChip({
  tone,
  count,
  label,
  hint,
}: {
  tone: "waiting" | "done" | "working";
  count: number;
  label: string;
  hint: string;
}) {
  const [menu, setMenu] = useState<{
    style: CSSProperties;
    panes: PaneInTone[];
    activePaneId: string | null;
  } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = () => setMenu(null);

  useDismiss(menu !== null, (target) => Boolean(rootRef.current?.contains(target)), close);

  // Opened from the keyboard or not, the arrows work from the first row.
  useEffect(() => {
    if (menu) {
      menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    }
  }, [menu]);

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? [],
    );
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "ArrowDown"
        ? (index + 1) % items.length
        : event.key === "ArrowUp"
          ? (index - 1 + items.length) % items.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? items.length - 1
              : null;
    if (next !== null) {
      event.preventDefault();
      items[next]?.focus();
    } else if (event.key === "Escape") {
      buttonRef.current?.focus();
    }
  };

  const onClick = () => {
    if (menu) {
      close();
      return;
    }
    const panes = findPanesInTone(tone);
    if (panes.length === 1) {
      revealPane(panes[0].paneId);
      return;
    }
    const rect = buttonRef.current?.getBoundingClientRect();
    if (panes.length === 0 || !rect) {
      return;
    }
    setMenu({
      style: { left: rect.left, top: rect.bottom + 6 },
      panes,
      activePaneId: useSessionStore.getState().activePaneId,
    });
  };

  return (
    <div ref={rootRef} className="agent-toolbar__status-jump">
      <button
        ref={buttonRef}
        type="button"
        className={`agent-toolbar__global-status status-count status-count--${tone}`}
        title={hint}
        aria-haspopup={count > 1 ? "menu" : undefined}
        aria-expanded={count > 1 ? menu !== null : undefined}
        onClick={onClick}
      >
        <StatusDot tone={tone} title={null} />
        <span>{label}</span>
      </button>
      {menu && (
        <div
          ref={menuRef}
          className={`session-context-menu agent-toolbar__status-menu agent-toolbar__status-menu--${tone}`}
          style={menu.style}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKeyDown}
        >
          <div className="agent-toolbar__status-menu-header">{label}</div>
          {groupBySession(menu.panes).map((group) => (
            <div key={group[0].sessionId} className="agent-toolbar__status-menu-group" role="group">
              <div className="agent-toolbar__status-menu-session">
                <span className="agent-toolbar__status-menu-title">{group[0].sessionTitle}</span>
                {group[0].projectName && (
                  <span className="agent-toolbar__status-menu-project">
                    {group[0].projectName}
                  </span>
                )}
              </div>
              {group.map((pane) => {
                const current = pane.paneId === menu.activePaneId;
                return (
                  <button
                    key={pane.paneId}
                    type="button"
                    role="menuitem"
                    className={
                      current
                        ? "agent-toolbar__status-menu-item agent-toolbar__status-menu-item--current"
                        : "agent-toolbar__status-menu-item"
                    }
                    aria-current={current || undefined}
                    onClick={() => {
                      close();
                      revealPane(pane.paneId);
                    }}
                  >
                    <StatusDot tone={tone} title={null} />
                    <span className="agent-toolbar__status-menu-text">
                      <span className="agent-toolbar__status-menu-where" title={pane.cwd}>
                        <span className="agent-toolbar__status-menu-pane">{pane.paneLabel}</span>
                        <IconFolder size={11} className="agent-toolbar__status-menu-folder-icon" />
                        <span className="agent-toolbar__status-menu-folder">
                          {basenamePath(pane.cwd, pane.cwd)}
                        </span>
                      </span>
                      <span className="agent-toolbar__status-menu-detail">{pane.statusLine}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function AgentToolbar({
  onOpenCommandPalette,
  onOpenSettings,
}: AgentToolbarProps) {
  // Counts come as one string from the store, so activity ticks elsewhere
  // don't re-render the toolbar.
  const counts = useTerminalStatusCounts();
  const previewOpen = usePreviewStore((state) => state.open);

  return (
    <header className="agent-toolbar">
      <div className="agent-toolbar__brand">
        <span className="agent-toolbar__dot" aria-hidden />
        <span className="agent-toolbar__title">
          Head Terminal{import.meta.env.DEV ? " (Dev)" : ""}
        </span>
        {counts.waiting > 0 && (
          <StatusJumpChip
            tone="waiting"
            count={counts.waiting}
            label={msg.app.toolbar.waiting(counts.waiting)}
            hint={msg.app.toolbar.waitingHint(counts.waiting)}
          />
        )}
        {counts.done > 0 && (
          <StatusJumpChip
            tone="done"
            count={counts.done}
            label={msg.app.toolbar.done(counts.done)}
            hint={msg.app.toolbar.doneHint(counts.done)}
          />
        )}
        {counts.working > 0 && (
          <StatusJumpChip
            tone="working"
            count={counts.working}
            label={msg.app.toolbar.working(counts.working)}
            hint={msg.app.toolbar.workingHint(counts.working)}
          />
        )}
      </div>

      <ViewSwitch />

      <div className="agent-toolbar__actions">
        <Tooltip content={msg.preview.toolbar.toggleHint(formatShortcut(PREVIEW_SHORTCUT))} below>
          <button
            type="button"
            className={`agent-toolbar__button agent-toolbar__button--ghost${
              previewOpen ? " agent-toolbar__button--on" : ""
            }`}
            data-testid="preview-toggle"
            aria-label={msg.preview.toolbar.toggle}
            aria-pressed={previewOpen}
            onClick={() => usePreviewStore.getState().toggle()}
          >
            <IconViewer />
            <span className="agent-toolbar__label">{msg.preview.toolbar.toggle}</span>
          </button>
        </Tooltip>

        <Tooltip content={msg.app.toolbar.commandPaletteHint(COMMAND_PALETTE_SHORTCUT)} below>
          <button
            type="button"
            className="agent-toolbar__button agent-toolbar__button--ghost"
            aria-label={msg.app.toolbar.commandPalette}
            onClick={onOpenCommandPalette}
          >
            <IconCommand />
            <span className="agent-toolbar__label">{msg.app.toolbar.commands}</span>
          </button>
        </Tooltip>

        <Tooltip content={msg.app.toolbar.settings} below>
          <button
            type="button"
            className="agent-toolbar__button agent-toolbar__button--ghost"
            aria-label={msg.app.toolbar.settings}
            onClick={onOpenSettings}
          >
            <IconSettings />
            <span className="agent-toolbar__label">{msg.app.toolbar.settings}</span>
          </button>
        </Tooltip>
      </div>
    </header>
  );
}
