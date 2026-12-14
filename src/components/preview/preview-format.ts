import { getLocale } from "../../i18n";

/** `1536` → `1,5 KB` (in the app's language): the size a viewer shows. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  const number = value.toLocaleString(getLocale(), {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  });
  return `${number} ${units[unit]}`;
}

/** Seconds → `1:05` or `1:02:05`. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return "";
  }
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${secs}`
    : `${minutes}:${secs}`;
}

/** `C:\\g\\tree.FBX` → `.fbx`; empty without one. */
export function fileExtension(path: string): string {
  const name = path.split(/[\\/]/u).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

/** The folder a file is in, spelled as the path spells it. */
export function parentFolder(path: string): string {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return index > 0 ? path.slice(0, index) : path;
}

/** `ht-preview://f/<token>/model.obj?v=3` → `ht-preview://f/<token>/`: where
 * a model's relative references (`model.mtl`, `wood.png`) resolve. */
export function urlBase(url: string): string {
  const bare = url.replace(/[?#].*$/u, "");
  return bare.slice(0, bare.lastIndexOf("/") + 1);
}

/** The `mtllib` files an OBJ names, in order (a name may hold spaces). */
export function parseMtllib(objText: string): string[] {
  const names: string[] = [];
  for (const match of objText.matchAll(/^[ \t]*mtllib[ \t]+(.+?)[ \t]*$/gmu)) {
    const name = match[1].trim();
    if (name && !names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}
