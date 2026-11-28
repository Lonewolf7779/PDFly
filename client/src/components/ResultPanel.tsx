import { CheckCircle2, Download, RotateCcw } from 'lucide-react';
import { formatBytes } from '../api';
import type { ProcessResult } from '../types';

type Props = {
  result: ProcessResult;
  onReset: () => void;
};

export function ResultPanel({ result, onReset }: Props) {
  const originalSize = Number(result.headers.get('X-PDFly-Original-Size') ?? 0);
  const wasOptimized = result.headers.get('X-PDFly-Optimized') === 'true';
  const reduction =
    originalSize > 0 && wasOptimized
      ? Math.max(0, Math.round((1 - result.blob.size / originalSize) * 100))
      : 0;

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

  return (
    <section className="result-panel" aria-live="polite">
      <div className="result-heading">
        <CheckCircle2 size={24} />
        <div>
          <h3>Your file is ready</h3>
          <p>
            {result.filename} · {formatBytes(result.blob.size)}
            {reduction > 0 && (
              <span className="savings"> {reduction}% smaller than the original</span>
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
    </section>
  );
}
