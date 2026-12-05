import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { ExternalLink, FileSpreadsheet, Trash2 } from 'lucide-react';
import type {
  Annotation,
  Crop,
  EditorTool,
  ExistingTextBlock,
  FormField,
  Point,
  RenderedPage,
  Signature,
  TextMask,
} from '../editorTypes';
import type { BrowserPdfSession, RenderPriority } from '../pdf/browserPdfEngine';
import { computeResponsiveDisplayDimensions } from '../pdf/coordinates';

type BoxDraftType =
  | 'rect'
  | 'ellipse'
  | 'highlight'
  | 'underline'
  | 'strikethrough'
  | 'whiteout'
  | 'line'
  | 'arrow'
  | 'link'
  | 'crop';

type Draft =
  | { type: BoxDraftType; start: Point; current: Point }
  | { type: 'pen'; points: Point[] };

type DragAction =
  | {
      kind: 'move';
      id: string;
      start: Point;
      initial: Annotation;
      moved: boolean;
    }
  | {
      kind: 'resize';
      id: string;
      start: Point;
      initial: Extract<Annotation, { width: number; height: number }>;
      moved: boolean;
    };

type TextEditorState = {
  id?: string;
  sourceTextId?: string;
  mask?: TextMask;
  x: number;
  y: number;
  value: string;
  fontSize: number;
  font: string;
  bold: boolean;
  italic: boolean;
  color: string;
  backgroundColor?: string;
};

type LinkEditorState = {
  id: string;
  x: number;
  y: number;
  mode: 'url' | 'page';
  url: string;
  targetPage: number;
};

type Props = {
  page: RenderedPage;
  pageNumber: number;
  totalPages: number;
  isActivePage: boolean;
  pdfSession: BrowserPdfSession | null;
  isWithinRenderWindow: boolean;
  renderPriority: RenderPriority;
  stageWidthPx?: number;
  annotations: Annotation[];
  selectedId: string | null;
  searchHighlightQuery?: string;
  tool: EditorTool;
  color: string;
  fillColor: string;
  strokeWidth: number;
  opacity: number;
  fontSize: number;
  font: string;
  bold: boolean;
  italic: boolean;
  stampLabel: string;
  zoom: number;
  signature: Signature | null;
  crop: Crop | null;
  onActivatePage: () => void;
  onAdd: (annotation: Annotation, keepTool?: boolean) => void;
  onSelect: (id: string | null) => void;
  onUpdate: (id: string, patch: Record<string, unknown>, recordHistory?: boolean) => void;
  onDelete: (id: string) => void;
  onCommitHistory: () => void;
  onCropDraft: (crop: Crop | null) => void;
  onPlaceSignature: (pageId: string, point: Point) => void;
  onPageMetadataLoaded?: (pageId: string, payload: { textBlocks: ExistingTextBlock[]; fields: FormField[] }) => void;
  onRenderComplete?: (pageId: string, durationMs: number) => void;
};

const uid = () => `a-${Math.random().toString(36).slice(2, 10)}`;

function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

