import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Annotation, Crop, EditorTool, Point, RenderedPage, Signature } from '../editorTypes';

type Draft =
  | { type: 'rect' | 'highlight' | 'arrow' | 'crop'; start: Point; current: Point }
  | { type: 'pen'; points: Point[] };

type Props = {
  page: RenderedPage;
  annotations: Annotation[];
  selectedId: string | null;
  tool: EditorTool;
  color: string;
  strokeWidth: number;
  fontSize: number;
  font: string;
  signature: Signature | null;
  crop: Crop | null;
  onAdd: (annotation: Annotation) => void;
  onSelect: (id: string | null) => void;
  onUpdate: (id: string, patch: Record<string, unknown>) => void;
  onCropDraft: (crop: Crop | null) => void;
  onPlaceSignature: (point: Point) => void;
};

const uid = () => `a-${Math.random().toString(36).slice(2, 10)}`;

function bounds(annotation: Annotation): { x: number; y: number; width: number; height: number } {
  if (annotation.type === 'pen') {
    const xs = annotation.points.map((point) => point.x);
    const ys = annotation.points.map((point) => point.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  }
  if (annotation.type === 'arrow') {
    const x = Math.min(annotation.x1, annotation.x2);
    const y = Math.min(annotation.y1, annotation.y2);
    return { x, y, width: Math.abs(annotation.x2 - annotation.x1), height: Math.abs(annotation.y2 - annotation.y1) };
  }
  if (annotation.type === 'text') {
    const lines = annotation.text.split('\n');
    const longest = Math.max(...lines.map((line) => line.length), 1);
    return {
      x: annotation.x,
      y: annotation.y,
      width: Math.min(0.8, longest * annotation.fontSize * 0.008),
      height: Math.min(0.5, lines.length * annotation.fontSize * 0.014),
    };
  }
  return { x: annotation.x, y: annotation.y, width: annotation.width, height: annotation.height };
}

function makeRect(start: Point, current: Point) {
  return {
    x: Math.min(start.x, current.x),
    y: Math.min(start.y, current.y),
    width: Math.abs(current.x - start.x),
    height: Math.abs(current.y - start.y),
  };
}

export function EditorCanvas({
  page,
  annotations,
  selectedId,
  tool,
  color,
  strokeWidth,
  fontSize,
  font,
  signature,
  crop,
  onAdd,
  onSelect,
  onUpdate,
  onCropDraft,
  onPlaceSignature,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; value: string } | null>(null);

  const width = page.width;
  const height = page.height;
  const scale = width / Math.max(1, page.pageWidthPt);
  const strokePx = Math.max(1, strokeWidth * scale);
  const fontPx = Math.max(8, fontSize * scale);

  function pointFromEvent(event: ReactPointerEvent): Point {
    const rect = containerRef.current!.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  }

  function handleDown(event: ReactPointerEvent) {
    if ((event.target as HTMLElement).closest('input,textarea,button')) return;
    const point = pointFromEvent(event);
    if (tool === 'select') {
      const padding = 0.008;
      const hit = [...annotations].reverse().find((annotation) => {
        const box = bounds(annotation);
        return point.x >= box.x - padding && point.x <= box.x + box.width + padding
          && point.y >= box.y - padding && point.y <= box.y + box.height + padding;
      });
      onSelect(hit?.id ?? null);
      return;
    }
    if (tool === 'text') {
      setTextDraft({ x: point.x, y: point.y, value: '' });
      return;
    }
    if (tool === 'field') {
      const width = Math.min(0.4, Math.max(0.12, 1 - point.x));
      onAdd({
        id: uid(),
        type: 'field',
        pageId: page.id,
        x: Math.min(point.x, 1 - width),
        y: point.y,
        width,
        height: 0.075,
        value: '',
        color,
        fontSize,
        font,
      });
      return;
    }
    if (tool === 'sign') {
      onPlaceSignature(point);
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
    if (!draft) return;
    const point = pointFromEvent(event);
    if (draft.type === 'pen') {
      const last = draft.points[draft.points.length - 1];
      if (Math.hypot(point.x - last.x, point.y - last.y) > 0.004) {
        setDraft({ type: 'pen', points: [...draft.points, point] });
      }
    } else {
      setDraft({ ...draft, current: point });
    }
  }

  function handleUp() {
    if (!draft) return;
    if (draft.type === 'pen') {
      if (draft.points.length > 1) {
        onAdd({ id: uid(), type: 'pen', pageId: page.id, points: draft.points, color, widthPt: strokeWidth });
      }
    } else {
      const rect = makeRect(draft.start, draft.current);
      if (draft.type === 'crop') {
        if (rect.width > 0.05 && rect.height > 0.05) onCropDraft(rect);
      } else if (draft.type === 'rect' || draft.type === 'highlight') {
        if (rect.width > 0.005 && rect.height > 0.005) {
          onAdd({ id: uid(), type: draft.type, pageId: page.id, ...rect, color, widthPt: strokeWidth });
        }
      } else if (draft.type === 'arrow') {
        if (Math.hypot(rect.width, rect.height) > 0.01) {
          onAdd({
            id: uid(),
            type: 'arrow',
            pageId: page.id,
            x1: draft.start.x,
            y1: draft.start.y,
            x2: draft.current.x,
            y2: draft.current.y,
            color,
            widthPt: strokeWidth,
          });
        }
      }
    }
    setDraft(null);
  }

  function commitText() {
    if (!textDraft?.value.trim()) {
      setTextDraft(null);
      return;
    }
    onAdd({
      id: uid(),
      type: 'text',
      pageId: page.id,
      x: textDraft.x,
      y: textDraft.y,
      text: textDraft.value,
      color,
      fontSize,
      font,
    });
    setTextDraft(null);
  }

  const cropBox = crop ?? { x: 0, y: 0, width: 1, height: 1 };

  return (
    <div className="editor-canvas-frame">
      <div
        ref={containerRef}
        className={`editor-canvas tool-${tool}`}
        style={{ aspectRatio: `${width} / ${height}` }}
        onPointerDown={handleDown}
        onPointerMove={handleMove}
        onPointerUp={handleUp}
        onPointerCancel={handleUp}
      >
        <img src={page.image} alt={page.source === null ? 'Blank page' : `Page ${page.source + 1}`} draggable={false} />

        <svg className="editor-svg-overlay" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
          {annotations.map((annotation) => {
            const selected = annotation.id === selectedId;
            const common = { stroke: selected ? '#000000' : undefined, strokeDasharray: selected ? '6 4' : undefined };
            if (annotation.type === 'text') {
              const box = bounds(annotation);
              return (
                <g key={annotation.id}>
                  {selected && <rect x={box.x * width - 4} y={box.y * height - 4} width={box.width * width + 8} height={box.height * height + 8} fill="none" {...common} strokeWidth={1.5} />}
                  {annotation.text.split('\n').map((line, index) => (
                    <text
                      key={index}
                      x={annotation.x * width}
                      y={annotation.y * height + fontPx * (index + 1) * 1.1}
                      fill={annotation.color}
                      fontSize={fontPx}
                      fontFamily={annotation.font.includes('times') ? 'serif' : annotation.font === 'courier' ? 'monospace' : 'sans-serif'}
                    >
                      {line}
                    </text>
                  ))}
                </g>
              );
            }
            if (annotation.type === 'field') {
              const box = bounds(annotation);
              return selected ? <rect key={annotation.id} x={box.x * width} y={box.y * height} width={box.width * width} height={box.height * height} fill="none" {...common} strokeWidth={1.5} /> : null;
            }
            if (annotation.type === 'highlight') {
              return <rect key={annotation.id} x={annotation.x * width} y={annotation.y * height} width={annotation.width * width} height={annotation.height * height} fill={annotation.color} opacity={0.4} {...common} strokeWidth={1.5} />;
            }
            if (annotation.type === 'rect') {
              return <rect key={annotation.id} x={annotation.x * width} y={annotation.y * height} width={annotation.width * width} height={annotation.height * height} fill="none" stroke={selected ? '#000000' : annotation.color} strokeWidth={annotation.widthPt * scale} {...(selected ? { strokeDasharray: '6 4' } : {})} />;
            }
            if (annotation.type === 'arrow') {
              const x1 = annotation.x1 * width;
              const y1 = annotation.y1 * height;
              const x2 = annotation.x2 * width;
              const y2 = annotation.y2 * height;
              const angle = Math.atan2(y2 - y1, x2 - x1);
              const head = Math.max(10, strokePx * 4);
              return (
                <g key={annotation.id} stroke={selected ? '#000000' : annotation.color} strokeWidth={strokePx} fill="none">
                  <line x1={x1} y1={y1} x2={x2} y2={y2} />
                  <line x1={x2} y1={y2} x2={x2 - head * Math.cos(angle - 0.45)} y2={y2 - head * Math.sin(angle - 0.45)} />
                  <line x1={x2} y1={y2} x2={x2 - head * Math.cos(angle + 0.45)} y2={y2 - head * Math.sin(angle + 0.45)} />
                </g>
              );
            }
            const points = annotation.points.map((point) => `${point.x * width},${point.y * height}`).join(' ');
            return (
              <polyline
                key={annotation.id}
                points={points}
                fill="none"
                stroke={selected ? '#000000' : annotation.color}
                strokeWidth={annotation.widthPt * scale}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            );
          })}

          {draft?.type !== 'pen' && draft && (
            <DraftShape draft={draft} width={width} height={height} color={tool === 'crop' ? '#000000' : color} strokePx={strokePx} />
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
              fill="none"
              stroke="#000000"
              strokeWidth={2}
              strokeDasharray="8 5"
            />
          )}
        </svg>

        {annotations
          .filter((annotation) => annotation.type === 'field')
          .map((annotation) => {
            if (annotation.type !== 'field') return null;
            const inputStyle = {
              left: `${annotation.x * 100}%`,
              top: `${annotation.y * 100}%`,
              width: `${annotation.width * 100}%`,
              height: `${annotation.height * 100}%`,
              fontSize: `${Math.max(10, annotation.fontSize * scale * 0.9)}px`,
              color: annotation.color,
            };
            return annotation.checkbox ? (
              <button
                key={annotation.id}
                type="button"
                className="field-checkbox"
                style={inputStyle}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => onUpdate(annotation.id, { value: annotation.value ? '' : 'X' })}
              >
                {annotation.value ? '✓' : ''}
              </button>
            ) : (
              <input
                key={annotation.id}
                className="field-input"
                style={inputStyle}
                value={annotation.value}
                placeholder={annotation.name ?? 'Text'}
                onPointerDown={(event) => event.stopPropagation()}
                onChange={(event) => onUpdate(annotation.id, { value: event.target.value })}
              />
            );
          })}

        {textDraft && (
          <div
            className="text-draft"
            style={{ left: `${textDraft.x * 100}%`, top: `${textDraft.y * 100}%`, color }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <textarea
              autoFocus
              rows={2}
              value={textDraft.value}
              placeholder="Type text…"
              onChange={(event) => setTextDraft({ ...textDraft, value: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  commitText();
                }
                if (event.key === 'Escape') setTextDraft(null);
              }}
            />
            <div className="text-draft-actions">
              <button type="button" className="button button-primary button-small" onClick={commitText}>Add</button>
              <button type="button" className="button button-ghost button-small" onClick={() => setTextDraft(null)}>Cancel</button>
            </div>
          </div>
        )}

        {signature && tool === 'sign' && (
          <div className="canvas-hint">Click on the page to place your signature</div>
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
  strokePx,
}: {
  draft: Exclude<Draft, { type: 'pen' }>;
  width: number;
  height: number;
  color: string;
  strokePx: number;
}) {
  const rect = makeRect(draft.start, draft.current);
  if (draft.type === 'arrow') {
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
  return (
    <rect
      x={rect.x * width}
      y={rect.y * height}
      width={rect.width * width}
      height={rect.height * height}
      fill={draft.type === 'highlight' ? color : 'none'}
      opacity={draft.type === 'highlight' ? 0.3 : 1}
      stroke={color}
      strokeWidth={draft.type === 'crop' ? 2 : strokePx}
      strokeDasharray="6 4"
    />
  );
}
