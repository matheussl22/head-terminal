import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";

import { PREVIEW_SHORTCUT, VOICE_SHORTCUT } from "../../config/toolbar";
import { liveWorkOf, runningTeamTasks } from "../../core/bots-live";
import { openLoginTerminal } from "../../core/bots-login";
import {
  botsErrorMessage,
  findBot,
  isMasterBot,
  modelCatalogKey,
  projectOfBot,
  selectBotSchedules,
  selectChildren,
  useBotsStore,
} from "../../core/bots-store";
import { confirmInApp } from "../../core/confirm-dialog";
import { usePreviewStore } from "../../core/preview-store";
import { formatShortcut } from "../../core/shortcuts";
import { msg } from "../../i18n";
import { useLocale } from "../../i18n/react";
import {
  BOT_MESSAGE_MAX_LENGTH,
  type BotAccountsInfo,
  type BotChatItem,
  type BotConfig,
  type BotModelCatalog,
  type BotsState,
} from "../../types/bots";
import {
  IconChevronRight,
  IconCommandLine,
  IconFolder,
  IconGallery,
  IconMic,
  IconNewConversation,
  IconQuick,
  IconRoutine,
  IconSend,
  IconSettings,
  IconStop,
  IconThought,
  IconViewer,
  IconWarning,
} from "../ui/Icons";
import { botAccountLabel, needsCodexLogin, type ClaudeProfileRef } from "./bot-accounts";
import { botModelSummary, modelLabel } from "./bot-models";
import { BotEngineIcon } from "./BotEngineIcon";
import { BotLive, plainThought, TeamLive } from "./BotLive";
import { BotUsageChip } from "./BotsUsage";
import { BotFile, BotTaskCard, type TaskShownInLog } from "./BotTaskCard";
import {
  buildChatBlocks,
  chatRowKey,
  itemTaskId,
  shortFolder,
  type ChatRow,
  type ThoughtItem,
} from "./chat-items";
import { Markdown } from "./Markdown";
import { modelChoiceLabel, ModelPicker, type ModelChoice } from "./ModelPicker";
import { appendTranscript, useComposerVoice } from "./useComposerVoice";

/** Within this many pixels of the end, the list follows new content. */
const STICK_TO_BOTTOM_PX = 80;
const COMPOSER_MAX_HEIGHT_PX = 200;

type StepItem = Extract<BotChatItem, { kind: "step" }>;

/** The chat-item attributes the E2E reads: every item rendered, its kind,
 * the task it belongs to, and whether a message still waits in the queue. */
function itemAttributes(item: BotChatItem) {
  return {
    "data-testid": "chat-item",
    "data-kind": item.kind,
    "data-task-id": item.kind === "delegation" ? item.taskId : itemTaskId(item),
    "data-pending": item.kind === "user" ? String(Boolean(item.pending)) : undefined,
  };
}

/** A run of the bot's own steps: one dim line ("3 passos · Lendo b.ts")
 * that unfolds. Each step stays an element of its own, hidden while folded. */
