import { useEffect, useState } from "react";

import { formatActivityDuration } from "../../core/activity-duration";
import { loadClaudeAccountProfiles } from "../../core/claude-accounts";
import { confirmInApp } from "../../core/confirm-dialog";
import { logError } from "../../core/logger";
import { connectSettingsSync, syncSettingsNow } from "../../core/settings-sync";
import { msg } from "../../i18n";
import {
  DEFAULT_SETTINGS_SYNC_INTERVAL,
  SETTINGS_SYNC_INTERVALS,
  type SettingsSyncPreview,
  type SettingsSyncStatus,
  type SettingsSyncWinner,
} from "../../types/settings-sync";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** `~/.claude`, or a profile by the name the user gave it. */
function describeRoot(root: string): string {
  const profile = /^\.head-terminal\/claude-profiles\/([^/]+)$/.exec(root);
  if (profile) {
    const name = loadClaudeAccountProfiles().find((item) => item.id === profile[1])?.name;
    return msg.settings.syncProfile(name ?? profile[1]);
  }
  return `~/${root}`;
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // IPC wraps main's error: keep main's own words.
  return text.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, "");
}

function IntervalSelect({ value, onChange, disabled }: { value: number; onChange: (minutes: number) => void; disabled?: boolean }) {
  return (
    <select value={value} disabled={disabled} onChange={(event) => onChange(Number(event.target.value))}>
      {SETTINGS_SYNC_INTERVALS.map((minutes) => (
        <option key={minutes} value={minutes}>
          {minutes === 0 ? msg.settings.syncIntervalOff : msg.settings.syncIntervalMinutes(minutes)}
        </option>
      ))}
    </select>
  );
}

