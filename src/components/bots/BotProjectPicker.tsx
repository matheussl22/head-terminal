import { useEffect, useRef, useState } from "react";

import {
  botsErrorMessage,
  isProjectWorking,
  selectProjectTeam,
  useBotsStore,
} from "../../core/bots-store";
import { confirmInApp } from "../../core/confirm-dialog";
import { logEvent } from "../../core/logger";
import { msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import type { BotProject, BotsState } from "../../types/bots";
import {
  IconCheck,
  IconChevronDown,
  IconFolder,
  IconFolderOpen,
  IconTrash,
} from "../ui/Icons";

/**
 * "Abrir pasta…": the folder dialog, then main opens the folder as a project
 * and it comes on screen. Resolves with main's message when that fails (a
 * folder that vanished), null otherwise — cancelling the dialog included.
 */
export async function pickAndOpenProject(defaultPath?: string): Promise<string | null> {
  try {
    const path = await window.headTerminal.system.selectDirectory(defaultPath);
    if (!path) {
      return null;
    }
    await useBotsStore.getState().addProject(path);
    return null;
  } catch (error) {
    const message = botsErrorMessage(error);
    logEvent("warn", "bots.open_project_failed", { message });
    return message;
  }
}

function WorkingDot({ title }: { title: string }) {
  return <span className="bots-project-dot" title={title} aria-label={title} />;
}

/**
 * The project on screen, at the top of the bot tree. A project is a folder:
 * the list switches between the ones opened, opens another, and forgets one
 * (its team goes, the folder stays). A dot marks the projects with a bot at
 * work, the one on screen included.
 */
export function BotProjectPicker({
  state,
  activeProjectPath,
}: {
  state: BotsState;
  activeProjectPath: string | null;
}) {
  useLocale();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const active = state.projects.find((project) => project.path === activeProjectPath);
  const otherWorking = state.projects.some(
    (project) => project.path !== activeProjectPath && isProjectWorking(state, project.path),
  );

  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    // Capture: Esc closes the list only, not the settings panel too.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const choose = (project: BotProject) => {
    useBotsStore.getState().selectProject(project.path);
    setOpen(false);
    setError(null);
  };

  const openFolder = async () => {
    setOpen(false);
    setError(await pickAndOpenProject(activeProjectPath ?? undefined));
  };

  const remove = async (project: BotProject) => {
    // Closed first: the confirmation owns the keyboard while it is up.
    setOpen(false);
    const ok = await confirmInApp({
      title: msg.bots.projects.removeTitle(project.name),
      message: msg.bots.projects.removeMessage(selectProjectTeam(state, project.path).length),
      detail: project.path,
      confirmLabel: msg.bots.projects.removeConfirm,
      cancelLabel: msg.bots.editor.cancel,
      danger: true,
    });
    if (!ok) {
      return;
    }
    try {
      await useBotsStore.getState().removeProject(project.path);
      setError(null);
    } catch (removeError) {
      setError(botsErrorMessage(removeError));
    }
  };

  return (
    <div ref={rootRef} className="bots-project-picker">
      <span className="bots-section-label">{msg.bots.projects.label}</span>
      <button
        ref={triggerRef}
        type="button"
        className="bots-project-picker__trigger"
        data-testid="project-picker"
        aria-haspopup="true"
        aria-expanded={open}
        title={active?.path}
        onClick={() => setOpen((value) => !value)}
      >
        <IconFolder size={13} />
        <span className="bots-project-picker__name">
          {active?.name ?? msg.bots.projects.none}
        </span>
        {otherWorking && <WorkingDot title={msg.bots.projects.otherWorking} />}
        <IconChevronDown size={12} className="bots-project-picker__chevron" />
      </button>
      {error && <span className="bot-inline-error">{error}</span>}

      {open && (
        <div className="bots-project-menu" aria-label={msg.bots.projects.label}>
          <ul className="bots-project-menu__list">
            {state.projects.map((project) => {
              const selected = project.path === activeProjectPath;
              return (
                <li
                  key={project.path}
                  className={`bots-project-menu__item${
                    selected ? " bots-project-menu__item--active" : ""
                  }`}
                >
                  <button
                    type="button"
                    className="bots-project-menu__select"
                    data-testid="project-option"
                    data-path={project.path}
                    aria-current={selected ? "true" : undefined}
                    title={project.path}
                    onClick={() => choose(project)}
                  >
                    <span className="bots-project-menu__check">
                      {selected && <IconCheck size={12} />}
                    </span>
                    <span className="bots-project-menu__text">
                      <span className="bots-project-menu__name">{project.name}</span>
                      <span className="bots-project-menu__path">{project.path}</span>
                    </span>
                    {isProjectWorking(state, project.path) && (
                      <WorkingDot title={msg.bots.projects.working} />
                    )}
                  </button>
                  <button
                    type="button"
                    className="bot-icon-button bot-icon-button--danger"
                    title={msg.bots.projects.remove}
                    aria-label={`${msg.bots.projects.remove}: ${project.name}`}
                    onClick={() => void remove(project)}
                  >
                    <IconTrash size={12} />
                  </button>
                </li>
              );
            })}
          </ul>
          <button
            type="button"
            className="bots-project-menu__open"
            data-testid="project-open"
            onClick={() => void openFolder()}
          >
            <IconFolderOpen size={13} />
            <span>{msg.bots.projects.openFolder}</span>
          </button>
        </div>
      )}
    </div>
  );
}
