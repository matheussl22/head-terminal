import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useBotsStore } from "../../core/bots-store";
import {
  collectProjectFiles,
  filterGalleryFiles,
  GALLERY_FILTERS,
  type GalleryFile,
  type GalleryFilter,
} from "../../core/preview-gallery";
import { fileName, openPreview } from "../../core/preview-store";
import { getLocale, msg } from "../../i18n";
import type { PreviewFileKind } from "../../types/preview";
import {
  IconAudio,
  IconFile,
  IconFileText,
  IconImage,
  IconModel,
  IconVideo,
} from "../ui/Icons";

const KIND_ICONS: Record<PreviewFileKind, ReactNode> = {
  image: <IconImage size={22} />,
  video: <IconVideo size={22} />,
  audio: <IconAudio size={22} />,
  model: <IconModel size={22} />,
  text: <IconFileText size={22} />,
  other: <IconFile size={22} />,
};

/** `14:32` today, `12/12 14:32` another day. */
function formatWhen(at: number): string {
  const date = new Date(at);
  const today = new Date();
  const time = date.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === today.toDateString()) {
    return time;
  }
  return `${date.toLocaleDateString(getLocale(), { day: "2-digit", month: "2-digit" })} ${time}`;
}

/** An image's thumbnail, read through main once it scrolls into view: a
 * project with hundreds of textures does not ask for all of them up front. */
function ImageThumb({ path, onMissing }: { path: string; onMissing: () => void }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element || visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    window.headTerminal.preview
      .grantFile(path)
      .then((grant) => {
        if (!cancelled) setUrl(grant.url);
      })
      .catch(() => {
        if (!cancelled) onMissing();
      });
    return () => {
      cancelled = true;
    };
  }, [onMissing, path, visible]);

  return (
    <span ref={ref} className="preview-gallery__thumb preview-gallery__thumb--image">
      {url ? (
        <img src={url} alt="" draggable={false} loading="lazy" onError={onMissing} />
      ) : (
        KIND_ICONS.image
      )}
    </span>
  );
}

const GalleryItem = memo(function GalleryItem({ file }: { file: GalleryFile }) {
  const [missing, setMissing] = useState(false);
  const name = fileName(file.path);
  const markMissing = useCallback(() => setMissing(true), []);
  return (
    <button
      type="button"
      className={`preview-gallery__item${missing ? " preview-gallery__item--missing" : ""}`}
      data-testid="preview-gallery-item"
      data-kind={file.kind}
      data-bot={file.botName}
      data-path={file.path}
      title={msg.preview.gallery.itemHint(file.path, file.botName)}
      onClick={() => openPreview({ kind: "file", path: file.path }, { pinnedFromBot: true })}
    >
      {file.kind === "image" && !missing ? (
        <ImageThumb path={file.path} onMissing={markMissing} />
      ) : (
        <span className="preview-gallery__thumb">{KIND_ICONS[file.kind]}</span>
      )}
      <span className="preview-gallery__name">{name}</span>
      <span className="preview-gallery__meta">
        <span className="preview-gallery__bot">{file.botName}</span>
        <span>{missing ? msg.preview.gallery.missing : formatWhen(file.at)}</span>
      </span>
    </button>
  );
});

/**
 * "Arquivos do projeto": a grid of everything the bots of the project open
 * in the Bots view made, newest first, filtered by kind. A click opens the
 * file in a tab of its own.
 */
export function ProjectGallery() {
  const state = useBotsStore((store) => store.state);
  const projectPath = useBotsStore((store) => store.activeProjectPath);
  const [filter, setFilter] = useState<GalleryFilter>("all");
  const files = useMemo(() => collectProjectFiles(state, projectPath), [projectPath, state]);
  const shown = useMemo(() => filterGalleryFiles(files, filter), [files, filter]);

  useEffect(() => {
    // The bots store loads with the toolbar; a gallery restored at startup
    // may come first.
    useBotsStore.getState().init();
  }, []);

  if (!state || !projectPath) {
    return (
      <div className="preview-center">
        <p className="preview-placeholder">{msg.preview.gallery.noProject}</p>
      </div>
    );
  }

  return (
    <div className="preview-gallery" data-testid="preview-gallery-view">
      <div className="preview-viewer-bar" role="toolbar" aria-label={msg.preview.gallery.ariaLabel}>
        {GALLERY_FILTERS.map((value) => (
          <button
            key={value}
            type="button"
            className={`preview-button${filter === value ? " preview-button--on" : ""}`}
            data-testid="preview-gallery-filter"
            data-filter={value}
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {msg.preview.gallery.filters[value]}
          </button>
        ))}
        <span className="preview-viewer-bar__info">{msg.preview.gallery.count(shown.length)}</span>
      </div>
      {shown.length === 0 ? (
        <div className="preview-center">
          <p className="preview-placeholder">
            {files.length === 0 ? msg.preview.gallery.empty : msg.preview.gallery.emptyFilter}
          </p>
        </div>
      ) : (
        <div className="preview-gallery__grid">
          {shown.map((file) => (
            <GalleryItem key={file.path} file={file} />
          ))}
        </div>
      )}
    </div>
  );
}
