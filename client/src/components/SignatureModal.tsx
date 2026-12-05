import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Check, Eraser, ImageUp, PenLine, Type, X } from 'lucide-react';
import type { Point, Signature } from '../editorTypes';

type Props = {
  onClose: () => void;
  onUse: (signature: Signature) => void;
};

const INK_COLORS = [
  { value: '#111827', label: 'Black' },
  { value: '#1d4ed8', label: 'Sign Blue' },
  { value: '#be123c', label: 'Crimson' },
];

function renderDrawnSignature(strokes: Point[][], inkColor: string): Signature {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  strokes.forEach((stroke) => {
    stroke.forEach((pt) => {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    });
  });

  const baseW = 920;
  const baseH = 360;
  const pad = 22;
  const cropX = Math.max(0, Math.floor(minX * baseW - pad));
  const cropY = Math.max(0, Math.floor(minY * baseH - pad));
  const cropW = Math.max(80, Math.min(baseW - cropX, Math.ceil((maxX - minX) * baseW + pad * 2)));
  const cropH = Math.max(40, Math.min(baseH - cropY, Math.ceil((maxY - minY) * baseH + pad * 2)));

  const canvas = document.createElement('canvas');
  canvas.width = cropW;
  canvas.height = cropH;
  const ctx = canvas.getContext('2d')!;
  ctx.strokeStyle = inkColor;
  ctx.lineWidth = 6;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  strokes.forEach((stroke) => {
    if (stroke.length < 2) return;
    ctx.beginPath();
    stroke.forEach((point, index) => {
      const x = point.x * baseW - cropX;
      const y = point.y * baseH - cropY;
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  });

  return {
    dataUrl: canvas.toDataURL('image/png'),
    aspectRatio: cropW / cropH,
  };
}

function renderTypedSignature(text: string, inkColor: string): Signature {
  const probe = document.createElement('canvas');
  const pCtx = probe.getContext('2d')!;
  const fontSpec = 'italic 600 96px Georgia, "Times New Roman", serif';
  pCtx.font = fontSpec;
  const measured = pCtx.measureText(text);
  const width = Math.max(220, Math.ceil(measured.width + 56));
  const height = 148;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.font = fontSpec;
  ctx.fillStyle = inkColor;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 24, height / 2 + 4);

  return {
    dataUrl: canvas.toDataURL('image/png'),
    aspectRatio: width / height,
  };
}

export function SignatureModal({ onClose, onUse }: Props) {
  const [mode, setMode] = useState<'draw' | 'type' | 'upload'>('draw');
  const [inkColor, setInkColor] = useState(INK_COLORS[0].value);
  const [strokes, setStrokes] = useState<Point[][]>([]);
  const [current, setCurrent] = useState<Point[]>([]);
  const [typed, setTyped] = useState('');
  const [uploadedSig, setUploadedSig] = useState<Signature | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const drawing = useRef(false);
  const strokesRef = useRef<Point[][]>([]);
  const currentRef = useRef<Point[]>([]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || mode !== 'draw') return;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.strokeStyle = inkColor;
    context.lineWidth = 3.2;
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
  }, [strokes, current, mode, inkColor]);

  function pointFromEvent(event: ReactPointerEvent<HTMLCanvasElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  }

  function handleUpload(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (!result) return;
      const img = new Image();
      img.onload = () => {
        const maxSide = 900;
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height, 1));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, 0, 0, w, h);

        // Make near-white paper background transparent cleanly
        const imageData = ctx.getImageData(0, 0, w, h);
        const data = imageData.data;
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          if (r > 235 && g > 235 && b > 235) {
            data[i + 3] = 0;
          }
        }
        ctx.putImageData(imageData, 0, 0);
        setUploadedSig({
          dataUrl: canvas.toDataURL('image/png'),
          aspectRatio: w / h,
        });
      };
      img.src = result;
    };
    reader.readAsDataURL(file);
  }

  const ready =
    mode === 'draw'
      ? strokes.length > 0
      : mode === 'type'
        ? typed.trim().length > 0
        : Boolean(uploadedSig);

  return (
    <div className="modal-backdrop" onPointerDown={onClose}>
      <div className="modal signature-modal" onPointerDown={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <h3>Create visual electronic signature</h3>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <p className="subbar-hint" style={{ margin: '0 0 10px' }}>
          Adds a visual signature appearance (ink/image overlay) to unsigned PDFs. This is not a cryptographic PKCS#7/PAdES digital certificate.
        </p>

        <div className="segmented">
          <button type="button" className={mode === 'draw' ? 'is-active' : ''} onClick={() => setMode('draw')}>
            <PenLine size={15} /> Draw
          </button>
          <button type="button" className={mode === 'type' ? 'is-active' : ''} onClick={() => setMode('type')}>
            <Type size={15} /> Type
          </button>
          <button type="button" className={mode === 'upload' ? 'is-active' : ''} onClick={() => setMode('upload')}>
            <ImageUp size={15} /> Upload
          </button>
        </div>

        {mode !== 'upload' && (
          <div className="signature-ink-row">
            <span>Ink color:</span>
            <div className="color-row">
              {INK_COLORS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  className={`color-swatch${inkColor === item.value ? ' is-active' : ''}`}
                  style={{ background: item.value }}
                  onClick={() => setInkColor(item.value)}
                  aria-label={item.label}
                  title={item.label}
                />
              ))}
            </div>
          </div>
        )}

        {mode === 'draw' && (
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
                if (last && Math.hypot(point.x - last.x, point.y - last.y) < 0.003) return;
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
            <button
              type="button"
              className="button button-ghost button-small"
              onClick={() => {
                strokesRef.current = [];
                setStrokes([]);
              }}
            >
              <Eraser size={15} /> Clear
            </button>
          </div>
        )}

        {mode === 'type' && (
          <div className="signature-type">
            <input
              autoFocus
              type="text"
              placeholder="Type your full name"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
            <div className="signature-preview" style={{ color: inkColor }}>
              {typed || 'Your signature'}
            </div>
          </div>
        )}

        {mode === 'upload' && (
          <div className="signature-upload">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              hidden
              onChange={(event) => {
                handleUpload(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
            {uploadedSig ? (
              <div className="signature-preview signature-preview-img">
                <img src={uploadedSig.dataUrl} alt="Uploaded signature" />
              </div>
            ) : (
              <div className="signature-preview signature-preview-empty">
                Upload a PNG or photo of your signature (white backgrounds are removed automatically)
              </div>
            )}
            <button
              type="button"
              className="button button-secondary button-small"
              onClick={() => fileInputRef.current?.click()}
            >
              <ImageUp size={15} /> {uploadedSig ? 'Choose another image' : 'Select signature image'}
            </button>
          </div>
        )}

        <div className="modal-actions">
          <button type="button" className="button button-ghost" onClick={onClose}>Cancel</button>
          <button
            type="button"
            className="button button-primary"
            disabled={!ready}
            onClick={() => {
              if (mode === 'draw') onUse(renderDrawnSignature(strokesRef.current, inkColor));
              else if (mode === 'type') onUse(renderTypedSignature(typed.trim(), inkColor));
              else if (uploadedSig) onUse(uploadedSig);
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
