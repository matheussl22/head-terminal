import { useCallback, useEffect, useRef, useState } from "react";

import { botsErrorMessage } from "../../core/bots-store";
import { BOTS_COMPOSER_VOICE_ID, registerComposerVoiceToggle } from "../../core/bots-voice";
import { logEvent } from "../../core/logger";
import { useSessionStore } from "../../core/session-manager";
import {
  cancelVoiceRecording,
  startVoiceRecording,
  stopAndTranscribeVoice,
} from "../../core/voice-bridge";
import { beep, isVoiceInputBlocked, isVoiceInputSupported } from "../../core/voice-input";
import { msg } from "../../i18n";

const ERROR_VISIBLE_MS = 4_000;
const CLOCK_TICK_MS = 500;

/** Dictation goes after what was already typed, never over it. */
export function appendTranscript(draft: string, transcript: string): string {
  const text = transcript.trim();
  if (!text) {
    return draft;
  }
  if (!draft) {
    return text;
  }
  return /\s$/u.test(draft) ? `${draft}${text}` : `${draft} ${text}`;
}

/** 7_400 → "0:07". */
export function formatRecordingTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function setRecording(id: string | null): void {
  useSessionStore.getState().setVoiceRecordingPaneId(id);
}

function isRecordingHere(): boolean {
  return useSessionStore.getState().voiceRecordingPaneId === BOTS_COMPOSER_VOICE_ID;
}

export interface ComposerVoice {
  /** The platform has a microphone route at all: no button otherwise. */
  supported: boolean;
  recording: boolean;
  transcribing: boolean;
  /** A terminal is recording or anything is transcribing. */
  blocked: boolean;
  /** "0:07" while recording. */
  elapsed: string;
  error: string | null;
  toggle: () => void;
  cancel: () => void;
}

/**
 * The composer's microphone, on the terminals' own voice route: first press
 * records, second stops and transcribes, Esc throws the recording away. The
 * text goes to `onTranscript`; nothing is sent. The voice slot in the
 * session store keeps the composer and the panes from recording at once.
 * Unmounting (another master, the view closed) cancels a recording.
 */
export function useComposerVoice(onTranscript: (text: string) => void): ComposerVoice {
  const [supported] = useState(isVoiceInputSupported);
  const recording = useSessionStore(
    (state) => state.voiceRecordingPaneId === BOTS_COMPOSER_VOICE_ID,
  );
  const transcribing = useSessionStore(
    (state) => state.voiceTranscribingPaneId === BOTS_COMPOSER_VOICE_ID,
  );
  const blocked = useSessionStore(
    (state) =>
      state.voiceTranscribingPaneId !== null ||
      (state.voiceRecordingPaneId !== null &&
        state.voiceRecordingPaneId !== BOTS_COMPOSER_VOICE_ID),
  );
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startingRef = useRef(false);
  const onTranscriptRef = useRef(onTranscript);

  useEffect(() => {
    onTranscriptRef.current = onTranscript;
  }, [onTranscript]);

  const showError = useCallback((message: string) => {
    setError(message);
    if (errorTimerRef.current) {
      clearTimeout(errorTimerRef.current);
    }
    errorTimerRef.current = setTimeout(() => setError(null), ERROR_VISIBLE_MS);
  }, []);

  const cancel = useCallback(() => {
    if (!isRecordingHere()) {
      return;
    }
    setRecording(null);
    setStartedAt(null);
    logEvent("info", "bots.voice.cancelled", {});
    void cancelVoiceRecording().catch(() => undefined);
  }, []);

  const toggle = useCallback(() => {
    void (async () => {
      if (isRecordingHere()) {
        if (startingRef.current) {
          // The microphone is still opening: stopping now has nothing to
          // transcribe. The second press waits for it.
          return;
        }
        const store = useSessionStore.getState();
        store.setVoiceRecordingPaneId(null);
        store.setVoiceTranscribingPaneId(BOTS_COMPOSER_VOICE_ID);
        setStartedAt(null);
        beep(440);
        try {
          const text = await stopAndTranscribeVoice();
          if (text.trim()) {
            onTranscriptRef.current(text);
          } else {
            showError(msg.bots.chat.voiceEmpty);
          }
        } catch (transcribeError) {
          logEvent("warn", "bots.voice.transcribe_failed", {
            message: botsErrorMessage(transcribeError),
          });
          showError(botsErrorMessage(transcribeError));
        } finally {
          useSessionStore.getState().setVoiceTranscribingPaneId(null);
        }
        return;
      }

      if (!supported || startingRef.current || isVoiceInputBlocked(BOTS_COMPOSER_VOICE_ID)) {
        return;
      }
      setError(null);
      setRecording(BOTS_COMPOSER_VOICE_ID);
      startingRef.current = true;
      try {
        await startVoiceRecording();
        if (!isRecordingHere()) {
          // Cancelled (Esc, another master) while the microphone opened.
          void cancelVoiceRecording().catch(() => undefined);
          return;
        }
        beep(880);
        const started = Date.now();
        setStartedAt(started);
        setNow(started);
      } catch (startError) {
        if (isRecordingHere()) {
          setRecording(null);
        }
        logEvent("warn", "bots.voice.start_failed", { message: botsErrorMessage(startError) });
        showError(botsErrorMessage(startError));
      } finally {
        startingRef.current = false;
      }
    })();
  }, [showError, supported]);

  // The clock on the button.
  useEffect(() => {
    if (!recording) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, [recording]);

  // Esc throws the recording away, wherever the keyboard is.
  useEffect(() => {
    if (!recording) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cancel, recording]);

  // F9 from the global shortcuts, while this chat is the one on screen.
  useEffect(() => (supported ? registerComposerVoiceToggle(toggle) : undefined), [supported, toggle]);

  useEffect(
    () => () => {
      if (errorTimerRef.current) {
        clearTimeout(errorTimerRef.current);
      }
      cancel();
    },
    [cancel],
  );

  return {
    supported,
    recording,
    transcribing,
    blocked: blocked && !recording,
    elapsed: formatRecordingTime(startedAt === null ? 0 : now - startedAt),
    error,
    toggle,
    cancel,
  };
}
