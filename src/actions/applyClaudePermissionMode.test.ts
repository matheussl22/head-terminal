import { beforeEach, describe, expect, it, vi } from "vitest";

import { confirmInApp } from "../core/confirm-dialog";
import { collectPaneIds, findPaneNode } from "../core/session-layout";
import {
  createEmptySession,
  createPaneRuntime,
  resolvePaneClaudeBypass,
  useSessionStore,
  type PaneRuntime,
} from "../core/session-manager";
import {
  applyClaudePermissionModeToOpenPanes,
  togglePaneClaudeBypass,
} from "./applyClaudePermissionMode";

vi.mock("../core/confirm-dialog", () => ({
  confirmInApp: vi.fn(async () => true),
}));

describe("Claude permission mode per terminal", () => {
  let first: string;
  let second: string;

  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.mocked(confirmInApp).mockClear();
    useSessionStore.setState(useSessionStore.getInitialState(), true);

    const created = createEmptySession({
      id: "s",
      title: "s",
      cwd: "C:\\repo",
      agentProfileId: "claude",
    });
    useSessionStore.getState().addSession(created);
    [first] = collectPaneIds(created.layout);
    useSessionStore.getState().setActivePaneId(first);
    useSessionStore.getState().splitActivePane("vertical");
    [, second] = collectPaneIds(useSessionStore.getState().sessions[0].layout);

    // Both running, idle, each on a conversation of its own, started
    // without "permissão total".
    useSessionStore.setState({
      spawnedSessionIds: { s: true },
      paneResumeAnchors: { [first]: "conv-1", [second]: "conv-2" },
    });
    setRuntime(first, { activity: "idle", claudeBypass: false });
    setRuntime(second, { activity: "idle", claudeBypass: false });
  });

  function setRuntime(paneId: string, patch: Partial<PaneRuntime>) {
    useSessionStore.setState((state) => ({
      paneRuntime: {
        ...state.paneRuntime,
        [paneId]: { ...(state.paneRuntime[paneId] ?? createPaneRuntime()), ...patch },
      },
    }));
  }

  function restartKey(paneId: string): number {
    return useSessionStore.getState().paneRestartKeys[paneId] ?? 0;
  }

  function ownPick(paneId: string): boolean | undefined {
    return findPaneNode(useSessionStore.getState().sessions[0].layout, paneId)
      ?.claudeBypassPermissions;
  }

  it("turns it on for one terminal and resumes that terminal on its conversation", () => {
    togglePaneClaudeBypass(first);

    const state = useSessionStore.getState();
    expect(ownPick(first)).toBe(true);
    expect(resolvePaneClaudeBypass(state, first)).toBe(true);
    expect(resolvePaneClaudeBypass(state, second)).toBe(false);
    expect(restartKey(first)).toBe(1);
    expect(state.paneResumeSessionIds[first]).toBe("conv-1");
    expect(restartKey(second)).toBe(0);
  });

  it("waits for a working terminal to finish its turn", () => {
    setRuntime(first, { activity: "working" });

    togglePaneClaudeBypass(first);
    expect(restartKey(first)).toBe(0);

    useSessionStore.getState().updatePaneActivity(first, "idle");
    expect(restartKey(first)).toBe(1);
  });

  it("doesn't restart at all when flipped back before the turn ends", () => {
    setRuntime(first, { activity: "working" });

    togglePaneClaudeBypass(first);
    togglePaneClaudeBypass(first);
    useSessionStore.getState().updatePaneActivity(first, "idle");

    expect(restartKey(first)).toBe(0);
    expect(ownPick(first)).toBeUndefined();
  });

  it("goes back to following Settings when the pick matches it", () => {
    useSessionStore.getState().setClaudeBypassDefault(true);

    togglePaneClaudeBypass(first);
    expect(ownPick(first)).toBe(false);

    togglePaneClaudeBypass(first);
    expect(ownPick(first)).toBeUndefined();
    expect(resolvePaneClaudeBypass(useSessionStore.getState(), first)).toBe(true);
  });

  it("leaves a terminal whose Claude fell back to the shell running", () => {
    setRuntime(first, { activity: "agent_fallback" });

    togglePaneClaudeBypass(first);

    expect(ownPick(first)).toBe(true);
    expect(restartKey(first)).toBe(0);
  });

  it("restarts, after a Settings change, only the terminals it changed", async () => {
    // Settings had it on; `first` turned it off on its own.
    useSessionStore.getState().setClaudeBypassDefault(true);
    useSessionStore.getState().setPaneClaudeBypass(first, false);
    setRuntime(second, { claudeBypass: true });

    // Off in Settings: `first` already runs without it.
    useSessionStore.getState().setClaudeBypassDefault(false);
    await applyClaudePermissionModeToOpenPanes();
    expect(vi.mocked(confirmInApp).mock.calls[0][0].message).toContain("1 sessão");
    expect(restartKey(first)).toBe(0);
    expect(restartKey(second)).toBe(1);

    // Back on: `first` keeps its own pick.
    setRuntime(second, { claudeBypass: false });
    useSessionStore.getState().setClaudeBypassDefault(true);
    await applyClaudePermissionModeToOpenPanes();
    expect(restartKey(first)).toBe(0);
    expect(restartKey(second)).toBe(2);
  });
});
