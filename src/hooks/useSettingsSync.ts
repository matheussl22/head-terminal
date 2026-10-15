import { useEffect, useState } from "react";

import { logError } from "../core/logger";
import { syncSettingsNow } from "../core/settings-sync";
import type { SettingsSyncStatus } from "../types/settings-sync";

/** The first sync waits for the sessions to come back. */
const STARTUP_DELAY_MS = 8_000;

interface Schedule {
  repo: string;
  intervalMinutes: number;
}

/**
 * Settings sync's schedule: once shortly after launch, then every chosen
 * interval while a repo is connected. Main runs one sync at a time, so
 * "Sync now" in Settings never collides with this one.
 */
export function useSettingsSync(): void {
  const [schedule, setSchedule] = useState<Schedule | null>(null);

  useEffect(() => {
    const api = window.headTerminal?.settingsSync;
    if (!api) {
      return;
    }
    let cancelled = false;
    const take = (status: SettingsSyncStatus) => {
      if (cancelled) return;
      const next = status.config
        ? { repo: `${status.config.repoUrl}#${status.config.branch}`, intervalMinutes: status.config.intervalMinutes }
        : null;
      setSchedule((current) =>
        current?.repo === next?.repo && current?.intervalMinutes === next?.intervalMinutes ? current : next,
      );
    };
    void api
      .getStatus()
      .then(take)
      .catch((error: unknown) => logError("settings_sync.status_failed", error));
    const unsubscribe = api.onStatus(take);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!schedule) {
      return;
    }
    const run = () => {
      void syncSettingsNow().catch((error: unknown) => logError("settings_sync.run_failed", error));
    };
    const first = window.setTimeout(run, STARTUP_DELAY_MS);
    const every = schedule.intervalMinutes > 0 ? window.setInterval(run, schedule.intervalMinutes * 60_000) : null;
    return () => {
      window.clearTimeout(first);
      if (every !== null) window.clearInterval(every);
    };
  }, [schedule]);
}
