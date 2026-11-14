// Builds the app's own native module (macOS only): the notification
// permission check, see native/notification-permission. N-API, so one build
// serves Node and Electron alike — no rebuild against Electron's headers.
// Forge runs this before `start` and `package` (forge.config.ts).
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const directory = path.join(root, "native/notification-permission");
const source = path.join(directory, "notification_permission.mm");
const output = path.join(directory, "build/Release/notification_permission.node");

export function buildNative() {
  if (process.platform !== "darwin") return;
  if (existsSync(output) && statSync(output).mtimeMs >= statSync(source).mtimeMs) return;
  const nodeGyp = path.join(root, "node_modules/.bin/node-gyp");
  execFileSync(nodeGyp, ["rebuild", `--directory=${directory}`], { stdio: "inherit" });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) buildNative();
