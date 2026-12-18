import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import {
  activityPhase,
  compactNumber,
  latestSentence,
  liveCounts,
  loadLiveFolded,
  saveLiveFolded,
  type LiveWork,
} from "../../core/bots-live";
import { findBot, useBotsStore } from "../../core/bots-store";
import { getLocale, msg } from "../../i18n";
import type { BotActivity, BotActivityPhase, BotConfig, BotsState, BotTask } from "../../types/bots";
import {
  IconChevronDown,
  IconCommandLine,
  IconImage,
  IconSparkles,
  IconThought,
  IconTool,
  IconWaiting,
  IconWriting,
} from "../ui/Icons";
import { ActivityLine, useNow } from "./BotActivity";
import { BotEngineIcon } from "./BotEngineIcon";
import { formatTaskDuration } from "./chat-items";
import { highlightLine, languageOf } from "./code-highlight";

/** The lines of a file being written the panel keeps (the newest end). */
const CODE_LINES = 25;
/** Within this many pixels of the end, a live box follows what comes in. */
const FOLLOW_PX = 24;

/** No animation where the user asked for none — or where we can't ask. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function" ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Claude's thinking summaries mark their headings in Markdown
 * ("**Planning the mesh**"): live, they read as plain text. */
export function plainThought(text: string): string {
  return text.replace(/\*\*|__/gu, "").replace(/^#+\s*/gmu, "");
}

/** Where the text on screen ends inside the new one, when the new one
 * dropped part of its start: the longest end of `shown` that `target`
 * starts with. Without a real overlap, all of `target` at once (retyping a
 * whole summary would only be noise). */
function overlapPrefix(shown: string, target: string): string {
  for (let start = 0; start < shown.length; start += 1) {
    const end = shown.slice(start);
    if (end.length < Math.min(12, shown.length)) break;
    if (target.startsWith(end)) {
      return end;
    }
  }
  return target;
}

/**
 * Text that grows like it is being typed: what arrives 3–4 times a second
 * comes out a few letters at a time instead of in jumps. Main keeps only
 * the newest ~1 500 characters, so the start may slide away: the typing
 * picks up where what is shown now sits in the new text. A new `stream`
 * (another stretch of thinking) types from the start; on mount, what is
 * already there shows at once.
 */
export function useTypewriter(target: string, stream: string | number): string {
  const [shown, setShown] = useState(target);
  const shownRef = useRef(target);
  const streamRef = useRef(stream);

  useEffect(() => {
    let current = shownRef.current;
    if (streamRef.current !== stream) {
      streamRef.current = stream;
      current = "";
    }
    if (prefersReducedMotion() || current === target) {
      shownRef.current = target;
      setShown(target);
      return;
    }
    if (!target.startsWith(current)) {
      current = overlapPrefix(current, target);
    }
    shownRef.current = current;
    setShown(current);
    // What came is typed in about ten ticks, at an even pace: never more
    // than a third of a second behind.
    const step = Math.max(1, Math.ceil((target.length - current.length) / 10));
    const timer = window.setInterval(() => {
      if (shownRef.current.length >= target.length) {
        window.clearInterval(timer);
        return;
      }
      const next = target.slice(0, shownRef.current.length + step);
      shownRef.current = next;
      setShown(next);
    }, 32);
    return () => window.clearInterval(timer);
  }, [stream, target]);

  return shown;
}

/** Keeps a scrolling box at its end while content arrives, unless the user
 * scrolled up to read. */
function useFollowEnd(content: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element && follow.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [content]);
  const onScroll = () => {
    const element = ref.current;
    if (element) {
      follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < FOLLOW_PX;
    }
  };
  return { ref, onScroll };
}

const PHASE_ICONS: Record<BotActivityPhase, (size: number) => ReactNode> = {
  starting: (size) => <IconSparkles size={size} />,
  thinking: (size) => <IconThought size={size} />,
  answering: (size) => <IconSparkles size={size} />,
  writing: (size) => <IconWriting size={size} />,
  running: (size) => <IconCommandLine size={size} />,
  tool: (size) => <IconTool size={size} />,
  image: (size) => <IconImage size={size} />,
  waiting: (size) => <IconWaiting size={size} />,
};

export function PhaseIcon({ phase, size = 12 }: { phase: BotActivityPhase; size?: number }) {
  return (
    <span
      className={`bot-phase-icon bot-phase-icon--${phase}`}
      role="img"
      aria-label={msg.bots.team.phase[phase]}
      title={msg.bots.team.phase[phase]}
    >
      {PHASE_ICONS[phase](size)}
    </span>
  );
}