/** Settings › Sincronização: connect a git repo and see how syncing goes. */
export function SettingsSyncSection() {
  const api = window.headTerminal.settingsSync;
  const [status, setStatus] = useState<SettingsSyncStatus | null>(null);
  const [repoUrl, setRepoUrl] = useState("");
  const [branch, setBranch] = useState("main");
  const [interval, setIntervalMinutes] = useState<number>(DEFAULT_SETTINGS_SYNC_INTERVAL);
  const [preview, setPreview] = useState<SettingsSyncPreview | null>(null);
  const [winner, setWinner] = useState<SettingsSyncWinner>("repo");
  const [pending, setPending] = useState<"checking" | "connecting" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;
    void api
      .getStatus()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch((reason: unknown) => logError("settings_sync.status_failed", reason));
    const unsubscribe = api.onStatus(setStatus);
    const clock = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      cancelled = true;
      unsubscribe();
      window.clearInterval(clock);
    };
  }, [api]);

  const input = { repoUrl: repoUrl.trim(), branch: branch.trim() || "main", intervalMinutes: interval };

  const check = () => {
    setPending("checking");
    setError(null);
    void api
      .preview(input)
      .then((next) => {
        setPreview(next);
        setWinner("repo");
      })
      .catch((reason: unknown) => setError(errorText(reason)))
      .finally(() => setPending(null));
  };

  /** A local clone stands for its origin; a bare repo, for itself. */
  const browse = async () => {
    setError(null);
    try {
      const folder = await window.headTerminal.system.selectDirectory();
      if (folder) {
        setRepoUrl(await api.repoFromFolder(folder));
      }
    } catch (reason) {
      setError(errorText(reason));
    }
  };

  const connect = () => {
    setPending("connecting");
    setError(null);
    void connectSettingsSync({ ...input, ...(preview?.remoteHasSettings ? { winner } : {}) })
      .then((result) => {
        setStatus(result.status);
        if (result.needsWinner) {
          // The repo got settings since the check: ask again.
          setPreview((current) => (current ? { ...current, remoteHasSettings: true } : current));
          return;
        }
        setPreview(null);
      })
      .catch((reason: unknown) => setError(errorText(reason)))
      .finally(() => setPending(null));
  };

  const disconnect = async () => {
    const confirmed = await confirmInApp({
      title: msg.settings.syncDisconnectTitle,
      message: msg.settings.syncDisconnectMessage,
      confirmLabel: msg.settings.syncDisconnect,
      danger: true,
    });
    if (confirmed) {
      setStatus(await api.disconnect());
    }
  };

  const config = status?.config ?? null;
  const result = status?.lastResult ?? null;

  return (
    <section className="settings-section">
      <div className="settings-section__header">
        <h3>{msg.settings.sync}</h3>
        <p>{msg.settings.syncDescription}</p>
      </div>

      {config ? (
        <div className="settings-card settings-card--rows">
          <div className="settings-row">
            <span>
              <strong>{msg.settings.syncRepo}</strong>
              <small className="settings-sync__repo">
                <code>{config.repoUrl}</code> · {config.branch}
              </small>
            </span>
            <button type="button" className="settings-secondary-button" onClick={() => void disconnect()}>
              {msg.settings.syncDisconnect}
            </button>
          </div>
          <label className="settings-row">
            <span>
              <strong>{msg.settings.syncInterval}</strong>
              <small>{msg.settings.syncIntervalHint}</small>
            </span>
            <IntervalSelect
              value={config.intervalMinutes}
              onChange={(minutes) => {
                void api
                  .setInterval(minutes)
                  .then(setStatus)
                  .catch((reason: unknown) => logError("settings_sync.interval_failed", reason));
              }}
            />
          </label>
          <div className="settings-row">
            <span className="settings-sync__state">
              <strong>
                {status?.running
                  ? msg.settings.syncRunning
                  : status?.lastSyncAt
                    ? msg.settings.syncLast(msg.sidebar.usage.ago(formatActivityDuration(status.lastSyncAt, now)))
                    : msg.settings.syncNever}
              </strong>
              {result && !status?.running && (
                <small>{msg.settings.syncCounts(result.sent, result.received)}</small>
              )}
              {result && result.conflicts > 0 && <small>{msg.settings.syncConflicts(result.conflicts)}</small>}
              {result && result.skipped.length > 0 && (
                <small>{msg.settings.syncSkipped(result.skipped.join(", "))}</small>
              )}
            </span>
            <button
              type="button"
              className="settings-primary-button"
              disabled={status?.running}
              onClick={() => {
                void syncSettingsNow().catch((reason: unknown) => logError("settings_sync.run_failed", reason));
              }}
            >
              {msg.settings.syncNow}
            </button>
          </div>
          {status?.lastError && (
            <div className="settings-row settings-sync__error" role="alert">
              {status.lastError}
            </div>
          )}
        </div>
      ) : (
        <div className="settings-card settings-card--rows">
          <label className="settings-row">
            <span>
              <strong>{msg.settings.syncRepo}</strong>
              <small>{msg.settings.syncRepoHint}</small>
            </span>
            <span className="settings-sync__field">
              <input
                type="text"
                className="settings-sync__input"
                value={repoUrl}
                placeholder={msg.settings.syncRepoPlaceholder}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                disabled={pending !== null || preview !== null}
                onChange={(event) => setRepoUrl(event.target.value)}
              />
              <button
                type="button"
                className="settings-secondary-button"
                title={msg.settings.syncBrowseHint}
                disabled={pending !== null || preview !== null}
                onClick={(event) => {
                  // The row is a <label>: a click must not also focus the input.
                  event.preventDefault();
                  void browse();
                }}
              >
                {msg.settings.syncBrowse}
              </button>
            </span>
          </label>
          <label className="settings-row">
            <span>
              <strong>{msg.settings.syncBranch}</strong>
            </span>
            <input
              type="text"
              className="settings-sync__input settings-sync__input--short"
              value={branch}
              spellCheck={false}
              disabled={pending !== null || preview !== null}
              onChange={(event) => setBranch(event.target.value)}
            />
          </label>
          <label className="settings-row">
            <span>
              <strong>{msg.settings.syncInterval}</strong>
              <small>{msg.settings.syncIntervalHint}</small>
            </span>
            <IntervalSelect value={interval} disabled={pending !== null} onChange={setIntervalMinutes} />
          </label>

          {preview ? (
            <div className="settings-row settings-sync__review">
              <div>
                <p>{msg.settings.syncReview(preview.files, formatBytes(preview.bytes))}</p>
                <ul className="settings-sync__roots">
                  {preview.roots.map((root) => (
                    <li key={root}>{describeRoot(root)}</li>
                  ))}
                </ul>
                {preview.remoteHasSettings && (
                  <fieldset className="settings-sync__winner">
                    <legend>{msg.settings.syncRemoteHasSettings}</legend>
                    {(["repo", "local"] as const).map((side) => (
                      <label key={side}>
                        <input
                          type="radio"
                          name="settings-sync-winner"
                          checked={winner === side}
                          disabled={pending !== null}
                          onChange={() => setWinner(side)}
                        />
                        <span>
                          <strong>{side === "repo" ? msg.settings.syncWinnerRepo : msg.settings.syncWinnerLocal}</strong>
                          <small>
                            {side === "repo" ? msg.settings.syncWinnerRepoHint : msg.settings.syncWinnerLocalHint}
                          </small>
                        </span>
                      </label>
                    ))}
                  </fieldset>
                )}
              </div>
              <div className="settings-sync__actions">
                <button
                  type="button"
                  className="settings-secondary-button"
                  disabled={pending !== null}
                  onClick={() => setPreview(null)}
                >
                  {msg.settings.syncBack}
                </button>
                <button
                  type="button"
                  className="settings-primary-button"
                  disabled={pending !== null}
                  onClick={connect}
                >
                  {pending === "connecting" ? msg.settings.syncConnecting : msg.settings.syncConnect}
                </button>
              </div>
            </div>
          ) : (
            <div className="settings-row settings-sync__actions">
              <button
                type="button"
                className="settings-primary-button"
                disabled={pending !== null || input.repoUrl.length === 0}
                onClick={check}
              >
                {pending === "checking" ? msg.settings.syncChecking : msg.settings.syncContinue}
              </button>
            </div>
          )}
          {error && (
            <div className="settings-row settings-sync__error" role="alert">
              {error}
            </div>
          )}
        </div>
      )}

      <div className="settings-card settings-sync__what">
        <strong>{msg.settings.syncWhat}</strong>
        <dl>
          <dt>{msg.settings.syncWhatApp}</dt>
          <dd>{msg.settings.syncWhatAppItems}</dd>
          <dt>{msg.settings.syncWhatClaude}</dt>
          <dd>{msg.settings.syncWhatClaudeItems}</dd>
          <dt>{msg.settings.syncWhatNever}</dt>
          <dd>{msg.settings.syncWhatNeverItems}</dd>
        </dl>
      </div>
    </section>
  );
}
