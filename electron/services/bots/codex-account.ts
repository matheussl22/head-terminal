import { readFile } from "node:fs/promises";
import path from "node:path";

import { codexHome } from "../codex-usage";

/**
 * The Codex login the bots run on: the same `~/.codex` (or `CODEX_HOME`) the
 * Codex terminals use. Only who is logged in is read here, for the account
 * picker; the tokens stay where they are and are never sent anywhere.
 */
export interface CodexAccountInfo {
  available: boolean;
  email: string | null;
  plan: string | null;
}

const MAX_CLAIM_LENGTH = 120;

function claims(jwt: unknown): Record<string, unknown> | null {
  if (typeof jwt !== "string") return null;
  const payload = jwt.split(".")[1];
  if (!payload) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function short(value: unknown): string | null {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, MAX_CLAIM_LENGTH)
    : null;
}

/** Who `auth.json` says is logged in; `available: false` without a login. */
export function codexAccountFrom(raw: string): CodexAccountInfo {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { available: false, email: null, plan: null };
  }
  const tokens = (parsed?.tokens ?? null) as Record<string, unknown> | null;
  const hasChatGpt = Boolean(tokens && typeof tokens.access_token === "string" && tokens.access_token);
  const hasKey = typeof parsed?.OPENAI_API_KEY === "string" && Boolean(parsed.OPENAI_API_KEY);
  if (!hasChatGpt && !hasKey) return { available: false, email: null, plan: null };
  const id = claims(tokens?.id_token);
  const auth = (id?.["https://api.openai.com/auth"] ?? null) as Record<string, unknown> | null;
  return {
    available: true,
    email: short(id?.email),
    plan: short(auth?.chatgpt_plan_type),
  };
}

export async function readCodexAccount(home: string, env: NodeJS.ProcessEnv = process.env): Promise<CodexAccountInfo> {
  try {
    return codexAccountFrom(await readFile(path.join(codexHome(home, env), "auth.json"), "utf8"));
  } catch {
    return { available: false, email: null, plan: null };
  }
}

/** Where Codex saves the images it generates, one folder per thread. */
export function codexGeneratedImagesDir(home: string, threadId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(codexHome(home, env), "generated_images", threadId);
}
