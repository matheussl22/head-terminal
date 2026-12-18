import { BLOCKED_REASON_LABEL } from "../types/activity";
import {
  describeSessionStatus,
  paneStatusTone,
  type PaneStatusRuntime,
  type PaneStatusTone,
} from "./activity-display";
import { logError } from "./logger";
import { loadNotificationPreferences, type NotificationPreferences } from "./ui-preferences";
import { paneShortLabel } from "./pane-labels";
import { msg } from "../i18n";

export interface SessionNotification {
  tone: PaneStatusTone;
  /** Who is asking ("api · cc2"); the app's name when absent. */
  title?: string;
  body: string;
  /** The terminal it is about, so a click can bring that pane on screen. */
  paneId?: string;
}

/**
 * What a session's status is worth telling the user, if anything: it needs
 * them (an approval, a question, a confirmation) or something broke. A
 * voluntary /exit (code 0) is not news. A finished turn is told per terminal
 * instead (see paneDoneNotifications): a sibling still at work, or waiting,
 * must not swallow it.
 */
export function sessionNotification(
  title: string,
  paneIds: string[],
  paneRuntime: Record<string, PaneStatusRuntime | undefined>,
  options: { spawned?: boolean; agentProfileId?: string } = {},
): SessionNotification | null {
  const view = describeSessionStatus(paneIds, paneRuntime, options);
  switch (view.tone) {
    case "waiting": {
      // The pane that has been waiting longest speaks, as in the sidebar.
      let waiting: PaneStatusRuntime | undefined;
      let waitingPaneId: string | undefined;
      for (const paneId of paneIds) {
        const runtime = paneRuntime[paneId];
        if (
          runtime?.activity === "waiting_input" &&
          (!waiting || runtime.activitySince < waiting.activitySince)
        ) {
          waiting = runtime;
          waitingPaneId = paneId;
        }
      }
      const reason = waiting?.blockedReason
        ? BLOCKED_REASON_LABEL[waiting.blockedReason]
        : msg.core.status.blocked.reply;
      const detail = waiting?.blockedDetail ? ` (${waiting.blockedDetail})` : "";
      // Who asks is the title — the terminal too, when the session has
      // several — so the body has room for what is asked.
      const index = waitingPaneId ? paneIds.indexOf(waitingPaneId) : -1;
      const who =
        paneIds.length > 1 && index >= 0 && options.agentProfileId
          ? `${title} · ${paneShortLabel(options.agentProfileId, index)}`
          : title;
      const what = capitalize(`${reason}${detail}`);
      return {
        tone: view.tone,
        title: who,
        body: waiting?.blockedText ? `${what}: ${waiting.blockedText}` : what,
        paneId: waitingPaneId,
      };
    }
    case "error": {
      // The failed terminal, so a click brings it — and its "Reiniciar" — out
      // of the dock or from behind a zoomed sibling.
      const failed = paneIds.find((paneId) => paneRuntime[paneId]?.activity === "error");
      return {
        tone: view.tone,
        body: msg.core.notifications.error(title),
        ...(failed ? { paneId: failed } : {}),
      };
    }
    case "fallback": {
      const crashed = paneIds.find((paneId) => {
        const runtime = paneRuntime[paneId];
        return runtime?.activity === "agent_fallback" && runtime.agentExitCode !== 0;
      });
      return crashed
        ? { tone: view.tone, body: msg.core.notifications.agentFallback(title), paneId: crashed }
        : null;
    }
    default:
      return null;
  }
}