/** The bot, alive: breathing while it thinks, typing while it writes,
 * turning while a command runs. */
function LiveAvatar({ engine, phase }: { engine: BotConfig["engine"]; phase: BotActivityPhase }) {
  return (
    <span className={`bot-live__avatar bot-live__avatar--${phase}`} aria-hidden>
      <BotEngineIcon engine={engine} size={14} />
      {phase === "writing" && (
        <span className="bot-live__typing">
          <i />
          <i />
          <i />
        </span>
      )}
    </span>
  );
}

function LiveThought({ activity }: { activity: BotActivity }) {
  const text = useTypewriter(plainThought(activity.detail ?? ""), activity.since);
  const { ref, onScroll } = useFollowEnd(text);
  return (
    <div className="bot-live__thought" data-testid="bot-live-thought" title={msg.bots.live.thinkingHint}>
      <span className="bot-live__label">
        <IconThought size={11} />
        {msg.bots.live.thinking}
      </span>
      <div ref={ref} className="bot-live__thought-text" onScroll={onScroll} lang="en">
        {text}
        <span className="bot-live__caret" aria-hidden />
      </div>
    </div>
  );
}

function LiveCode({ activity }: { activity: BotActivity }) {
  const language = languageOf(activity.file);
  const lines = (activity.detail ?? "").replace(/\r\n?/gu, "\n").split("\n").slice(-CODE_LINES);
  const { ref, onScroll } = useFollowEnd(activity.detail);
  return (
    <div className="bot-live__code" data-testid="bot-live-code" data-file={activity.file}>
      <div className="bot-live__file">
        <IconWriting size={11} />
        <span title={activity.file}>{activity.file ?? msg.bots.live.writing}</span>
      </div>
      <div ref={ref} className="bot-live__code-body" onScroll={onScroll}>
        <pre>
          {lines.map((line, index) => (
            <span key={index} className="bot-live__code-line">
              {highlightLine(line, language).map((token, tokenIndex) =>
                token.kind === "text" ? (
                  token.text
                ) : (
                  <span key={tokenIndex} className={`bot-code--${token.kind}`}>
                    {token.text}
                  </span>
                ),
              )}
              {index === lines.length - 1 && <span className="bot-live__caret" aria-hidden />}
            </span>
          ))}
        </pre>
      </div>
    </div>
  );
}

function LiveCommand({ activity }: { activity: BotActivity }) {
  return (
    <div className="bot-live__terminal" data-testid="bot-live-command">
      <span className="bot-live__spinner" aria-hidden />
      <code>
        <span className="bot-live__prompt">$</span> {activity.detail || activity.text}
      </code>
    </div>
  );
}

function LiveImage() {
  return (
    <div className="bot-live__image" data-testid="bot-live-image">
      <span className="bot-live__canvas" aria-hidden />
      <span>{msg.bots.live.image}</span>
    </div>
  );
}

/** Has the phase more to show than its line? */
function hasLiveBody(phase: BotActivityPhase, activity: BotActivity | null): boolean {
  if (!activity) return false;
  switch (phase) {
    case "thinking":
      return Boolean(activity.detail);
    case "writing":
      return Boolean(activity.detail || activity.file);
    case "running":
    case "image":
      return true;
    default:
      return false;
  }
}

/** What fills the panel under its header, for the phases that have more to
 * show than a line. */
function LiveBody({ phase, activity }: { phase: BotActivityPhase; activity: BotActivity | null }) {
  if (!activity || !hasLiveBody(phase, activity)) return null;
  switch (phase) {
    case "thinking":
      return <LiveThought activity={activity} />;
    case "writing":
      return <LiveCode activity={activity} />;
    case "running":
      return <LiveCommand activity={activity} />;
    case "image":
      return <LiveImage />;
    default:
      return null;
  }
}

/**
 * "Ao vivo": what a bot at work is doing, fixed over the composer of its
 * chat for as long as it works — the answer to "o que tá acontecendo?"
 * during the minutes a model thinks without a visible step. Its avatar
 * moves with the phase; under it, the thinking as it streams, the file as
 * it is typed, or the command that runs; and the counters of the work.
 */
