import { useRef, useState } from 'react';
import { UploadCloud } from 'lucide-react';
import { formatBytes } from '../api';
import type { ToolConfig } from '../types';

type Props = {
  tool: ToolConfig;
  files: File[];
  disabled?: boolean;
  onFiles: (files: File[]) => void;
};

export function Dropzone({ tool, files, disabled, onFiles }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  function addFiles(incoming: FileList | null) {
    if (!incoming || disabled) return;
    const list = Array.from(incoming);
    if (!tool.multiple) {
      onFiles(list.slice(0, 1));
      return;
    }
    const existing = new Set(files.map((file) => `${file.name}:${file.size}:${file.lastModified}`));
    const unique = list.filter(
      (file) => !existing.has(`${file.name}:${file.size}:${file.lastModified}`),
    );
    onFiles([...files, ...unique]);
  }

  return (
    <div
      className={`dropzone${dragging ? ' is-dragging' : ''}${disabled ? ' is-disabled' : ''}`}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        event.preventDefault();
        setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        addFiles(event.dataTransfer.files);
      }}
    >
      <input
        ref={inputRef}
        type="file"
        accept={tool.accept}
        multiple={tool.multiple}
        hidden
        onChange={(event) => {
          addFiles(event.target.files);
          event.target.value = '';
        }}
      />
      <div className="dropzone-icon">
        <UploadCloud size={30} strokeWidth={1.7} />
      </div>
      <p className="dropzone-title">
        {files.length ? 'Add more files' : tool.multiple ? 'Drop your files here' : 'Drop your file here'}
      </p>
      <p className="dropzone-subtitle">or click to browse from your device</p>
      <button
        type="button"
        className="button button-secondary button-small"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
      >
        Select {tool.multiple ? 'files' : 'file'}
      </button>
      <p className="dropzone-hint">
        Max 30 MB per file · {tool.acceptHint ?? (tool.multiple ? 'up to 20 PDFs' : 'PDF document')}
      </p>
    </div>
  );
}

export function FileList({
  files,
  reorderable,
  onRemove,
  onMove,
}: {
  files: File[];
  reorderable: boolean;
  onRemove: (index: number) => void;
  onMove: (index: number, direction: -1 | 1) => void;
}) {
  if (!files.length) return null;

  return (
    <ul className="file-list">
      {files.map((file, index) => (
        <li className="file-row" key={`${file.name}-${file.size}-${file.lastModified}`}>
          <span className="file-index">{index + 1}</span>
          <div className="file-info">
            <span className="file-name" title={file.name}>{file.name}</span>
            <span className="file-size">{formatBytes(file.size)}</span>
          </div>
          {reorderable && files.length > 1 && (
            <span className="file-actions">
              <button
                type="button"
                className="icon-button icon-button-small"
                aria-label={`Move ${file.name} up`}
                disabled={index === 0}
                onClick={() => onMove(index, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                className="icon-button icon-button-small"
                aria-label={`Move ${file.name} down`}
                disabled={index === files.length - 1}
                onClick={() => onMove(index, 1)}
              >
                ↓
              </button>
            </span>
          )}
          <button
            type="button"
            className="icon-button icon-button-small file-remove"
            aria-label={`Remove ${file.name}`}
            onClick={() => onRemove(index)}
          >
            ✕
          </button>
        </li>
      ))}
    </ul>
  );
}
