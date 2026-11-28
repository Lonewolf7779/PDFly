import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crop,
  Download,
  FilePlus2,
  Highlighter,
  Loader2,
  MousePointer2,
  Pencil,
  PenTool,
  Plus,
  Square,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import { applyEditorChanges, blankPageImage, renderEditorPages } from '../editorApi';
import type {
  Annotation,
  Crop as CropBox,
  EditorTool,
  EditOperations,
  PageSpec,
  Point,
  RenderedPage,
  Signature,
} from '../editorTypes';
import { EditorCanvas } from './EditorCanvas';
import { SignatureModal } from './SignatureModal';

const TOOL_ITEMS: { id: EditorTool; label: string; icon: typeof MousePointer2 }[] = [
  { id: 'select', label: 'Select', icon: MousePointer2 },
  { id: 'text', label: 'Text', icon: Type },
  { id: 'highlight', label: 'Highlight', icon: Highlighter },
  { id: 'rect', label: 'Rectangle', icon: Square },
  { id: 'arrow', label: 'Arrow', icon: ArrowRight },
  { id: 'pen', label: 'Draw', icon: Pencil },
  { id: 'field', label: 'Field', icon: Plus },
  { id: 'sign', label: 'Sign', icon: PenTool },
  { id: 'crop', label: 'Crop', icon: Crop },
];

const COLORS = ['#000000', '#404040', '#808080', '#c0c0c0'];

const uid = () => `a-${Math.random().toString(36).slice(2, 10)}`;

const FULL_CROP: CropBox = { x: 0, y: 0, width: 1, height: 1 };

function toSpec(page: RenderedPage): PageSpec {
  if (page.source === null) {
    return { id: page.id, source: null, width: page.pageWidthPt, height: page.pageHeightPt };
  }
  const spec: PageSpec = { id: page.id, source: page.source };
  if (page.crop) spec.crop = page.crop;
  return spec;
}

function cropPoint(point: Point, from: CropBox, to: CropBox): Point {
  return {
    x: (from.x + point.x * from.width - to.x) / to.width,
    y: (from.y + point.y * from.height - to.y) / to.height,
  };
}

function cropSize(size: number, from: CropBox, to: CropBox): number {
  return size * from.width / to.width;
}

function cropHeight(size: number, from: CropBox, to: CropBox): number {
  return size * from.height / to.height;
}

function transformAnnotation(annotation: Annotation, from: CropBox, to: CropBox): Annotation {
  if (annotation.type === 'pen') {
    return { ...annotation, points: annotation.points.map((point) => cropPoint(point, from, to)) };
  }
  if (annotation.type === 'arrow') {
    const start = cropPoint({ x: annotation.x1, y: annotation.y1 }, from, to);
    const end = cropPoint({ x: annotation.x2, y: annotation.y2 }, from, to);
    return { ...annotation, x1: start.x, y1: start.y, x2: end.x, y2: end.y };
  }
  if (annotation.type === 'text') {
    return { ...annotation, ...cropPoint({ x: annotation.x, y: annotation.y }, from, to) };
  }
  return {
    ...annotation,
    ...cropPoint({ x: annotation.x, y: annotation.y }, from, to),
    width: cropSize(annotation.width, from, to),
    height: cropHeight(annotation.height, from, to),
  };
}

function transformPageAnnotations(
  annotations: Annotation[],
  pageId: string,
  from: CropBox,
  to: CropBox,
): Annotation[] {
  return annotations.map((annotation) =>
    annotation.pageId === pageId ? transformAnnotation(annotation, from, to) : annotation,
  );
}

