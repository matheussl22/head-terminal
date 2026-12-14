import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { sendAgentCommand } from "../../actions/sendAgentCommand";
import {
  PALETTE_ACTIONS,
  PREVIEW_SHORTCUT,
  VIEW_SWITCH_SHORTCUT,
  type ToolbarCommand,
} from "../../config/toolbar";
import { exportDiagnosticBundle } from "../../core/export-diagnostic";
import { runGhostGlyphDiagnostic } from "../../core/ghost-glyph-diagnostic";
import { logError } from "../../core/logger";
import { toggleActivePaneMinimized } from "../../core/pane-minimize";
import { usePreviewStore } from "../../core/preview-store";
import { useSessionStore } from "../../core/session-manager";
import { formatShortcut } from "../../core/shortcuts";
import { closePaneWithWorktreeReview } from "../../core/worktree";
import { toggleBrainstorm } from "../../core/live-brainstorm";
import { getTerminal } from "../../core/terminal-registry";
import {
  isTerminalsViewShown,
  showTerminalsView,
  toggleViewMode,
} from "../../core/view-mode";
import { isVoiceInputSupported, toggleVoiceInput } from "../../core/voice-input";
import { msg } from "../../i18n";

/** Layout commands that live with the palette rather than in the toolbar
 * config: they act on the session's panes, not on the agent. */
const LAYOUT_ACTIONS: ToolbarCommand[] = [
  {
    id: "equalize-panes",
    get label() {
      return msg.core.toolbar.equalizePanes;
    },
    command: "__equalize_panes__",
    get description() {
      return msg.core.toolbar.equalizePanesDescription;
    },
  },
];

const TOGGLE_VIEW_COMMAND = "__toggle_view__";

/** Terminais ⇄ Bots: the toolbar's switch, from the keyboard. */
const VIEW_ACTION: ToolbarCommand = {
  id: "toggle-view",
  get label() {
    return msg.bots.viewSwitch.paletteLabel;
  },
  command: TOGGLE_VIEW_COMMAND,
  shortcut: VIEW_SWITCH_SHORTCUT,
  get description() {
    return msg.bots.viewSwitch.paletteDescription;
  },
};

const OPEN_PREVIEW_COMMAND = "__open_preview__";
const NEW_BROWSER_TAB_COMMAND = "__new_browser_tab__";

/** The viewer dock, beside both views. */
const PREVIEW_ACTIONS: ToolbarCommand[] = [
  {
    id: "open-preview",
    get label() {
      return msg.preview.palette.open;
    },
    command: OPEN_PREVIEW_COMMAND,
    shortcut: PREVIEW_SHORTCUT,
    get description() {
      return msg.preview.palette.openDescription;
    },
  },
  {
    id: "new-browser-tab",
    get label() {
      return msg.preview.palette.newTab;
    },
    command: NEW_BROWSER_TAB_COMMAND,
    get description() {
      return msg.preview.palette.newTabDescription;
    },
  },
];

/** Commands that make sense from the Bots view as they are. Every other one
 * acts on a terminal, so it brings the terminals back on screen first. */
const VIEW_NEUTRAL_COMMANDS = new Set([
  TOGGLE_VIEW_COMMAND,
  OPEN_PREVIEW_COMMAND,
  NEW_BROWSER_TAB_COMMAND,
  "__settings__",
  "__export_diagnostic__",
]);

/** The palette's list: the toolbar's actions with the layout ones right
 * after "Fechar terminal", next to the other pane commands, then the view
 * switch and the viewer last. */
function withLayoutActions(actions: ToolbarCommand[]): ToolbarCommand[] {
  const anchor = actions.findIndex((action) => action.command === "__close_pane__");
  if (anchor === -1) {
    return [...actions, ...LAYOUT_ACTIONS, VIEW_ACTION, ...PREVIEW_ACTIONS];
  }
  return [
    ...actions.slice(0, anchor + 1),
    ...LAYOUT_ACTIONS,
    ...actions.slice(anchor + 1),
    VIEW_ACTION,
    ...PREVIEW_ACTIONS,
  ];
}

function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex='-1'])",
    ),
  ).filter((element) => element.tabIndex >= 0);
}

