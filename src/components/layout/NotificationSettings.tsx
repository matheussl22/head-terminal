import { useCallback, useEffect, useRef, useState } from "react";

import type { NotificationPermission } from "../../../electron/types/api";
import { logError } from "../../core/logger";
import { isMacHost, isWindowsHost } from "../../core/platform-info";
import {
  loadNotificationPreferences,
  saveNotificationPreferences,
  type AttentionPreference,
  type NotificationPreferences,
} from "../../core/ui-preferences";
import { msg } from "../../i18n";

/** Seconds the test waits: time to switch to another app and see it as a
 * real one would arrive — the app icon only asks with the window behind. */
const TEST_DELAY_SECONDS = 3;

/**
 * Settings › Notifications: which news the app sends about terminals the
 * user is not looking at, with or without sound, and whether the Dock icon /
 * taskbar button asks for them too.
 */
export function NotificationSettings() {
  const [preferences, setPreferences] = useState<NotificationPreferences>(
    loadNotificationPreferences,
  );
  const [countdown, setCountdown] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const [permission, setPermission] = useState<NotificationPermission>("unknown");

  useEffect(
    () => () => {
      if (timer.current !== null) clearInterval(timer.current);
    },
    [],
  );

  // Asked again whenever the window comes back: the user may have just
  // flipped the switch in System Settings.
  const refreshPermission = useCallback(() => {
    void window.headTerminal.notifications
      .getPermission()
      .then(setPermission)
      .catch(() => setPermission("unknown"));
  }, []);
  useEffect(() => {
    refreshPermission();
    window.addEventListener("focus", refreshPermission);
    return () => window.removeEventListener("focus", refreshPermission);
  }, [refreshPermission]);

  const allow = () => {
    void window.headTerminal.notifications
      .requestPermission()
      .then(setPermission)
      .catch(() => setPermission("unknown"));
  };
  const openSystemSettings = () => {
    void window.headTerminal.notifications.openSettings().catch(() => false);
  };

  const update = (patch: Partial<NotificationPreferences>) => {
    const next = { ...preferences, ...patch };
    setPreferences(next);
    saveNotificationPreferences(next);
  };

  const sendTest = () => {
    if (timer.current !== null) return;
    let left = TEST_DELAY_SECONDS;
    setCountdown(left);
    timer.current = setInterval(() => {
      left -= 1;
      if (left > 0) {
        setCountdown(left);
        return;
      }
      if (timer.current !== null) clearInterval(timer.current);
      timer.current = null;
      setCountdown(null);
      // Read again: the test shows what the settings say now.
      const current = loadNotificationPreferences();
      const { notifications } = window.headTerminal;
      void notifications
        .show({
          title: "Head Terminal",
          body: msg.settings.notifyTestBody,
          ...(current.sound ? {} : { silent: true }),
        })
        .catch((error: unknown) => logError("notifications.test_failed", error));
      if (current.attention !== "off") {
        void notifications
          .requestAttention(current.attention)
          .catch((error: unknown) => logError("notifications.attention_failed", error));
      }
    }, 1_000);
  };

  // Until the system lets the app notify, everything here is off limits —
  // shown as it is, but disabled; only the way to System Settings stays.
  // The master switch off does the same, and keeps each choice for later.
  const permissionMissing = permission === "denied" || permission === "not-determined";
  const blocked = !preferences.enabled || permissionMissing;
  const rowClass = blocked ? "settings-row settings-row--disabled" : "settings-row";

  const toggle = (
    key: "waiting" | "done" | "errors" | "sound",
    label: string,
    hint: string,
  ) => (
    <label className={rowClass} aria-disabled={blocked || undefined}>
      <span>
        <strong>{label}</strong>
        <small>{hint}</small>
      </span>
      <input
        type="checkbox"
        checked={preferences[key]}
        disabled={blocked}
        onChange={(event) => update({ [key]: event.target.checked })}
      />
    </label>
  );

  return (
    <section className="settings-section">
      <div className="settings-section__header">
        <h3>{msg.settings.notifications}</h3>
        <p>{msg.settings.notificationsDescription}</p>
      </div>
      <div className="settings-card settings-card--rows">
        <label className="settings-row">
          <span>
            <strong>{msg.settings.notifyEnabled}</strong>
            <small>{msg.settings.notifyEnabledHint}</small>
          </span>
          <input
            type="checkbox"
            checked={preferences.enabled}
            onChange={(event) => update({ enabled: event.target.checked })}
          />
        </label>
      </div>
      {preferences.enabled && permission === "denied" && (
        <div className="settings-alert settings-alert--error settings-alert--action" role="alert">
          <span>{msg.settings.notifyPermissionDenied}</span>
          <button type="button" className="settings-primary-button" onClick={openSystemSettings}>
            {msg.settings.notifyPermissionOpen}
          </button>
        </div>
      )}
      {preferences.enabled && permission === "not-determined" && (
        <div className="settings-alert settings-alert--info settings-alert--action" role="status">
          <span>{msg.settings.notifyPermissionAsk}</span>
          <button type="button" className="settings-primary-button" onClick={allow}>
            {msg.settings.notifyPermissionAllow}
          </button>
        </div>
      )}
      <div className="settings-card settings-card--rows">
        {toggle("waiting", msg.settings.notifyWaiting, msg.settings.notifyWaitingHint)}
        {toggle("done", msg.settings.notifyDone, msg.settings.notifyDoneHint)}
        {toggle("errors", msg.settings.notifyErrors, msg.settings.notifyErrorsHint)}
        {toggle("sound", msg.settings.notifySound, msg.settings.notifySoundHint)}
        <label className={rowClass} aria-disabled={blocked || undefined}>
          <span>
            <strong>{msg.settings.notifyAttention}</strong>
            <small>
              {isMacHost()
                ? msg.settings.notifyAttentionHintMac
                : msg.settings.notifyAttentionHintOther}
            </small>
          </span>
          <select
            className="settings-select--fit"
            value={preferences.attention}
            disabled={blocked}
            onChange={(event) =>
              update({ attention: event.target.value as AttentionPreference })
            }
          >
            <option value="off">{msg.settings.notifyAttentionOff}</option>
            <option value="once">{msg.settings.notifyAttentionOnce}</option>
            <option value="until-focus">{msg.settings.notifyAttentionUntilFocus}</option>
          </select>
        </label>
        <div className="settings-row">
          <span>
            <strong>{msg.settings.notifyTest}</strong>
            <small>{msg.settings.notifyTestHint(TEST_DELAY_SECONDS)}</small>
          </span>
          <span className="settings-row__actions">
            {(isMacHost() || isWindowsHost()) && (
              <button
                type="button"
                className="settings-secondary-button"
                onClick={openSystemSettings}
              >
                {msg.settings.notifySystemSettings}
              </button>
            )}
            <button
              type="button"
              className="settings-secondary-button"
              disabled={blocked || countdown !== null}
              onClick={sendTest}
            >
              {countdown === null
                ? msg.settings.notifyTestButton
                : msg.settings.notifyTestCountdown(countdown)}
            </button>
          </span>
        </div>
      </div>
    </section>
  );
}