export function PdfEditor({ file, onClose }: { file: File; onClose: () => void }) {
  const [pages, setPages] = useState<RenderedPage[]>([]);
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [tool, setTool] = useState<EditorTool>('select');
  const [color, setColor] = useState(COLORS[0]);
  const [strokeWidth, setStrokeWidth] = useState(2);
  const [fontSize, setFontSize] = useState(14);
  const [font, setFont] = useState('helvetica');
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [signature, setSignature] = useState<Signature | null>(null);
  const [showSignature, setShowSignature] = useState(false);
  const [cropDraft, setCropDraft] = useState<CropBox | null>(null);
  const [busy, setBusy] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const dragIndex = useRef<number | null>(null);

  async function loadPages(input: File, specs?: PageSpec[]) {
    setBusy(true);
    setError('');
    try {
      const renderable = specs?.filter((spec) => spec.source !== null);
      const rendered = await renderEditorPages(input, renderable);
      const order: PageSpec[] = specs ?? rendered.map((page) => ({ id: page.id, source: page.source }));
      const combined: RenderedPage[] = order.flatMap((spec) => {
        if (spec.source === null) {
          const width = Math.round(spec.width ?? 595);
          const height = Math.round(spec.height ?? 842);
          return [{
            ...spec,
            image: blankPageImage(width, height),
            width: Math.round(width * 1.2),
            height: Math.round(height * 1.2),
            pageWidthPt: width,
            pageHeightPt: height,
            fields: [],
          }];
        }
        const match = rendered.find((page) => page.id === spec.id)
          ?? rendered.find((page) => page.source === spec.source);
        if (!match) return [];
        const defined = Object.fromEntries(
          Object.entries(spec).filter(([, value]) => value !== undefined),
        ) as Partial<RenderedPage>;
        return [{ ...match, ...defined }];
      });

      setPages(combined);
      setSelectedPageId((current) =>
        current && combined.some((page) => page.id === current) ? current : combined[0]?.id ?? null,
      );

      if (!specs) {
        const seeded: Annotation[] = [];
        combined.forEach((page) => {
          page.fields.forEach((field) => {
            seeded.push({
              id: `field-${page.id}-${field.name}`,
              type: 'field',
              pageId: page.id,
              x: field.x,
              y: field.y,
              width: field.width,
              height: field.height,
              value: field.value,
              color: '#000000',
              fontSize: 11,
              checkbox: field.type === 'checkbox',
              name: field.name,
            });
          });
        });
        setAnnotations(seeded);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not open this PDF for editing.');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadPages(file);
  }, [file]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement;
      if (target.matches('input, textarea')) return;
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedAnnotationId) {
        event.preventDefault();
        setAnnotations((current) => current.filter((item) => item.id !== selectedAnnotationId));
        setSelectedAnnotationId(null);
      }
      if (event.key === 'Escape') setSelectedAnnotationId(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedAnnotationId]);

  const selectedPage = pages.find((page) => page.id === selectedPageId) ?? null;
  const pageIndex = pages.findIndex((page) => page.id === selectedPageId);
  const pageAnnotations = annotations.filter((annotation) => annotation.pageId === selectedPageId);

  function addAnnotation(annotation: Annotation) {
    setAnnotations((current) => [...current, annotation]);
    setSelectedAnnotationId(annotation.id);
  }

  function updateAnnotation(id: string, patch: Record<string, unknown>) {
    setAnnotations((current) =>
      current.map((annotation) => (annotation.id === id ? ({ ...annotation, ...patch } as Annotation) : annotation)),
    );
  }

  function placeSignature(point: Point) {
    if (!signature || !selectedPageId) return;
    const boxWidth = 0.3;
    const boxHeight = 0.12;
    const x = Math.min(point.x, 1 - boxWidth);
    const y = Math.min(point.y, 1 - boxHeight);
    if (signature.kind === 'type') {
      addAnnotation({
        id: uid(),
        type: 'text',
        pageId: selectedPageId,
        x,
        y,
        text: signature.text,
        color: '#000000',
        fontSize: 24,
        font: 'times-italic',
      });
      setTool('select');
      return;
    }
    signature.strokes.forEach((stroke) => {
      addAnnotation({
        id: uid(),
        type: 'pen',
        pageId: selectedPageId,
        points: stroke.map((item) => ({ x: x + item.x * boxWidth, y: y + item.y * boxHeight })),
        color: '#000000',
        widthPt: 2,
      });
    });
    setTool('select');
  }

  function applyCrop() {
    if (!cropDraft || !selectedPage) return;
    if (selectedPage.source === null) {
      setError('Blank pages cannot be cropped.');
      setCropDraft(null);
      return;
    }
    const current = selectedPage.crop ?? FULL_CROP;
    const next: CropBox = {
      x: current.x + cropDraft.x * current.width,
      y: current.y + cropDraft.y * current.height,
      width: cropDraft.width * current.width,
      height: cropDraft.height * current.height,
    };
    const updated = pages.map((page) => (page.id === selectedPage.id ? { ...page, crop: next } : page));
    setAnnotations((items) => transformPageAnnotations(items, selectedPage.id, current, next));
    setPages(updated);
    setCropDraft(null);
    void loadPages(file, updated.map(toSpec));
  }

  function resetCrop() {
    if (!selectedPage?.crop) return;
    const updated = pages.map((page) =>
      page.id === selectedPage.id ? { ...page, crop: undefined } : page,
    );
    setAnnotations((items) => transformPageAnnotations(items, selectedPage.id, selectedPage.crop ?? FULL_CROP, FULL_CROP));
    setPages(updated);
    void loadPages(file, updated.map(toSpec));
  }

  function duplicatePage() {
    if (!selectedPage) return;
    const id = `page-${Date.now()}`;
    const copy = { ...selectedPage, id };
    const updated = [...pages];
    updated.splice(pageIndex + 1, 0, copy);
    const copiedAnnotations = annotations
      .filter((annotation) => annotation.pageId === selectedPage.id)
      .map((annotation) => ({ ...annotation, id: uid(), pageId: id }));
    setPages(updated);
    setAnnotations((current) => [...current, ...copiedAnnotations]);
    setSelectedPageId(id);
  }

  function deletePage() {
    if (!selectedPage || pages.length === 1) return;
    const updated = pages.filter((page) => page.id !== selectedPage.id);
    setPages(updated);
    setAnnotations((current) => current.filter((annotation) => annotation.pageId !== selectedPage.id));
    setSelectedPageId(updated[Math.max(0, pageIndex - 1)].id);
  }

  function insertBlankPage() {
    const id = `blank-${Date.now()}`;
    const width = 595;
    const height = 842;
    const blank: RenderedPage = {
      id,
      source: null,
      width: Math.round(width * 1.2),
      height: Math.round(height * 1.2),
      pageWidthPt: width,
      pageHeightPt: height,
      image: blankPageImage(Math.round(width * 1.2), Math.round(height * 1.2)),
      fields: [],
    };
    const updated = [...pages];
    updated.splice(pageIndex + 1, 0, blank);
    setPages(updated);
    setSelectedPageId(id);
  }

  function movePage(from: number, to: number) {
    if (from === to || to < 0 || to >= pages.length) return;
    const updated = [...pages];
    const [moved] = updated.splice(from, 1);
    updated.splice(to, 0, moved);
    setPages(updated);
  }

  async function save() {
    const operations: EditOperations = {
      pages: pages.map(toSpec),
      annotations: annotations.map((annotation) => {
        const copy: Record<string, unknown> = { ...annotation };
        delete copy.id;
        return copy;
      }) as EditOperations['annotations'],
    };
    setSaving(true);
    setError('');
    try {
      const blob = await applyEditorChanges(file, operations);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${file.name.replace(/\.pdf$/i, '')}-edited.pdf`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save your edits.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="editor-overlay">
      <header className="editor-header">
        <button type="button" className="editor-back" onClick={onClose}>
          <ChevronLeft size={18} /> Back to tools
        </button>
        <div className="editor-title">
          <strong>PDF Editor</strong>
          <span>{file.name}</span>
        </div>
        <button type="button" className="button button-primary button-small" disabled={busy || saving || !pages.length} onClick={save}>
          {saving ? <Loader2 size={16} className="spin" /> : <Download size={16} />} Save &amp; download
        </button>
      </header>

      {error && (
        <div className="editor-error" role="alert">
          <AlertCircle size={17} /> {error}
          <button type="button" onClick={() => setError('')} aria-label="Dismiss error"><X size={16} /></button>
        </div>
      )}

      <div className="editor-layout">
        <aside className="editor-sidebar">
          <div className="sidebar-head">
            <span>Pages ({pages.length})</span>
            <button type="button" className="icon-button icon-button-small" onClick={insertBlankPage} title="Insert blank page">
              <FilePlus2 size={15} />
            </button>
          </div>
          <div className="page-thumbnails">
            {pages.map((page, index) => (
              <div
                key={page.id}
                draggable
                className={`page-thumb${page.id === selectedPageId ? ' is-active' : ''}`}
                onDragStart={() => { dragIndex.current = index; }}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  if (dragIndex.current !== null) movePage(dragIndex.current, index);
                  dragIndex.current = null;
                }}
              >
                <button type="button" className="thumb-image" onClick={() => { setSelectedPageId(page.id); setCropDraft(null); }}>
                  <img src={page.image} alt={`Page ${index + 1}`} />
                </button>
                <div className="thumb-meta">
                  <span>{index + 1}</span>
                  <button type="button" title="Duplicate page" onClick={duplicatePage}><Copy size={13} /></button>
                  <button type="button" title="Delete page" disabled={pages.length === 1} onClick={deletePage}><Trash2 size={13} /></button>
                </div>
              </div>
            ))}
          </div>
          <p className="sidebar-hint">Drag thumbnails to reorder pages.</p>
        </aside>

        <main className="editor-main">
          {busy ? (
            <div className="editor-loading"><Loader2 size={28} className="spin" /><p>Preparing your pages…</p></div>
          ) : selectedPage ? (
            <>
              <EditorCanvas
                page={selectedPage}
                annotations={pageAnnotations}
                selectedId={selectedAnnotationId}
                tool={tool}
                color={color}
                strokeWidth={strokeWidth}
                fontSize={fontSize}
                font={font}
                signature={signature}
                crop={cropDraft}
                onAdd={addAnnotation}
                onSelect={setSelectedAnnotationId}
                onUpdate={updateAnnotation}
                onCropDraft={setCropDraft}
                onPlaceSignature={placeSignature}
              />
              <div className="editor-pager">
                <button type="button" className="icon-button" disabled={pageIndex <= 0} onClick={() => setSelectedPageId(pages[pageIndex - 1].id)} aria-label="Previous page">
                  <ChevronLeft size={17} />
                </button>
                <span>Page {pageIndex + 1} of {pages.length}</span>
                <button type="button" className="icon-button" disabled={pageIndex >= pages.length - 1} onClick={() => setSelectedPageId(pages[pageIndex + 1].id)} aria-label="Next page">
                  <ChevronRight size={17} />
                </button>
              </div>
              {tool === 'crop' && (
                <div className="crop-bar">
                  <span>Drag on the page to choose the area to keep.</span>
                  <button type="button" className="button button-primary button-small" disabled={!cropDraft} onClick={applyCrop}>
                    <Check size={15} /> Apply crop
                  </button>
                  <button type="button" className="button button-ghost button-small" onClick={resetCrop}>Reset crop</button>
                </div>
              )}
            </>
          ) : (
            <div className="editor-loading"><p>No pages to display.</p></div>
          )}
        </main>

        <aside className="editor-toolbar">
          <div className="toolbar-section">
            <span className="toolbar-label">Tools</span>
            <div className="tool-grid">
              {TOOL_ITEMS.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    type="button"
                    key={item.id}
                    className={`tool-button${tool === item.id ? ' is-active' : ''}`}
                    onClick={() => {
                      if (item.id === 'sign' && !signature) setShowSignature(true);
                      setTool(item.id);
                      setCropDraft(null);
                    }}
                    title={item.label}
                  >
                    <Icon size={19} />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="toolbar-section">
            <span className="toolbar-label">Color</span>
            <div className="color-row">
              {COLORS.map((option) => (
                <button
                  type="button"
                  key={option}
                  className={`color-swatch${color === option ? ' is-active' : ''}`}
                  style={{ background: option }}
                  onClick={() => setColor(option)}
                  aria-label={`Use ${option}`}
                />
              ))}
            </div>
          </div>

          {(tool === 'pen' || tool === 'rect' || tool === 'arrow') && (
            <div className="toolbar-section">
              <label className="toolbar-label">Stroke width: {strokeWidth} pt</label>
              <input type="range" min={1} max={10} value={strokeWidth} onChange={(event) => setStrokeWidth(Number(event.target.value))} />
            </div>
          )}

          {(tool === 'text' || tool === 'field') && (
            <>
              <div className="toolbar-section">
                <label className="toolbar-label">Font size: {fontSize} pt</label>
                <input type="range" min={8} max={36} value={fontSize} onChange={(event) => setFontSize(Number(event.target.value))} />
              </div>
              <div className="toolbar-section">
                <span className="toolbar-label">Font</span>
                <select value={font} onChange={(event) => setFont(event.target.value)}>
                  <option value="helvetica">Helvetica</option>
                  <option value="helvetica-bold">Helvetica Bold</option>
                  <option value="times">Times</option>
                  <option value="times-italic">Times Italic</option>
                  <option value="courier">Courier</option>
                </select>
              </div>
            </>
          )}

          {tool === 'sign' && (
            <div className="toolbar-section">
              <span className="toolbar-label">Signature</span>
              {signature ? (
                <div className="signature-status">
                  <Check size={15} /> Ready — click the page to place
                </div>
              ) : (
                <p className="toolbar-hint">Create a signature to place it on the page.</p>
              )}
              <button type="button" className="button button-secondary button-small" onClick={() => setShowSignature(true)}>
                {signature ? 'Change signature' : 'Create signature'}
              </button>
            </div>
          )}

          {selectedAnnotationId && (
            <div className="toolbar-section">
              <span className="toolbar-label">Selection</span>
              <button
                type="button"
                className="button button-ghost button-small danger-text"
                onClick={() => {
                  setAnnotations((current) => current.filter((item) => item.id !== selectedAnnotationId));
                  setSelectedAnnotationId(null);
                }}
              >
                <Trash2 size={15} /> Delete selected
              </button>
            </div>
          )}

          <div className="toolbar-tip">
            Drag to draw shapes. Click text or fields to edit them. Press Delete to remove a selection.
          </div>
        </aside>
      </div>

      {showSignature && (
        <SignatureModal
          onClose={() => setShowSignature(false)}
          onUse={(value) => setSignature(value)}
        />
      )}
    </div>
  );
}
