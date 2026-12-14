import { app, shell } from "electron";
import path from "node:path";

import type { NotificationPermission } from "../types/api";

/**
 * Whether the system lets the app show notifications, and the way to ask.
 *
 * macOS: Electron still posts through the deprecated NSUserNotificationCenter,
 * which can neither report nor request the permission — a notification the
 * user turned off is dropped without a word. The permission is per app and
 * shared with UNUserNotificationCenter, which the app's own native module
 * (native/notification-permission) asks from inside this process: it has to
 * be this process, the system answers for the bundle that asks.
 *
 * The module posts the notifications too: once an app talks to
 * UNUserNotificationCenter, usernoted denies its legacy posts ("You can't mix
 * modern clients with legacy clients") — Electron's Notification would be
 * dropped. Electron's stays for Windows, Linux, and a module that failed.
 *
 * Windows and Linux have no reliable answer: "unknown", and the UI offers
 * the system settings instead.
 */

interface PermissionModule {
  getStatus(): Promise<NotificationPermission>;
  request(): Promise<NotificationPermission>;
  show(options: { title: string; body: string; silent: boolean; payload: string }): Promise<string>;
  onActivated(callback: (payload: string) => void): void;
}

const MODULE_FILE = "notification_permission.node";

/** Notifications settings, on the app's own entry where macOS allows it. */
const MAC_NOTIFICATIONS_PANE = "x-apple.systempreferences:com.apple.Notifications-Settings.extension";
const WINDOWS_NOTIFICATIONS_PAGE = "ms-settings:notifications";

let loaded: PermissionModule | null | undefined;

function permissionModule(): PermissionModule | null {
  if (loaded !== undefined) return loaded;
  loaded = null;
  if (process.platform !== "darwin") return loaded;
  try {
    const file = app.isPackaged
      ? path.join(process.resourcesPath, MODULE_FILE)
      : path.join(app.getAppPath(), "native/notification-permission/build/Release", MODULE_FILE);
    // dlopen, not require: the bundler must not try to resolve the path.
    const holder = { exports: {} as PermissionModule };
    process.dlopen(holder, file);
    loaded = holder.exports;
  } catch (error) {
    console.warn("[notifications] permission module unavailable", error);
  }
  return loaded;
}

export async function getNotificationPermission(): Promise<NotificationPermission> {
  try {
    return (await permissionModule()?.getStatus()) ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** The system prompt the first time; afterwards only the answer it got. */
export async function requestNotificationPermission(): Promise<NotificationPermission> {
  try {
    return (await permissionModule()?.request()) ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Posts a notification natively (macOS). False when the module is not there:
 * the caller falls back to Electron's. A post the system refuses rejects.
 */
export async function showNativeNotification(input: {
  title: string;
  body: string;
  silent?: boolean;
  payload: unknown;
}): Promise<boolean> {
  const native = permissionModule();
  if (!native) return false;
  await native.show({
    title: input.title,
    body: input.body,
    silent: input.silent === true,
    payload: JSON.stringify(input.payload ?? null),
  });
  return true;
}

/** Clicks on the notifications posted natively, with their payload. Once
 * per process: the latest listener wins. */
export function onNativeNotificationActivated(listener: (payload: unknown) => void): void {
  permissionModule()?.onActivated((raw) => {
    let payload: unknown = null;
    try {
      payload = JSON.parse(raw);
    } catch {
      // A payload that is not ours: a click with no target.
    }
    listener(payload);
  });
}

/** Opens the system's notification settings. False where there are none. */
export async function openNotificationSettings(): Promise<boolean> {
  const target =
    process.platform === "darwin"
      ? MAC_NOTIFICATIONS_PANE
      : process.platform === "win32"
        ? WINDOWS_NOTIFICATIONS_PAGE
        : null;
  if (!target) return false;
  try {
    await shell.openExternal(target);
    return true;
  } catch {
    return false;
  }
}
