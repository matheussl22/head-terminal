import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

import { msg } from "../../i18n";
import {
  paneDropPreviewRect,
  paneDropZoneAt,
  type PaneDropZone,
  type PaneRect,
} from "../../core/session-layout";

interface PaneDragLayerProps {
  canvasRef: RefObject<HTMLDivElement | null>;
  /** The panes on the canvas, where they are drawn. */
  rects: PaneRect[];
  /** Off while one pane is zoomed or only one is on the canvas. */
  enabled: boolean;
  onDrop: (sourcePaneId: string, targetPaneId: string, zone: PaneDropZone) => void;
}

interface DragState {
  sourcePaneId: string;
  target: { paneId: string; zone: PaneDropZone } | null;
}

/** Até aqui o ponteiro só clicou: um clique no cabeçalho foca o terminal, e
 * não pode virar um arrasto por um tremor da mão. */
const DRAG_THRESHOLD_PX = 5;

/** O cabeçalho tem botões, o nome da conversa e o campo de renomear: arrastar
 * começa só no resto dele. */
const INTERACTIVE = "button, input, textarea, select, a, [role='button'], [contenteditable='true']";

/** Same inset as the panes (SessionWorkspace), so the preview lines up. */
function rectStyle(rect: PaneRect): CSSProperties {
  return {
    top: `calc(${rect.top}% + (var(--pane-gap) / 2))`,
    left: `calc(${rect.left}% + (var(--pane-gap) / 2))`,
    width: `calc(${rect.width}% - var(--pane-gap))`,
    height: `calc(${rect.height}% - var(--pane-gap))`,
  };
}

function zoneLabel(zone: PaneDropZone): string {
  const labels = msg.terminal.drag;
  switch (zone) {
    case "left":
      return labels.left;
    case "right":
      return labels.right;
    case "top":
      return labels.top;
    case "bottom":
      return labels.bottom;
    case "center":
      return labels.swap;
  }
}

/**
 * Arrastar um terminal pelo cabeçalho e largá-lo sobre outro: num lado dele,
 * que passa a dividir o espaço ao meio, ou no meio, para os dois trocarem de
 * lugar. Escuta o canvas inteiro, então os terminais não precisam saber de
 * nada; o destino sai dos retângulos do layout, não do DOM.
 */
export function PaneDragLayer({ canvasRef, rects, enabled, onDrop }: PaneDragLayerProps) {
  const [drag, setDrag] = useState<DragState | null>(null);
  // The listener lives as long as the canvas; these follow every render.
  const rectsRef = useRef(rects);
  const enabledRef = useRef(enabled);
  const onDropRef = useRef(onDrop);
  rectsRef.current = rects;
  enabledRef.current = enabled;
  onDropRef.current = onDrop;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    let cancelDrag: (() => void) | null = null;

    const onPointerDown = (event: PointerEvent) => {
      if (!enabledRef.current || event.button !== 0 || cancelDrag) {
        return;
      }
      const origin = event.target instanceof Element ? event.target : null;
      const header = origin?.closest(".terminal-pane-header");
      if (!header || origin?.closest(INTERACTIVE)) {
        return;
      }
      const sourcePaneId = header.closest<HTMLElement>("[data-pane-shell]")?.dataset.paneShell;
      if (!sourcePaneId) {
        return;
      }

      const startX = event.clientX;
      const startY = event.clientY;
      let dragging = false;
      let target: DragState["target"] = null;

      const hitTest = (clientX: number, clientY: number): DragState["target"] => {
        const box = canvas.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) {
          return null;
        }
        const x = ((clientX - box.left) / box.width) * 100;
        const y = ((clientY - box.top) / box.height) * 100;
        const rect = rectsRef.current.find(
          (candidate) =>
            x >= candidate.left &&
            x < candidate.left + candidate.width &&
            y >= candidate.top &&
            y < candidate.top + candidate.height,
        );
        if (!rect || rect.paneId === sourcePaneId) {
          return null;
        }
        return {
          paneId: rect.paneId,
          zone: paneDropZoneAt((x - rect.left) / rect.width, (y - rect.top) / rect.height),
        };
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKeyDown, true);
        document.body.classList.remove("pane-dragging");
        cancelDrag = null;
        setDrag(null);
      };

      const onMove = (moveEvent: PointerEvent) => {
        const starting = !dragging;
        if (starting) {
          if (
            Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) <
            DRAG_THRESHOLD_PX
          ) {
            return;
          }
          dragging = true;
          document.body.classList.add("pane-dragging");
        }
        moveEvent.preventDefault();
        const next = hitTest(moveEvent.clientX, moveEvent.clientY);
        // Re-render only when the drop target changes, not on every pixel.
        if (starting || next?.paneId !== target?.paneId || next?.zone !== target?.zone) {
          target = next;
          setDrag({ sourcePaneId, target });
        }
      };

      const onUp = () => {
        const drop = dragging ? target : null;
        finish();
        if (drop) {
          onDropRef.current(sourcePaneId, drop.paneId, drop.zone);
        }
      };

      const onCancel = () => finish();

      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === "Escape") {
          keyEvent.preventDefault();
          keyEvent.stopPropagation();
          finish();
        }
      };

      cancelDrag = finish;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKeyDown, true);
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    return () => {
      canvas.removeEventListener("pointerdown", onPointerDown);
      cancelDrag?.();
    };
  }, [canvasRef]);

  // A pane that leaves the canvas mid-drag (closed, minimized) ends the drag.
  useEffect(() => {
    if (drag && !rects.some((rect) => rect.paneId === drag.sourcePaneId)) {
      setDrag(null);
    }
  }, [drag, rects]);

  if (!drag) {
    return null;
  }

  const sourceRect = rects.find((rect) => rect.paneId === drag.sourcePaneId);
  const targetRect = drag.target
    ? rects.find((rect) => rect.paneId === drag.target?.paneId)
    : undefined;

  return (
    <>
      {sourceRect && <div className="pane-drag-source" style={rectStyle(sourceRect)} />}
      {drag.target && targetRect && (
        <div
          className={`pane-drop-preview pane-drop-preview--${drag.target.zone}`}
          style={rectStyle(paneDropPreviewRect(targetRect, drag.target.zone))}
        >
          <span className="pane-drop-preview__label">{zoneLabel(drag.target.zone)}</span>
        </div>
      )}
    </>
  );
}
