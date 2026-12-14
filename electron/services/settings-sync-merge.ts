/**
 * How settings sync settles a file both machines changed. Claude Code
 * rewrites `.claude.json` and `settings.json` all the time, so a line merge
 * would call a conflict on nearly every sync: JSON is merged key by key, the
 * append-only logs (`*.jsonl`) line by line, and only where the same key
 * changed on both sides does one side — the preferred one — win.
 */

export type MergeSide = "ours" | "theirs";

const MISSING = Symbol("missing");
type Slot = unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScalarList(value: unknown): value is Array<string | number | boolean | null> {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item === null || typeof item === "string" || typeof item === "number" || typeof item === "boolean",
    )
  );
}

function has(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function equal(a: Slot, b: Slot): boolean {
  if (a === b) {
    return true;
  }
  if (a === MISSING || b === MISSING) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => equal(item, b[index]))
    );
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => has(b, key) && equal(a[key], b[key]));
  }
  return false;
}

/** Item by item: what either side added stays, what either side removed goes. */
function mergeLists(
  base: ReadonlyArray<unknown>,
  ours: ReadonlyArray<unknown>,
  theirs: ReadonlyArray<unknown>,
): unknown[] {
  const keyOf = (item: unknown) => JSON.stringify(item);
  const inBase = new Set(base.map(keyOf));
  const inOurs = new Set(ours.map(keyOf));
  const inTheirs = new Set(theirs.map(keyOf));
  const out: unknown[] = [];
  const seen = new Set<string>();
  const take = (item: unknown, other: Set<string>) => {
    const key = keyOf(item);
    // In the base and gone from the other side: that side removed it.
    if (seen.has(key) || (inBase.has(key) && !other.has(key))) {
      return;
    }
    seen.add(key);
    out.push(item);
  };
  for (const item of theirs) take(item, inOurs);
  for (const item of ours) take(item, inTheirs);
  return out;
}

function merge3(base: Slot, ours: Slot, theirs: Slot, prefer: MergeSide): Slot {
  if (equal(ours, theirs)) {
    return ours;
  }
  if (equal(base, ours)) {
    return theirs;
  }
  if (equal(base, theirs)) {
    return ours;
  }
  if (isRecord(ours) && isRecord(theirs)) {
    const baseRecord = isRecord(base) ? base : {};
    const out: Record<string, unknown> = {};
    const keys = [...Object.keys(theirs), ...Object.keys(ours).filter((key) => !has(theirs, key))];
    for (const key of keys) {
      const value = merge3(
        has(baseRecord, key) ? baseRecord[key] : MISSING,
        has(ours, key) ? ours[key] : MISSING,
        has(theirs, key) ? theirs[key] : MISSING,
        prefer,
      );
      if (value !== MISSING) {
        // A key named "__proto__" is data here, not the prototype.
        Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
      }
    }
    return out;
  }
  if (isScalarList(ours) && isScalarList(theirs)) {
    return mergeLists(isScalarList(base) ? base : [], ours, theirs);
  }
  return prefer === "ours" ? ours : theirs;
}

function parse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** The indentation the file already uses, so a merged file reads the same. */
function indentOf(text: string): string | number {
  const match = /\n([ \t]+)\S/.exec(text);
  if (match) {
    return match[1];
  }
  return text.includes("\n") ? 2 : 0;
}

/**
 * Three-way merge of two JSON documents. `base` is null when both sides
 * added the file. Null when any side does not parse — the caller then falls
 * back to taking one whole file.
 */
export function mergeJsonText(
  base: string | null,
  ours: string,
  theirs: string,
  prefer: MergeSide,
): string | null {
  const parsedOurs = parse(ours);
  const parsedTheirs = parse(theirs);
  const parsedBase = base === null ? null : parse(base);
  if (!parsedOurs.ok || !parsedTheirs.ok || (parsedBase !== null && !parsedBase.ok)) {
    return null;
  }
  const merged = merge3(
    parsedBase === null ? MISSING : parsedBase.value,
    parsedOurs.value,
    parsedTheirs.value,
    prefer,
  );
  const shape = prefer === "ours" ? ours : theirs;
  const indent = indentOf(shape);
  const text = indent === 0 ? JSON.stringify(merged) : JSON.stringify(merged, null, indent);
  return shape.endsWith("\n") ? `${text}\n` : text;
}

/**
 * Append-only logs (history, transcripts): every line either side has, the
 * preferred side's first and the other side's additions after them.
 */
export function mergeJsonLines(
  base: string | null,
  ours: string,
  theirs: string,
  prefer: MergeSide,
): string {
  const lines = (text: string | null) => (text ?? "").split("\n").filter((line) => line.length > 0);
  const first = lines(prefer === "ours" ? ours : theirs);
  const second = lines(prefer === "ours" ? theirs : ours);
  const inBase = new Set(lines(base));
  const present = new Set(first);
  const added = second.filter((line) => !present.has(line) && !inBase.has(line));
  const out = [...first, ...added];
  return out.length === 0 ? "" : `${out.join("\n")}\n`;
}