function trapTabInside(event: KeyboardEvent, container: HTMLElement): void {
  if (event.key !== "Tab") {
    return;
  }

  const focusable = getFocusable(container);
  if (focusable.length === 0) {
    event.preventDefault();
    return;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;

  if (event.shiftKey) {
    if (active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus();
    }
    return;
  }

  if (active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onRenameRequest: () => void;
  onSettingsRequest: () => void;
}

export function CommandPalette({
  open,
  onClose,
  onRenameRequest,
  onSettingsRequest,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const splitActivePane = useSessionStore((state) => state.splitActivePane);
  const activePaneId = useSessionStore((state) => state.activePaneId);
  const toggleMaximizedActivePane = useSessionStore(
    (state) => state.toggleMaximizedActivePane,
  );
  const equalizeSessionLayout = useSessionStore(
    (state) => state.equalizeSessionLayout,
  );
  const activeSessionId = useSessionStore((state) => state.activeSessionId);
  const available = useMemo(
    () =>
      withLayoutActions(
        isVoiceInputSupported()
          ? PALETTE_ACTIONS
          : PALETTE_ACTIONS.filter((action) => action.command !== "__voice_input__"),
      ),
    [],
  );
  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();

    if (!normalized) {
      return available;
    }

    return available.filter(
      (action) =>
        action.label.toLowerCase().includes(normalized) ||
        action.command.toLowerCase().includes(normalized) ||
        action.description?.toLowerCase().includes(normalized),
    );
  }, [available, query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [available, query]);

  const closePalette = useCallback(() => {
    onClose();
    // From the Bots view the keyboard goes back where it was, not into a
    // terminal parked off-screen.
    if (activePaneId && isTerminalsViewShown()) {
      getTerminal(activePaneId)?.terminal.focus();
    }
  }, [activePaneId, onClose]);

  const runAction = useCallback(
    (command: string) => {
      if (!VIEW_NEUTRAL_COMMANDS.has(command)) {
        showTerminalsView();
      }
      if (command === TOGGLE_VIEW_COMMAND) {
        toggleViewMode();
      } else if (command === OPEN_PREVIEW_COMMAND) {
        usePreviewStore.getState().setOpen(true);
      } else if (command === NEW_BROWSER_TAB_COMMAND) {
        usePreviewStore.getState().newBrowserTab();
      } else if (command === "__split_vertical__") {
        splitActivePane("vertical");
      } else if (command === "__split_horizontal__") {
        splitActivePane("horizontal");
      } else if (command === "__toggle_maximize_pane__") {
        toggleMaximizedActivePane();
      } else if (command === "__toggle_minimize_pane__") {
        toggleActivePaneMinimized();
      } else if (command === "__close_pane__") {
        if (activePaneId) {
          void closePaneWithWorktreeReview(activePaneId);
        }
      } else if (command === "__equalize_panes__") {
        if (activeSessionId) {
          equalizeSessionLayout(activeSessionId);
        }
      } else if (command === "__rename_session__") {
        onRenameRequest();
      } else if (command === "__settings__") {
        onSettingsRequest();
      } else if (command === "__voice_input__") {
        if (activePaneId) {
          void toggleVoiceInput(activePaneId);
        }
      } else if (command === "__voice_brainstorm__") {
        toggleBrainstorm(activePaneId);
      } else if (command === "__export_diagnostic__") {
        void exportDiagnosticBundle();
      } else if (command === "__ghost_diagnostic__") {
        const handle = activePaneId ? getTerminal(activePaneId) : undefined;
        if (activePaneId && handle) {
          const report = runGhostGlyphDiagnostic(activePaneId, handle.terminal);
          void window.headTerminal.clipboard.writeText(report).catch((error) => {
            logError("terminal.ghost_diagnostic_copy_failed", error);
          });
        }
      } else if (command.startsWith("/")) {
        sendAgentCommand(command);
      }

      closePalette();
    },
    [
      activePaneId,
      activeSessionId,
      closePalette,
      equalizeSessionLayout,
      onRenameRequest,
      onSettingsRequest,
      splitActivePane,
      toggleMaximizedActivePane,
    ],
  );

  useEffect(() => {
    if (!open) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closePalette();
        return;
      }

      if (dialogRef.current) {
        trapTabInside(event, dialogRef.current);
      }

      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIndex((current) =>
          filtered.length === 0 ? 0 : (current + 1) % filtered.length,
        );
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIndex((current) =>
          filtered.length === 0
            ? 0
            : (current - 1 + filtered.length) % filtered.length,
        );
        return;
      }

      if (event.key === "Enter" && filtered[selectedIndex]) {
        event.preventDefault();
        runAction(filtered[selectedIndex].command);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closePalette, filtered, open, runAction, selectedIndex]);

  if (!open) {
    return null;
  }

  return (
    <div className="command-palette-backdrop" onClick={closePalette}>
      <div
        ref={dialogRef}
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label={msg.app.palette.ariaLabel}
        onClick={(event) => event.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="command-palette__input"
          placeholder={msg.app.palette.placeholder}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />

        <ul className="command-palette__list">
          {filtered.length === 0 && (
            <li className="command-palette__empty">{msg.app.palette.empty}</li>
          )}
          {filtered.map((action, index) => (
            <li key={action.id}>
              <button
                type="button"
                className={
                  index === selectedIndex
                    ? "command-palette__item command-palette__item--selected"
                    : "command-palette__item"
                }
                onClick={() => runAction(action.command)}
                onMouseEnter={() => setSelectedIndex(index)}
              >
                <span className="command-palette__label">{action.label}</span>
                {action.shortcut && (
                  <span className="command-palette__shortcut">
                    {formatShortcut(action.shortcut)}
                  </span>
                )}
                {action.description && (
                  <span className="command-palette__description">
                    {action.description}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
