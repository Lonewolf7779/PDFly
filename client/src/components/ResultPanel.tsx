import { ArrowRight, CheckCircle2, Download, RotateCcw } from 'lucide-react';
import { formatBytes } from '../api';
import type { ProcessResult, ToolId } from '../types';

type Props = {
  result: ProcessResult;
  currentTool: ToolId;
  onReset: () => void;
  onContinueWithTool?: (toolId: ToolId, file: File) => void;
};

const CHAIN_TOOLS: { id: ToolId; label: string }[] = [
  { id: 'compress', label: 'Compress' },
  { id: 'edit', label: 'Edit PDF' },
  { id: 'sign', label: 'Sign PDF' },
  { id: 'watermark', label: 'Watermark' },
  { id: 'page-numbers', label: 'Page Numbers' },
  { id: 'pdf-to-images', label: 'PDF to JPG' },
];

export function ResultPanel({ result, currentTool, onReset, onContinueWithTool }: Props) {
  const originalSize = Number(result.headers.get('X-PDFly-Original-Size') ?? 0);
  const wasOptimized = result.headers.get('X-PDFly-Optimized') === 'true';
  const reduction =
    originalSize > 0 && wasOptimized
      ? Math.max(0, Math.round((1 - result.blob.size / originalSize) * 100))
      : 0;

  const isPdfOutput =
    result.blob.type === 'application/pdf' || /\.pdf$/i.test(result.filename);

  function download() {
    const url = URL.createObjectURL(result.blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = result.filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function continueTo(nextTool: ToolId) {
    if (!onContinueWithTool) return;
    const file = new File([result.blob], result.filename, {
      type: 'application/pdf',
    });
    onContinueWithTool(nextTool, file);
  }

  return (
    <section className="result-panel" aria-live="polite">
      <div className="result-heading">
        <CheckCircle2 size={24} />
        <div>
          <h3>Your file is ready</h3>
          <p>
            {result.filename} · {formatBytes(result.blob.size)}
            {reduction > 0 && (
              <span className="savings"> ({reduction}% smaller than original)</span>
            )}
          </p>
        </div>
      </div>
      <div className="result-actions">
        <button type="button" className="button button-primary" onClick={download}>
          <Download size={17} /> Download
        </button>
        <button type="button" className="button button-ghost" onClick={onReset}>
          <RotateCcw size={16} /> Start over
        </button>
      </div>

      {isPdfOutput && onContinueWithTool && (
        <div className="chain-bar">
          <span className="chain-label">Continue with this PDF:</span>
          <div className="chain-buttons">
            {CHAIN_TOOLS.filter((item) => item.id !== currentTool).map((item) => (
              <button
                key={item.id}
                type="button"
                className="chain-pill"
                onClick={() => continueTo(item.id)}
              >
                {item.label} <ArrowRight size={13} />
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
