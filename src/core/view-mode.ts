import { create } from "zustand";

/**
 * Which of the app's two faces is on screen: the terminals (sessions, panes)
 * or the bots (a master's chat and its team). Both stay mounted — the
 * terminals are only parked off-screen (see AppShell) — so switching is a
 * visibility flip, never a remount or a resize of any pty.
 *
 * Kept free of other stores on purpose: session-manager, pane-minimize and
 * the notification hook read it, and it must not import them back.
 */
export type ViewMode = "terminals" | "bots";

export const VIEW_MODE_STORAGE_KEY = "head-terminal.view-mode";

// localStorage is absent in node test runs, and may throw when the profile
// is read-only; either way the app opens on the terminals.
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
    // Not remembering the view is harmless.
  }
}

export function loadViewMode(): ViewMode {
  return storageGet(VIEW_MODE_STORAGE_KEY) === "bots" ? "bots" : "terminals";
}

interface ViewModeState {
  mode: ViewMode;
  setMode: (mode: ViewMode) => void;
}

export const useViewModeStore = create<ViewModeState>((set, get) => ({
  mode: loadViewMode(),
  setMode: (mode) => {
    if (get().mode === mode) {
      return;
    }
    storageSet(VIEW_MODE_STORAGE_KEY, mode);
    set({ mode });
  },
}));

/** Anything that asks for a terminal — a toolbar chip, a notification
 * click, a pane command from the palette — comes back here first. */
export function showTerminalsView(): void {
  useViewModeStore.getState().setMode("terminals");
}

export function toggleViewMode(): void {
  const { mode, setMode } = useViewModeStore.getState();
  setMode(mode === "bots" ? "terminals" : "bots");
}

/** The terminals are what the user is looking at (not parked behind Bots). */
export function isTerminalsViewShown(): boolean {
  return useViewModeStore.getState().mode === "terminals";
}
