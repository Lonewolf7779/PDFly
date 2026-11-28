import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Bold,
  Check,
  CheckSquare,
  ChevronLeft,
  Circle,
  Copy,
  CopyPlus,
  Crop,
  Download,
  Eraser,
  FilePlus2,
  FileText,
  Highlighter,
  ImagePlus,
  Italic,
  LayoutList,
  Link2,
  Loader2,
  MessageSquarePlus,
  Minus,
  MousePointer2,
  PanelLeft,
  Pencil,
  PenTool,
  Plus,
  Redo2,
  Replace,
  RotateCw,
  Search,
  Square,
  Stamp,
  Strikethrough,
  Trash2,
  Type,
  Underline,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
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

type RibbonGroup =
  | 'text'
  | 'select'
  | 'links'
  | 'forms'
  | 'images'
  | 'sign'
  | 'whiteout'
  | 'annotate'
  | 'shapes'
  | 'stamps'
  | 'crop';

const RIBBON_GROUPS: {
  id: RibbonGroup;
  label: string;
  defaultTool: EditorTool;
  tools: EditorTool[];
  icon: typeof Type;
}[] = [
  { id: 'text', label: 'Text', defaultTool: 'text', tools: ['text'], icon: Type },
  { id: 'select', label: 'Select', defaultTool: 'select', tools: ['select'], icon: MousePointer2 },
  { id: 'links', label: 'Links', defaultTool: 'link', tools: ['link'], icon: Link2 },
  {
    id: 'forms',
    label: 'Forms',
    defaultTool: 'field',
    tools: ['field', 'checkbox-field', 'check', 'cross', 'dot'],
    icon: CheckSquare,
  },
  { id: 'images', label: 'Images', defaultTool: 'image', tools: ['image'], icon: ImagePlus },
  { id: 'sign', label: 'Sign', defaultTool: 'sign', tools: ['sign'], icon: PenTool },
  { id: 'whiteout', label: 'Whiteout', defaultTool: 'whiteout', tools: ['whiteout', 'redact'], icon: Eraser },
  {
    id: 'annotate',
    label: 'Annotate',
    defaultTool: 'highlight',
    tools: ['highlight', 'underline', 'strikethrough', 'pen', 'note'],
    icon: Highlighter,
  },
  {
    id: 'shapes',
    label: 'Shapes',
    defaultTool: 'rect',
    tools: ['rect', 'ellipse', 'line', 'arrow'],
    icon: Square,
  },
  { id: 'stamps', label: 'Stamps', defaultTool: 'stamp', tools: ['stamp'], icon: Stamp },
  { id: 'crop', label: 'Crop', defaultTool: 'crop', tools: ['crop'], icon: Crop },
];

const COLORS = [
  '#111827',
  '#1d4ed8',
  '#dc2626',
  '#059669',
  '#7c3aed',
  '#ea580c',
  '#facc15',
  '#ffffff',
];

const STAMP_PRESETS = [
  { label: 'APPROVED', color: '#059669' },
  { label: 'CONFIDENTIAL', color: '#dc2626' },
  { label: 'DRAFT', color: '#64748b' },
  { label: 'PAID', color: '#1d4ed8' },
  { label: 'VOID', color: '#be123c' },
  { label: 'URGENT', color: '#ea580c' },
];

const uid = () => `a-${Math.random().toString(36).slice(2, 10)}`;

const FULL_CROP: CropBox = { x: 0, y: 0, width: 1, height: 1 };

function toSpec(page: RenderedPage): PageSpec {
  if (page.source === null) {
    return {
      id: page.id,
      source: null,
      width: page.pageWidthPt,
      height: page.pageHeightPt,
      rotation: page.rotation,
    };
  }
  const spec: PageSpec = { id: page.id, source: page.source };
  if (page.crop) spec.crop = page.crop;
  if (page.rotation) spec.rotation = page.rotation;
  return spec;
}

function cropPoint(point: Point, from: CropBox, to: CropBox): Point {
  return {
    x: (from.x + point.x * from.width - to.x) / to.width,
    y: (from.y + point.y * from.height - to.y) / to.height,
  };
}

function cropSize(size: number, from: CropBox, to: CropBox): number {
  return (size * from.width) / to.width;
}

function cropHeight(size: number, from: CropBox, to: CropBox): number {
  return (size * from.height) / to.height;
}

