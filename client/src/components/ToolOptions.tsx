import type { ToolId, ToolOptions } from '../types';

type Props = {
  tool: ToolId;
  options: ToolOptions;
  onChange: (patch: ToolOptions) => void;
};

const COMPRESSION_LEVELS = [
  { value: 'light', label: 'Light', hint: 'Best quality, smaller savings' },
  { value: 'balanced', label: 'Balanced', hint: 'Great mix of size and quality' },
  { value: 'strong', label: 'Strong', hint: 'Smallest size, lower image quality' },
] as const;

export function ToolOptions({ tool, options, onChange }: Props) {
  if (tool === 'merge') {
    return (
      <div className="options-panel">
        <p className="options-note">
          Files are merged in the order shown above. Use the arrows to rearrange them.
        </p>
      </div>
    );
  }

  if (tool === 'split') {
    return (
      <div className="options-panel">
        <label className="field-label">How should we split it?</label>
        <div className="segmented">
          <button
            type="button"
            className={options.mode === 'pages' ? 'is-active' : ''}
            onClick={() => onChange({ mode: 'pages', selection: '' })}
          >
            Every page
          </button>
          <button
            type="button"
            className={options.mode === 'ranges' ? 'is-active' : ''}
            onClick={() => onChange({ mode: 'ranges', selection: '' })}
          >
            Custom ranges
          </button>
        </div>
        {options.mode === 'ranges' ? (
          <label className="field">
            <span className="field-label">Page ranges (one PDF per line)</span>
            <textarea
              rows={4}
              value={options.selection ?? ''}
              placeholder={'1-3\n5-7\n10'}
              onChange={(event) => onChange({ selection: event.target.value })}
            />
            <span className="field-hint">Example: 1-3 creates one PDF, 5-7 creates another.</span>
          </label>
        ) : (
          <label className="field">
            <span className="field-label">Pages to keep (optional)</span>
            <input
              type="text"
              value={options.selection ?? ''}
              placeholder="Leave blank for all pages"
              onChange={(event) => onChange({ selection: event.target.value })}
            />
            <span className="field-hint">Use values like 1, 3-5, 8- or leave blank.</span>
          </label>
        )}
      </div>
    );
  }

  if (tool === 'compress') {
    return (
      <div className="options-panel">
        <label className="field-label">Compression level</label>
        <div className="choice-grid">
          {COMPRESSION_LEVELS.map((level) => (
            <button
              type="button"
              key={level.value}
              className={`choice-card${options.level === level.value ? ' is-active' : ''}`}
              onClick={() => onChange({ level: level.value })}
            >
              <span className="choice-dot" />
              <span>
                <strong>{level.label}</strong>
                <small>{level.hint}</small>
              </span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (tool === 'rotate') {
    return (
      <div className="options-panel">
        <label className="field-label">Rotate clockwise by</label>
        <div className="segmented">
          {([90, 180, 270] as const).map((degrees) => (
            <button
              type="button"
              key={degrees}
              className={options.degrees === degrees ? 'is-active' : ''}
              onClick={() => onChange({ degrees })}
            >
              {degrees}°
            </button>
          ))}
        </div>
        <label className="field">
          <span className="field-label">Pages to rotate (optional)</span>
          <input
            type="text"
            value={options.selection ?? ''}
            placeholder="Leave blank for all pages"
            onChange={(event) => onChange({ selection: event.target.value })}
          />
          <span className="field-hint">Use values like 1, 3-5, 8- or leave blank.</span>
        </label>
      </div>
    );
  }

  return (
    <div className="options-panel">
      <div className="field-row">
        <label className="field">
          <span className="field-label">Page size</span>
          <select
            value={options.pageSize ?? 'a4'}
            onChange={(event) =>
              onChange({ pageSize: event.target.value as ToolOptions['pageSize'] })
            }
          >
            <option value="a4">A4</option>
            <option value="letter">US Letter</option>
            <option value="fit">Fit to image</option>
          </select>
        </label>
        <label className="field">
          <span className="field-label">Orientation</span>
          <select
            value={options.orientation ?? 'auto'}
            onChange={(event) =>
              onChange({ orientation: event.target.value as ToolOptions['orientation'] })
            }
          >
            <option value="auto">Auto</option>
            <option value="portrait">Portrait</option>
            <option value="landscape">Landscape</option>
          </select>
        </label>
      </div>
      <label className="field">
        <span className="field-label">
          Image quality <strong>{options.quality ?? 85}%</strong>
        </span>
        <input
          type="range"
          min={40}
          max={100}
          value={options.quality ?? 85}
          onChange={(event) => onChange({ quality: Number(event.target.value) })}
        />
        <span className="field-hint">Lower quality means a smaller PDF.</span>
      </label>
      <label className="field">
        <span className="field-label">
          Page margin <strong>{options.margin ?? 24} pt</strong>
        </span>
        <input
          type="range"
          min={0}
          max={72}
          value={options.margin ?? 24}
          onChange={(event) => onChange({ margin: Number(event.target.value) })}
        />
      </label>
    </div>
  );
}