function annotationBounds(
  annotation: Annotation,
  pageWidthPt: number,
  pageHeightPt: number,
): { x: number; y: number; width: number; height: number } {
  if (annotation.type === 'pen') {
    const xs = annotation.points.map((point) => point.x);
    const ys = annotation.points.map((point) => point.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return {
      x,
      y,
      width: Math.max(0.015, Math.max(...xs) - x),
      height: Math.max(0.015, Math.max(...ys) - y),
    };
  }
  if (annotation.type === 'arrow' || annotation.type === 'line') {
    const x = Math.min(annotation.x1, annotation.x2);
    const y = Math.min(annotation.y1, annotation.y2);
    return {
      x,
      y,
      width: Math.max(0.015, Math.abs(annotation.x2 - annotation.x1)),
      height: Math.max(0.015, Math.abs(annotation.y2 - annotation.y1)),
    };
  }
  if (annotation.type === 'symbol') {
    const w = (annotation.sizePt * 1.1) / Math.max(1, pageWidthPt);
    const h = (annotation.sizePt * 1.1) / Math.max(1, pageHeightPt);
    return {
      x: clamp(annotation.x - w / 2),
      y: clamp(annotation.y - h / 2),
      width: w,
      height: h,
    };
  }
  if (annotation.type === 'text') {
    if (annotation.mask && !annotation.text.trim()) {
      return annotation.mask;
    }
    const lines = (annotation.text || ' ').split('\n');
    const longest = Math.max(...lines.map((line) => line.length), 2);
    const ascentNorm = (annotation.fontSize * 0.88) / Math.max(1, pageHeightPt);
    const totalHeightNorm =
      (((lines.length - 1) * 1.25 + 1.15) * annotation.fontSize) / Math.max(1, pageHeightPt);
    const widthNorm = Math.min(
      0.95,
      Math.max(
        annotation.mask?.width ?? 0.04,
        (longest * annotation.fontSize * 0.56) / Math.max(1, pageWidthPt),
      ),
    );
    return {
      x: annotation.x,
      y: Math.max(0, annotation.y - ascentNorm),
      width: widthNorm,
      height: Math.min(0.85, totalHeightNorm),
    };
  }
  return {
    x: annotation.x,
    y: annotation.y,
    width: annotation.width,
    height: annotation.height,
  };
}

function translateAnnotation(initial: Annotation, dx: number, dy: number): Record<string, unknown> {
  if (initial.type === 'pen') {
    return {
      points: initial.points.map((pt) => ({
        x: clamp(pt.x + dx),
        y: clamp(pt.y + dy),
      })),
    };
  }
  if (initial.type === 'arrow' || initial.type === 'line') {
    return {
      x1: clamp(initial.x1 + dx),
      y1: clamp(initial.y1 + dy),
      x2: clamp(initial.x2 + dx),
      y2: clamp(initial.y2 + dy),
    };
  }
  if (initial.type === 'symbol') {
    return {
      x: clamp(initial.x + dx, 0.01, 0.99),
      y: clamp(initial.y + dy, 0.01, 0.99),
    };
  }
  if (initial.type === 'text') {
    // Note: if this text had an original PDF mask, keep the mask anchored at the original PDF glyph spot!
    return {
      x: clamp(initial.x + dx, 0, 0.96),
      y: clamp(initial.y + dy, 0.02, 0.99),
    };
  }
  return {
    x: clamp(initial.x + dx, 0, Math.max(0, 1 - initial.width)),
    y: clamp(initial.y + dy, 0, Math.max(0, 1 - initial.height)),
  };
}

function makeRect(start: Point, current: Point) {
  return {
    x: Math.min(start.x, current.x),
    y: Math.min(start.y, current.y),
    width: Math.abs(current.x - start.x),
    height: Math.abs(current.y - start.y),
  };
}

function isResizable(
  annotation: Annotation,
): annotation is Extract<Annotation, { width: number; height: number }> {
  return (
    annotation.type === 'image' ||
    annotation.type === 'rect' ||
    annotation.type === 'ellipse' ||
    annotation.type === 'highlight' ||
    annotation.type === 'underline' ||
    annotation.type === 'strikethrough' ||
    annotation.type === 'whiteout' ||
    annotation.type === 'field' ||
    annotation.type === 'stamp' ||
    annotation.type === 'note' ||
    annotation.type === 'link'
  );
}

export function EditorCanvas({
  page,
  pageNumber,
  totalPages,
  isActivePage,
  pdfSession,
  isWithinRenderWindow,
  renderPriority,
  stageWidthPx,
  annotations,
  selectedId,
  searchHighlightQuery,
  tool,
  color,
  fillColor,
  strokeWidth,
  opacity,
  fontSize,
  font,
  bold,
  italic,
  stampLabel,
  zoom,
  signature,
  crop,
  onActivatePage,
  onAdd,
  onSelect,
  onUpdate,
  onDelete,
  onCommitHistory,
  onCropDraft,
  onPlaceSignature,
  onPageMetadataLoaded,
  onRenderComplete,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement>(null);
  const sessionRef = useRef<BrowserPdfSession | null>(pdfSession);
  const pageIdRef = useRef<string>(page.id);
  useEffect(() => {
    sessionRef.current = pdfSession;
    pageIdRef.current = page.id;
  }, [pdfSession, page.id]);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [dragAction, setDragAction] = useState<DragAction | null>(null);
  const [textDraft, setTextDraft] = useState<TextEditorState | null>(null);
  const [linkDraft, setLinkDraft] = useState<LinkEditorState | null>(null);
  const [hoveredBlockId, setHoveredBlockId] = useState<string | null>(null);
  const renderGenerationRef = useRef(0);
  const renderStateRef = useRef<'idle' | 'rendering' | 'rendered' | 'released' | 'cancelled'>('idle');

  const width = Math.max(1, page.width);
  const height = Math.max(1, page.height);
  const { displayWidthPx: displayWidth, displayHeightPx: displayHeight } =
    computeResponsiveDisplayDimensions(page.pageWidthPt, page.pageHeightPt, zoom, stageWidthPx);

  const cropKey = page.crop
    ? `${page.crop.x.toFixed(4)},${page.crop.y.toFixed(4)},${page.crop.width.toFixed(4)},${page.crop.height.toFixed(4)}`
    : 'full';

  // Release canvas backing store deterministically when this page component unmounts
  useEffect(() => {
    return () => {
      sessionRef.current?.releaseCanvasSlot(pageIdRef.current);
    };
  }, []);

  // Prioritized, cancellable direct-to-canvas browser rendering & offscreen backing-store release
  useEffect(() => {
    if (!pdfSession || page.source === null) return;
    const canvasEl = pdfCanvasRef.current;
    if (!canvasEl) return;
    if (!isWithinRenderWindow) {
      pdfSession.releaseCanvasSlot(page.id);
      renderStateRef.current = 'released';
      canvasEl.dataset.renderGeneration = String(renderGenerationRef.current);
      canvasEl.dataset.renderState = renderStateRef.current;
      return;
    }

    let cancelled = false;
    const generation = ++renderGenerationRef.current;
    renderStateRef.current = 'rendering';
    canvasEl.dataset.renderGeneration = String(generation);
    canvasEl.dataset.renderState = renderStateRef.current;
    void pdfSession
      .renderPageToCanvas({
        slotId: page.id,
        sourceIndex: page.source,
        canvas: canvasEl,
        extraRotation: page.rotation ?? 0,
        crop: page.crop,
        displayWidthPx: displayWidth,
        displayHeightPx: displayHeight,
        priority: renderPriority,
      })
      .then((outcome) => {
        if (cancelled) return;
        renderStateRef.current = outcome.status === 'rendered' ? 'rendered' : 'cancelled';
        canvasEl.dataset.renderGeneration = String(generation);
        canvasEl.dataset.renderState = renderStateRef.current;
        if (outcome.status === 'rendered') {
          onRenderComplete?.(page.id, outcome.durationMs ?? 0);
        }
      })
      .catch(() => {
        /* Controlled session error surfaced at document level */
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    pdfSession,
    page.id,
    page.source,
    page.rotation,
    cropKey,
    displayWidth,
    displayHeight,
    isWithinRenderWindow,
    renderPriority,
  ]);

  // Extract CTM-projected text layer & field bounds on demand when page enters render window
  useEffect(() => {
    if (!pdfSession || page.source === null || !isWithinRenderWindow) return;
    let cancelled = false;
    void pdfSession
      .extractPageMetadata(page.source, page.id, page.rotation ?? 0, page.crop)
      .then((meta) => {
        if (!cancelled) {
          onPageMetadataLoaded?.(page.id, {
            textBlocks: meta.textBlocks,
            fields: meta.fields,
          });
        }
      })
      .catch(() => {
        /* Metadata extraction skipped on disposed/cancelled session */
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfSession, page.id, page.source, page.rotation, cropKey, isWithinRenderWindow]);

  const scale = width / Math.max(1, page.pageWidthPt);
  const displayPtScale = displayWidth / Math.max(1, page.pageWidthPt);
  const strokePx = Math.max(1, strokeWidth * scale);
  const normOpacity = clamp(opacity / 100, 0.08, 1);

  const editedSourceIds = new Set(
    annotations
      .filter((a): a is Extract<Annotation, { type: 'text' }> => a.type === 'text' && Boolean(a.sourceTextId))
      .map((a) => a.sourceTextId!),
  );
  const availableTextBlocks = (page.textBlocks ?? []).filter((b) => !editedSourceIds.has(b.id));

  function pointFromEvent(event: { clientX: number; clientY: number }): Point {
    const rect = containerRef.current!.getBoundingClientRect();
    return {
      x: clamp((event.clientX - rect.left) / Math.max(1, rect.width)),
      y: clamp((event.clientY - rect.top) / Math.max(1, rect.height)),
    };
  }

  function findHit(point: Point): Annotation | undefined {
    const padding = 0.009;
    return [...annotations].reverse().find((annotation) => {
      const box = annotationBounds(annotation, page.pageWidthPt, page.pageHeightPt);
      return (
        point.x >= box.x - padding &&
        point.x <= box.x + box.width + padding &&
        point.y >= box.y - padding &&
        point.y <= box.y + box.height + padding
      );
    });
  }

  function openTextEditorForAnnotation(annotation: Extract<Annotation, { type: 'text' }>) {
    const ascentNorm = (annotation.fontSize * 0.85) / Math.max(1, page.pageHeightPt);
    setTextDraft({
      id: annotation.id,
      sourceTextId: annotation.sourceTextId,
      mask: annotation.mask,
      x: annotation.x,
      y: clamp(annotation.y - ascentNorm, 0, 0.94),
      value: annotation.text,
      fontSize: annotation.fontSize,
      font: annotation.font,
      bold: Boolean(annotation.bold),
      italic: Boolean(annotation.italic),
      color: annotation.color,
      backgroundColor: annotation.backgroundColor,
    });
  }

  function openInPlaceEditorForBlock(block: ExistingTextBlock) {
    onActivatePage();
    setHoveredBlockId(null);
    setTextDraft({
      sourceTextId: block.id,
      mask: {
        x: block.boxX,
        y: block.boxY,
        width: block.boxWidth,
        height: block.boxHeight,
      },
      x: block.x,
      y: block.boxY,
      value: block.text,
      fontSize: block.fontSize,
      font: block.font,
      bold: false,
      italic: false,
      color: '#111827',
    });
  }

  function commitText(forceEraseOriginal = false) {
    if (!textDraft) return;
    const finalValue = forceEraseOriginal ? '' : textDraft.value;
    const hasMask = Boolean(textDraft.mask);

    if (!finalValue.trim() && !hasMask) {
      setTextDraft(null);
      return;
    }

    const ascentNorm = (textDraft.fontSize * 0.85) / Math.max(1, page.pageHeightPt);
    const baselineY = textDraft.mask
      ? clamp(textDraft.mask.y + textDraft.mask.height * 0.78, 0.01, 0.995)
      : clamp(textDraft.y + ascentNorm, 0.02, 0.99);

    if (textDraft.id) {
      onUpdate(
        textDraft.id,
        {
          text: finalValue,
          x: textDraft.x,
          y: baselineY,
          fontSize: textDraft.fontSize,
          font: textDraft.font,
          bold: textDraft.bold,
          italic: textDraft.italic,
          color: textDraft.color,
        },
        true,
      );
    } else {
      // Only create an annotation if user actually changed existing PDF text or added new text or erased it
      const originalBlock = textDraft.sourceTextId
        ? (page.textBlocks ?? []).find((b) => b.id === textDraft.sourceTextId)
        : undefined;
      if (
        originalBlock &&
        finalValue === originalBlock.text &&
        textDraft.color === '#111827' &&
        !textDraft.bold &&
        !textDraft.italic &&
        textDraft.font === originalBlock.font &&
        textDraft.fontSize === originalBlock.fontSize
      ) {
        setTextDraft(null);
        return;
      }

      onAdd(
        {
          id: uid(),
          type: 'text',
          pageId: page.id,
          x: textDraft.x,
          y: baselineY,
          text: finalValue,
          color: textDraft.color,
          fontSize: textDraft.fontSize,
          font: textDraft.font,
          bold: textDraft.bold || undefined,
          italic: textDraft.italic || undefined,
          backgroundColor: textDraft.backgroundColor,
          mask: textDraft.mask,
          sourceTextId: textDraft.sourceTextId,
        },
        true,
      );
    }
    setTextDraft(null);
  }

  function handleDown(event: ReactPointerEvent) {
    onActivatePage();
    if ((event.target as HTMLElement).closest('input,textarea,button,.sejda-text-hit')) return;
    if (textDraft) {
      commitText();
      return;
    }
    if (linkDraft) {
      setLinkDraft(null);
    }

    const point = pointFromEvent(event);

    // Resize handle on selected item
    if (selectedId && tool !== 'crop') {
      const selectedAnn = annotations.find((item) => item.id === selectedId);
      if (selectedAnn && isResizable(selectedAnn)) {
        const handleX = selectedAnn.x + selectedAnn.width;
        const handleY = selectedAnn.y + selectedAnn.height;
        if (Math.hypot(point.x - handleX, point.y - handleY) <= 0.025) {
          setDragAction({
            kind: 'resize',
            id: selectedAnn.id,
            start: point,
            initial: selectedAnn,
            moved: false,
          });
          event.currentTarget.setPointerCapture(event.pointerId);
          return;
        }
      }
    }

    if (tool === 'select') {
      const hit = findHit(point);
      onSelect(hit?.id ?? null);
      if (hit) {
        setDragAction({
          kind: 'move',
          id: hit.id,
          start: point,
          initial: hit,
          moved: false,
        });
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      return;
    }

    if (tool === 'text') {
      const hit = findHit(point);
      if (hit && hit.type === 'text') {
        onSelect(hit.id);
        openTextEditorForAnnotation(hit);
        return;
      }
      setTextDraft({
        x: clamp(point.x, 0.01, 0.88),
        y: clamp(point.y, 0.01, 0.92),
        value: '',
        fontSize,
        font,
        bold,
        italic,
        color,
        backgroundColor: fillColor || undefined,
      });
      return;
    }

    if (tool === 'check' || tool === 'cross' || tool === 'dot') {
      onAdd(
        {
          id: uid(),
          type: 'symbol',
          pageId: page.id,
          x: point.x,
          y: point.y,
          symbol: tool,
          sizePt: Math.max(12, fontSize + 2),
          color,
        },
        true,
      );
      return;
    }

    if (tool === 'stamp') {
      const label = (stampLabel || 'APPROVED').trim();
      const w = clamp(Math.max(0.18, label.length * 0.019), 0.14, 0.5);
      const h = 0.052;
      onAdd(
        {
          id: uid(),
          type: 'stamp',
          pageId: page.id,
          x: clamp(point.x - w / 2, 0, 1 - w),
          y: clamp(point.y - h / 2, 0, 1 - h),
          width: w,
          height: h,
          label,
          color,
          opacity: normOpacity,
        },
        true,
      );
      return;
    }

    if (tool === 'note') {
      const w = 0.28;
      const h = 0.11;
      onAdd(
        {
          id: uid(),
          type: 'note',
          pageId: page.id,
          x: clamp(point.x, 0, 1 - w),
          y: clamp(point.y, 0, 1 - h),
          width: w,
          height: h,
          text: '',
          color: '#eab308',
        },
        false,
      );
      return;
    }

    if (tool === 'field' || tool === 'checkbox-field') {
      if (tool === 'checkbox-field') {
        const sizeW = 20 / Math.max(100, page.pageWidthPt);
        const sizeH = 20 / Math.max(100, page.pageHeightPt);
        onAdd(
          {
            id: uid(),
            type: 'field',
            pageId: page.id,
            x: clamp(point.x - sizeW / 2, 0, 1 - sizeW),
            y: clamp(point.y - sizeH / 2, 0, 1 - sizeH),
            width: sizeW,
            height: sizeH,
            value: 'X',
            checkbox: true,
            color,
            fontSize: 12,
          },
          true,
        );
        return;
      }
      const fieldW = Math.min(0.34, Math.max(0.14, 1 - point.x));
      onAdd(
        {
          id: uid(),
          type: 'field',
          pageId: page.id,
          x: Math.min(point.x, 1 - fieldW),
          y: clamp(point.y, 0, 0.94),
          width: fieldW,
          height: 0.038,
          value: '',
          color,
          fontSize: Math.min(16, fontSize),
          font,
        },
        true,
      );
      return;
    }

    if (tool === 'sign') {
      onPlaceSignature(page.id, point);
      return;
    }

    if (tool === 'image') {
      return;
    }

    if (tool === 'pen') {
      setDraft({ type: 'pen', points: [point] });
    } else if (tool === 'crop') {
      onCropDraft(null);
      setDraft({ type: 'crop', start: point, current: point });
    } else {
      setDraft({ type: tool, start: point, current: point });
    }
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handleMove(event: ReactPointerEvent) {
    if (dragAction) {
      const point = pointFromEvent(event);
      const dx = point.x - dragAction.start.x;
      const dy = point.y - dragAction.start.y;
      if (!dragAction.moved && Math.hypot(dx, dy) < 0.003) return;

      if (!dragAction.moved) {
        onCommitHistory();
        setDragAction({ ...dragAction, moved: true });
      }

      if (dragAction.kind === 'move') {
        onUpdate(dragAction.id, translateAnnotation(dragAction.initial, dx, dy), false);
      } else {
        const nextW = clamp(dragAction.initial.width + dx, 0.02, 1 - dragAction.initial.x);
        const nextH =
          dragAction.initial.type === 'image' && event.shiftKey
            ? clamp(
                nextW * (dragAction.initial.height / Math.max(0.01, dragAction.initial.width)),
                0.02,
                1 - dragAction.initial.y,
              )
            : clamp(dragAction.initial.height + dy, 0.016, 1 - dragAction.initial.y);
        onUpdate(dragAction.id, { width: nextW, height: nextH }, false);
      }
      return;
    }

    if (!draft) return;
    const point = pointFromEvent(event);
    if (draft.type === 'pen') {
      const last = draft.points[draft.points.length - 1];
      if (Math.hypot(point.x - last.x, point.y - last.y) > 0.003) {
        setDraft({ type: 'pen', points: [...draft.points, point] });
      }
    } else {
      setDraft({ ...draft, current: point });
    }
  }

  function handleUp() {
    if (dragAction) {
      setDragAction(null);
      return;
    }
    if (!draft) return;
    if (draft.type === 'pen') {
      if (draft.points.length > 1) {
        onAdd(
          {
            id: uid(),
            type: 'pen',
            pageId: page.id,
            points: draft.points,
            color,
            widthPt: strokeWidth,
            opacity: normOpacity,
          },
          true,
        );
      }
    } else {
      const rect = makeRect(draft.start, draft.current);
      if (draft.type === 'crop') {
        if (rect.width > 0.04 && rect.height > 0.04) onCropDraft(rect);
      } else if (draft.type === 'link') {
        const linkRect =
          rect.width > 0.015 && rect.height > 0.01
            ? rect
            : { x: clamp(draft.start.x, 0, 0.8), y: clamp(draft.start.y, 0, 0.95), width: 0.18, height: 0.036 };
        const id = uid();
        onAdd(
          {
            id,
            type: 'link',
            pageId: page.id,
            ...linkRect,
            url: 'https://',
          },
          true,
        );
        setLinkDraft({
          id,
          x: linkRect.x,
          y: clamp(linkRect.y + linkRect.height + 0.01, 0.02, 0.85),
          mode: 'url',
          url: 'https://',
          targetPage: Math.min(totalPages, pageNumber + 1),
        });
      } else if (draft.type === 'whiteout') {
        if (rect.width > 0.006 && rect.height > 0.006) {
          onAdd(
            {
              id: uid(),
              type: 'whiteout',
              pageId: page.id,
              ...rect,
              color: '#ffffff',
            },
            true,
          );
        }
      } else if (draft.type === 'highlight') {
        if (rect.width > 0.006 && rect.height > 0.005) {
          onAdd(
            { id: uid(), type: 'highlight', pageId: page.id, ...rect, color, opacity: normOpacity * 0.45 },
            true,
          );
        }
      } else if (draft.type === 'underline' || draft.type === 'strikethrough') {
        if (rect.width > 0.008) {
          onAdd(
            {
              id: uid(),
              type: draft.type,
              pageId: page.id,
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: Math.max(0.016, rect.height),
              color,
            },
            true,
          );
        }
      } else if (draft.type === 'rect' || draft.type === 'ellipse') {
        if (rect.width > 0.006 && rect.height > 0.006) {
          onAdd(
            {
              id: uid(),
              type: draft.type,
              pageId: page.id,
              ...rect,
              color,
              widthPt: strokeWidth,
              fillColor: fillColor || undefined,
              opacity: normOpacity,
            },
            true,
          );
        }
      } else if (draft.type === 'line' || draft.type === 'arrow') {
        if (Math.hypot(rect.width, rect.height) > 0.01) {
          onAdd(
            {
              id: uid(),
              type: draft.type,
              pageId: page.id,
              x1: draft.start.x,
              y1: draft.start.y,
              x2: draft.current.x,
              y2: draft.current.y,
              color,
              widthPt: strokeWidth,
              opacity: normOpacity,
            },
            true,
          );
        }
      }
    }
    setDraft(null);
  }

  function handleDoubleClick(event: ReactMouseEvent) {
    if ((event.target as HTMLElement).closest('input,textarea,button')) return;
    const point = pointFromEvent(event);
    const hit = findHit(point);
    if (hit && hit.type === 'text') {
      onSelect(hit.id);
      openTextEditorForAnnotation(hit);
    } else if (hit && hit.type === 'link') {
      onSelect(hit.id);
      setLinkDraft({
        id: hit.id,
        x: hit.x,
        y: clamp(hit.y + hit.height + 0.01, 0.02, 0.85),
        mode: hit.targetPage ? 'page' : 'url',
        url: hit.url ?? 'https://',
        targetPage: hit.targetPage ?? 1,
      });
    }
  }

  const cropBox = crop ?? { x: 0, y: 0, width: 1, height: 1 };
  const queryLower = (searchHighlightQuery ?? '').trim().toLowerCase();

  return (
    <div className={`editor-canvas-frame${isActivePage ? ' is-active-page' : ''}`}>
      <div
        ref={containerRef}
        data-testid="editor-canvas"
        data-page-id={page.id}
        className={`editor-canvas tool-${tool}${dragAction ? ' is-dragging-item' : ''}`}
        style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
        onPointerDown={handleDown}
        onPointerMove={handleMove}
        onPointerUp={handleUp}
        onPointerCancel={handleUp}
        onDoubleClick={handleDoubleClick}
      >
        {page.source === null ? (
          <div className="editor-blank-surface" aria-label="Blank page" />
        ) : isWithinRenderWindow ? (
          <canvas
            ref={pdfCanvasRef}
            className="editor-pdf-canvas"
            aria-label={`Page ${pageNumber}`}
          />
        ) : (
          <div
            className="editor-canvas-placeholder"
            aria-label={`Page ${pageNumber} offscreen placeholder`}
          >
            Page {pageNumber}
          </div>
        )}

        {/* Sejda-style Interactive Existing PDF Text Layer! */}
        {availableTextBlocks.map((block) => {
          const isMatched = Boolean(queryLower) && block.text.toLowerCase().includes(queryLower);
          if (tool !== 'text' && !isMatched) return null;
          const isHovered = hoveredBlockId === block.id;
          return (
            <button
              key={block.id}
              type="button"
              className={`sejda-text-hit${isHovered ? ' is-hovered' : ''}${isMatched ? ' is-search-match' : ''}`}
              style={{
                left: `${block.boxX * 100}%`,
                top: `${block.boxY * 100}%`,
                width: `${block.boxWidth * 100}%`,
                height: `${block.boxHeight * 100}%`,
                pointerEvents: tool === 'text' ? 'auto' : 'none',
              }}
              title={
                tool === 'text'
                  ? `Click to visually mask & overlay text (original stream text remains selectable): "${block.text}"`
                  : undefined
              }
              onPointerEnter={() => setHoveredBlockId(block.id)}
              onPointerLeave={() => setHoveredBlockId((curr) => (curr === block.id ? null : curr))}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                if (tool === 'text') openInPlaceEditorForBlock(block);
              }}
            />
          );
        })}

        <svg className="editor-svg-overlay" data-testid="editor-svg-overlay" viewBox={`0 0 ${width} ${height}`}>
          {annotations.map((annotation) => {
            const selected = annotation.id === selectedId;
            const box = annotationBounds(annotation, page.pageWidthPt, page.pageHeightPt);
            const selStroke = '#2563eb';

            if (annotation.type === 'whiteout') {
              const fill = annotation.color ?? '#ffffff';
              return (
                <g key={annotation.id} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                  <rect
                    x={annotation.x * width}
                    y={annotation.y * height}
                    width={annotation.width * width}
                    height={annotation.height * height}
                    fill={fill}
                    stroke={selected ? selStroke : fill === '#000000' ? '#000000' : 'rgba(100,116,139,0.26)'}
                    strokeWidth={selected ? 2 : 1}
                    strokeDasharray={selected ? '6 4' : undefined}
                  />
                  {selected && (
                    <circle
                      cx={(annotation.x + annotation.width) * width}
                      cy={(annotation.y + annotation.height) * height}
                      r={6}
                      fill={selStroke}
                      stroke="#ffffff"
                      strokeWidth={2}
                    />
                  )}
                </g>
              );
            }

            if (annotation.type === 'link') {
              return (
                <g key={annotation.id} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                  <rect
                    x={annotation.x * width}
                    y={annotation.y * height}
                    width={annotation.width * width}
                    height={annotation.height * height}
                    fill="rgba(37, 99, 235, 0.12)"
                    stroke="#2563eb"
                    strokeWidth={selected ? 2.2 : 1.4}
                    strokeDasharray={selected ? undefined : '5 3'}
                    rx={3}
                  />
                  {selected && (
                    <circle
                      cx={(annotation.x + annotation.width) * width}
                      cy={(annotation.y + annotation.height) * height}
                      r={6}
                      fill={selStroke}
                      stroke="#ffffff"
                      strokeWidth={2}
                    />
                  )}
                </g>
              );
            }

            if (annotation.type === 'image') {
              return (
                <g key={annotation.id} opacity={annotation.opacity ?? 1} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                  <image
                    href={annotation.dataUrl}
                    x={annotation.x * width}
                    y={annotation.y * height}
                    width={annotation.width * width}
                    height={annotation.height * height}
                    preserveAspectRatio="none"
                  />
                  {selected && (
                    <>
                      <rect
                        x={annotation.x * width}
                        y={annotation.y * height}
                        width={annotation.width * width}
                        height={annotation.height * height}
                        fill="none"
                        stroke={selStroke}
                        strokeWidth={2}
                        strokeDasharray="6 4"
                      />
                      <circle
                        cx={(annotation.x + annotation.width) * width}
                        cy={(annotation.y + annotation.height) * height}
                        r={6.5}
                        fill={selStroke}
                        stroke="#ffffff"
                        strokeWidth={2}
                      />
                    </>
                  )}
                </g>
              );
            }

            if (annotation.type === 'stamp') {
              const stW = annotation.width * width;
              const stH = annotation.height * height;
              const labelSize = Math.max(9, Math.min(stH * 0.48, (stW * 0.86) / Math.max(1, annotation.label.length * 0.62)));
              return (
                <g key={annotation.id} opacity={annotation.opacity ?? 0.88} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                  <rect
                    x={annotation.x * width}
                    y={annotation.y * height}
                    width={stW}
                    height={stH}
                    rx={4}
                    fill={annotation.color}
                    fillOpacity={0.09}
                    stroke={selected ? selStroke : annotation.color}
                    strokeWidth={selected ? 2.6 : 2.2}
                  />
                  <text
                    x={(annotation.x + annotation.width / 2) * width}
                    y={(annotation.y + annotation.height / 2) * height + labelSize * 0.34}
                    textAnchor="middle"
                    fill={annotation.color}
                    fontSize={labelSize}
                    fontWeight={800}
                    letterSpacing="0.06em"
                    fontFamily="Helvetica, Arial, sans-serif"
                  >
                    {annotation.label.toUpperCase()}
                  </text>
                  {selected && (
                    <circle
                      cx={(annotation.x + annotation.width) * width}
                      cy={(annotation.y + annotation.height) * height}
                      r={6}
                      fill={selStroke}
                      stroke="#ffffff"
                      strokeWidth={2}
                    />
                  )}
                </g>
              );
            }

            if (annotation.type === 'symbol') {
              const cx = annotation.x * width;
              const cy = annotation.y * height;
              const s = Math.max(8, annotation.sizePt * scale);
              const sw = Math.max(1.8, s * 0.16);
              return (
                <g key={annotation.id} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                  {selected && (
                    <rect
                      x={box.x * width - 4}
                      y={box.y * height - 4}
                      width={box.width * width + 8}
                      height={box.height * height + 8}
                      fill="none"
                      stroke={selStroke}
                      strokeDasharray="4 3"
                      strokeWidth={1.5}
                    />
                  )}
                  {annotation.symbol === 'dot' ? (
                    <circle cx={cx} cy={cy} r={s * 0.35} fill={annotation.color} />
                  ) : annotation.symbol === 'cross' ? (
                    <g stroke={annotation.color} strokeWidth={sw} strokeLinecap="round">
                      <line x1={cx - s * 0.42} y1={cy - s * 0.42} x2={cx + s * 0.42} y2={cy + s * 0.42} />
                      <line x1={cx - s * 0.42} y1={cy + s * 0.42} x2={cx + s * 0.42} y2={cy - s * 0.42} />
                    </g>
                  ) : (
                    <polyline
                      points={`${cx - s * 0.42},${cy + s * 0.02} ${cx - s * 0.1},${cy + s * 0.36} ${cx + s * 0.48},${cy - s * 0.38}`}
                      fill="none"
                      stroke={annotation.color}
                      strokeWidth={sw}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )}
                </g>
              );
            }

            if (annotation.type === 'text') {
              const editingThis = textDraft?.id === annotation.id;
              const annFontPx = Math.max(6, annotation.fontSize * scale);
              const isBold = Boolean(annotation.bold) || annotation.font.includes('bold');
              const isItalic = Boolean(annotation.italic) || annotation.font.includes('italic');
              return (
                <g key={annotation.id} opacity={annotation.opacity ?? 1} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                  {annotation.mask && (
                    <rect
                      x={annotation.mask.x * width}
                      y={annotation.mask.y * height}
                      width={annotation.mask.width * width}
                      height={annotation.mask.height * height}
                      fill={annotation.backgroundColor || '#ffffff'}
                    />
                  )}
                  {!annotation.mask && annotation.backgroundColor && !editingThis && (
                    <rect
                      x={box.x * width - 3}
                      y={box.y * height - 2}
                      width={box.width * width + 6}
                      height={box.height * height + 4}
                      fill={annotation.backgroundColor}
                      rx={2}
                    />
                  )}
                  {selected && !editingThis && (
                    <rect
                      x={box.x * width - 4}
                      y={box.y * height - 4}
                      width={box.width * width + 8}
                      height={box.height * height + 8}
                      fill="rgba(37, 99, 235, 0.05)"
                      stroke={selStroke}
                      strokeDasharray="6 4"
                      strokeWidth={1.6}
                      rx={3}
                    />
                  )}
                  {!editingThis &&
                    annotation.text.split('\n').map((line, index) => (
                      <text
                        key={index}
                        x={annotation.x * width}
                        y={annotation.y * height + index * annFontPx * 1.25}
                        fill={annotation.color}
                        fontSize={annFontPx}
                        fontWeight={isBold ? 700 : 400}
                        fontStyle={isItalic ? 'italic' : 'normal'}
                        fontFamily={
                          annotation.font.includes('times')
                            ? 'Georgia, "Times New Roman", serif'
                            : annotation.font.includes('courier')
                              ? '"Courier New", monospace'
                              : 'Helvetica, Arial, sans-serif'
                        }
                      >
                        {line}
                      </text>
                    ))}
                </g>
              );
            }

            if (annotation.type === 'field' || annotation.type === 'note') {
              return selected ? (
                <g key={annotation.id} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                  <rect
                    x={box.x * width - 2}
                    y={box.y * height - 2}
                    width={box.width * width + 4}
                    height={box.height * height + 4}
                    fill="none"
                    stroke={selStroke}
                    strokeDasharray="6 4"
                    strokeWidth={1.8}
                  />
                  <circle
                    cx={(annotation.x + annotation.width) * width}
                    cy={(annotation.y + annotation.height) * height}
                    r={6}
                    fill={selStroke}
                    stroke="#ffffff"
                    strokeWidth={2}
                  />
                </g>
              ) : null;
            }

            if (annotation.type === 'highlight') {
              return (
                <g key={annotation.id} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                  <rect
                    data-testid="annotation-highlight"
                    data-annotation-id={annotation.id}
                    x={annotation.x * width}
                    y={annotation.y * height}
                    width={annotation.width * width}
                    height={annotation.height * height}
                    fill={annotation.color}
                    opacity={annotation.opacity ?? 0.36}
                    stroke={selected ? selStroke : undefined}
                    strokeDasharray={selected ? '6 4' : undefined}
                    strokeWidth={selected ? 2 : undefined}
                  />
                  {selected && (
                    <circle
                      cx={(annotation.x + annotation.width) * width}
                      cy={(annotation.y + annotation.height) * height}
                      r={6}
                      fill={selStroke}
                      stroke="#ffffff"
                      strokeWidth={2}
                    />
                  )}
                </g>
              );
            }

            if (annotation.type === 'underline' || annotation.type === 'strikethrough') {
              const lineY =
                annotation.type === 'underline'
                  ? (annotation.y + annotation.height) * height
                  : (annotation.y + annotation.height * 0.5) * height;
              return (
                <g key={annotation.id} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                  <line
                    x1={annotation.x * width}
                    y1={lineY}
                    x2={(annotation.x + annotation.width) * width}
                    y2={lineY}
                    stroke={annotation.color}
                    strokeWidth={Math.max(2, annotation.height * height * 0.12)}
                  />
                  {selected && (
                    <rect
                      x={annotation.x * width - 2}
                      y={annotation.y * height - 2}
                      width={annotation.width * width + 4}
                      height={annotation.height * height + 4}
                      fill="none"
                      stroke={selStroke}
                      strokeDasharray="4 3"
                      strokeWidth={1.4}
                    />
                  )}
                </g>
              );
            }

            if (annotation.type === 'rect' || annotation.type === 'ellipse') {
              const op = annotation.opacity ?? 1;
              return (
                <g key={annotation.id} opacity={op} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                  {annotation.type === 'rect' ? (
                    <rect
                      x={annotation.x * width}
                      y={annotation.y * height}
                      width={annotation.width * width}
                      height={annotation.height * height}
                      fill={annotation.fillColor || 'none'}
                      fillOpacity={annotation.fillColor ? 0.35 : 0}
                      stroke={annotation.color}
                      strokeWidth={annotation.widthPt * scale}
                    />
                  ) : (
                    <ellipse
                      cx={(annotation.x + annotation.width / 2) * width}
                      cy={(annotation.y + annotation.height / 2) * height}
                      rx={(annotation.width / 2) * width}
                      ry={(annotation.height / 2) * height}
                      fill={annotation.fillColor || 'none'}
                      fillOpacity={annotation.fillColor ? 0.35 : 0}
                      stroke={annotation.color}
                      strokeWidth={annotation.widthPt * scale}
                    />
                  )}
                  {selected && (
                    <>
                      <rect
                        x={annotation.x * width - 3}
                        y={annotation.y * height - 3}
                        width={annotation.width * width + 6}
                        height={annotation.height * height + 6}
                        fill="none"
                        stroke={selStroke}
                        strokeDasharray="5 4"
                        strokeWidth={1.5}
                      />
                      <circle
                        cx={(annotation.x + annotation.width) * width}
                        cy={(annotation.y + annotation.height) * height}
                        r={6}
                        fill={selStroke}
                        stroke="#ffffff"
                        strokeWidth={2}
                      />
                    </>
                  )}
                </g>
              );
            }

            if (annotation.type === 'line' || annotation.type === 'arrow') {
              const x1 = annotation.x1 * width;
              const y1 = annotation.y1 * height;
              const x2 = annotation.x2 * width;
              const y2 = annotation.y2 * height;
              const angle = Math.atan2(y2 - y1, x2 - x1);
              const annStrokePx = Math.max(1, annotation.widthPt * scale);
              const head = Math.max(8, annStrokePx * 4);
              const wing = Math.PI / 7;
              return (
                <g key={annotation.id} opacity={annotation.opacity ?? 1} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                  <g stroke={annotation.color} strokeWidth={annStrokePx} strokeLinecap="round" fill="none">
                    <line x1={x1} y1={y1} x2={x2} y2={y2} />
                    {annotation.type === 'arrow' && (
                      <>
                        <line x1={x2} y1={y2} x2={x2 - head * Math.cos(angle - wing)} y2={y2 - head * Math.sin(angle - wing)} />
                        <line x1={x2} y1={y2} x2={x2 - head * Math.cos(angle + wing)} y2={y2 - head * Math.sin(angle + wing)} />
                      </>
                    )}
                  </g>
                  {selected && (
                    <rect
                      x={box.x * width - 5}
                      y={box.y * height - 5}
                      width={box.width * width + 10}
                      height={box.height * height + 10}
                      fill="none"
                      stroke={selStroke}
                      strokeDasharray="5 4"
                      strokeWidth={1.5}
                    />
                  )}
                </g>
              );
            }

            const points = annotation.points.map((point) => `${point.x * width},${point.y * height}`).join(' ');
            return (
              <g key={annotation.id} opacity={annotation.opacity ?? 1} data-testid={`annotation-${annotation.type}`} data-annotation-id={annotation.id} data-annotation-type={annotation.type}>
                <polyline
                  points={points}
                  fill="none"
                  stroke={annotation.color}
                  strokeWidth={annotation.widthPt * scale}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {selected && (
                  <rect
                    x={box.x * width - 5}
                    y={box.y * height - 5}
                    width={box.width * width + 10}
                    height={box.height * height + 10}
                    fill="none"
                    stroke={selStroke}
                    strokeDasharray="5 4"
                    strokeWidth={1.5}
                  />
                )}
              </g>
            );
          })}

          {draft?.type !== 'pen' && draft && (
            <DraftShape
              draft={draft}
              width={width}
              height={height}
              color={
                draft.type === 'crop' || draft.type === 'link'
                  ? '#2563eb'
                  : draft.type === 'whiteout'
                    ? '#94a3b8'
                    : color
              }
              fillColor={fillColor}
              strokePx={strokePx}
            />
          )}
          {draft?.type === 'pen' && (
            <polyline
              points={draft.points.map((point) => `${point.x * width},${point.y * height}`).join(' ')}
              fill="none"
              stroke={color}
              strokeWidth={strokePx}
              strokeLinecap="round"
            />
          )}
          {crop && (
            <rect
              x={cropBox.x * width}
              y={cropBox.y * height}
              width={cropBox.width * width}
              height={cropBox.height * height}
              fill="rgba(37, 99, 235, 0.08)"
              stroke="#2563eb"
              strokeWidth={2.2}
              strokeDasharray="8 5"
            />
          )}
        </svg>

        {/* Form Fields */}
        {annotations
          .filter((annotation) => annotation.type === 'field')
          .map((annotation) => {
            if (annotation.type !== 'field') return null;
            const inputStyle = {
              left: `${annotation.x * 100}%`,
              top: `${annotation.y * 100}%`,
              width: `${annotation.width * 100}%`,
              height: `${annotation.height * 100}%`,
              fontSize: `${Math.max(10, annotation.fontSize * displayPtScale * 0.88)}px`,
              color: annotation.color,
            };
            return annotation.checkbox ? (
              <button
                key={annotation.id}
                type="button"
                className="field-checkbox"
                style={inputStyle}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  onSelect(annotation.id);
                }}
                onClick={() => onUpdate(annotation.id, { value: annotation.value ? '' : 'X' }, true)}
              >
                {annotation.value ? '✓' : ''}
              </button>
            ) : (
              <input
                key={annotation.id}
                className="field-input"
                style={inputStyle}
                value={annotation.value}
                placeholder={annotation.name ?? 'Type field value…'}
                onFocus={() => onSelect(annotation.id)}
                onPointerDown={(event) => event.stopPropagation()}
                onChange={(event) => onUpdate(annotation.id, { value: event.target.value }, false)}
              />
            );
          })}

        {/* Sticky Callout Notes */}
        {annotations
          .filter((annotation) => annotation.type === 'note')
          .map((annotation) => {
            if (annotation.type !== 'note') return null;
            return (
              <textarea
                key={annotation.id}
                className="sticky-note-box"
                style={{
                  left: `${annotation.x * 100}%`,
                  top: `${annotation.y * 100}%`,
                  width: `${annotation.width * 100}%`,
                  height: `${annotation.height * 100}%`,
                }}
                placeholder="Add note / comment…"
                value={annotation.text}
                onFocus={() => onSelect(annotation.id)}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => onUpdate(annotation.id, { text: e.target.value }, false)}
              />
            );
          })}

        {/* Link Badges */}
        {annotations
          .filter((annotation) => annotation.type === 'link')
          .map((annotation) => {
            if (annotation.type !== 'link') return null;
            const label = annotation.targetPage
              ? `Page ${annotation.targetPage}`
              : (annotation.url ?? '').replace(/^https?:\/\//i, '').slice(0, 24) || 'Set URL';
            return (
              <button
                key={`lbl-${annotation.id}`}
                type="button"
                className="link-badge-pill"
                style={{
                  left: `${annotation.x * 100}%`,
                  top: `${Math.max(0, annotation.y * 100 - 3)}%`,
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => {
                  onSelect(annotation.id);
                  setLinkDraft({
                    id: annotation.id,
                    x: annotation.x,
                    y: clamp(annotation.y + annotation.height + 0.01, 0.02, 0.85),
                    mode: annotation.targetPage ? 'page' : 'url',
                    url: annotation.url ?? 'https://',
                    targetPage: annotation.targetPage ?? 1,
                  });
                }}
              >
                {annotation.targetPage ? <FileSpreadsheet size={11} /> : <ExternalLink size={11} />}
                <span>{label}</span>
              </button>
            );
          })}

        {/* Link Destination Popover */}
        {linkDraft && (
          <div
            className="link-editor-popover"
            style={{
              left: `${Math.min(62, linkDraft.x * 100)}%`,
              top: `${Math.min(78, linkDraft.y * 100)}%`,
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="segmented">
              <button
                type="button"
                className={linkDraft.mode === 'url' ? 'is-active' : ''}
                onClick={() => setLinkDraft({ ...linkDraft, mode: 'url' })}
              >
                External URL
              </button>
              <button
                type="button"
                className={linkDraft.mode === 'page' ? 'is-active' : ''}
                onClick={() => setLinkDraft({ ...linkDraft, mode: 'page' })}
              >
                Jump to Page
              </button>
            </div>
            {linkDraft.mode === 'url' ? (
              <input
                autoFocus
                type="url"
                value={linkDraft.url}
                placeholder="https://example.com"
                onChange={(e) => setLinkDraft({ ...linkDraft, url: e.target.value })}
              />
            ) : (
              <input
                type="number"
                min={1}
                max={totalPages}
                value={linkDraft.targetPage}
                onChange={(e) =>
                  setLinkDraft({
                    ...linkDraft,
                    targetPage: clamp(Number(e.target.value) || 1, 1, totalPages),
                  })
                }
              />
            )}
            <div className="text-draft-actions">
              <button
                type="button"
                className="button button-primary button-small"
                onClick={() => {
                  if (linkDraft.mode === 'url') {
                    onUpdate(linkDraft.id, { url: linkDraft.url.trim(), targetPage: undefined }, true);
                  } else {
                    onUpdate(linkDraft.id, { targetPage: linkDraft.targetPage, url: undefined }, true);
                  }
                  setLinkDraft(null);
                }}
              >
                Save link
              </button>
              <button
                type="button"
                className="button button-ghost button-small danger-text"
                onClick={() => {
                  onDelete(linkDraft.id);
                  setLinkDraft(null);
                }}
              >
                Remove
              </button>
            </div>
          </div>
        )}

        {/* Sejda Seamless In-Place Text Editor! */}
        {textDraft && (
          <div
            className={`sejda-inline-editor${textDraft.mask ? ' is-inplace' : ''}`}
            style={{
              left: `${textDraft.x * 100}%`,
              top: `${textDraft.y * 100}%`,
              minWidth: textDraft.mask ? `${Math.max(18, textDraft.mask.width * 100)}%` : '180px',
            }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <input
              autoFocus
              type="text"
              className="sejda-inline-input"
              value={textDraft.value}
              placeholder="Type text…"
              style={{
                color: textDraft.color,
                fontSize: `${Math.max(12, Math.round(textDraft.fontSize * displayPtScale))}px`,
                fontWeight: textDraft.bold ? 700 : 400,
                fontStyle: textDraft.italic ? 'italic' : 'normal',
                fontFamily: textDraft.font.includes('times')
                  ? 'Georgia, "Times New Roman", serif'
                  : textDraft.font.includes('courier')
                    ? '"Courier New", monospace'
                    : 'Helvetica, Arial, sans-serif',
              }}
              onChange={(event) => setTextDraft({ ...textDraft, value: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitText();
                }
                if (event.key === 'Escape') setTextDraft(null);
              }}
            />
            <div className="sejda-inline-bar">
              <button type="button" className="sejda-mini-btn primary" onClick={() => commitText()}>
                Done
              </button>
              {textDraft.mask && (
                <button
                  type="button"
                  className="sejda-mini-btn danger"
                  title="Mask original text visually (underlying text remains selectable; use Redact PDF for permanent removal)"
                  onClick={() => commitText(true)}
                >
                  <Trash2 size={12} /> Mask text
                </button>
              )}
              <button type="button" className="sejda-mini-btn" onClick={() => setTextDraft(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {signature && tool === 'sign' && isActivePage && (
          <div className="canvas-hint">Click anywhere on the page to stamp your signature</div>
        )}
      </div>
    </div>
  );
}

function DraftShape({
  draft,
  width,
  height,
  color,
  fillColor,
  strokePx,
}: {
  draft: Exclude<Draft, { type: 'pen' }>;
  width: number;
  height: number;
  color: string;
  fillColor: string;
  strokePx: number;
}) {
  const rect = makeRect(draft.start, draft.current);
  if (draft.type === 'arrow' || draft.type === 'line') {
    return (
      <line
        x1={draft.start.x * width}
        y1={draft.start.y * height}
        x2={draft.current.x * width}
        y2={draft.current.y * height}
        stroke={color}
        strokeWidth={strokePx}
        strokeDasharray="6 4"
      />
    );
  }
  if (draft.type === 'ellipse') {
    return (
      <ellipse
        cx={(rect.x + rect.width / 2) * width}
        cy={(rect.y + rect.height / 2) * height}
        rx={(rect.width / 2) * width}
        ry={(rect.height / 2) * height}
        fill={fillColor || 'none'}
        fillOpacity={fillColor ? 0.25 : 0}
        stroke={color}
        strokeWidth={strokePx}
        strokeDasharray="6 4"
      />
    );
  }
  return (
    <rect
      x={rect.x * width}
      y={rect.y * height}
      width={rect.width * width}
      height={rect.height * height}
      fill={
        draft.type === 'highlight'
          ? color
          : draft.type === 'whiteout'
            ? '#ffffff'
            : draft.type === 'link'
              ? 'rgba(37, 99, 235, 0.12)'
              : fillColor || 'none'
      }
      opacity={draft.type === 'highlight' ? 0.35 : 1}
      stroke={color}
      strokeWidth={
        draft.type === 'crop' || draft.type === 'whiteout' || draft.type === 'link'
          ? 2
          : strokePx
      }
      strokeDasharray="6 4"
    />
  );
}
