import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Check, Eraser, PenLine, Type, X } from 'lucide-react';
import type { Point, Signature } from '../editorTypes';

type Props = {
  onClose: () => void;
  onUse: (signature: Signature) => void;
};

export function SignatureModal({ onClose, onUse }: Props) {
  const [mode, setMode] = useState<'draw' | 'type'>('draw');
  const [strokes, setStrokes] = useState<Point[][]>([]);
  const [current, setCurrent] = useState<Point[]>([]);
  const [typed, setTyped] = useState('');
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const strokesRef = useRef<Point[][]>([]);
  const currentRef = useRef<Point[]>([]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || mode !== 'draw') return;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.strokeStyle = '#000000';
    context.lineWidth = 3;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    [...strokes, current].forEach((stroke) => {
      if (stroke.length < 2) return;
      context.beginPath();
      stroke.forEach((point, index) => {
        const x = point.x * canvas.width;
        const y = point.y * canvas.height;
        if (index === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      });
      context.stroke();
    });
  }, [strokes, current, mode]);

  function pointFromEvent(event: ReactPointerEvent<HTMLCanvasElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  }

  const ready = mode === 'draw' ? strokes.length > 0 : typed.trim().length > 0;

  return (
    <div className="modal-backdrop" onPointerDown={onClose}>
      <div className="modal signature-modal" onPointerDown={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <h3>Add your signature</h3>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="segmented">
          <button type="button" className={mode === 'draw' ? 'is-active' : ''} onClick={() => setMode('draw')}>
            <PenLine size={15} /> Draw
          </button>
          <button type="button" className={mode === 'type' ? 'is-active' : ''} onClick={() => setMode('type')}>
            <Type size={15} /> Type
          </button>
        </div>

        {mode === 'draw' ? (
          <div className="signature-draw">
            <canvas
              ref={canvasRef}
              width={460}
              height={180}
              onPointerDown={(event) => {
                drawing.current = true;
                const point = pointFromEvent(event);
                currentRef.current = [point];
                setCurrent([point]);
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (!drawing.current) return;
                const point = pointFromEvent(event);
                const points = currentRef.current;
                const last = points[points.length - 1];
                if (last && Math.hypot(point.x - last.x, point.y - last.y) < 0.004) return;
                currentRef.current = [...points, point];
                setCurrent(currentRef.current);
              }}
              onPointerUp={() => {
                drawing.current = false;
                const finished = currentRef.current;
                if (finished.length > 1) {
                  strokesRef.current = [...strokesRef.current, finished];
                  setStrokes(strokesRef.current);
                }
                currentRef.current = [];
                setCurrent([]);
              }}
            />
            <div className="signature-baseline" />
            <button type="button" className="button button-ghost button-small" onClick={() => { strokesRef.current = []; setStrokes([]); }}>
              <Eraser size={15} /> Clear
            </button>
          </div>
        ) : (
          <div className="signature-type">
            <input
              autoFocus
              type="text"
              placeholder="Type your name"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
            <div className="signature-preview">{typed || 'Your signature'}</div>
          </div>
        )}

        <div className="modal-actions">
          <button type="button" className="button button-ghost" onClick={onClose}>Cancel</button>
          <button
            type="button"
            className="button button-primary"
            disabled={!ready}
            onClick={() => {
              if (mode === 'draw') onUse({ kind: 'draw', strokes: strokesRef.current });
              else onUse({ kind: 'type', text: typed.trim() });
              onClose();
            }}
          >
            <Check size={16} /> Use signature
          </button>
        </div>
      </div>
    </div>
  );
}