function StepsRow({ steps }: { steps: StepItem[] }) {
  const [open, setOpen] = useState(false);
  const last = steps[steps.length - 1];
  if (steps.length === 1) {
    return (
      <div className="bot-steps">
        <span className="bot-steps__line" {...itemAttributes(last)}>
          {last.text}
        </span>
      </div>
    );
  }
  return (
    <div className={`bot-steps${open ? " bot-steps--open" : ""}`}>
      <button
        type="button"
        className="bot-steps__toggle"
        aria-expanded={open}
        title={open ? msg.bots.chat.hideSteps : msg.bots.chat.showSteps}
        onClick={() => setOpen((value) => !value)}
      >
        <IconChevronRight size={11} className="bot-steps__chevron" />
        <span className="bot-steps__count">{msg.bots.chat.steps(steps.length)}</span>
        {!open && <span className="bot-steps__line">{last.text}</span>}
      </button>
      <ol className="bot-steps__list" hidden={!open}>
        {steps.map((step) => (
          <li key={step.id} {...itemAttributes(step)}>
            {step.text}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Whether a thought just came in: it slides into the log, so the thinking
 * that left the live panel lands somewhere the eye can follow. */
const FRESH_MS = 4000;

/** One stretch of thinking: a dim line, two lines at most, the whole of it
 * (with its Markdown) a click away. */
function ThoughtLine({ thought }: { thought: ThoughtItem }) {
  const [open, setOpen] = useState(false);
  const fresh = Date.now() - thought.at < FRESH_MS;
  return (
    <div
      {...itemAttributes(thought)}
      className={`bot-thought${open ? " bot-thought--open" : ""}${fresh ? " bot-thought--fresh" : ""}`}
      lang="en"
    >
      <IconThought size={12} className="bot-thought__icon" />
      {open ? (
        <div className="bot-thought__full">
          <Markdown text={thought.text} />
          <button
            type="button"
            className="bot-link-button bot-thought__less"
            aria-expanded
            onClick={() => setOpen(false)}
          >
            {msg.bots.thought.collapse}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="bot-thought__text"
          title={msg.bots.thought.expand}
          aria-expanded={false}
          onClick={() => setOpen(true)}
        >
          {plainThought(thought.text).replace(/\s+/gu, " ")}
        </button>
      )}
    </div>
  );
}

/** A run of thoughts: "3 pensamentos" and the newest, unfolding to all. */
function ThoughtsRow({ thoughts }: { thoughts: ThoughtItem[] }) {
  const [open, setOpen] = useState(false);
  if (thoughts.length === 1) {
    return <ThoughtLine thought={thoughts[0]} />;
  }
  const last = thoughts[thoughts.length - 1];
  return (
    <div className={`bot-thoughts${open ? " bot-thoughts--open" : ""}`}>
      <button
        type="button"
        className="bot-steps__toggle bot-thoughts__toggle"
        aria-expanded={open}
        title={open ? msg.bots.thought.hide : msg.bots.thought.show}
        onClick={() => setOpen((value) => !value)}
      >
        <IconChevronRight size={11} className="bot-steps__chevron" />
        <IconThought size={12} />
        <span className="bot-steps__count">{msg.bots.thought.count(thoughts.length)}</span>
        {!open && (
          <span className="bot-steps__line" lang="en">
            {plainThought(last.text).replace(/\s+/gu, " ")}
          </span>
        )}
      </button>
      <div className="bot-thoughts__list" hidden={!open}>
        {thoughts.map((thought) => (
          <ThoughtLine key={thought.id} thought={thought} />
        ))}
      </div>
    </div>
  );
}

/** Lines of a command's output shown before "ver tudo". */
const OUTPUT_TAIL_LINES = 6;

/** Colour codes a CLI may leave in its output. */
const ANSI = new RegExp(String.raw`\u001b\[[0-9;?]*[A-Za-z]`, "gu");

/** The end of a command's output, like a small terminal: what ran, how it
 * ended, the last lines — all of them on request. */
function OutputItem({ item }: { item: Extract<BotChatItem, { kind: "output" }> }) {
  const [open, setOpen] = useState(false);
  const lines = item.text.replace(ANSI, "").replace(/\s+$/u, "").split(/\r?\n/u);
  const hidden = Math.max(0, lines.length - OUTPUT_TAIL_LINES);
  const shown = open ? lines : lines.slice(-OUTPUT_TAIL_LINES);
  const code = typeof item.exitCode === "number" ? item.exitCode : null;
  return (
    <div
      {...itemAttributes(item)}
      className={`bot-output${open ? " bot-output--open" : ""}`}
      data-exit-code={code ?? undefined}
    >
      <div className="bot-output__head">
        <IconCommandLine size={12} />
        <code className="bot-output__label" title={item.label}>
          {item.label ?? msg.bots.output.title}
        </code>
        {code !== null && (
          <span
            className={`bot-output__exit bot-output__exit--${code === 0 ? "ok" : "fail"}`}
            title={msg.bots.output.exitHint(code)}
          >
            {msg.bots.output.exit(code)}
          </span>
        )}
      </div>
      <pre className="bot-output__body">{shown.join("\n")}</pre>
      {hidden > 0 && (
        <button
          type="button"
          className="bot-link-button bot-output__more"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? msg.bots.output.less : msg.bots.output.more(hidden)}
        </button>
      )}
    </div>
  );
}

/** Under a login failure of the bot's own account: open the terminal to log
 * in (it also opened by itself), then send the same message again. */
function LoginActions({
  item,
  state,
}: {
  item: Extract<BotChatItem, { kind: "error" }>;
  state: BotsState;
}) {
  const send = useBotsStore((store) => store.send);
  const [error, setError] = useState<string | null>(null);
  const conversation = Object.values(state.conversations).find((candidate) =>
    candidate.items.some((entry) => entry.id === item.id),
  );
  const bot = findBot(state, conversation?.botId ?? null);
  if (!item.auth || !conversation || !bot) {
    return null;
  }
  const auth = item.auth;
  const index = conversation.items.findIndex((entry) => entry.id === item.id);
  const lastAsk = conversation.items
    .slice(0, index)
    .reverse()
    .find((entry): entry is Extract<BotChatItem, { kind: "user" }> => entry.kind === "user");
  return (
    <div className="bot-login">
      <p className="bot-login__hint">{msg.bots.login.hint}</p>
      <div className="bot-login__actions">
        <button
          type="button"
          className="bots-button bots-button--primary"
          onClick={() => openLoginTerminal(auth, projectOfBot(state, bot) ?? undefined)}
        >
          {msg.bots.login.open}
        </button>
        {lastAsk && (
          <button
            type="button"
            className="bots-button"
            disabled={conversation.running}
            onClick={() => {
              setError(null);
              send(bot.id, lastAsk.text).catch((reason: unknown) =>
                setError(botsErrorMessage(reason)),
              );
            }}
          >
            {msg.bots.login.retry}
          </button>
        )}
      </div>
      {error && <p className="bot-login__error">{error}</p>}
    </div>
  );
}

/** The viewer beside the chat: "Arquivos" opens the project's files in it,
 * "Visualizador" shows or hides it — the toolbar's button, where the eyes
 * already are. */
function ViewerButtons() {
  const open = usePreviewStore((store) => store.open);
  return (
    <>
      <button
        type="button"
        className="bots-button bots-button--ghost"
        data-testid="bot-preview-gallery"
        title={msg.preview.bots.galleryHint}
        onClick={() => usePreviewStore.getState().openGallery()}
      >
        <IconGallery size={13} />
        <span className="bots-button__label">{msg.preview.bots.gallery}</span>
      </button>
      <button
        type="button"
        className={`bots-button bots-button--ghost${open ? " bots-button--on" : ""}`}
        data-testid="bot-preview-toggle"
        title={msg.preview.bots.toggleHint(formatShortcut(PREVIEW_SHORTCUT))}
        aria-pressed={open}
        onClick={() => usePreviewStore.getState().toggle()}
      >
        <IconViewer size={13} />
        <span className="bots-button__label">{msg.preview.bots.toggle}</span>
      </button>
    </>
  );
}

const ChatRowView = memo(function ChatRowView({
  item,
  state,
}: {
  item: Exclude<BotChatItem, StepItem>;
  state: BotsState;
}) {
  const attributes = itemAttributes(item);
  switch (item.kind) {
    case "user":
      return (
        <div
          {...attributes}
          className={`bot-msg bot-msg--user${item.pending ? " bot-msg--pending" : ""}`}
        >
          {item.pending && (
            <span className="bot-msg__queued" title={msg.bots.chat.queuedHint}>
              {msg.bots.chat.queued}
            </span>
          )}
          <div className="bot-msg__bubble">{item.text}</div>
        </div>
      );
    case "assistant":
      return (
        <div
          {...attributes}
          className={`bot-msg bot-msg--assistant${item.lane === "quick" ? " bot-msg--quick" : ""}`}
          data-lane={item.lane}
        >
          {item.lane === "quick" && (
            <span className="bot-msg__lane" title={msg.bots.chat.quickHint}>
              <IconQuick size={10} />
              {msg.bots.chat.quickTag}
            </span>
          )}
          <Markdown text={item.text} />
        </div>
      );
    case "files":
      return (
        <div {...attributes} className="bot-msg bot-msg--files">
          <div className="bot-task__files">
            {item.files.map((file) => (
              <BotFile key={file.path} file={file} version={item.at} />
            ))}
          </div>
        </div>
      );
    case "delegation": {
      // A master's chat: the surface view of the task. (A child's chat
      // draws its tasks as blocks, see TaskBlock.)
      const task = state.tasks[item.taskId];
      return task ? (
        <div {...attributes} className="bot-msg bot-msg--task">
          <BotTaskCard task={task} variant="compact" />
        </div>
      ) : (
        <div {...attributes} className="bot-notice">
          {msg.bots.chat.taskMissing}
        </div>
      );
    }
    case "error":
      return (
        <div {...attributes} className="bot-msg bot-msg--error">
          {item.text}
          {item.auth && <LoginActions item={item} state={state} />}
        </div>
      );
    case "notice":
      return (
        <div {...attributes} className="bot-notice">
          {item.text}
        </div>
      );
    case "output":
      return <OutputItem item={item} />;
    default:
      return null;
  }
});

function RowView({ row, state }: { row: ChatRow; state: BotsState }) {
  switch (row.kind) {
    case "steps":
      return <StepsRow steps={row.steps} />;
    case "thoughts":
      return <ThoughtsRow thoughts={row.thoughts} />;
    default:
      return <ChatRowView item={row.item} state={state} />;
  }
}

/**
 * A task the master gave this bot, live in its chat: the task as a header
 * ("Tarefa de Diretor") and, held to it by a rail, the work the bot does
 * for it — its answer, its steps, its files — as they arrive.
 */
function TaskBlock({
  block,
  state,
}: {
  block: Extract<ReturnType<typeof buildChatBlocks>[number], { kind: "task" }>;
  state: BotsState;
}) {
  const task = state.tasks[block.delegation.taskId];
  const shown: TaskShownInLog = {
    files: block.items.some((item) => item.kind === "files"),
    result: block.items.some((item) => item.kind === "assistant"),
    error: block.items.some((item) => item.kind === "error"),
  };
  const masterName = task ? (findBot(state, task.masterId)?.name ?? "") : "";
  return (
    <div className={`bot-task-block${task ? ` bot-task-block--${task.status}` : ""}`}>
      <div {...itemAttributes(block.delegation)} className="bot-task-block__head">
        {task ? (
          <BotTaskCard
            task={task}
            variant="header"
            masterName={masterName}
            shownInLog={shown}
          />
        ) : (
          <div className="bot-notice">{msg.bots.chat.taskMissing}</div>
        )}
      </div>
      {block.rows.length > 0 && (
        <div className="bot-task-block__log">
          {block.rows.map((row) => (
            <RowView
              key={chatRowKey(row)}
              row={row}
              state={state}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** "opus · Alto" next to a team member's account, when it sets either; the
 * model's catalog name when its list was read. */
function ModelChip({
  bot,
  catalogs,
}: {
  bot: BotConfig;
  catalogs: Record<string, BotModelCatalog>;
}) {
  const summary = botModelSummary(bot, catalogs[modelCatalogKey(bot.engine, bot.accountId)] ?? null);
  return summary ? (
    <span className="bots-model-chip" title={summary}>
      {summary}
    </span>
  ) : null;
}

/** A master's empty chat: what it is for, and the team it hands work to. */
function MasterEmpty({
  master,
  team,
  profiles,
  accounts,
  catalogs,
  onPick,
}: {
  master: BotConfig;
  team: BotConfig[];
  profiles: ClaudeProfileRef[];
  accounts: BotAccountsInfo | null;
  catalogs: Record<string, BotModelCatalog>;
  /** An example goes to the composer, to send as is or change first. */
  onPick: (text: string) => void;
}) {
  return (
    <div className="bot-chat__empty">
      <h3 className="bot-chat__empty-title">{msg.bots.chat.emptyTitle(master.name)}</h3>
      <p className="bot-chat__empty-body">{msg.bots.chat.emptyBody}</p>
      <div className="bot-chat__try">
        <span className="bots-section-label">{msg.bots.chat.tryTitle}</span>
        <ul className="bot-chat__try-list">
          {msg.bots.chat.suggestions.map((text) => (
            <li key={text}>
              <button
                type="button"
                className="bot-chat__try-item"
                data-testid="chat-suggestion"
                onClick={() => onPick(text)}
              >
                {text}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="bot-chat__team">
        <span className="bots-section-label">{msg.bots.chat.team}</span>
        {team.length === 0 ? (
          <p className="bot-chat__empty-hint">{msg.bots.chat.noChildren}</p>
        ) : (
          <ul className="bot-chat__team-list">
            {team.map((bot) => (
              <li key={bot.id} className="bot-chat__team-member">
                <BotEngineIcon engine={bot.engine} size={12} />
                <strong>{bot.name}</strong>
                <span className="bots-account-chip">
                  {botAccountLabel(bot, profiles, accounts)}
                </span>
                <ModelChip bot={bot} catalogs={catalogs} />
                {needsCodexLogin(bot, accounts) && (
                  <span className="bots-warning-mark" title={msg.bots.accounts.codexNoLogin}>
                    <IconWarning size={12} />
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** "Codex · GPT-6.3-Astra": the engine and the model a child answers with
 * (its own, else the account's default when the catalog names it). */
function runsOn(bot: BotConfig, catalog: BotModelCatalog | null): string {
  const modelId = bot.model || catalog?.defaultModel || "";
  const engine = msg.bots.engines[bot.engine];
  return modelId ? `${engine} · ${modelLabel(catalog, modelId)}` : engine;
}

/**
 * Keeps the list at its end while new content arrives — a message, a task
 * card growing step by step — but only when the user was already there:
 * someone scrolled up to read is left where they are.
 */
function useStickToBottom(
  scrollRef: RefObject<HTMLDivElement | null>,
  contentRef: RefObject<HTMLDivElement | null>,
) {
  const stickRef = useRef(true);

  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (element) {
      stickRef.current =
        element.scrollHeight - element.scrollTop - element.clientHeight < STICK_TO_BOTTOM_PX;
    }
  }, [scrollRef]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content) {
      return;
    }
    scroller.scrollTop = scroller.scrollHeight;
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      if (stickRef.current) {
        scroller.scrollTop = scroller.scrollHeight;
      }
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [contentRef, scrollRef]);

  return onScroll;
}

function choiceOf(bot: BotConfig): ModelChoice {
  return { model: bot.model, effort: bot.effort ?? "" };
}

/**
 * The composer's model picker saves on the spot. It shows the choice just
 * made while main saves it — a slider dragged over three levels is three
 * saves, and the thumb must not jump back between them — and the bot's
 * saved value otherwise. A failed save goes back to the saved value.
 */
function useInstantModelChoice(bot: BotConfig) {
  const [pending, setPending] = useState<ModelChoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const savesRef = useRef(0);

  const change = (next: ModelChoice) => {
    setPending(next);
    setError(null);
    const config: BotConfig = { ...bot, model: next.model };
    if (next.effort) {
      config.effort = next.effort;
    } else {
      delete config.effort;
    }
    savesRef.current += 1;
    useBotsStore
      .getState()
      .saveBot(config)
      .catch((saveError: unknown) => {
        setError(botsErrorMessage(saveError));
      })
      .finally(() => {
        savesRef.current -= 1;
        if (savesRef.current === 0) {
          setPending(null);
        }
      });
  };

  return { choice: pending ?? choiceOf(bot), change, error };
}

interface BotChatProps {
  bot: BotConfig;
  state: BotsState;
  profiles: ClaudeProfileRef[];
  accounts: BotAccountsInfo | null;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  /** The Bots view is on screen: leaving it stops a dictation. */
  active: boolean;
  /** The settings panel beside the chat is open ("Configurar" toggles it). */
  panelOpen: boolean;
  onTogglePanel: () => void;
}

/**
 * The user's chat with one bot. A master's delegates — its answers carry
 * the cards of the tasks it handed out; a child's is a direct conversation
 * on its own engine and model, and what it makes (a texture) shows inline.
 */
export function BotChat({
  bot,
  state,
  profiles,
  accounts,
  composerRef,
  active,
  panelOpen,
  onTogglePanel,
}: BotChatProps) {
  useLocale();
  const master = isMasterBot(bot);
  const conversation = state.conversations[bot.id];
  const items = useMemo(() => conversation?.items ?? [], [conversation]);
  const running = Boolean(conversation?.running);
  // Quick answers being written while the main line works (masters).
  const quickReplies = conversation?.quickReplies ?? 0;
  const busy = running || quickReplies > 0;
  const routines = selectBotSchedules(state, bot.id);
  // A child's tasks read as blocks under their header; a master's as cards.
  const blocks = useMemo(() => buildChatBlocks(items, !isMasterBot(bot)), [bot, items]);
  const team = useMemo(
    () => (master ? selectChildren(state, bot.id) : []),
    [bot.id, master, state],
  );
  const folder = projectOfBot(state, bot);
  const work = liveWorkOf(state, bot);
  const teamTasks = useMemo(
    () => (master ? runningTeamTasks(state, bot.id) : []),
    [bot.id, master, state],
  );

  const draft = useBotsStore((store) => store.drafts[bot.id] ?? "");
  const setComposerDraft = useBotsStore((store) => store.setComposerDraft);
  const catalogs = useBotsStore((store) => store.modelCatalogs);
  const catalog = catalogs[modelCatalogKey(bot.engine, bot.accountId)] ?? null;
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [headerError, setHeaderError] = useState<string | null>(null);
  const modelChoice = useInstantModelChoice(bot);

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const onScroll = useStickToBottom(scrollRef, contentRef);

  useLayoutEffect(() => {
    const element = composerRef.current;
    if (!element) {
      return;
    }
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`;
  }, [composerRef, draft]);

  // Dictation lands after what is typed, and the keyboard goes back to the
  // text, caret at the end, to read it over before sending.
  const onTranscript = useCallback(
    (text: string) => {
      const store = useBotsStore.getState();
      const next = appendTranscript(store.drafts[bot.id] ?? "", text);
      store.setComposerDraft(bot.id, next);
      requestAnimationFrame(() => {
        const element = composerRef.current;
        if (element) {
          element.focus();
          element.setSelectionRange(next.length, next.length);
        }
      });
    },
    [bot.id, composerRef],
  );
  const voice = useComposerVoice(onTranscript);
  const cancelVoice = voice.cancel;

  // A microphone left open behind the terminals is not what anyone wants.
  useEffect(() => {
    if (!active) {
      cancelVoice();
    }
  }, [active, cancelVoice]);

  // The error of the last send is about that message: typing a new one
  // clears it.
  useEffect(() => {
    setSendError(null);
  }, [draft]);

  const submit = async () => {
    // Working is no reason to wait: main queues what is sent meanwhile and
    // hands it over at the bot's next step.
    const text = draft.trim();
    if (!text || sending) {
      return;
    }
    if (text.length > BOT_MESSAGE_MAX_LENGTH) {
      setSendError(msg.bots.chat.tooLong(BOT_MESSAGE_MAX_LENGTH));
      return;
    }
    setSending(true);
    try {
      await useBotsStore.getState().send(bot.id, text);
      setComposerDraft(bot.id, "");
    } catch (error) {
      setSendError(botsErrorMessage(error));
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  };

  const pick = (text: string) => {
    setComposerDraft(bot.id, text);
    requestAnimationFrame(() => {
      const element = composerRef.current;
      if (element) {
        element.focus();
        element.setSelectionRange(text.length, text.length);
      }
    });
  };

  const stop = async () => {
    setHeaderError(null);
    try {
      await useBotsStore.getState().stop(bot.id);
    } catch (error) {
      setHeaderError(botsErrorMessage(error));
    }
  };

  const newConversation = async () => {
    setHeaderError(null);
    if (items.length > 0) {
      const ok = await confirmInApp({
        title: msg.bots.chat.newConversationConfirmTitle,
        message: msg.bots.chat.newConversationConfirmMessage,
        confirmLabel: msg.bots.chat.newConversation,
        cancelLabel: msg.bots.editor.cancel,
      });
      if (!ok) {
        return;
      }
    }
    try {
      await useBotsStore.getState().newConversation(bot.id);
    } catch (error) {
      setHeaderError(botsErrorMessage(error));
    }
  };

  const accountLabel = botAccountLabel(bot, profiles, accounts);
  const modelText = modelChoiceLabel(catalog, choiceOf(bot));
  const canSend = Boolean(draft.trim()) && !sending;
  const voiceTitle = voice.recording
    ? msg.bots.chat.voiceStop(VOICE_SHORTCUT)
    : voice.transcribing
      ? msg.bots.chat.voiceTranscribing
      : voice.blocked
        ? msg.bots.chat.voiceBlocked
        : msg.bots.chat.voiceRecord(VOICE_SHORTCUT);
  const metaError = voice.error ?? modelChoice.error;

  return (
    <section
      className="bot-chat"
      aria-label={bot.name}
      data-testid="bot-chat"
      data-bot-id={bot.id}
      data-running={String(running)}
    >
      <header className="bot-chat__header">
        <div className="bot-chat__title">
          <BotEngineIcon engine={bot.engine} size={13} />
          <h2>{bot.name}</h2>
          <span className="bots-account-chip" title={accountLabel}>
            {accountLabel}
          </span>
          <span className="bots-model-chip" title={modelText}>
            {modelText}
          </span>
          {needsCodexLogin(bot, accounts) && (
            <span className="bots-warning-mark" title={msg.bots.accounts.codexNoLogin}>
              <IconWarning size={12} />
            </span>
          )}
          <BotUsageChip bot={bot} profiles={profiles} busy={running} />
          {routines.length > 0 && (
            <button
              type="button"
              className="bots-routines-chip"
              data-testid="chat-routines"
              title={msg.bots.chat.routinesChipHint}
              onClick={() => {
                if (!panelOpen) onTogglePanel();
                requestAnimationFrame(() =>
                  document.getElementById(`bot-schedules-${bot.id}`)?.scrollIntoView({ block: "start", behavior: "smooth" }),
                );
              }}
            >
              <IconRoutine size={11} />
              <span>{msg.bots.chat.routinesChip(routines.length)}</span>
            </button>
          )}
          {folder && (
            <span className="bot-chat__folder" title={folder}>
              <IconFolder size={11} />
              <span>{shortFolder(folder)}</span>
            </span>
          )}
        </div>
        <div className="bot-chat__actions">
          {busy && (
            <button
              type="button"
              className="bots-button bots-button--danger"
              data-testid="chat-stop"
              title={master ? msg.bots.chat.stopHint : msg.bots.chat.stopHintChild}
              onClick={() => void stop()}
            >
              <IconStop size={12} />
              <span>{msg.bots.chat.stop}</span>
            </button>
          )}
          <button
            type="button"
            className="bots-button bots-button--ghost"
            data-testid="chat-new"
            title={msg.bots.chat.newConversationHint}
            disabled={busy || items.length === 0}
            onClick={() => void newConversation()}
          >
            <IconNewConversation size={13} />
            <span className="bots-button__label">{msg.bots.chat.newConversation}</span>
          </button>
          <button
            type="button"
            className="bots-button bots-button--ghost bot-chat__configure"
            data-testid="bot-panel-toggle"
            title={msg.bots.view.configure}
            aria-pressed={panelOpen}
            onClick={onTogglePanel}
          >
            <IconSettings size={13} />
            <span className="bots-button__label">{msg.bots.view.configure}</span>
          </button>
          <ViewerButtons />
        </div>
      </header>
      {headerError && <div className="bot-chat__banner">{headerError}</div>}

      <div ref={scrollRef} className="bot-chat__scroll" onScroll={onScroll}>
        <div ref={contentRef} className="bot-chat__items">
          {items.length === 0 && !busy ? (
            master ? (
              <MasterEmpty
                master={bot}
                team={team}
                profiles={profiles}
                accounts={accounts}
                catalogs={catalogs}
                onPick={pick}
              />
            ) : (
              <div className="bot-chat__empty">
                <p className="bot-chat__empty-body bot-chat__empty-body--child">
                  {msg.bots.chat.childEmpty(bot.name, runsOn(bot, catalog))}
                </p>
              </div>
            )
          ) : (
            blocks.map((block) =>
              block.kind === "task" ? (
                <TaskBlock key={block.id} block={block} state={state} />
              ) : (
                <RowView
                  key={chatRowKey(block.row)}
                  row={block.row}
                  state={state}
                />
              ),
            )
          )}
          {quickReplies > 0 && (
            <div className="bot-typing" data-testid="chat-quick-typing" aria-live="polite">
              <IconQuick size={11} />
              <span>{msg.bots.chat.quickTyping(bot.name)}</span>
              <span className="bot-typing__dots" aria-hidden>
                <i />
                <i />
                <i />
              </span>
            </div>
          )}
        </div>
      </div>

      {/* What is happening now, over the composer while the bot (or, for a
          master, its team) works: never scrolled away with the log. */}
      {(work || teamTasks.length > 0) && (
        <div className="bot-chat__live">
          {work && <BotLive bot={bot} state={state} work={work} />}
          {teamTasks.length > 0 && <TeamLive state={state} tasks={teamTasks} />}
        </div>
      )}

      <form
        className={`bot-composer${busy ? " bot-composer--busy" : ""}`}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <textarea
          ref={composerRef}
          className="bot-composer__input"
          data-testid="composer-input"
          rows={1}
          value={draft}
          maxLength={BOT_MESSAGE_MAX_LENGTH}
          placeholder={
            busy
              ? msg.bots.chat.placeholderRunning(bot.name, master)
              : msg.bots.chat.placeholder(bot.name)
          }
          aria-label={msg.bots.chat.placeholder(bot.name)}
          onChange={(event) => setComposerDraft(bot.id, event.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="bot-composer__actions">
          <ModelPicker
            engine={bot.engine}
            accountId={bot.accountId}
            model={modelChoice.choice.model}
            effort={modelChoice.choice.effort}
            onChange={modelChoice.change}
            disabled={running}
            placement="top"
            align="end"
          />
          {voice.supported && (
            <button
              type="button"
              data-testid="composer-mic"
              className={`bot-composer__mic${
                voice.recording ? " bot-composer__mic--recording" : ""
              }${voice.transcribing ? " bot-composer__mic--transcribing" : ""}`}
              title={voiceTitle}
              aria-label={voiceTitle}
              aria-pressed={voice.recording}
              disabled={voice.blocked || voice.transcribing}
              onClick={voice.toggle}
            >
              {voice.transcribing ? (
                <span className="bot-composer__spinner" aria-hidden />
              ) : (
                <IconMic size={14} />
              )}
              {voice.recording && <span className="bot-composer__mic-time">{voice.elapsed}</span>}
            </button>
          )}
          <button
            type="submit"
            className="bot-composer__send"
            data-testid="composer-send"
            title={msg.bots.chat.send}
            aria-label={msg.bots.chat.send}
            disabled={!canSend}
          >
            <IconSend size={14} />
          </button>
        </div>
        <div className="bot-composer__meta" aria-live="polite">
          {metaError ? (
            <span className="bot-inline-error">{metaError}</span>
          ) : voice.recording ? (
            <span className="bot-composer__recording-hint">{msg.bots.chat.voiceRecordingHint}</span>
          ) : sendError ? (
            <span className="bot-inline-error">{sendError}</span>
          ) : (
            <span>{msg.bots.chat.composerHint}</span>
          )}
        </div>
      </form>
    </section>
  );
}