function capitalize(text: string): string {
  return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

export interface PaneDoneNotification {
  paneId: string;
  /** The finished turn this is about: one notification per turn. */
  doneAt: number;
  body: string;
}

/**
 * One "concluiu" per terminal holding a finished turn nobody saw, whatever
 * its siblings are doing: "api: cc3 concluiu", with the same short name the
 * pane header shows. A session with a single terminal needs only its title.
 */
export function paneDoneNotifications(
  session: { title: string; agentProfileId: string },
  paneIds: string[],
  paneRuntime: Record<string, PaneStatusRuntime | undefined>,
  options: { spawned?: boolean } = {},
): PaneDoneNotification[] {
  if (options.spawned === false) {
    return [];
  }
  const notifications: PaneDoneNotification[] = [];
  paneIds.forEach((paneId, index) => {
    const runtime = paneRuntime[paneId];
    if (!runtime || runtime.doneAt === undefined || paneStatusTone(runtime) !== "done") {
      return;
    }
    const who =
      paneIds.length > 1
        ? `${session.title}: ${paneShortLabel(session.agentProfileId, index)}`
        : session.title;
    notifications.push({ paneId, doneAt: runtime.doneAt, body: msg.core.notifications.done(who) });
  });
  return notifications;
}

function showNotification(
  sessionId: string,
  content: { title?: string; body: string },
  paneId: string | undefined,
  preferences: NotificationPreferences,
): void {
  void window.headTerminal.notifications
    .show({
      title: content.title ?? "Head Terminal",
      body: content.body,
      sessionId,
      ...(paneId ? { paneId } : {}),
      ...(preferences.sound ? {} : { silent: true }),
    })
    .catch((error: unknown) => {
      logError("notifications.show_failed", error, { sessionId });
    });
}

/** The Dock icon or taskbar button, for what needs the user: main does
 * nothing with the window in front. */
function requestAttention(preferences: NotificationPreferences): void {
  if (preferences.attention === "off") {
    return;
  }
  void window.headTerminal.notifications
    .requestAttention(preferences.attention)
    .catch((error: unknown) => {
      logError("notifications.attention_failed", error);
    });
}

/**
 * At launch: with any notification on and the system never having asked
 * (macOS, first run), ask now — the system prompt, once — instead of
 * dropping the first real notification in silence. A refusal is left to
 * Settings › Notifications, which says so and opens System Settings.
 */
export async function ensureNotificationPermission(): Promise<void> {
  const preferences = loadNotificationPreferences();
  if (!preferences.enabled || (!preferences.waiting && !preferences.done && !preferences.errors)) {
    return;
  }
  try {
    const { notifications } = window.headTerminal;
    if ((await notifications.getPermission()) === "not-determined") {
      await notifications.requestPermission();
    }
  } catch (error) {
    logError("notifications.permission_failed", error);
  }
}

/** Whether the user wants a notification about `tone` at all. */
function wantsNotification(tone: PaneStatusTone, preferences: NotificationPreferences): boolean {
  return tone === "waiting" ? preferences.waiting : preferences.errors;
}

/** sessionId -> the tone already told (or seen) in the session's current
 * stretch of it. Leaving that tone forgets it, so the next real occurrence
 * notifies again. */
const handledTones = new Map<string, PaneStatusTone>();

/** paneId -> the finished turn (its doneAt) already told, or seen. */
const handledDoneAt = new Map<string, number>();

/**
 * Shows `notification` for a session once per stretch of its tone. Nothing is
 * shown for the session the user is looking at. What the user saw with their
 * own eyes counts as told: switching away later does not replay it. With the
 * window in the background the app icon asks too, as Settings say — even
 * when that kind of notification is off.
 */
export function notifySessionStatus(
  sessionId: string,
  notification: SessionNotification | null,
  context: { sessionActive: boolean; windowFocused: boolean },
): void {
  const handled = handledTones.get(sessionId);
  if (!notification) {
    handledTones.delete(sessionId);
    return;
  }
  if (handled === notification.tone) {
    return;
  }
  handledTones.set(sessionId, notification.tone);

  if (context.sessionActive && context.windowFocused) {
    return;
  }
  const preferences = loadNotificationPreferences();
  if (!preferences.enabled) {
    return;
  }
  if (wantsNotification(notification.tone, preferences)) {
    showNotification(sessionId, notification, notification.paneId, preferences);
  }
  if (!context.windowFocused) {
    requestAttention(preferences);
  }
}

/**
 * Tells a terminal's finished turn once. Only while the window is in the
 * background: with the app in front, the pane, the sidebar and the toolbar
 * already say "Concluído" — and a turn that ended in front of the user
 * counts as told, so leaving the window later does not replay it.
 */
export function notifyPaneDone(
  sessionId: string,
  notification: PaneDoneNotification,
  context: { windowFocused: boolean },
): void {
  if (handledDoneAt.get(notification.paneId) === notification.doneAt) {
    return;
  }
  handledDoneAt.set(notification.paneId, notification.doneAt);

  if (context.windowFocused) {
    return;
  }
  const preferences = loadNotificationPreferences();
  if (preferences.enabled && preferences.done) {
    showNotification(sessionId, { body: notification.body }, notification.paneId, preferences);
  }
}

/** The notification id of a bot's alerts: a click on it opens that bot. */
export const BOT_NOTIFICATION_PREFIX = "bots:";

/**
 * A routine that found something (or broke), told like a finished turn:
 * only when the user is not looking at the bots — with the window in front
 * on the Bots view, the chat already shows it.
 */
export function notifyBotAlert(
  alert: { botId: string; botName: string; title: string; text: string; error?: boolean },
  context: { watching: boolean; windowFocused: boolean },
): void {
  if (context.watching && context.windowFocused) {
    return;
  }
  const preferences = loadNotificationPreferences();
  if (!preferences.enabled || !(alert.error ? preferences.errors : preferences.done)) {
    return;
  }
  showNotification(
    `${BOT_NOTIFICATION_PREFIX}${alert.botId}`,
    { title: `${alert.botName} · ${alert.title}`, body: alert.text },
    undefined,
    preferences,
  );
  if (!context.windowFocused) {
    requestAttention(preferences);
  }
}

/** Forgets what was told about a session (closed, or restarted from scratch). */
export function clearSessionNotification(sessionId: string): void {
  handledTones.delete(sessionId);
}

/** Drops the bookkeeping of sessions that no longer exist and of finished
 * turns no longer pending (seen, the pane moved on, or it was closed). */
export function pruneSessionNotifications(
  liveSessionIds: ReadonlySet<string>,
  finishedPaneIds: ReadonlySet<string>,
): void {
  for (const sessionId of handledTones.keys()) {
    if (!liveSessionIds.has(sessionId)) {
      handledTones.delete(sessionId);
    }
  }
  for (const paneId of handledDoneAt.keys()) {
    if (!finishedPaneIds.has(paneId)) {
      handledDoneAt.delete(paneId);
    }
  }
}

/** Tests only. */
export function resetNotificationsForTests(): void {
  handledTones.clear();
  handledDoneAt.clear();
}
