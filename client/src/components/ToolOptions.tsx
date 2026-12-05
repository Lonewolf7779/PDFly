import type { ToolId, ToolOptions } from '../types';

type Props = {
  tool: ToolId;
  options: ToolOptions;
  onChange: (patch: ToolOptions) => void;
};

const COMPRESSION_LEVELS = [
  { value: 'light', label: 'Light', hint: 'Best visual quality, gentle size reduction' },
  { value: 'balanced', label: 'Balanced', hint: 'Recommended mix of size and clarity' },
  { value: 'strong', label: 'Strong', hint: 'Smaller file, moderate image compression' },
  { value: 'extreme', label: 'Extreme', hint: 'Maximum compression for portal uploads' },
] as const;

const TARGET_KB_PRESETS = [100, 200, 500, 1024] as const;

export function ToolOptions({ tool, options, onChange }: Props) {
  if (tool === 'merge') {
    return (
      <div className="options-panel">
        <p className="options-note">
          Files are merged in the exact order shown on the left. Use ↑ and ↓ to rearrange them before merging.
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
            <span className="field-hint">Example: 1-3 creates one PDF, 5-7 creates another inside a ZIP.</span>
          </label>
        ) : (
          <label className="field">
            <span className="field-label">Pages to split out (optional)</span>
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

  if (tool === 'remove-pages') {
    return (
      <div className="options-panel">
        <label className="field">
          <span className="field-label">Pages to delete</span>
          <input
            type="text"
            value={options.selection ?? ''}
            placeholder="e.g. 2, 5-7, 12"
            onChange={(event) => onChange({ selection: event.target.value })}
          />
          <span className="field-hint">
            All other pages will be kept in one clean PDF. At least one page must remain.
          </span>
        </label>
      </div>
    );
  }

  if (tool === 'extract-pages') {
    return (
      <div className="options-panel">
        <label className="field">
          <span className="field-label">Pages to extract (combined into 1 PDF)</span>
          <input
            type="text"
            value={options.selection ?? ''}
            placeholder="e.g. 1-3, 6 or custom order like 4, 1-2"
            onChange={(event) => onChange({ selection: event.target.value })}
          />
          <span className="field-hint">
            Unlike Split (which creates a ZIP), Extract outputs a single PDF in the exact order you type.
          </span>
        </label>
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

        <div className="field">
          <span className="field-label">Target max size in KB (optional — great for forms &amp; portals)</span>
          <div className="preset-pills">
            {TARGET_KB_PRESETS.map((kb) => (
              <button
                key={kb}
                type="button"
                className={`pill-button${options.targetKb === kb ? ' is-active' : ''}`}
                onClick={() => onChange({ targetKb: options.targetKb === kb ? '' : kb })}
              >
                {kb === 1024 ? '1 MB' : `${kb} KB`}
              </button>
            ))}
          </div>
          <input
            type="number"
            min={20}
            max={50000}
            value={options.targetKb ?? ''}
            placeholder="Custom max size in KB (leave blank for automatic)"
            onChange={(event) => {
              const raw = event.target.value;
              onChange({ targetKb: raw === '' ? '' : Number(raw) });
            }}
          />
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

  if (tool === 'pdf-to-images') {
    const format = options.format === 'png' ? 'png' : 'jpg';
    return (
      <div className="options-panel">
        <div className="field-row">
          <div className="field">
            <span className="field-label">Image format</span>
            <div className="segmented">
              <button
                type="button"
                className={format === 'jpg' ? 'is-active' : ''}
                onClick={() => onChange({ format: 'jpg' })}
              >
                JPG
              </button>
              <button
                type="button"
                className={format === 'png' ? 'is-active' : ''}
                onClick={() => onChange({ format: 'png' })}
              >
                PNG
              </button>
            </div>
          </div>
          <label className="field">
            <span className="field-label">Resolution (DPI)</span>
            <select
              value={options.dpi ?? 150}
              onChange={(event) => onChange({ dpi: Number(event.target.value) })}
            >
              <option value={96}>96 DPI (Web / Fast)</option>
              <option value={150}>150 DPI (High quality)</option>
              <option value={200}>200 DPI (Print sharp)</option>
            </select>
          </label>
        </div>

        {format === 'jpg' && (
          <label className="field">
            <span className="field-label">
              JPG quality <strong>{options.quality ?? 88}%</strong>
            </span>
            <input
              type="range"
              min={40}
              max={100}
              value={options.quality ?? 88}
              onChange={(event) => onChange({ quality: Number(event.target.value) })}
            />
          </label>
        )}

        <label className="field">
          <span className="field-label">Pages to convert (optional)</span>
          <input
            type="text"
            value={options.selection ?? ''}
            placeholder="Leave blank for all pages (e.g. 1, 3-5)"
            onChange={(event) => onChange({ selection: event.target.value })}
          />
          <span className="field-hint">Single-page exports download directly as an image; multi-page exports download as a ZIP.</span>
        </label>
      </div>
    );
  }

  if (tool === 'watermark') {
    return (
      <div className="options-panel">
        <label className="field">
          <span className="field-label">Watermark text</span>
          <input
            type="text"
            maxLength={120}
            value={options.text ?? 'CONFIDENTIAL'}
            placeholder="CONFIDENTIAL / DRAFT / DO NOT COPY"
            onChange={(event) => onChange({ text: event.target.value })}
          />
        </label>

        <div className="field-row">
          <label className="field">
            <span className="field-label">Placement</span>
            <select
              value={options.position ?? 'diagonal'}
              onChange={(event) =>
                onChange({ position: event.target.value as ToolOptions['position'] })
              }
            >
              <option value="diagonal">Diagonal center (45°)</option>
              <option value="tile">Tiled pattern across page</option>
              <option value="center">Horizontal center</option>
              <option value="top">Top header</option>
              <option value="bottom">Bottom footer</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">Color</span>
            <div className="color-row">
              {['#dc2626', '#111827', '#1d4ed8', '#64748b'].map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  className={`color-swatch${(options.color ?? '#dc2626') === swatch ? ' is-active' : ''}`}
                  style={{ background: swatch }}
                  onClick={() => onChange({ color: swatch })}
                  aria-label={`Color ${swatch}`}
                />
              ))}
              <input
                type="color"
                value={options.color ?? '#dc2626'}
                onChange={(event) => onChange({ color: event.target.value })}
                aria-label="Custom watermark color"
              />
            </div>
          </label>
        </div>

        <div className="field-row">
          <label className="field">
            <span className="field-label">
              Opacity <strong>{options.opacity ?? 25}%</strong>
            </span>
            <input
              type="range"
              min={5}
              max={90}
              value={options.opacity ?? 25}
              onChange={(event) => onChange({ opacity: Number(event.target.value) })}
            />
          </label>
          <label className="field">
            <span className="field-label">
              Font size <strong>{options.fontSize ?? 48} pt</strong>
            </span>
            <input
              type="range"
              min={16}
              max={110}
              value={options.fontSize ?? 48}
              onChange={(event) => onChange({ fontSize: Number(event.target.value) })}
            />
          </label>
        </div>

        <label className="field">
          <span className="field-label">Pages (optional)</span>
          <input
            type="text"
            value={options.selection ?? ''}
            placeholder="Leave blank for all pages"
            onChange={(event) => onChange({ selection: event.target.value })}
          />
        </label>
      </div>
    );
  }

  if (tool === 'page-numbers') {
    return (
      <div className="options-panel">
        <div className="field-row">
          <label className="field">
            <span className="field-label">Position</span>
            <select
              value={options.position ?? 'bottom-center'}
              onChange={(event) =>
                onChange({ position: event.target.value as ToolOptions['position'] })
              }
            >
              <option value="bottom-center">Bottom center</option>
              <option value="bottom-right">Bottom right</option>
              <option value="bottom-left">Bottom left</option>
              <option value="top-center">Top center</option>
              <option value="top-right">Top right</option>
              <option value="top-left">Top left</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">Number style</span>
            <select
              value={options.format ?? 'page-x-of-y'}
              onChange={(event) =>
                onChange({ format: event.target.value as ToolOptions['format'] })
              }
            >
              <option value="page-x-of-y">Page 1 of N</option>
              <option value="x-of-y">1 / N</option>
              <option value="page-x">Page 1</option>
              <option value="number">1, 2, 3…</option>
            </select>
          </label>
        </div>

        <div className="field-row">
          <label className="field">
            <span className="field-label">Start numbering at</span>
            <input
              type="number"
              min={1}
              max={9999}
              value={options.startFrom ?? 1}
              onChange={(event) => onChange({ startFrom: Math.max(1, Number(event.target.value) || 1) })}
            />
          </label>
          <label className="field">
            <span className="field-label">
              Font size <strong>{options.fontSize ?? 11} pt</strong>
            </span>
            <input
              type="range"
              min={8}
              max={24}
              value={options.fontSize ?? 11}
              onChange={(event) => onChange({ fontSize: Number(event.target.value) })}
            />
          </label>
        </div>

        <label className="field">
          <span className="field-label">Pages to number (optional)</span>
          <input
            type="text"
            value={options.selection ?? ''}
            placeholder="Leave blank for all pages (e.g. 2- to skip cover page)"
            onChange={(event) => onChange({ selection: event.target.value })}
          />
        </label>
      </div>
    );
  }

  if (tool === 'flatten') {
    const mode = options.mode === 'raster' ? 'raster' : 'forms';
    return (
      <div className="options-panel">
        <label className="field-label">Flatten mode</label>
        <div className="choice-grid">
          <button
            type="button"
            className={`choice-card${mode === 'forms' ? ' is-active' : ''}`}
            onClick={() => onChange({ mode: 'forms', grayscale: false })}
          >
            <span className="choice-dot" />
            <span>
              <strong>Flatten forms &amp; annotations</strong>
              <small>Locks fillable fields while keeping text sharp and searchable</small>
            </span>
          </button>
          <button
            type="button"
            className={`choice-card${mode === 'raster' ? ' is-active' : ''}`}
            onClick={() => onChange({ mode: 'raster' })}
          >
            <span className="choice-dot" />
            <span>
              <strong>Full page lock (scan-style PDF)</strong>
              <small>Renders every page as an image so text cannot be copied or altered</small>
            </span>
          </button>
        </div>

        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={Boolean(options.grayscale)}
            onChange={(event) =>
              onChange({
                grayscale: event.target.checked,
                mode: event.target.checked ? 'raster' : options.mode,
              })
            }
          />
          <span>Convert entire PDF to black &amp; white (Grayscale)</span>
        </label>
      </div>
    );
  }

  if (tool === 'crop-pdf') {
    return (
      <div className="options-panel">
        <span className="field-label">Margins to trim (in PDF points — 72 pt = 1 inch)</span>
        <div className="field-row">
          <label className="field">
            <span className="field-label">Top margin (pt)</span>
            <input
              type="number"
              min={0}
              max={250}
              value={options.top ?? 36}
              onChange={(e) => onChange({ top: Math.max(0, Number(e.target.value) || 0) })}
            />
          </label>
          <label className="field">
            <span className="field-label">Bottom margin (pt)</span>
            <input
              type="number"
              min={0}
              max={250}
              value={options.bottom ?? 36}
              onChange={(e) => onChange({ bottom: Math.max(0, Number(e.target.value) || 0) })}
            />
          </label>
        </div>
        <div className="field-row">
          <label className="field">
            <span className="field-label">Left margin (pt)</span>
            <input
              type="number"
              min={0}
              max={250}
              value={options.left ?? 36}
              onChange={(e) => onChange({ left: Math.max(0, Number(e.target.value) || 0) })}
            />
          </label>
          <label className="field">
            <span className="field-label">Right margin (pt)</span>
            <input
              type="number"
              min={0}
              max={250}
              value={options.right ?? 36}
              onChange={(e) => onChange({ right: Math.max(0, Number(e.target.value) || 0) })}
            />
          </label>
        </div>
        <label className="field">
          <span className="field-label">Pages to crop (optional)</span>
          <input
            type="text"
            value={options.selection ?? ''}
            placeholder="Leave blank for all pages"
            onChange={(e) => onChange({ selection: e.target.value })}
          />
        </label>
      </div>
    );
  }

  if (tool === 'header-footer') {
    return (
      <div className="options-panel">
        <label className="field">
          <span className="field-label">Header text (optional)</span>
          <input
            type="text"
            value={options.headerText ?? ''}
            placeholder="e.g. Case #2026-A · Confidential"
            onChange={(e) => onChange({ headerText: e.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">Footer text (optional)</span>
          <input
            type="text"
            value={options.footerText ?? 'Page {page} of {total} · {date}'}
            placeholder="Page {page} of {total}"
            onChange={(e) => onChange({ footerText: e.target.value })}
          />
          <span className="field-hint">
            Supported placeholders: <strong>{'{page}'}</strong>, <strong>{'{total}'}</strong>, and <strong>{'{date}'}</strong>.
          </span>
        </label>
        <div className="field-row">
          <label className="field">
            <span className="field-label">Alignment</span>
            <select
              value={options.align ?? 'center'}
              onChange={(e) => onChange({ align: e.target.value as ToolOptions['align'] })}
            >
              <option value="left">Left</option>
              <option value="center">Center</option>
              <option value="right">Right</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">
              Font size <strong>{options.fontSize ?? 10} pt</strong>
            </span>
            <input
              type="range"
              min={8}
              max={20}
              value={options.fontSize ?? 10}
              onChange={(e) => onChange({ fontSize: Number(e.target.value) })}
            />
          </label>
        </div>
        <label className="field">
          <span className="field-label">Pages (optional)</span>
          <input
            type="text"
            value={options.selection ?? ''}
            placeholder="Leave blank for all pages"
            onChange={(e) => onChange({ selection: e.target.value })}
          />
        </label>
      </div>
    );
  }

  if (tool === 'pdf-to-text') {
    return (
      <div className="options-panel">
        <label className="field">
          <span className="field-label">Pages to extract text from (optional)</span>
          <input
            type="text"
            value={options.selection ?? ''}
            placeholder="Leave blank to extract all pages (e.g. 1-5)"
            onChange={(e) => onChange({ selection: e.target.value })}
          />
          <span className="field-hint">
            Downloads a clean UTF-8 .txt file separated page-by-page.
          </span>
        </label>
      </div>
    );
  }

  if (tool === 'metadata') {
    return (
      <div className="options-panel">
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={Boolean(options.stripAll)}
            onChange={(e) => onChange({ stripAll: e.target.checked })}
          />
          <span>Strip all hidden metadata (Title, Author, Creator &amp; Producer) for privacy</span>
        </label>

        {!options.stripAll && (
          <>
            <div className="field-row">
              <label className="field">
                <span className="field-label">Title</span>
                <input
                  type="text"
                  value={options.title ?? ''}
                  placeholder="Document title"
                  onChange={(e) => onChange({ title: e.target.value })}
                />
              </label>
              <label className="field">
                <span className="field-label">Author</span>
                <input
                  type="text"
                  value={options.author ?? ''}
                  placeholder="Author or organization"
                  onChange={(e) => onChange({ author: e.target.value })}
                />
              </label>
            </div>
            <label className="field">
              <span className="field-label">Subject</span>
              <input
                type="text"
                value={options.subject ?? ''}
                placeholder="Document subject"
                onChange={(e) => onChange({ subject: e.target.value })}
              />
            </label>
            <label className="field">
              <span className="field-label">Keywords (comma-separated)</span>
              <input
                type="text"
                value={options.keywords ?? ''}
                placeholder="invoice, 2026, finance"
                onChange={(e) => onChange({ keywords: e.target.value })}
              />
            </label>
          </>
        )}
      </div>
    );
  }

  if (tool === 'protect-pdf') {
    return (
      <div className="options-panel">
        <label className="field">
          <span className="field-label">Open password (required to view PDF)</span>
          <input
            type="password"
            value={options.password ?? ''}
            placeholder="Enter a strong password"
            onChange={(e) => onChange({ password: e.target.value })}
          />
        </label>
        <label className="field">
          <span className="field-label">Owner / permissions password (optional)</span>
          <input
            type="password"
            value={options.ownerPassword ?? ''}
            placeholder="Leave blank to use same password"
            onChange={(e) => onChange({ ownerPassword: e.target.value })}
          />
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={options.allowPrinting !== false}
            onChange={(e) => onChange({ allowPrinting: e.target.checked })}
          />
          <span>Allow printing when opened</span>
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={Boolean(options.allowCopying)}
            onChange={(e) => onChange({ allowCopying: e.target.checked })}
          />
          <span>Allow copying text &amp; graphics</span>
        </label>
      </div>
    );
  }

  if (tool === 'unlock-pdf') {
    return (
      <div className="options-panel">
        <label className="field">
          <span className="field-label">Document password (if encrypted)</span>
          <input
            type="password"
            value={options.password ?? ''}
            placeholder="Enter open password to verify"
            onChange={(e) => onChange({ password: e.target.value })}
          />
          <span className="field-hint">
            Lossless safety gate active: PDFly never converts encrypted PDFs into blurry/unsearchable page images. Encrypted streams requiring rasterization are rejected until native lossless QPDF decryption is enabled.
          </span>
        </label>
      </div>
    );
  }

  if (tool === 'organize-pdf') {
    return (
      <div className="options-panel">
        <label className="field">
          <span className="field-label">Custom page sequence (optional)</span>
          <input
            type="text"
            value={options.order ?? ''}
            placeholder="e.g. 3, 1-2, blank, 4"
            onChange={(e) => onChange({ order: e.target.value })}
          />
          <span className="field-hint">
            Type page numbers, ranges or <strong>blank</strong> to insert a blank separator page.
          </span>
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={Boolean(options.reverse)}
            onChange={(e) => onChange({ reverse: e.target.checked })}
          />
          <span>Reverse entire page order (last page first)</span>
        </label>
      </div>
    );
  }

  if (tool === 'redact-pdf') {
    return (
      <div className="options-panel">
        <label className="field">
          <span className="field-label">Words or phrases to permanently black out (comma-separated)</span>
          <input
            type="text"
            value={options.terms ?? ''}
            placeholder="e.g. John Doe, ACME Corp, Secret Project"
            onChange={(e) => onChange({ terms: e.target.value })}
          />
        </label>
        <span className="field-label">Automatic sensitive-pattern redaction</span>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={Boolean(options.redactEmails)}
            onChange={(e) => onChange({ redactEmails: e.target.checked })}
          />
          <span>Redact all email addresses</span>
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={Boolean(options.redactPhones)}
            onChange={(e) => onChange({ redactPhones: e.target.checked })}
          />
          <span>Redact phone numbers</span>
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={Boolean(options.redactDigits)}
            onChange={(e) => onChange({ redactDigits: e.target.checked })}
          />
          <span>Redact long ID / card / account numbers (9–16 digits)</span>
        </label>
        <p className="options-note">
          <strong>Output notice:</strong> Redacted PDFs are rasterized at 150 DPI into flat JPEG page images to destroy underlying PDF text streams, form fields, annotations, and metadata. Selectable text, vector crispness, bookmarks, and hyperlinks are not preserved, and visual quality may degrade relative to vector originals. Documents containing scanned pages, mixed digital text + embedded images, Optional Content Layers (OCGs), nested Form XObjects, vertical/BiDi scripts, or unlocatable target terms are rejected fail-closed rather than partially redacted.
        </p>
      </div>
    );
  }

  if (tool === 'ocr-pdf') {
    return (
      <div className="options-panel">
        <div className="field-row">
          <label className="field">
            <span className="field-label">Document language</span>
            <select
              value={options.lang ?? 'eng'}
              onChange={(e) => onChange({ lang: e.target.value as ToolOptions['lang'] })}
            >
              <option value="eng">English</option>
              <option value="hin">Hindi (हिन्दी)</option>
              <option value="guj">Gujarati (ગુજરાતી)</option>
              <option value="mar">Marathi (मराठी)</option>
              <option value="tam">Tamil (தமிழ்)</option>
              <option value="tel">Telugu (తెలుగు)</option>
              <option value="ben">Bengali (বাংলা)</option>
              <option value="spa">Spanish (Español)</option>
              <option value="fra">French (Français)</option>
              <option value="deu">German (Deutsch)</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">Output format</span>
            <select
              value={options.outputFormat ?? 'pdf'}
              onChange={(e) =>
                onChange({ outputFormat: e.target.value as ToolOptions['outputFormat'] })
              }
            >
              <option value="pdf">Searchable PDF (.pdf)</option>
              <option value="txt">Extracted Plain Text (.txt)</option>
            </select>
          </label>
        </div>
        <p className="options-note">
          OCR processes up to 15 scanned pages per job and embeds an invisible selectable text layer.
        </p>
      </div>
    );
  }

  if (tool === 'pdf-to-pdfa') {
    return (
      <div className="options-panel">
        <p className="options-note" role="status">
          <strong>Temporarily Unavailable:</strong> PDF to PDF/A archival conversion is currently gated while full ISO 19005 font embedding, ICC OutputIntents, and independent veraPDF compliance verification are being completed. PDFly does not label ordinary PDFs as PDF/A.
        </p>
      </div>
    );
  }

  if (tool === 'html-to-pdf') {
    return (
      <div className="options-panel">
        <label className="field">
          <span className="field-label">Output page size</span>
          <select
            value={options.pageSize ?? 'a4'}
            onChange={(e) => onChange({ pageSize: e.target.value as ToolOptions['pageSize'] })}
          >
            <option value="a4">A4 (210 × 297 mm)</option>
            <option value="letter">US Letter (8.5 × 11 in)</option>
          </select>
        </label>
        <p className="options-note">
          Upload an .html or .htm file to convert headings, paragraphs and lists into a clean PDF.
        </p>
      </div>
    );
  }

  if (
    tool === 'compare-pdf' ||
    tool === 'repair-pdf' ||
    tool === 'pdf-to-word' ||
    tool === 'pdf-to-excel' ||
    tool === 'pdf-to-ppt' ||
    tool === 'office-to-pdf'
  ) {
    const notes: Record<string, string> = {
      'compare-pdf': 'Upload 2 PDF files on the left (1 = Original, 2 = Revised) to generate a page-by-page green/red comparison report.',
      'repair-pdf': 'Upload your damaged or corrupted PDF. Our recovery engine salvages all readable page streams into a clean PDF.',
      'pdf-to-word': 'Converts your PDF text hierarchy (and scanned pages) into an editable Microsoft Word (.docx) document.',
      'pdf-to-excel': 'Detects rows and X-coordinate table columns on each page and exports a multi-sheet Excel (.xlsx) workbook.',
      'pdf-to-ppt': 'Renders every PDF page into a crisp widescreen PowerPoint (.pptx) presentation slide.',
      'office-to-pdf': 'Upload a Word (.docx), Excel (.xlsx), CSV, Markdown or TXT document to convert it cleanly to PDF.',
    };
    return (
      <div className="options-panel">
        <p className="options-note">{notes[tool]}</p>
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
