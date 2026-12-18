import { memo, useEffect, useRef, useState } from "react";

import { openLoginTerminal } from "../../core/bots-login";
import { botsErrorMessage, useBotsStore } from "../../core/bots-store";
import { logEvent } from "../../core/logger";
import { openPreview } from "../../core/preview-store";
import { getLocale, msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import type { BotFileOutput, BotFilePreview, BotTask } from "../../types/bots";
import {
  IconAudio,
  IconClose,
  IconFile,
  IconFolderOpen,
  IconImage,
  IconRoutine,
} from "../ui/Icons";
import { ActivityLine, useNow } from "./BotActivity";
import { BotEngineIcon } from "./BotEngineIcon";
import { fileBaseName, formatTaskDuration, taskElapsedMs } from "./chat-items";
import { Markdown } from "./Markdown";

function botsApi() {
  return window.headTerminal.bots;
}

/** Revealing goes through main, which only touches files some task
 * produced. A failure is logged and shown on the file's row. */
async function revealFile(path: string): Promise<string | null> {
  try {
    await botsApi().revealPath(path);
    return null;
  } catch (error) {
    const message = botsErrorMessage(error);
    logEvent("warn", "bots.file_action_failed", { action: "reveal", message });
    return message;
  }
}

/** A bot's file opens in the viewer dock, beside the chat — its own viewer
 * for images, video, sound, text and 3D models, and a card saying why for
 * anything else; never the system's app. */
function openInViewer(path: string): void {
  openPreview({ kind: "file", path }, { pinnedFromBot: true });
}

/**
 * Loads the file's inline preview once it scrolls into view: a long chat
 * full of textures must not read every PNG up front, and a hidden Bots view
 * (parked off-screen) reads nothing at all.
 */
function useFilePreview(file: BotFileOutput, version: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [preview, setPreview] = useState<BotFilePreview | null | undefined>(undefined);

  useEffect(() => {
    const element = ref.current;
    if (!element || visible) {
      return;
    }
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible || file.kind === "other") {
      return;
    }
    let cancelled = false;
    setPreview(undefined);
    botsApi()
      .readPreview(file.path)
      .then((result) => {
        if (!cancelled) {
          setPreview(result);
        }
      })
      .catch((error: unknown) => {
        logEvent("warn", "bots.preview_failed", { message: botsErrorMessage(error) });
        if (!cancelled) {
          setPreview(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [file.kind, file.path, version, visible]);

  return { ref, preview };
}

/**
 * A file a bot produced — by a task or a direct turn of its chat: an image
 * as a thumbnail, audio as a player, anything else as its name; each opens
 * in the viewer dock or shows in its folder. `version` changes when the
 * same path may hold new bytes (a task that finished again), so the preview
 * is read anew.
 */
export function BotFile({
  file,
  version,
  compact = false,
}: {
  file: BotFileOutput;
  version: number;
  /** A task card in the master's chat: small thumbnails, the name only. */
  compact?: boolean;
}) {
  const { ref, preview } = useFilePreview(file, version);
  const [error, setError] = useState<string | null>(null);
  // A player that can't load (the page's content policy may not allow
  // inline media) gives way to the file row, which opens it in the viewer.
  const [playerFailed, setPlayerFailed] = useState(false);
  const name = fileBaseName(file.path);
  const reveal = () => {
    void revealFile(file.path).then(setError);
  };
  const open = () => {
    setError(null);
    openInViewer(file.path);
  };

  const icon =
    file.kind === "image" ? (
      <IconImage size={13} />
    ) : file.kind === "audio" ? (
      <IconAudio size={13} />
    ) : (
      <IconFile size={13} />
    );

  return (
    <div
      ref={ref}
      className={`bot-file bot-file--${file.kind}${compact ? " bot-file--compact" : ""}`}
      data-testid="chat-file"
      data-kind={file.kind}
    >
      {file.kind === "image" && (
        <button
          type="button"
          className="bot-file__thumb"
          data-testid="chat-file-open"
          title={file.path}
          onClick={open}
        >
          {preview ? (
            <img src={preview.dataUrl} alt={name} draggable={false} />
          ) : (
            <span className="bot-file__placeholder">
              {preview === null ? msg.bots.task.noPreview : <IconImage size={18} />}
            </span>
          )}
        </button>
      )}
      {file.kind === "audio" && preview && !playerFailed && (
        <audio
          className="bot-file__audio"
          controls
          preload="metadata"
          src={preview.dataUrl}
          onError={() => setPlayerFailed(true)}
        />
      )}
      <div className="bot-file__row">
        <button
          type="button"
          className="bot-file__name"
          data-testid="chat-file-name"
          title={file.path}
          // The viewer, whatever the kind: it shows what it can and says why
          // for the rest — a file is never run by whatever the system
          // associates with it.
          onClick={open}
        >
          {icon}
          <span>{name}</span>
        </button>
        <button
          type="button"
          className="bot-icon-button"
          title={msg.bots.task.reveal}
          aria-label={msg.bots.task.reveal}
          onClick={reveal}
        >
          <IconFolderOpen size={13} />
        </button>
      </div>
      {error && <span className="bot-inline-error">{error}</span>}
    </div>
  );
}

function formatCost(usd: number): string {
  return usd.toLocaleString(getLocale(), {
    minimumFractionDigits: 2,
    maximumFractionDigits: usd < 0.01 ? 4 : 2,
  });
}

/** What a task card says while the task runs, or after: its newest step,
 * else what it was asked. */
export function lastTaskAction(task: Pick<BotTask, "steps" | "task" | "status">): string {
  const step = task.steps[task.steps.length - 1];
  if (step) {
    return step;
  }
  return task.status === "running" ? msg.bots.task.starting : task.task;
}

/** Long enough to fold: more than a few lines' worth, or several lines. */
function isLongText(text: string): boolean {
  return text.length > 180 || text.split("\n").length > 3;
}

function TaskStatus({ task, now }: { task: BotTask; now: number }) {
  return (
    <span className={`bot-task__status bot-task__status--${task.status}`}>
      {msg.bots.task.status[task.status]}
      <span className="bot-task__elapsed">{formatTaskDuration(taskElapsedMs(task, now))}</span>
    </span>
  );
}

/** The task's own account lost its login: the terminal to log in again. */
function TaskLogin({ task }: { task: BotTask }) {
  if (task.status !== "error" || !task.authRequired) {
    return null;
  }
  return (
    <div className="bot-login">
      <p className="bot-login__hint">{msg.bots.login.taskHint}</p>
      <div className="bot-login__actions">
        <button
          type="button"
          className="bots-button bots-button--primary"
          onClick={() => {
            const auth = task.authRequired;
            if (!auth) return;
            const master = useBotsStore
              .getState()
              .state?.bots.find((bot) => bot.id === task.masterId);
            openLoginTerminal(auth, master?.cwd);
          }}
        >
          {msg.bots.login.open}
        </button>
      </div>
    </div>
  );
}

/** What the task card's log already shows in the child's chat, so the
 * header does not show it twice. */
export interface TaskShownInLog {
  files: boolean;
  result: boolean;
  error: boolean;
}

/**
 * One delegation, in either chat that shows it:
 * - `compact`, the master's chat — the surface view: who, how long, the last
 *   thing it did, the result folded and the files as thumbnails; the bot's
 *   name opens its own chat, where the work is followed step by step.
 * - `header`, the child's chat — "Tarefa de Master" (or "Rotina · X") over
 *   the work itself:
 *   the task (folded when long), its status and clock, and what the log
 *   under it does not already show.
 */
export const BotTaskCard = memo(function BotTaskCard({
  task,
  variant,
  masterName = "",
  shownInLog,
}: {
  task: BotTask;
  variant: "compact" | "header";
  /** `header`: whose task it is. */
  masterName?: string;
  /** `header`: what the task's items in the chat already show. */
  shownInLog?: TaskShownInLog;
}) {
  useLocale();
  const [expanded, setExpanded] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const running = task.status === "running";
  const now = useNow(running);
  // A routine's run is told by the routine's name.
  const routineTitle = useBotsStore((store) =>
    task.scheduleId ? store.state?.schedules?.find((item) => item.id === task.scheduleId)?.title : undefined,
  );

  const cancel = async () => {
    setCancelling(true);
    setCancelError(null);
    try {
      await useBotsStore.getState().cancelTask(task.id);
    } catch (error) {
      setCancelError(botsErrorMessage(error));
    } finally {
      setCancelling(false);
    }
  };

  const cancelButton = running && (
    <button
      type="button"
      className="bot-icon-button bot-icon-button--danger"
      title={msg.bots.task.cancel}
      aria-label={msg.bots.task.cancel}
      disabled={cancelling}
      onClick={() => void cancel()}
    >
      <IconClose size={12} />
    </button>
  );

  const common = {
    "data-testid": "task-card",
    "data-task-id": task.id,
    "data-status": task.status,
    "data-bot-name": task.botName,
    "data-variant": variant,
  };

  if (variant === "header") {
    const shown = shownInLog ?? { files: false, result: false, error: false };
    const foldable = isLongText(task.task);
    return (
      <article {...common} className={`bot-task bot-task--header bot-task--${task.status}`}>
        <header className="bot-task__header">
          <span className="bot-task__title">
            {routineTitle ? (
              <>
                <IconRoutine size={12} />
                {msg.bots.task.routine(routineTitle)}
              </>
            ) : (
              msg.bots.task.fromMaster(masterName)
            )}
          </span>
          <TaskStatus task={task} now={now} />
          {cancelButton}
        </header>
        {/* What it is doing this second — thinking between two steps can
            take minutes, and the log under shows nothing meanwhile. */}
        {running && (
          <ActivityLine
            text={task.activity?.text ?? msg.bots.chat.working}
            since={task.activity?.since ?? task.startedAt}
            testId="task-activity"
          />
        )}
        <p
          className={`bot-task__text${
            foldable && !expanded ? " bot-task__text--clamped" : ""
          }`}
        >
          {task.task}
        </p>
        {foldable && (
          <button
            type="button"
            className="bot-link-button bot-task__fold"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? msg.bots.task.seeLess : msg.bots.task.seeMore}
          </button>
        )}
        {task.outputPath && (
          <span className="bot-task__output" title={task.outputPath}>
            {msg.bots.task.savesTo(task.outputPath)}
          </span>
        )}
        {!shown.result && task.result && (
          <div className="bot-task__result" aria-label={msg.bots.task.result}>
            <Markdown text={task.result} />
          </div>
        )}
        {!shown.error && task.error && <p className="bot-task__error">{task.error}</p>}
        <TaskLogin task={task} />
        {cancelError && <p className="bot-task__error">{cancelError}</p>}
        {!shown.files && task.files.length > 0 && (
          <div className="bot-task__files">
            {task.files.map((file) => (
              <BotFile key={file.path} file={file} version={task.finishedAt ?? 0} />
            ))}
          </div>
        )}
      </article>
    );
  }

  const last = lastTaskAction(task);
  return (
    <article {...common} className={`bot-task bot-task--compact bot-task--${task.status}`}>
      <header className="bot-task__header">
        <span className="bot-task__engine">
          <BotEngineIcon engine={task.engine} size={12} />
        </span>
        <button
          type="button"
          className="bot-task__bot"
          data-testid="task-card-bot"
          title={msg.bots.task.openBotChat(task.botName)}
          onClick={() => useBotsStore.getState().selectBot(task.botId)}
        >
          {task.botName}
        </button>
        {routineTitle && (
          <span className="bot-task__routine" title={msg.bots.task.routine(routineTitle)}>
            <IconRoutine size={11} />
            <span>{routineTitle}</span>
          </span>
        )}
        <TaskStatus task={task} now={now} />
        {cancelButton}
      </header>
      {running && task.activity ? (
        <ActivityLine
          text={task.activity.text}
          since={task.activity.since}
          testId="task-activity"
        />
      ) : (
        <p className="bot-task__last" title={last}>
          {last}
        </p>
      )}
      {task.result && (
        <>
          <div
            className={`bot-task__result${expanded ? "" : " bot-task__result--clamped"}`}
            aria-label={msg.bots.task.result}
          >
            <Markdown text={task.result} />
          </div>
          <button
            type="button"
            className="bot-link-button bot-task__fold"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? msg.bots.task.seeLess : msg.bots.task.seeMore}
          </button>
        </>
      )}
      {task.error && <p className="bot-task__error">{task.error}</p>}
      <TaskLogin task={task} />
      {cancelError && <p className="bot-task__error">{cancelError}</p>}
      {task.files.length > 0 && (
        <div className="bot-task__files bot-task__files--compact">
          {task.files.map((file) => (
            <BotFile key={file.path} file={file} version={task.finishedAt ?? 0} compact />
          ))}
        </div>
      )}
      {typeof task.costUsd === "number" && task.costUsd > 0 && (
        <footer className="bot-task__footer">
          <span className="bot-task__cost">{msg.bots.task.cost(formatCost(task.costUsd))}</span>
        </footer>
      )}
    </article>
  );
});