function transformAnnotation(annotation: Annotation, from: CropBox, to: CropBox): Annotation {
  if (annotation.type === 'pen') {
    return { ...annotation, points: annotation.points.map((point) => cropPoint(point, from, to)) };
  }
  if (annotation.type === 'arrow' || annotation.type === 'line') {
    const start = cropPoint({ x: annotation.x1, y: annotation.y1 }, from, to);
    const end = cropPoint({ x: annotation.x2, y: annotation.y2 }, from, to);
    return { ...annotation, x1: start.x, y1: start.y, x2: end.x, y2: end.y };
  }
  if (annotation.type === 'text' || annotation.type === 'symbol') {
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

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function PdfEditor({
  file,
  initialTool = 'text',
  onClose,
}: {
  file: File;
  initialTool?: EditorTool;
  onClose: () => void;
}) {
  const [pages, setPages] = useState<RenderedPage[]>([]);
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [past, setPast] = useState<Annotation[][]>([]);
  const [future, setFuture] = useState<Annotation[][]>([]);

  const [tool, setTool] = useState<EditorTool>(initialTool);
  const [color, setColor] = useState(COLORS[0]);
  const [fillColor, setFillColor] = useState('');
  const [strokeWidth, setStrokeWidth] = useState(2);
  const [opacity, setOpacity] = useState(100);
  const [fontSize, setFontSize] = useState(14);
  const [font, setFont] = useState('helvetica');
  const [bold, setBold] = useState(false);
  const [italic, setItalic] = useState(false);
  const [stampLabel, setStampLabel] = useState('APPROVED');
  const [zoom, setZoom] = useState(1);

  const [showSidebar, setShowSidebar] = useState(true);
  const [scrollMode, setScrollMode] = useState<'scroll' | 'single'>('scroll');
  const [showFindBar, setShowFindBar] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [replaceValue, setReplaceValue] = useState('');
  const [replaceNotice, setReplaceNotice] = useState('');
  const [showInspector, setShowInspector] = useState(false);

  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [signature, setSignature] = useState<Signature | null>(null);
  const [showSignature, setShowSignature] = useState(initialTool === 'sign');
  const [cropDraft, setCropDraft] = useState<CropBox | null>(null);
  const [busy, setBusy] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const dragIndex = useRef<number | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const pageRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const pushHistory = useCallback((snapshot: Annotation[]) => {
    setPast((prev) => [...prev.slice(-39), snapshot]);
    setFuture([]);
  }, []);

  const undo = useCallback(() => {
    setPast((prev) => {
      if (prev.length === 0) return prev;
      const previous = prev[prev.length - 1];
      setFuture((f) => [annotations, ...f.slice(0, 39)]);
      setAnnotations(previous);
      setSelectedAnnotationId(null);
      return prev.slice(0, -1);
    });
  }, [annotations]);

  const redo = useCallback(() => {
    setFuture((prev) => {
      if (prev.length === 0) return prev;
      const [next, ...rest] = prev;
      setPast((p) => [...p.slice(-39), annotations]);
      setAnnotations(next);
      setSelectedAnnotationId(null);
      return rest;
    });
  }, [annotations]);

  const loadPages = useCallback(async (input: File, specs?: PageSpec[]) => {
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
            textBlocks: [],
          }];
        }
        const match =
          rendered.find((page) => page.id === spec.id) ??
          rendered.find((page) => page.source === spec.source);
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
              color: '#111827',
              fontSize: 11,
              checkbox: field.type === 'checkbox',
              name: field.name,
            });
          });
        });
        setAnnotations(seeded);
        setPast([]);
        setFuture([]);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not open this PDF for editing.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadPages(file);
  }, [file, loadPages]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setShowFindBar((curr) => !curr);
        return;
      }

      const target = event.target as HTMLElement;
      if (target.matches('input, textarea, select')) return;

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        redo();
        return;
      }

      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedAnnotationId) {
        event.preventDefault();
        pushHistory(annotations);
        setAnnotations((current) => current.filter((item) => item.id !== selectedAnnotationId));
        setSelectedAnnotationId(null);
      }
      if (event.key === 'Escape') {
        setSelectedAnnotationId(null);
        setCropDraft(null);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedAnnotationId, annotations, pushHistory, undo, redo]);

  const selectedPage = pages.find((page) => page.id === selectedPageId) ?? pages[0] ?? null;
  const pageIndex = Math.max(0, pages.findIndex((page) => page.id === selectedPage?.id));
  const selectedAnnotation = annotations.find((item) => item.id === selectedAnnotationId) ?? null;

  const activeGroup = useMemo(
    () => RIBBON_GROUPS.find((g) => g.tools.includes(tool))?.id ?? 'text',
    [tool],
  );

  // Count Find & Replace matches across all pages
  const findMatchCount = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q) return 0;
    const editedIds = new Set(
      annotations
        .filter((a): a is Extract<Annotation, { type: 'text' }> => a.type === 'text' && Boolean(a.sourceTextId))
        .map((a) => a.sourceTextId!),
    );
    let count = 0;
    pages.forEach((page) => {
      (page.textBlocks ?? []).forEach((b) => {
        if (!editedIds.has(b.id) && b.text.toLowerCase().includes(q)) count += 1;
      });
    });
    annotations.forEach((ann) => {
      if (ann.type === 'text' && ann.text.toLowerCase().includes(q)) count += 1;
    });
    return count;
  }, [findQuery, pages, annotations]);

  // Document Inspector stats
  const documentStats = useMemo(() => {
    const pageTexts = pages.map((page, idx) => {
      const lines = (page.textBlocks ?? []).map((b) => b.text).join('\n');
      return `--- Page ${idx + 1} ---\n${lines}`;
    });
    const combined = pageTexts.join('\n\n');
    const plainWords = pages
      .flatMap((p) => (p.textBlocks ?? []).map((b) => b.text))
      .join(' ')
      .trim();
    const words = plainWords ? plainWords.split(/\s+/).length : 0;
    return {
      words,
      chars: plainWords.length,
      fieldsCount: pages.reduce((sum, p) => sum + p.fields.length, 0),
      fullText: combined,
    };
  }, [pages]);

  function handleReplaceAll() {
    const needle = findQuery.trim();
    if (!needle) return;
    const regex = new RegExp(escapeRegExp(needle), 'gi');

    const editedIds = new Set(
      annotations
        .filter((a): a is Extract<Annotation, { type: 'text' }> => a.type === 'text' && Boolean(a.sourceTextId))
        .map((a) => a.sourceTextId!),
    );

    let replacements = 0;
    const updatedExisting = annotations.map((ann) => {
      if (ann.type === 'text' && regex.test(ann.text)) {
        replacements += 1;
        return { ...ann, text: ann.text.replace(regex, replaceValue) };
      }
      return ann;
    });

    const newlyMasked: Annotation[] = [];
    pages.forEach((page) => {
      (page.textBlocks ?? []).forEach((block) => {
        if (editedIds.has(block.id)) return;
        if (regex.test(block.text)) {
          replacements += 1;
          newlyMasked.push({
            id: uid(),
            type: 'text',
            pageId: page.id,
            x: block.x,
            y: Math.min(0.995, block.boxY + block.boxHeight * 0.78),
            text: block.text.replace(regex, replaceValue),
            color: '#111827',
            fontSize: block.fontSize,
            font: block.font,
            mask: {
              x: block.boxX,
              y: block.boxY,
              width: block.boxWidth,
              height: block.boxHeight,
            },
            sourceTextId: block.id,
          });
        }
      });
    });

    if (replacements > 0) {
      pushHistory(annotations);
      setAnnotations([...updatedExisting, ...newlyMasked]);
      setReplaceNotice(`Replaced ${replacements} match${replacements === 1 ? '' : 'es'}.`);
    } else {
      setReplaceNotice('No matching text found.');
    }
  }

  function jumpToPage(pageId: string) {
    setSelectedPageId(pageId);
    setCropDraft(null);
    if (scrollMode === 'scroll') {
      pageRefs.current[pageId]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function addAnnotation(annotation: Annotation, keepTool = false) {
    pushHistory(annotations);
    setAnnotations((current) => [...current, annotation]);
    setSelectedAnnotationId(annotation.id);
    if (!keepTool) setTool('select');
  }

  function updateAnnotation(id: string, patch: Record<string, unknown>, recordHistory = false) {
    if (recordHistory) pushHistory(annotations);
    setAnnotations((current) =>
      current.map((annotation) =>
        annotation.id === id ? ({ ...annotation, ...patch } as Annotation) : annotation,
      ),
    );
  }

  function deleteAnnotation(id: string) {
    pushHistory(annotations);
    setAnnotations((current) => current.filter((item) => item.id !== id));
    if (selectedAnnotationId === id) setSelectedAnnotationId(null);
  }

  function duplicateSelectedToAllPages() {
    if (!selectedAnnotation) return;
    const clones: Annotation[] = pages
      .filter((page) => page.id !== selectedAnnotation.pageId)
      .map((page) => ({
        ...selectedAnnotation,
        id: uid(),
        pageId: page.id,
        ...(selectedAnnotation.type === 'text' ? { mask: undefined, sourceTextId: undefined } : {}),
      }));
    if (clones.length === 0) return;
    pushHistory(annotations);
    setAnnotations((curr) => [...curr, ...clones]);
  }

  function applyColorChange(nextColor: string) {
    setColor(nextColor);
    if (
      selectedAnnotation &&
      selectedAnnotation.type !== 'image' &&
      selectedAnnotation.type !== 'whiteout' &&
      selectedAnnotation.type !== 'link'
    ) {
      updateAnnotation(selectedAnnotation.id, { color: nextColor }, true);
    }
  }

  function applyFillColorChange(nextFill: string) {
    setFillColor(nextFill);
    if (
      selectedAnnotation &&
      (selectedAnnotation.type === 'rect' || selectedAnnotation.type === 'ellipse')
    ) {
      updateAnnotation(selectedAnnotation.id, { fillColor: nextFill || undefined }, true);
    } else if (selectedAnnotation && selectedAnnotation.type === 'text') {
      updateAnnotation(selectedAnnotation.id, { backgroundColor: nextFill || undefined }, true);
    }
  }

  function applyFontSizeChange(nextSize: number) {
    const clamped = Math.max(6, Math.min(72, nextSize));
    setFontSize(clamped);
    if (selectedAnnotation && (selectedAnnotation.type === 'text' || selectedAnnotation.type === 'field')) {
      updateAnnotation(selectedAnnotation.id, { fontSize: clamped }, false);
    } else if (selectedAnnotation && selectedAnnotation.type === 'symbol') {
      updateAnnotation(selectedAnnotation.id, { sizePt: clamped }, false);
    }
  }

  function applyFontChange(nextFont: string) {
    setFont(nextFont);
    if (selectedAnnotation && (selectedAnnotation.type === 'text' || selectedAnnotation.type === 'field')) {
      updateAnnotation(selectedAnnotation.id, { font: nextFont }, true);
    }
  }

  function toggleBold() {
    const next = !bold;
    setBold(next);
    if (selectedAnnotation && selectedAnnotation.type === 'text') {
      updateAnnotation(selectedAnnotation.id, { bold: next }, true);
    }
  }

  function toggleItalic() {
    const next = !italic;
    setItalic(next);
    if (selectedAnnotation && selectedAnnotation.type === 'text') {
      updateAnnotation(selectedAnnotation.id, { italic: next }, true);
    }
  }

  function applyStrokeChange(nextStroke: number) {
    setStrokeWidth(nextStroke);
    if (
      selectedAnnotation &&
      (selectedAnnotation.type === 'rect' ||
        selectedAnnotation.type === 'ellipse' ||
        selectedAnnotation.type === 'line' ||
        selectedAnnotation.type === 'arrow' ||
        selectedAnnotation.type === 'pen')
    ) {
      updateAnnotation(selectedAnnotation.id, { widthPt: nextStroke }, false);
    }
  }

  function applyOpacityChange(nextOpacity: number) {
    setOpacity(nextOpacity);
    if (
      selectedAnnotation &&
      (selectedAnnotation.type === 'rect' ||
        selectedAnnotation.type === 'ellipse' ||
        selectedAnnotation.type === 'line' ||
        selectedAnnotation.type === 'arrow' ||
        selectedAnnotation.type === 'pen' ||
        selectedAnnotation.type === 'image' ||
        selectedAnnotation.type === 'stamp' ||
        selectedAnnotation.type === 'text')
    ) {
      updateAnnotation(selectedAnnotation.id, { opacity: nextOpacity / 100 }, false);
    }
  }

  function placeSignature(targetPageId: string, point: Point) {
    const page = pages.find((p) => p.id === targetPageId) ?? selectedPage;
    if (!signature || !page) return;
    const pageAspect = Math.max(0.2, page.pageWidthPt / Math.max(1, page.pageHeightPt));
    const sigWidth = 0.25;
    const sigHeight = Math.min(0.24, Math.max(0.04, (sigWidth * pageAspect) / Math.max(0.4, signature.aspectRatio)));
    const x = Math.min(Math.max(0, point.x - sigWidth / 2), 1 - sigWidth);
    const y = Math.min(Math.max(0, point.y - sigHeight / 2), 1 - sigHeight);

    addAnnotation(
      {
        id: uid(),
        type: 'image',
        pageId: page.id,
        x,
        y,
        width: sigWidth,
        height: sigHeight,
        dataUrl: signature.dataUrl,
      },
      false,
    );
  }

  function handleInsertImage(chosen: File | undefined) {
    if (!chosen || !selectedPage) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl) return;
      const img = new Image();
      img.onload = () => {
        const pageAspect = Math.max(0.2, selectedPage.pageWidthPt / Math.max(1, selectedPage.pageHeightPt));
        const imgAspect = Math.max(0.1, img.width / Math.max(1, img.height));
        const widthNorm = 0.34;
        const heightNorm = Math.min(0.6, Math.max(0.05, (widthNorm * pageAspect) / imgAspect));
        addAnnotation(
          {
            id: uid(),
            type: 'image',
            pageId: selectedPage.id,
            x: (1 - widthNorm) / 2,
            y: (1 - heightNorm) / 2,
            width: widthNorm,
            height: heightNorm,
            dataUrl,
          },
          false,
        );
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(chosen);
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
    pushHistory(annotations);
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
    pushHistory(annotations);
    setAnnotations((items) =>
      transformPageAnnotations(items, selectedPage.id, selectedPage.crop ?? FULL_CROP, FULL_CROP),
    );
    setPages(updated);
    void loadPages(file, updated.map(toSpec));
  }

  function rotatePageById(targetId: string) {
    const target = pages.find((page) => page.id === targetId);
    if (!target) return;
    const nextRot = ((target.rotation ?? 0) + 90) % 360;
    if (target.source === null) {
      const updated = pages.map((page) =>
        page.id === targetId
          ? {
              ...page,
              width: page.height,
              height: page.width,
              pageWidthPt: page.pageHeightPt,
              pageHeightPt: page.pageWidthPt,
              image: blankPageImage(page.height, page.width),
              rotation: nextRot,
            }
          : page,
      );
      setPages(updated);
      return;
    }
    const updated = pages.map((page) =>
      page.id === targetId ? { ...page, rotation: nextRot } : page,
    );
    setPages(updated);
    void loadPages(file, updated.map(toSpec));
  }

  function duplicatePageById(targetId: string) {
    const idx = pages.findIndex((page) => page.id === targetId);
    if (idx < 0) return;
    const target = pages[idx];
    const id = `page-${uid()}`;
    const copy = { ...target, id };
    const updated = [...pages];
    updated.splice(idx + 1, 0, copy);
    const copiedAnnotations = annotations
      .filter((annotation) => annotation.pageId === target.id)
      .map((annotation) => ({ ...annotation, id: uid(), pageId: id }));
    pushHistory(annotations);
    setPages(updated);
    setAnnotations((current) => [...current, ...copiedAnnotations]);
    setSelectedPageId(id);
  }

  function deletePageById(targetId: string) {
    if (pages.length <= 1) return;
    const idx = pages.findIndex((page) => page.id === targetId);
    if (idx < 0) return;
    const updated = pages.filter((page) => page.id !== targetId);
    pushHistory(annotations);
    setPages(updated);
    setAnnotations((current) => current.filter((annotation) => annotation.pageId !== targetId));
    if (selectedPageId === targetId) {
      setSelectedPageId(updated[Math.max(0, idx - 1)].id);
    }
  }

  function insertBlankPageAt(insertIndex: number) {
    const id = `blank-${uid()}`;
    const refPage = pages[Math.min(pages.length - 1, Math.max(0, insertIndex - 1))] ?? selectedPage;
    const width = refPage?.pageWidthPt ? Math.round(refPage.pageWidthPt) : 595;
    const height = refPage?.pageHeightPt ? Math.round(refPage.pageHeightPt) : 842;
    const blank: RenderedPage = {
      id,
      source: null,
      width: Math.round(width * 1.2),
      height: Math.round(height * 1.2),
      pageWidthPt: width,
      pageHeightPt: height,
      image: blankPageImage(Math.round(width * 1.2), Math.round(height * 1.2)),
      fields: [],
      textBlocks: [],
    };
    const updated = [...pages];
    updated.splice(insertIndex, 0, blank);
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

  function selectRibbonGroup(group: (typeof RIBBON_GROUPS)[number]) {
    if (group.id === 'images') {
      imageInputRef.current?.click();
      return;
    }
    if (group.id === 'sign' && !signature) {
      setShowSignature(true);
    }
    if (group.id === 'annotate' && color === '#111827') {
      setColor('#facc15');
    } else if (group.id !== 'annotate' && color === '#facc15') {
      setColor('#111827');
    }
    if (group.id === 'stamps') {
      setColor(STAMP_PRESETS[0].color);
    }
    setTool(group.defaultTool);
    setCropDraft(null);
  }

  async function save() {
    const operations: EditOperations = {
      pages: pages.map(toSpec),
      annotations: annotations.map((annotation) => {
        const copy: Record<string, unknown> = { ...annotation };
        delete copy.id;
        delete copy.name;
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

  const displayedPages = scrollMode === 'scroll' ? pages : selectedPage ? [selectedPage] : [];

  return (
    <div className="editor-overlay sejda-studio">
      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={(event) => {
          handleInsertImage(event.target.files?.[0]);
          event.target.value = '';
        }}
      />

      {/* Row 1: Studio Top Header */}
      <header className="editor-header">
        <div className="editor-header-left">
          <button type="button" className="editor-back" onClick={onClose}>
            <ChevronLeft size={17} /> Exit
          </button>
          <button
            type="button"
            className={`icon-button icon-button-small${showSidebar ? ' is-active-btn' : ''}`}
            onClick={() => setShowSidebar((s) => !s)}
            title="Toggle page thumbnails"
            aria-label="Toggle page thumbnails"
          >
            <PanelLeft size={15} />
          </button>
          <div className="editor-doc-badge">
            <strong>{file.name}</strong>
            <span>{pages.length} {pages.length === 1 ? 'page' : 'pages'}</span>
          </div>
        </div>

        <div className="editor-header-actions">
          <button
            type="button"
            className="icon-button icon-button-small"
            disabled={past.length === 0}
            onClick={undo}
            title="Undo (Ctrl+Z)"
            aria-label="Undo"
          >
            <Undo2 size={15} />
          </button>
          <button
            type="button"
            className="icon-button icon-button-small"
            disabled={future.length === 0}
            onClick={redo}
            title="Redo (Ctrl+Y)"
            aria-label="Redo"
          >
            <Redo2 size={15} />
          </button>

          <div className="header-divider" />

          <button
            type="button"
            className="icon-button icon-button-small"
            disabled={zoom <= 0.55}
            onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.15) * 100) / 100))}
            title="Zoom out"
          >
            <ZoomOut size={15} />
          </button>
          <button type="button" className="zoom-readout" onClick={() => setZoom(1)} title="Reset zoom">
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            className="icon-button icon-button-small"
            disabled={zoom >= 2.2}
            onClick={() => setZoom((z) => Math.min(2.25, Math.round((z + 0.15) * 100) / 100))}
            title="Zoom in"
          >
            <ZoomIn size={15} />
          </button>

          <button
            type="button"
            className={`icon-button icon-button-small${scrollMode === 'scroll' ? ' is-active-btn' : ''}`}
            onClick={() => setScrollMode((m) => (m === 'scroll' ? 'single' : 'scroll'))}
            title={scrollMode === 'scroll' ? 'Switch to single-page view' : 'Switch to continuous scroll'}
          >
            <LayoutList size={15} />
          </button>

          <button
            type="button"
            className={`icon-button icon-button-small${showInspector ? ' is-active-btn' : ''}`}
            onClick={() => setShowInspector((v) => !v)}
            title="Document Text & Stats Inspector"
          >
            <FileText size={15} />
          </button>

          <button
            type="button"
            className="button button-primary button-small sejda-apply-btn"
            disabled={busy || saving || !pages.length}
            onClick={save}
          >
            {saving ? <Loader2 size={15} className="spin" /> : <Download size={15} />} Apply changes
          </button>
        </div>
      </header>

      {/* Row 2: Sejda Primary Tool Ribbon */}
      <nav className="sejda-ribbon" aria-label="PDF editing tools">
        {RIBBON_GROUPS.map((group) => {
          const Icon = group.icon;
          const active = activeGroup === group.id;
          return (
            <button
              key={group.id}
              type="button"
              className={`ribbon-btn${active ? ' is-active' : ''}`}
              onClick={() => selectRibbonGroup(group)}
            >
              <Icon size={16} />
              <span>{group.label}</span>
            </button>
          );
        })}

        <div className="ribbon-spacer" />

        <button
          type="button"
          className={`ribbon-btn${showFindBar ? ' is-active' : ''}`}
          onClick={() => {
            setShowFindBar((v) => !v);
            setReplaceNotice('');
          }}
          title="Find & Replace across document (Ctrl+F)"
        >
          <Replace size={16} />
          <span>Find &amp; Replace</span>
        </button>
      </nav>

      {/* Row 3: Contextual Sub-Toolbar */}
      <div className="sejda-subbar">
        {/* Sub-mode switchers per ribbon category */}
        {activeGroup === 'forms' && (
          <div className="subbar-group">
            <button type="button" className={`sub-pill${tool === 'field' ? ' is-active' : ''}`} onClick={() => setTool('field')}>
              <Plus size={13} /> Text Input
            </button>
            <button type="button" className={`sub-pill${tool === 'checkbox-field' ? ' is-active' : ''}`} onClick={() => setTool('checkbox-field')}>
              <CheckSquare size={13} /> Checkbox
            </button>
            <button type="button" className={`sub-pill${tool === 'check' ? ' is-active' : ''}`} onClick={() => setTool('check')}>
              <Check size={13} /> ✓ Check
            </button>
            <button type="button" className={`sub-pill${tool === 'cross' ? ' is-active' : ''}`} onClick={() => setTool('cross')}>
              <X size={13} /> ✗ Cross
            </button>
            <button type="button" className={`sub-pill${tool === 'dot' ? ' is-active' : ''}`} onClick={() => setTool('dot')}>
              <Circle size={11} /> • Dot
            </button>
          </div>
        )}

        {activeGroup === 'whiteout' && (
          <div className="subbar-group">
            <button type="button" className={`sub-pill${tool === 'whiteout' ? ' is-active' : ''}`} onClick={() => setTool('whiteout')}>
              <Eraser size={13} /> Whiteout Cover
            </button>
            <button type="button" className={`sub-pill${tool === 'redact' ? ' is-active' : ''}`} onClick={() => setTool('redact')}>
              <Square size={13} /> Blackout Redact
            </button>
          </div>
        )}

        {activeGroup === 'annotate' && (
          <div className="subbar-group">
            <button type="button" className={`sub-pill${tool === 'highlight' ? ' is-active' : ''}`} onClick={() => { setColor('#facc15'); setTool('highlight'); }}>
              <Highlighter size={13} /> Highlight
            </button>
            <button type="button" className={`sub-pill${tool === 'underline' ? ' is-active' : ''}`} onClick={() => { if (color === '#facc15') setColor('#dc2626'); setTool('underline'); }}>
              <Underline size={13} /> Underline
            </button>
            <button type="button" className={`sub-pill${tool === 'strikethrough' ? ' is-active' : ''}`} onClick={() => { if (color === '#facc15') setColor('#dc2626'); setTool('strikethrough'); }}>
              <Strikethrough size={13} /> Strikeout
            </button>
            <button type="button" className={`sub-pill${tool === 'pen' ? ' is-active' : ''}`} onClick={() => { if (color === '#facc15') setColor('#1d4ed8'); setTool('pen'); }}>
              <Pencil size={13} /> Freehand
            </button>
            <button type="button" className={`sub-pill${tool === 'note' ? ' is-active' : ''}`} onClick={() => setTool('note')}>
              <MessageSquarePlus size={13} /> Sticky Note
            </button>
          </div>
        )}

        {activeGroup === 'shapes' && (
          <div className="subbar-group">
            <button type="button" className={`sub-pill${tool === 'rect' ? ' is-active' : ''}`} onClick={() => setTool('rect')}>
              <Square size={13} /> Rectangle
            </button>
            <button type="button" className={`sub-pill${tool === 'ellipse' ? ' is-active' : ''}`} onClick={() => setTool('ellipse')}>
              <Circle size={13} /> Ellipse
            </button>
            <button type="button" className={`sub-pill${tool === 'line' ? ' is-active' : ''}`} onClick={() => setTool('line')}>
              <Minus size={13} /> Line
            </button>
            <button type="button" className={`sub-pill${tool === 'arrow' ? ' is-active' : ''}`} onClick={() => setTool('arrow')}>
              <ArrowRight size={13} /> Arrow
            </button>
          </div>
        )}

        {activeGroup === 'stamps' && (
          <div className="subbar-group">
            {STAMP_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                className={`sub-pill${stampLabel === preset.label ? ' is-active' : ''}`}
                onClick={() => {
                  setStampLabel(preset.label);
                  setColor(preset.color);
                  setTool('stamp');
                }}
              >
                {preset.label}
              </button>
            ))}
            <button
              type="button"
              className="sub-pill"
              onClick={() => {
                const today = new Date().toISOString().slice(0, 10);
                setStampLabel(`RECEIVED ${today}`);
                setColor('#1d4ed8');
                setTool('stamp');
              }}
            >
              + Date
            </button>
            <input
              type="text"
              className="subbar-input"
              value={stampLabel}
              placeholder="Custom stamp…"
              onChange={(e) => setStampLabel(e.target.value)}
            />
          </div>
        )}

        {activeGroup === 'sign' && (
          <div className="subbar-group">
            <button type="button" className="sub-pill is-active" onClick={() => setShowSignature(true)}>
              <PenTool size={13} /> {signature ? 'Change signature' : 'Create signature'}
            </button>
            {signature && <span className="subbar-hint">Click anywhere on a page to place signature</span>}
          </div>
        )}

        {activeGroup === 'crop' && (
          <div className="subbar-group">
            <span className="subbar-hint">Drag on the active page to select area to keep:</span>
            <button type="button" className="button button-primary button-small" disabled={!cropDraft} onClick={applyCrop}>
              <Check size={14} /> Apply crop
            </button>
            {selectedPage?.crop && (
              <button type="button" className="button button-ghost button-small" onClick={resetCrop}>
                Reset crop
              </button>
            )}
          </div>
        )}

        {/* Typography controls for Text / Field */}
        {(tool === 'text' ||
          tool === 'field' ||
          selectedAnnotation?.type === 'text' ||
          selectedAnnotation?.type === 'field') && (
          <div className="subbar-group">
            <select
              className="subbar-select"
              value={font}
              onChange={(e) => applyFontChange(e.target.value)}
              aria-label="Font family"
            >
              <option value="helvetica">Helvetica</option>
              <option value="times">Times Roman</option>
              <option value="courier">Courier Mono</option>
            </select>

            <button
              type="button"
              className={`sub-icon-btn${bold ? ' is-active' : ''}`}
              onClick={toggleBold}
              title="Bold"
            >
              <Bold size={14} />
            </button>
            <button
              type="button"
              className={`sub-icon-btn${italic ? ' is-active' : ''}`}
              onClick={toggleItalic}
              title="Italic"
            >
              <Italic size={14} />
            </button>

            <div className="subbar-stepper">
              <button type="button" onClick={() => applyFontSizeChange(fontSize - 1)} aria-label="Decrease font size">−</button>
              <span>{fontSize} pt</span>
              <button type="button" onClick={() => applyFontSizeChange(fontSize + 1)} aria-label="Increase font size">+</button>
            </div>
          </div>
        )}

        {/* Color & Stroke controls */}
        {tool !== 'crop' && tool !== 'whiteout' && tool !== 'redact' && tool !== 'link' && (
          <div className="subbar-group">
            <div className="color-row">
              {COLORS.slice(0, 7).map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  className={`color-swatch${color.toLowerCase() === swatch.toLowerCase() ? ' is-active' : ''}`}
                  style={{ background: swatch }}
                  onClick={() => applyColorChange(swatch)}
                  aria-label={`Color ${swatch}`}
                />
              ))}
              <input
                type="color"
                value={color}
                onChange={(e) => applyColorChange(e.target.value)}
                title="Custom color"
              />
            </div>

            {(activeGroup === 'shapes' || tool === 'text' || selectedAnnotation?.type === 'rect' || selectedAnnotation?.type === 'ellipse') && (
              <label className="subbar-inline-label" title="Background / Fill color">
                <span>Fill:</span>
                <button
                  type="button"
                  className={`sub-pill${!fillColor ? ' is-active' : ''}`}
                  onClick={() => applyFillColorChange('')}
                >
                  None
                </button>
                <input
                  type="color"
                  value={fillColor || '#fef08a'}
                  onChange={(e) => applyFillColorChange(e.target.value)}
                />
              </label>
            )}

            {(activeGroup === 'shapes' || tool === 'pen') && (
              <label className="subbar-inline-label">
                <span>Stroke {strokeWidth}pt</span>
                <input
                  type="range"
                  min={1}
                  max={12}
                  value={strokeWidth}
                  onChange={(e) => applyStrokeChange(Number(e.target.value))}
                />
              </label>
            )}

            {(activeGroup === 'shapes' || activeGroup === 'stamps' || activeGroup === 'annotate') && (
              <label className="subbar-inline-label">
                <span>Opacity {opacity}%</span>
                <input
                  type="range"
                  min={15}
                  max={100}
                  value={opacity}
                  onChange={(e) => applyOpacityChange(Number(e.target.value))}
                />
              </label>
            )}
          </div>
        )}

        {tool === 'text' && !selectedAnnotation && (
          <span className="subbar-hint">
            Hover &amp; click any existing PDF text to edit it in place, or click blank space to add text.
          </span>
        )}
        {tool === 'link' && !selectedAnnotation && (
          <span className="subbar-hint">
            Drag a box over any text or image to turn it into a clickable URL or page-jump link.
          </span>
        )}

        {/* Selected Annotation Quick Actions */}
        {selectedAnnotation && (
          <div className="subbar-group subbar-selection-right">
            <button
              type="button"
              className="sub-pill"
              onClick={() => {
                const clone: Annotation = { ...selectedAnnotation, id: uid() };
                if ('x' in clone && 'y' in clone) {
                  clone.x = Math.min(0.92, clone.x + 0.025);
                  clone.y = Math.min(0.92, clone.y + 0.025);
                }
                if (clone.type === 'text') {
                  clone.mask = undefined;
                  clone.sourceTextId = undefined;
                }
                addAnnotation(clone, true);
              }}
              title="Duplicate item on this page"
            >
              <Copy size={13} /> Duplicate
            </button>
            {pages.length > 1 && (
              <button
                type="button"
                className="sub-pill"
                onClick={duplicateSelectedToAllPages}
                title="Copy this item to the exact same position on every page"
              >
                <CopyPlus size={13} /> Copy to all pages
              </button>
            )}
            <button
              type="button"
              className="sub-pill danger-text"
              onClick={() => deleteAnnotation(selectedAnnotation.id)}
            >
              <Trash2 size={13} /> Delete
            </button>
          </div>
        )}
      </div>

      {/* Optional Row 4: Sejda Global Find & Replace Bar */}
      {showFindBar && (
        <div className="sejda-findbar">
          <div className="findbar-field">
            <Search size={14} />
            <input
              autoFocus
              type="text"
              value={findQuery}
              placeholder="Find text across all pages…"
              onChange={(e) => {
                setFindQuery(e.target.value);
                setReplaceNotice('');
              }}
            />
            {findQuery && <span className="findbar-count">{findMatchCount} matches</span>}
          </div>
          <div className="findbar-field">
            <Replace size={14} />
            <input
              type="text"
              value={replaceValue}
              placeholder="Replace with…"
              onChange={(e) => setReplaceValue(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="button button-primary button-small"
            disabled={!findQuery.trim()}
            onClick={handleReplaceAll}
          >
            Replace all
          </button>
          {replaceNotice && <span className="findbar-notice">{replaceNotice}</span>}
          <button
            type="button"
            className="icon-button icon-button-small"
            onClick={() => setShowFindBar(false)}
            aria-label="Close Find & Replace"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {error && (
        <div className="editor-error" role="alert">
          <AlertCircle size={17} /> {error}
          <button type="button" onClick={() => setError('')} aria-label="Dismiss error"><X size={16} /></button>
        </div>
      )}

      {/* Workspace Body */}
      <div className={`sejda-workspace${showSidebar ? '' : ' sidebar-collapsed'}${showInspector ? ' inspector-open' : ''}`}>
        {showSidebar && (
          <aside className="editor-sidebar">
            <div className="sidebar-head">
              <span>Pages ({pages.length})</span>
              <button
                type="button"
                className="icon-button icon-button-small"
                onClick={() => insertBlankPageAt(pageIndex + 1)}
                title="Insert blank page"
              >
                <FilePlus2 size={15} />
              </button>
            </div>
            <div className="page-thumbnails">
              {pages.map((page, index) => (
                <div
                  key={page.id}
                  draggable
                  className={`page-thumb${page.id === selectedPage?.id ? ' is-active' : ''}`}
                  onDragStart={() => { dragIndex.current = index; }}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (dragIndex.current !== null) movePage(dragIndex.current, index);
                    dragIndex.current = null;
                  }}
                >
                  <button type="button" className="thumb-image" onClick={() => jumpToPage(page.id)}>
                    <img src={page.image} alt={`Page ${index + 1}`} />
                  </button>
                  <div className="thumb-meta">
                    <span>{index + 1}</span>
                    <button type="button" title="Rotate page 90°" onClick={() => rotatePageById(page.id)}>
                      <RotateCw size={12} />
                    </button>
                    <button type="button" title="Duplicate page" onClick={() => duplicatePageById(page.id)}>
                      <Copy size={12} />
                    </button>
                    <button
                      type="button"
                      title="Delete page"
                      disabled={pages.length === 1}
                      onClick={() => deletePageById(page.id)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </aside>
        )}

        <main className="editor-main sejda-scroll-stage">
          {busy ? (
            <div className="editor-loading"><Loader2 size={28} className="spin" /><p>Analyzing pages &amp; text layer…</p></div>
          ) : displayedPages.length > 0 ? (
            <div className="sejda-pages-stack">
              {scrollMode === 'scroll' && (
                <button
                  type="button"
                  className="sejda-insert-between"
                  onClick={() => insertBlankPageAt(0)}
                >
                  <Plus size={13} /> Insert page here
                </button>
              )}

              {displayedPages.map((page) => {
                const realIdx = pages.findIndex((p) => p.id === page.id);
                const pageAnns = annotations.filter((a) => a.pageId === page.id);
                return (
                  <div
                    key={page.id}
                    ref={(el) => { pageRefs.current[page.id] = el; }}
                    className="sejda-page-unit"
                  >
                    <div className="sejda-page-topbar">
                      <span>Page {realIdx + 1} of {pages.length}</span>
                      <div className="sejda-page-quickbtns">
                        <button type="button" onClick={() => rotatePageById(page.id)} title="Rotate 90°">
                          <RotateCw size={13} /> Rotate
                        </button>
                        <button type="button" onClick={() => duplicatePageById(page.id)} title="Duplicate page">
                          <Copy size={13} /> Duplicate
                        </button>
                        {pages.length > 1 && (
                          <button type="button" className="danger-text" onClick={() => deletePageById(page.id)} title="Delete page">
                            <Trash2 size={13} /> Delete
                          </button>
                        )}
                      </div>
                    </div>

                    <EditorCanvas
                      page={page}
                      pageNumber={realIdx + 1}
                      totalPages={pages.length}
                      isActivePage={page.id === selectedPage?.id}
                      annotations={pageAnns}
                      selectedId={selectedAnnotationId}
                      searchHighlightQuery={showFindBar ? findQuery : undefined}
                      tool={tool}
                      color={color}
                      fillColor={fillColor}
                      strokeWidth={strokeWidth}
                      opacity={opacity}
                      fontSize={fontSize}
                      font={font}
                      bold={bold}
                      italic={italic}
                      stampLabel={stampLabel}
                      zoom={zoom}
                      signature={signature}
                      crop={page.id === selectedPage?.id ? cropDraft : null}
                      onActivatePage={() => setSelectedPageId(page.id)}
                      onAdd={addAnnotation}
                      onSelect={setSelectedAnnotationId}
                      onUpdate={updateAnnotation}
                      onDelete={deleteAnnotation}
                      onCommitHistory={() => pushHistory(annotations)}
                      onCropDraft={setCropDraft}
                      onPlaceSignature={placeSignature}
                    />

                    {scrollMode === 'scroll' && (
                      <button
                        type="button"
                        className="sejda-insert-between"
                        onClick={() => insertBlankPageAt(realIdx + 1)}
                      >
                        <Plus size={13} /> Insert page here
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="editor-loading"><p>No pages to display.</p></div>
          )}
        </main>

        {/* Optional Right Document Inspector (Acrobat-inspired) */}
        {showInspector && (
          <aside className="sejda-inspector">
            <div className="sidebar-head">
              <span>Document Inspector</span>
              <button type="button" className="icon-button icon-button-small" onClick={() => setShowInspector(false)}>
                <X size={14} />
              </button>
            </div>
            <div className="inspector-stats">
              <div><strong>{pages.length}</strong><span>Pages</span></div>
              <div><strong>{documentStats.words}</strong><span>Words</span></div>
              <div><strong>{documentStats.fieldsCount}</strong><span>Form fields</span></div>
              <div><strong>{annotations.length}</strong><span>Edits</span></div>
            </div>
            <span className="toolbar-label">Extracted Text Preview</span>
            <textarea
              readOnly
              className="inspector-textarea"
              value={documentStats.fullText || 'No selectable text detected on this PDF (may be a scanned image).'}
            />
            <button
              type="button"
              className="button button-secondary button-small button-block"
              onClick={() => {
                const blob = new Blob([documentStats.fullText], { type: 'text/plain;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `${file.name.replace(/\.pdf$/i, '')}-text.txt`;
                a.click();
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
              }}
            >
              <Download size={14} /> Export text (.txt)
            </button>
          </aside>
        )}
      </div>

      {showSignature && (
        <SignatureModal
          onClose={() => setShowSignature(false)}
          onUse={(value) => {
            setSignature(value);
            setTool('sign');
          }}
        />
      )}
    </div>
  );
}
