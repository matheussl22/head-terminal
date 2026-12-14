import { lazy, Suspense, useEffect, useState } from "react";

import { logEvent } from "../../core/logger";
import { fileName, type PreviewTab } from "../../core/preview-store";
import { msg } from "../../i18n";
import type { PreviewFileGrant } from "../../types/preview";
import { MediaViewer, OtherFile, TextViewer } from "./FileViewers";
import { ImageViewer } from "./ImageViewer";

// three.js is big: it loads the first time a model is opened, never with
// the app (nor in the tests of anything else).
const ModelViewer = lazy(() => import("./ModelViewer"));

type FileState =
  | { status: "loading" }
  | { status: "ready"; grant: PreviewFileGrant; url: string; version: number }
  | { status: "missing"; message: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The grant a file tab loads from, asked for again whenever the file may
 * have changed: the tab asked for again (a bot reopening what it just
 * rewrote), the window coming back to the front, "tentar de novo". Only a
 * new modification time reloads the viewer; when main hands back the very
 * same URL for new bytes, a `?v=` keeps the old ones from coming out of
 * Chromium's cache.
 */
function useFileGrant(path: string, revision: number) {
  const [state, setState] = useState<FileState>({ status: "loading" });
  const [check, setCheck] = useState(0);

  useEffect(() => {
    const onFocus = () => setCheck((value) => value + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  useEffect(() => {
    let cancelled = false;
    window.headTerminal.preview
      .grantFile(path)
      .then((grant) => {
        if (cancelled) return;
        setState((previous) => {
          if (
            previous.status === "ready" &&
            previous.grant.modifiedAt === grant.modifiedAt &&
            previous.grant.bytes === grant.bytes
          ) {
            return previous;
          }
          const version = previous.status === "ready" ? previous.version + 1 : 0;
          const sameUrl = previous.status === "ready" && previous.grant.url === grant.url;
          const url =
            version > 0 && sameUrl
              ? `${grant.url}${grant.url.includes("?") ? "&" : "?"}v=${grant.modifiedAt}`
              : grant.url;
          return { status: "ready", grant, url, version };
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        logEvent("warn", "preview.grant_failed", { message: errorMessage(error) });
        setState({ status: "missing", message: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [path, revision, check]);

  return { state, retry: () => setCheck((value) => value + 1) };
}

/** A local file, in the viewer its kind calls for. */
export function FileTab({ tab, visible }: { tab: PreviewTab; visible: boolean }) {
  const path = tab.source.kind === "file" ? tab.source.path : "";
  const { state, retry } = useFileGrant(path, tab.revision);
  const name = fileName(path);

  if (state.status === "loading") {
    return <p className="preview-placeholder">{msg.preview.file.loading}</p>;
  }

  if (state.status === "missing") {
    return (
      <div className="preview-center">
        <div className="preview-card preview-card--error" data-testid="preview-error" role="alert">
          <strong className="preview-card__title">{msg.preview.file.notFound}</strong>
          <span className="preview-card__detail">{msg.preview.file.notFoundDetail(path)}</span>
          <button type="button" className="preview-button" onClick={retry}>
            {msg.preview.file.retry}
          </button>
        </div>
      </div>
    );
  }

  const { grant, url } = state;
  switch (grant.kind) {
    case "image":
      return <ImageViewer key={url} url={url} name={name} bytes={grant.bytes} />;
    case "video":
    case "audio":
      return <MediaViewer key={url} url={url} kind={grant.kind} name={name} bytes={grant.bytes} />;
    case "text":
      return <TextViewer key={url} url={url} bytes={grant.bytes} />;
    case "model":
      return (
        <Suspense fallback={<p className="preview-placeholder">{msg.preview.model.loadingViewer}</p>}>
          <ModelViewer key={url} url={url} path={path} bytes={grant.bytes} visible={visible} />
        </Suspense>
      );
    default:
      return <OtherFile name={grant.name || name} path={path} bytes={grant.bytes} />;
  }
}