export function BotLive({ bot, state, work }: { bot: BotConfig; state: BotsState; work: LiveWork }) {
  const [folded, setFolded] = useState(loadLiveFolded);
  const now = useNow(true);
  const { activity } = work;
  const phase = activityPhase(activity);
  const counts = liveCounts(state, bot.id, work);
  const hasBody = hasLiveBody(phase, activity);
  const locale = getLocale();
  const stats = [
    msg.bots.live.total(formatTaskDuration(Math.max(0, now - work.startedAt))),
    counts.steps > 0 ? msg.bots.live.steps(counts.steps) : null,
    counts.files > 0 ? msg.bots.live.files(counts.files) : null,
    counts.tokens > 0 ? msg.bots.live.tokens(compactNumber(counts.tokens, locale)) : null,
  ].filter((stat): stat is string => stat !== null);

  return (
    <section
      className={`bot-live bot-live--${phase}`}
      data-testid="bot-live"
      data-phase={phase}
      data-source={work.source}
      aria-label={msg.bots.live.ariaLabel(bot.name)}
    >
      <header className="bot-live__head">
        <LiveAvatar engine={bot.engine} phase={phase} />
        <div className="bot-live__now">
          <ActivityLine
            text={activity?.text ?? msg.bots.chat.working}
            since={activity?.since ?? work.startedAt}
            testId={work.source === "conversation" ? "bot-activity" : "bot-live-activity"}
          />
          <span className="bot-live__stats" data-testid="bot-live-stats">
            {stats.join(" · ")}
          </span>
        </div>
        {hasBody && (
          <button
            type="button"
            className={`bot-icon-button bot-live__fold${folded ? " bot-live__fold--folded" : ""}`}
            title={folded ? msg.bots.live.unfold : msg.bots.live.fold}
            aria-label={folded ? msg.bots.live.unfold : msg.bots.live.fold}
            aria-expanded={!folded}
            onClick={() => {
              setFolded((value) => {
                saveLiveFolded(!value);
                return !value;
              });
            }}
          >
            <IconChevronDown size={13} />
          </button>
        )}
      </header>
      {hasBody && !folded && <LiveBody phase={phase} activity={activity} />}
    </section>
  );
}

/** One line of what a team member is doing: its latest thought, the file it
 * types, the command it runs, else main's line. */
export function teamActivityLine(activity: BotActivity | null): string {
  if (!activity) return msg.bots.chat.working;
  switch (activity.phase) {
    case "thinking":
      return activity.detail ? plainThought(latestSentence(activity.detail)) : activity.text;
    case "writing":
      return activity.file ?? activity.text;
    case "running":
      return activity.detail ? `$ ${activity.detail.split("\n")[0]}` : activity.text;
    default:
      return activity.text;
  }
}

function TeamRow({ task, state, now }: { task: BotTask; state: BotsState; now: number }) {
  const bot = findBot(state, task.botId);
  const activity = task.activity ?? null;
  const phase = activityPhase(activity);
  const line = teamActivityLine(activity);
  return (
    <li>
      <button
        type="button"
        className={`team-live__row team-live__row--${phase}`}
        data-testid="team-live-row"
        data-bot-name={task.botName}
        data-phase={phase}
        title={msg.bots.task.openBotChat(task.botName)}
        onClick={() => useBotsStore.getState().selectBot(task.botId)}
      >
        <span className="team-live__avatar" aria-hidden>
          <BotEngineIcon engine={bot?.engine ?? task.engine} size={12} />
        </span>
        <strong className="team-live__name">{task.helper ? task.botName : (bot?.name ?? task.botName)}</strong>
        <PhaseIcon phase={phase} />
        <span className="team-live__text" title={line} lang={phase === "thinking" ? "en" : undefined}>
          {line}
        </span>
        <span className="team-live__time">{formatTaskDuration(Math.max(0, now - task.startedAt))}</span>
      </button>
    </li>
  );
}

/**
 * "Time agora", in a master's chat while its team works: one line per task
 * running — who, in what phase, on what — without waiting for the master
 * to say. A line opens that bot's chat.
 */
export function TeamLive({ state, tasks }: { state: BotsState; tasks: BotTask[] }) {
  const now = useNow(tasks.length > 0);
  return (
    <section className="team-live" data-testid="team-live" aria-label={msg.bots.team.title}>
      <header className="team-live__head">
        <span className="team-live__title">{msg.bots.team.title}</span>
        <span className="team-live__count">{msg.bots.team.count(tasks.length)}</span>
      </header>
      <ul className="team-live__list">
        {tasks.map((task) => (
          <TeamRow key={task.id} task={task} state={state} now={now} />
        ))}
      </ul>
    </section>
  );
}
