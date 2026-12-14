import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { msg } from "../../i18n";
import { IconFit } from "../ui/Icons";
import { formatBytes } from "./preview-format";

const MIN_SCALE = 0.02;
const MAX_SCALE = 64;
/** An image with no intrinsic size (an SVG without width/height). */
const FALLBACK_SIZE = 512;

interface View {
  scale: number;
  x: number;
  y: number;
  /** Following the area: refit when it resizes. */
  fit: boolean;
}

function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

/**
 * An image at any zoom: the wheel zooms around the cursor, dragging moves
 * it, "Ajustar" fits it to the area and "100%" shows it pixel for pixel —
 * over a checkerboard, so a texture's transparency shows.
 */
export function ImageViewer({ url, name, bytes }: { url: string; name: string; bytes: number }) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState<View>({ scale: 1, x: 0, y: 0, fit: true });
  const drag = useRef<{ pointerId: number; x: number; y: number; originX: number; originY: number } | null>(
    null,
  );
  const [dragging, setDragging] = useState(false);

  const fitView = useCallback((): View | null => {
    const frame = frameRef.current;
    if (!frame || !natural || frame.clientWidth === 0 || frame.clientHeight === 0) {
      return null;
    }
    const { clientWidth: width, clientHeight: height } = frame;
    const scale = clampScale(Math.min(width / natural.width, height / natural.height));
    return {
      scale,
      x: (width - natural.width * scale) / 2,
      y: (height - natural.height * scale) / 2,
      fit: true,
    };
  }, [natural]);

  const actualView = useCallback(
    (anchorX?: number, anchorY?: number): View | null => {
      const frame = frameRef.current;
      if (!frame || !natural) {
        return null;
      }
      if (anchorX === undefined || anchorY === undefined) {
        return {
          scale: 1,
          x: (frame.clientWidth - natural.width) / 2,
          y: (frame.clientHeight - natural.height) / 2,
          fit: false,
        };
      }
      // The pixel under the cursor stays under it.
      return {
        scale: 1,
        x: anchorX - (anchorX - view.x) / view.scale,
        y: anchorY - (anchorY - view.y) / view.scale,
        fit: false,
      };
    },
    [natural, view],
  );

  useLayoutEffect(() => {
    const next = fitView();
    if (next) {
      setView(next);
    }
  }, [fitView]);

  // The dock resized (dragged, the window): a fitted image fits again.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      setView((current) => (current.fit ? (fitView() ?? current) : current));
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [fitView]);

  // Not passive: the wheel zooms the image, it never scrolls the dock.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) {
      return;
    }
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = frame.getBoundingClientRect();
      const pointX = event.clientX - rect.left;
      const pointY = event.clientY - rect.top;
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      setView((current) => {
        const scale = clampScale(current.scale * Math.exp(-delta * 0.0015));
        const ratio = scale / current.scale;
        return {
          scale,
          x: pointX - (pointX - current.x) * ratio,
          y: pointY - (pointY - current.y) * ratio,
          fit: false,
        };
      });
    };
    frame.addEventListener("wheel", onWheel, { passive: false });
    return () => frame.removeEventListener("wheel", onWheel);
  }, []);

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      originX: view.x,
      originY: view.y,
    };
    setDragging(true);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) {
      return;
    }
    setView((current) => ({
      ...current,
      x: start.originX + event.clientX - start.x,
      y: start.originY + event.clientY - start.y,
      fit: false,
    }));
  };

  const endDrag = () => {
    drag.current = null;
    setDragging(false);
  };

  const onDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const next = view.fit
      ? actualView(event.clientX - rect.left, event.clientY - rect.top)
      : fitView();
    if (next) {
      setView(next);
    }
  };

  const percent = Math.round(view.scale * 100);
  const checker = `${16 / view.scale}px ${16 / view.scale}px`;

  return (
    <div className="preview-image">
      <div className="preview-viewer-bar">
        <button
          type="button"
          className={`preview-button${view.fit ? " preview-button--on" : ""}`}
          title={msg.preview.image.fitHint}
          aria-pressed={view.fit}
          disabled={!natural}
          onClick={() => {
            const next = fitView();
            if (next) setView(next);
          }}
        >
          <IconFit size={13} />
          <span>{msg.preview.image.fit}</span>
        </button>
        <button
          type="button"
          className={`preview-button${!view.fit && view.scale === 1 ? " preview-button--on" : ""}`}
          title={msg.preview.image.actualHint}
          disabled={!natural}
          onClick={() => {
            const next = actualView();
            if (next) setView(next);
          }}
        >
          {msg.preview.image.actual}
        </button>
        <span className="preview-viewer-bar__info" data-testid="preview-image-info">
          {natural && <span className="preview-viewer-bar__zoom">{msg.preview.image.zoom(percent)}</span>}
          {natural && <span>{msg.preview.image.dimensions(natural.width, natural.height)}</span>}
          <span>{formatBytes(bytes)}</span>
        </span>
      </div>
      <div
        ref={frameRef}
        className={`preview-image__frame${dragging ? " preview-image__frame--dragging" : ""}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        onDoubleClick={onDoubleClick}
      >
        {failed ? (
          <p className="preview-placeholder" data-testid="preview-error">
            {msg.preview.file.loadFailed}
          </p>
        ) : (
          <img
            data-testid="preview-image"
            className={`preview-image__img${view.scale >= 2 ? " preview-image__img--pixelated" : ""}`}
            src={url}
            alt={name}
            draggable={false}
            data-width={natural?.width}
            data-height={natural?.height}
            style={{
              visibility: natural ? "visible" : "hidden",
              width: natural?.width,
              height: natural?.height,
              transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
              backgroundSize: checker,
            }}
            onLoad={(event) => {
              const image = event.currentTarget;
              setNatural({
                width: image.naturalWidth || FALLBACK_SIZE,
                height: image.naturalHeight || FALLBACK_SIZE,
              });
            }}
            onError={() => setFailed(true)}
          />
        )}
      </div>
    </div>
  );
}
