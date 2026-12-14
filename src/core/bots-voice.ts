/**
 * The bots chat's microphone, seen from outside the chat. Recording shares
 * the terminals' voice slot in the session store (`voiceRecordingPaneId` /
 * `voiceTranscribingPaneId`) under this fixed id, so the composer and a pane
 * never record at the same time. Nothing compares the slot with a real pane
 * beyond equality, so this id is never mistaken for one.
 *
 * F9 is handled by the global shortcuts (useAppShortcuts), which must not
 * import the chat: the chat registers its toggle here while it is on screen.
 * Kept free of imports so either side can use it.
 */
export const BOTS_COMPOSER_VOICE_ID = "bots-composer";

let toggleHandler: (() => void) | null = null;

/** The chat of the selected master, while mounted. Returns the unregister. */
export function registerComposerVoiceToggle(handler: () => void): () => void {
  toggleHandler = handler;
  return () => {
    if (toggleHandler === handler) {
      toggleHandler = null;
    }
  };
}

/** F9 in the Bots view: starts or stops dictating into the composer. False
 * when no chat is there to take it (no master selected). */
export function toggleComposerVoice(): boolean {
  if (!toggleHandler) {
    return false;
  }
  toggleHandler();
  return true;
}
