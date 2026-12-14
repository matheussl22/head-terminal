import { useEffect, useState } from "react";

import { formatTaskDuration } from "./chat-items";

/** Ticks every second while `active`: the clocks of running work. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * What a bot is doing right now, live: a pulsing dot, the line main sends
 * ("pensando… 950 tokens", "acompanhando Modelagem, Texturas") and how long
 * it has been at it. A model can think for minutes between two visible
 * steps; this is what shows it is still going.
 */
export function ActivityLine({
  text,
  since,
  testId,
}: {
  text: string;
  /** When this activity began. */
  since: number;
  testId: string;
}) {
  const now = useNow(true);
  return (
    <p className="bot-activity" data-testid={testId}>
      <span className="bot-activity__dot" aria-hidden />
      <span className="bot-activity__text" title={text}>
        {text}
      </span>
      <span className="bot-activity__time">{` · ${formatTaskDuration(Math.max(0, now - since))}`}</span>
    </p>
  );
}
