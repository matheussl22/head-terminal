import { memo, useEffect, useMemo, useState } from "react";

import { logEvent } from "../../core/logger";
import { msg } from "../../i18n";
import { IconAudio, IconFile, IconWrapText } from "../ui/Icons";
import { fileExtension, formatBytes, formatDuration } from "./preview-format";

/** More than this is shown cut, with a warning: a 300 MB log would freeze
 * the dock, and nobody reads that far in a preview. */
export const TEXT_PREVIEW_LIMIT = 2 * 1024 * 1024;
/** Lines per block: each block is laid out only near the screen. */
const TEXT_CHUNK_LINES = 200;

/** The first `limit` bytes of a URL, without reading the rest. */
export async function readTextHead(
  url: string,
  limit: number = TEXT_PREVIEW_LIMIT,
): Promise<{ text: string; truncated: boolean }> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const decoder = new TextDecoder("utf-8");
  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return {
      text: decoder.decode(buffer.subarray(0, limit)),
      truncated: buffer.byteLength > limit,
    };
  }
  const chunks: Uint8Array[] = [];
  let received = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const room = limit - received;
    if (value.byteLength > room) {
      chunks.push(value.subarray(0, room));
      received = limit;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    received += value.byteLength;
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: decoder.decode(merged), truncated };
}

const TextChunk = memo(function TextChunk({ lines, first }: { lines: string[]; first: number }) {
  return (
    <div
      className="preview-text__chunk"
      style={{ containIntrinsicBlockSize: `auto ${lines.length * 18}px` }}
    >
      {lines.map((line, index) => (
        <div key={index} className="preview-text__line" data-n={first + index}>
          {line || "​"}
        </div>
      ))}
    </div>
  );
});

/** A text file: monospaced, numbered lines, wrapping on request. */
export function TextViewer({ url, bytes }: { url: string; bytes: number }) {
  const [content, setContent] = useState<{ text: string; truncated: boolean } | null>(null);
  const [failed, setFailed] = useState(false);
  const [wrap, setWrap] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setContent(null);
    setFailed(false);
    readTextHead(url)
      .then((result) => {
        if (!cancelled) setContent(result);
      })
      .catch((error: unknown) => {
        logEvent("warn", "preview.text_read_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [url]);

  const chunks = useMemo(() => {
    if (!content) {
      return [];
    }
    const lines = content.text.replace(/\r\n?/gu, "\n").split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    const blocks: Array<{ first: number; lines: string[] }> = [];
    for (let start = 0; start < lines.length; start += TEXT_CHUNK_LINES) {
      blocks.push({ first: start + 1, lines: lines.slice(start, start + TEXT_CHUNK_LINES) });
    }
    return blocks;
  }, [content]);
  const lineCount = chunks.reduce((sum, chunk) => sum + chunk.lines.length, 0);
  const digits = String(Math.max(lineCount, 1)).length;

  return (
    <div className="preview-text-viewer">
      <div className="preview-viewer-bar">
        <button
          type="button"
          className={`preview-button${wrap ? " preview-button--on" : ""}`}
          aria-pressed={wrap}
          data-testid="preview-text-wrap"
          onClick={() => setWrap((value) => !value)}
        >
          <IconWrapText size={13} />
          <span>{msg.preview.text.wrap}</span>
        </button>
        <span className="preview-viewer-bar__info">
          {content && <span>{msg.preview.text.lines(lineCount)}</span>}
          <span>{formatBytes(bytes)}</span>
        </span>
      </div>
      {content?.truncated && (
        <p className="preview-notice" role="status">
          {msg.preview.text.truncated(formatBytes(TEXT_PREVIEW_LIMIT), formatBytes(bytes))}
        </p>
      )}
      {failed ? (
        <p className="preview-placeholder" data-testid="preview-error">
          {msg.preview.text.readFailed}
        </p>
      ) : !content ? (
        <p className="preview-placeholder">{msg.preview.file.loading}</p>
      ) : (
        <div
          className={`preview-text${wrap ? " preview-text--wrap" : ""}`}
          data-testid="preview-text"
          data-lines={lineCount}
          data-truncated={content.truncated ? "true" : undefined}
          style={{ ["--preview-gutter" as string]: `${digits + 1}ch` }}
          tabIndex={0}
        >
          {chunks.map((chunk) => (
            <TextChunk key={chunk.first} lines={chunk.lines} first={chunk.first} />
          ))}
        </div>
      )}
    </div>
  );
}

/** A video or a sound, with the system's own controls. */
export function MediaViewer({
  url,
  kind,
  name,
  bytes,
}: {
  url: string;
  kind: "video" | "audio";
  name: string;
  bytes: number;
}) {
  const [meta, setMeta] = useState<{ duration: number; width?: number; height?: number } | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  const info = (
    <span className="preview-viewer-bar__info">
      {meta?.width && meta.height ? <span>{msg.preview.image.dimensions(meta.width, meta.height)}</span> : null}
      {meta && Number.isFinite(meta.duration) ? (
        <span>{msg.preview.media.duration(formatDuration(meta.duration))}</span>
      ) : null}
      <span>{formatBytes(bytes)}</span>
    </span>
  );

  if (failed) {
    return (
      <p className="preview-placeholder" data-testid="preview-error">
        {msg.preview.file.loadFailed}
      </p>
    );
  }

  if (kind === "video") {
    return (
      <div className="preview-media preview-media--video">
        <div className="preview-viewer-bar">{info}</div>
        <div className="preview-media__stage">
          <video
            data-testid="preview-video"
            className="preview-media__video"
            src={url}
            controls
            preload="metadata"
            onLoadedMetadata={(event) => {
              const video = event.currentTarget;
              setMeta({ duration: video.duration, width: video.videoWidth, height: video.videoHeight });
            }}
            onError={() => setFailed(true)}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="preview-media preview-media--audio">
      <div className="preview-viewer-bar">{info}</div>
      <div className="preview-media__stage">
        <div className="preview-media__card">
          <IconAudio size={28} className="preview-media__glyph" />
          <span className="preview-media__name" title={name}>
            {name}
          </span>
          <audio
            data-testid="preview-audio"
            className="preview-media__audio"
            src={url}
            controls
            preload="metadata"
            onLoadedMetadata={(event) => setMeta({ duration: event.currentTarget.duration })}
            onError={() => setFailed(true)}
          />
        </div>
      </div>
    </div>
  );
}

/** A file the viewer has no preview for: what it is, and why. */
export function OtherFile({ name, path, bytes }: { name: string; path: string; bytes: number }) {
  const extension = fileExtension(path);
  return (
    <div className="preview-center">
      <div className="preview-card" data-testid="preview-other">
        <IconFile size={28} className="preview-card__glyph" />
        <strong className="preview-card__title" title={path}>
          {name}
        </strong>
        <span className="preview-card__meta">{formatBytes(bytes)}</span>
        <span className="preview-card__detail">
          {msg.preview.file.otherTitle} —{" "}
          {extension
            ? msg.preview.file.otherReason(extension)
            : msg.preview.file.otherReasonNoExtension}
        </span>
      </div>
    </div>
  );
}
