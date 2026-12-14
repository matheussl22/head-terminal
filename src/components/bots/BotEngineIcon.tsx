import type { BotEngine } from "../../types/bots";
import { IconAgentClaude, IconAgentCodex } from "../ui/Icons";

/** The engine's logo, the same one the terminals of that agent show. */
export function BotEngineIcon({
  engine,
  size = 13,
  className,
}: {
  engine: BotEngine;
  size?: number;
  className?: string;
}) {
  return engine === "codex" ? (
    <IconAgentCodex size={size} className={className} />
  ) : (
    <IconAgentClaude size={size} className={className} />
  );
}
