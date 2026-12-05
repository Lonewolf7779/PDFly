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
  ShieldAlert,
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
import {
  applyEditorChanges,
  getEditorNetworkTelemetry,
  preflightEditorDocument,
  resetEditorNetworkTelemetry,
  type EditorNetworkTelemetry,
} from '../editorApi';
import type {
  Annotation,
  Crop as CropBox,
  DocumentPreflight,
  EditorTool,
  EditOperations,
  ExistingTextBlock,
  FormField,
  Point,
  RenderedPage,
  Signature,
} from '../editorTypes';
import {
  createEditorDocumentFingerprint,
  createEditorDocumentState,
  createEditorHistory,
  createEditorIdFactory,
  createEditorSnapshot,
  pushEditorHistory,
  redoEditorCommand,
  rotateAnnotation90CW,
  toEditorExportOperations,
  transformAnnotationsForPageCrop,
  undoEditorCommand,
  type EditorDocumentState,
  type EditorHistory,
} from '../editorState';
import {
  createEditorExportCacheKey,
  createEditorExportController,
} from '../editorExportCache';
import {
  BrowserPdfSession,
  type EngineTelemetry,
  type RenderPriority,
} from '../pdf/browserPdfEngine';
import { composeViewCrops, rotateViewRect90CW } from '../pdf/coordinates';
import { EditorCanvas } from './EditorCanvas';
import { SignatureModal } from './SignatureModal';

type EditorDebugHandle = {
  firstVisiblePageMs: number | null;
  editorInteractiveMs: number | null;
  lastPageRenderDurationMs: number | null;
  getEngineTelemetry: () => EngineTelemetry | null;
  getNetworkTelemetry: () => EditorNetworkTelemetry;
};

declare global {
  interface Window {
    __PDFLY_EDITOR_TELEMETRY__?: EditorDebugHandle;
  }
}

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
  { id: 'whiteout', label: 'Whiteout', defaultTool: 'whiteout', tools: ['whiteout'], icon: Eraser },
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

const FULL_CROP: CropBox = { x: 0, y: 0, width: 1, height: 1 };
const LAYOUT_SCALE = 1.6;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function LazyPageThumbnail({
  page,
  pageNumber,
  pdfSession,
  scrollContainer,
  onSelect,
}: {
  page: RenderedPage;
  pageNumber: number;
  pdfSession: BrowserPdfSession | null;
  scrollContainer: HTMLElement | null;
  onSelect: () => void;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const [nearViewport, setNearViewport] = useState(pageNumber <= 6);
  const [thumbState, setThumbState] = useState<{ key: string; url: string } | null>(null);

  const cropKey = page.crop
    ? `${page.crop.x.toFixed(3)},${page.crop.y.toFixed(3)},${page.crop.width.toFixed(3)},${page.crop.height.toFixed(3)}`
    : 'full';
  const thumbKey = `${page.source}:${page.rotation ?? 0}:${cropKey}`;
  const thumbUrl = thumbState && thumbState.key === thumbKey ? thumbState.url : null;

  useEffect(() => {
    const el = btnRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setNearViewport(true);
          }
        }
      },
      {
        root: scrollContainer,
        rootMargin: '180px 0px',
        threshold: 0.01,
      },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollContainer]);

  useEffect(() => {
    if (!pdfSession || page.source === null || !nearViewport) return;
    let cancelled = false;
    const requestedKey = thumbKey;
    void pdfSession
      .renderThumbnail(page.source, page.rotation ?? 0, page.crop)
      .then((url) => {
        if (!cancelled) setThumbState({ key: requestedKey, url });
      })
      .catch(() => {
        if (!cancelled) setThumbState(null);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfSession, thumbKey, nearViewport]);

  const aspectRatio = `${Math.max(1, Math.round(page.pageWidthPt))} / ${Math.max(1, Math.round(page.pageHeightPt))}`;

  return (
    <button ref={btnRef} type="button" className="thumb-image" onClick={onSelect}>
      {page.source === null ? (
        <div className="thumb-placeholder" style={{ aspectRatio, background: '#ffffff' }}>
          Blank
        </div>
      ) : thumbUrl ? (
        <img src={thumbUrl} alt={`Page ${pageNumber}`} loading="lazy" />
      ) : (
        <div className="thumb-placeholder" style={{ aspectRatio }}>
          {pageNumber}
        </div>
      )}
    </button>
  );
}

let lastDisposedSessionTelemetry: EngineTelemetry | null = null;

export function PdfEditor({
  file,
  initialTool = 'text',
  onClose,
  onOpenRedactTool,
}: {
  file: File;
  initialTool?: EditorTool;
  onClose: () => void;
  onOpenRedactTool?: () => void;
}) {
  const sourceSignature = useMemo(
    () => `${file.name}|${file.size}|${file.lastModified}`,
    [file],
  );
  const editorSessionId = useMemo(
    () => `session-${sourceSignature.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}`,
    [sourceSignature],
  );
  const [editorState, setEditorState] = useState<EditorDocumentState>(() =>
    createEditorDocumentState({ sessionId: editorSessionId, sourceSignature }),
  );
  const editorStateRef = useRef(editorState);
  const [history, setHistory] = useState<EditorHistory>(() => createEditorHistory());
  const exportControllerRef = useRef<ReturnType<typeof createEditorExportController> | null>(null);
  if (exportControllerRef.current === null) {
    exportControllerRef.current = createEditorExportController();
  }
  const idFactoryRef = useRef(createEditorIdFactory(sourceSignature));

  const pages = editorState.pages;
  const annotations = editorState.objects;
  const selectedPageId = editorState.selectedPageId;
  const selectedAnnotationId = editorState.selectedObjectId;

  const setPages = useCallback(
    (next: RenderedPage[] | ((current: RenderedPage[]) => RenderedPage[])) => {
      setEditorState((current) => ({
        ...current,
        pages: typeof next === 'function' ? next(current.pages) : next,
        revision: current.revision + 1,
      }));
    },
    [],
  );

  const setAnnotations = useCallback(
    (next: Annotation[] | ((current: Annotation[]) => Annotation[])) => {
      setEditorState((current) => ({
        ...current,
        objects: typeof next === 'function' ? next(current.objects) : next,
        revision: current.revision + 1,
      }));
    },
    [],
  );

  const setSelectedPageId = useCallback((next: string | null) => {
    setEditorState((current) => ({ ...current, selectedPageId: next }));
  }, []);

  const setSelectedAnnotationId = useCallback((next: string | null) => {
    setEditorState((current) => ({ ...current, selectedObjectId: next }));
  }, []);

  const uid = useCallback(() => idFactoryRef.current.next('a'), []);

  const [pdfSession, setPdfSession] = useState<BrowserPdfSession | null>(null);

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

  const [signature, setSignature] = useState<Signature | null>(null);
  const [showSignature, setShowSignature] = useState(initialTool === 'sign');
  const [cropDraft, setCropDraft] = useState<CropBox | null>(null);
  const [busy, setBusy] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [preflight, setPreflight] = useState<DocumentPreflight | null>(null);

  const [visiblePageIds, setVisiblePageIds] = useState<Set<string>>(() => new Set());
  const [stageWidthPx, setStageWidthPx] = useState<number | undefined>(undefined);
  const [thumbScrollEl, setThumbScrollEl] = useState<HTMLDivElement | null>(null);

  const dragIndex = useRef<number | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const pageRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const scrollStageRef = useRef<HTMLElement | null>(null);
  const activeSessionRef = useRef<BrowserPdfSession | null>(null);
  const openStartMsRef = useRef<number>(0);
  const firstVisibleRecordedRef = useRef<boolean>(false);

  // Expose non-sensitive benchmark telemetry handle
  useEffect(() => {
    const handle: EditorDebugHandle = {
      firstVisiblePageMs: null,
      editorInteractiveMs: null,
      lastPageRenderDurationMs: null,
      getEngineTelemetry: () => activeSessionRef.current?.getTelemetry() ?? lastDisposedSessionTelemetry,
      getNetworkTelemetry: () => getEditorNetworkTelemetry(),
    };
    window.__PDFLY_EDITOR_TELEMETRY__ = handle;
    return () => {
      if (window.__PDFLY_EDITOR_TELEMETRY__ === handle) {
        window.__PDFLY_EDITOR_TELEMETRY__ = {
          ...handle,
          getEngineTelemetry: () => lastDisposedSessionTelemetry,
        };
      }
    };
  }, []);

  useEffect(() => {
    editorStateRef.current = editorState;
  }, [editorState]);

  const pushHistory = useCallback(() => {
    const snapshot = createEditorSnapshot(editorStateRef.current);
    setHistory((current) => pushEditorHistory(current, snapshot, `rev-${snapshot.revision}`));
  }, []);

  const undo = useCallback(() => {
    const result = undoEditorCommand(editorStateRef.current, history);
    if (!result.changed) return;
    setEditorState(result.state);
    setHistory(result.history);
  }, [history]);

  const redo = useCallback(() => {
    const result = redoEditorCommand(editorStateRef.current, history);
    if (!result.changed) return;
    setEditorState(result.state);
    setHistory(result.history);
  }, [history]);

  // Browser-native PDF.js session initialization & deterministic resource disposal on file switch / unmount
  useEffect(() => {
    let cancelled = false;
    let openedSession: BrowserPdfSession | null = null;

    openStartMsRef.current = performance.now();
    firstVisibleRecordedRef.current = false;
    resetEditorNetworkTelemetry();

    void (async () => {
      try {
        const session = await BrowserPdfSession.open(file);
        if (cancelled) {
          await session.dispose();
          return;
        }
        openedSession = session;
        activeSessionRef.current = session;
        setPdfSession(session);

        const initialPages: RenderedPage[] = session.geometries.map((geom, index) => {
          const id = `page-${index + 1}`;
          return {
            id,
            source: index,
            width: Math.max(1, Math.round(geom.baseViewWidthPt * LAYOUT_SCALE)),
            height: Math.max(1, Math.round(geom.baseViewHeightPt * LAYOUT_SCALE)),
            pageWidthPt: geom.baseViewWidthPt,
            pageHeightPt: geom.baseViewHeightPt,
            fields: [],
            textBlocks: undefined,
          };
        });

        setPages(initialPages);
        setSelectedPageId(initialPages[0]?.id ?? null);
        if (initialPages[0]) {
          setVisiblePageIds(new Set([initialPages[0].id]));
        }
        setBusy(false);

        if (window.__PDFLY_EDITOR_TELEMETRY__) {
          window.__PDFLY_EDITOR_TELEMETRY__.editorInteractiveMs = +(
            performance.now() - openStartMsRef.current
          ).toFixed(2);
        }

        // Run authoritative backend integrity preflight when within the server export page limit
        if (session.numPages <= session.policy.serverExportMaxPages) {
          try {
            const loadedPreflight = await preflightEditorDocument(file);
            if (!cancelled) {
              setPreflight(loadedPreflight);
              setEditorState((current) => ({ ...current, restrictions: loadedPreflight.restrictions }));
            }
          } catch (preflightErr) {
            if (!cancelled) {
              setError(
                preflightErr instanceof Error
                  ? preflightErr.message
                  : 'Could not verify backend PDF integrity restrictions.',
              );
            }
          }
        }
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : 'Could not open this PDF for editing.');
          setBusy(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      const toDispose = openedSession ?? activeSessionRef.current;
      activeSessionRef.current = null;
      // Reset per-document editor state so the next file opens from a clean slate
      setPdfSession(null);
      setBusy(true);
      setError('');
      setPreflight(null);
      setEditorState(
        createEditorDocumentState({ sessionId: editorSessionId, sourceSignature }),
      );
      setHistory(createEditorHistory());
      exportControllerRef.current?.reset();
      setCropDraft(null);
      setVisiblePageIds(new Set());
      if (toDispose) {
        void toDispose.dispose().then(() => {
          lastDisposedSessionTelemetry = toDispose.getTelemetry();
        });
      }
    };
  }, [file, editorSessionId, sourceSignature, setPages, setSelectedPageId]);

  // Responsive container width measurement via ResizeObserver
  useEffect(() => {
    const stageEl = scrollStageRef.current;
    if (!stageEl || typeof ResizeObserver === 'undefined') return;
    const updateWidth = () => {
      const w = stageEl.clientWidth;
      if (w > 0) setStageWidthPx(w);
    };
    updateWidth();
    const ro = new ResizeObserver(() => updateWidth());
    ro.observe(stageEl);
    return () => ro.disconnect();
  }, [busy, showSidebar, showInspector]);

  // Viewport virtualization via IntersectionObserver on the scroll stage
  useEffect(() => {
    if (busy || scrollMode !== 'scroll' || pages.length === 0) return;
    const stageEl = scrollStageRef.current;
    if (!stageEl || typeof IntersectionObserver === 'undefined') return;

    const visibleSet = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        let changed = false;
        for (const entry of entries) {
          const pid = (entry.target as HTMLElement).dataset.pageId;
          if (!pid) continue;
          if (entry.isIntersecting) {
            if (!visibleSet.has(pid)) {
              visibleSet.add(pid);
              changed = true;
            }
          } else if (visibleSet.delete(pid)) {
            changed = true;
          }
        }
        if (changed) {
          setVisiblePageIds(new Set(visibleSet));
        }
      },
      {
        root: stageEl,
        rootMargin: '140px 0px',
        threshold: 0.01,
      },
    );

    for (const page of pages) {
      const node = pageRefs.current[page.id];
      if (node) observer.observe(node);
    }

    return () => observer.disconnect();
  }, [busy, scrollMode, pages]);

  const handlePageMetadataLoaded = useCallback(
    (pageId: string, payload: { textBlocks: ExistingTextBlock[]; fields: FormField[] }) => {
      setPages((curr) =>
        curr.map((p) =>
          p.id === pageId
            ? {
                ...p,
                textBlocks: payload.textBlocks,
                fields: payload.fields,
              }
            : p,
        ),
      );
    },
    [setPages],
  );

  const handlePageRenderComplete = useCallback((_pageId: string, durationMs: number) => {
    if (window.__PDFLY_EDITOR_TELEMETRY__) {
      window.__PDFLY_EDITOR_TELEMETRY__.lastPageRenderDurationMs = durationMs;
      if (!firstVisibleRecordedRef.current) {
        firstVisibleRecordedRef.current = true;
        window.__PDFLY_EDITOR_TELEMETRY__.firstVisiblePageMs = +(
          performance.now() - openStartMsRef.current
        ).toFixed(2);
      }
    }
  }, []);

  // When user opens Find & Replace or Document Inspector, hydrate text metadata for any unextracted pages
  useEffect(() => {
    if ((!showFindBar && !showInspector) || !pdfSession) return;
    let cancelled = false;
    void (async () => {
      for (const p of pages) {
        if (cancelled || pdfSession.isDisposed) break;
        if (p.source !== null && p.textBlocks === undefined) {
          try {
            const meta = await pdfSession.extractPageMetadata(p.source, p.id, p.rotation ?? 0, p.crop);
            if (!cancelled) {
              handlePageMetadataLoaded(p.id, meta);
            }
          } catch {
            break;
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [showFindBar, showInspector, pdfSession, pages, handlePageMetadataLoaded]);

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
        pushHistory();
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
  }, [
    selectedAnnotationId,
    annotations,
    pushHistory,
    undo,
    redo,
    setAnnotations,
    setSelectedAnnotationId,
  ]);

  const selectedPage = pages.find((page) => page.id === selectedPageId) ?? pages[0] ?? null;
  const pageIndex = Math.max(0, pages.findIndex((page) => page.id === selectedPage?.id));
  const selectedAnnotation = annotations.find((item) => item.id === selectedAnnotationId) ?? null;

  const exportMaxPages = pdfSession?.policy.serverExportMaxPages ?? 60;
  const exceedsServerExportLimit = pages.length > exportMaxPages;

  // Compute virtualized render window (visible pages + configurable overscan, active page priority 0)
  const renderWindow = useMemo(() => {
    const map = new Map<string, { inWindow: boolean; priority: RenderPriority }>();
    if (pages.length === 0) return map;

    if (scrollMode === 'single') {
      if (selectedPage) {
        map.set(selectedPage.id, { inWindow: true, priority: 0 });
      }
      return map;
    }

    const overscan = pdfSession?.policy.overscanPages ?? 1;
    const anchorIndices: number[] = [];
    pages.forEach((p, idx) => {
      if (visiblePageIds.has(p.id)) anchorIndices.push(idx);
    });
    if (anchorIndices.length === 0) {
      anchorIndices.push(pageIndex);
    }

    for (const vIdx of anchorIndices) {
      for (
        let i = Math.max(0, vIdx - overscan);
        i <= Math.min(pages.length - 1, vIdx + overscan);
        i += 1
      ) {
        const pid = pages[i].id;
        const prio: RenderPriority = i === vIdx ? 1 : 2;
        const prev = map.get(pid);
        if (!prev || prio < prev.priority) {
          map.set(pid, { inWindow: true, priority: prio });
        }
      }
    }

    if (selectedPage && map.has(selectedPage.id)) {
      map.set(selectedPage.id, { inWindow: true, priority: 0 });
    } else if (selectedPage && visiblePageIds.size === 0) {
      map.set(selectedPage.id, { inWindow: true, priority: 0 });
    }

    return map;
  }, [pages, scrollMode, selectedPage, visiblePageIds, pageIndex, pdfSession]);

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
      pushHistory();
      setAnnotations([...updatedExisting, ...newlyMasked]);
      setReplaceNotice(
        `Applied visual mask & overlay on ${replacements} match${replacements === 1 ? '' : 'es'} (original PDF stream text remains selectable).`,
      );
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
    pushHistory();
    setAnnotations((current) => [...current, annotation]);
    setSelectedAnnotationId(annotation.id);
    if (!keepTool) setTool('select');
  }

  function updateAnnotation(id: string, patch: Record<string, unknown>, recordHistory = false) {
    if (recordHistory) pushHistory();
    setAnnotations((current) =>
      current.map((annotation) =>
        annotation.id === id ? ({ ...annotation, ...patch } as Annotation) : annotation,
      ),
    );
  }

  function deleteAnnotation(id: string) {
    pushHistory();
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
    pushHistory();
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
    if (!cropDraft || !selectedPage || !pdfSession) return;
    if (selectedPage.source === null) {
      setError('Blank pages cannot be cropped.');
      setCropDraft(null);
      return;
    }
    const current = selectedPage.crop ?? FULL_CROP;
    const next = composeViewCrops(selectedPage.crop, cropDraft);
    const layout = pdfSession.computePageLayout(selectedPage.source, selectedPage.rotation ?? 0, next);

    pushHistory();
    setAnnotations((items) => transformAnnotationsForPageCrop(items, selectedPage.id, current, next));
    setPages((curr) =>
      curr.map((page) =>
        page.id === selectedPage.id
          ? {
              ...page,
              crop: next,
              pageWidthPt: layout.pageWidthPt,
              pageHeightPt: layout.pageHeightPt,
              width: Math.max(1, Math.round(layout.pageWidthPt * LAYOUT_SCALE)),
              height: Math.max(1, Math.round(layout.pageHeightPt * LAYOUT_SCALE)),
              textBlocks: undefined,
            }
          : page,
      ),
    );
    setCropDraft(null);
  }

  function resetCrop() {
    if (!selectedPage?.crop || selectedPage.source === null || !pdfSession) return;
    const previousCrop = selectedPage.crop;
    const layout = pdfSession.computePageLayout(selectedPage.source, selectedPage.rotation ?? 0, undefined);

    pushHistory();
    setAnnotations((items) =>
      transformAnnotationsForPageCrop(items, selectedPage.id, previousCrop, FULL_CROP),
    );
    setPages((curr) =>
      curr.map((page) =>
        page.id === selectedPage.id
          ? {
              ...page,
              crop: undefined,
              pageWidthPt: layout.pageWidthPt,
              pageHeightPt: layout.pageHeightPt,
              width: Math.max(1, Math.round(layout.pageWidthPt * LAYOUT_SCALE)),
              height: Math.max(1, Math.round(layout.pageHeightPt * LAYOUT_SCALE)),
              textBlocks: undefined,
            }
          : page,
      ),
    );
  }

  function rotatePageById(targetId: string) {
    const target = pages.find((page) => page.id === targetId);
    if (!target) return;
    const nextRot = ((target.rotation ?? 0) + 90) % 360;

    if (target.source === null) {
      pushHistory();
      setPages((curr) =>
        curr.map((page) =>
          page.id === targetId
            ? {
                ...page,
                width: page.height,
                height: page.width,
                pageWidthPt: page.pageHeightPt,
                pageHeightPt: page.pageWidthPt,
                rotation: nextRot,
              }
            : page,
        ),
      );
      setAnnotations((curr) =>
        curr.map((ann) => (ann.pageId === targetId ? rotateAnnotation90CW(ann) : ann)),
      );
      return;
    }

    if (!pdfSession) return;
    const nextCrop = target.crop ? rotateViewRect90CW(target.crop) : undefined;
    const layout = pdfSession.computePageLayout(target.source, nextRot, nextCrop);

    pushHistory();
    setAnnotations((curr) =>
      curr.map((ann) => (ann.pageId === targetId ? rotateAnnotation90CW(ann) : ann)),
    );
    setPages((curr) =>
      curr.map((page) =>
        page.id === targetId
          ? {
              ...page,
              rotation: nextRot,
              crop: nextCrop,
              pageWidthPt: layout.pageWidthPt,
              pageHeightPt: layout.pageHeightPt,
              width: Math.max(1, Math.round(layout.pageWidthPt * LAYOUT_SCALE)),
              height: Math.max(1, Math.round(layout.pageHeightPt * LAYOUT_SCALE)),
              textBlocks: undefined,
            }
          : page,
      ),
    );
  }

  function duplicatePageById(targetId: string) {
    if (preflight && !preflight.restrictions.canDuplicatePages) {
      setError(
        'Duplicating pages is disabled on this PDF to preserve interactive form widgets, tagged structure trees, or page-label numbering.',
      );
      return;
    }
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
    pushHistory();
    setPages(updated);
    setAnnotations((current) => [...current, ...copiedAnnotations]);
    setSelectedPageId(id);
  }

  function deletePageById(targetId: string) {
    if (pages.length <= 1) return;
    if (preflight && !preflight.restrictions.canDeletePages) {
      setError(
        'Deleting pages is disabled on this PDF because removing pages would invalidate bookmarks, internal links, named destinations, interactive forms, or tagged structure trees.',
      );
      return;
    }
    const idx = pages.findIndex((page) => page.id === targetId);
    if (idx < 0) return;
    pdfSession?.releaseCanvasSlot(targetId);
    const updated = pages.filter((page) => page.id !== targetId);
    pushHistory();
    setPages(updated);
    setAnnotations((current) => current.filter((annotation) => annotation.pageId !== targetId));
    if (selectedPageId === targetId) {
      setSelectedPageId(updated[Math.max(0, idx - 1)].id);
    }
  }

  function insertBlankPageAt(insertIndex: number) {
    if (preflight && !preflight.restrictions.canInsertBlankPages) {
      setError(
        'Inserting blank pages is disabled on this PDF to preserve tagged structure trees or page-label numbering.',
      );
      return;
    }
    const id = `blank-${uid()}`;
    const refPage = pages[Math.min(pages.length - 1, Math.max(0, insertIndex - 1))] ?? selectedPage;
    const width = refPage?.pageWidthPt ? Math.round(refPage.pageWidthPt) : 595;
    const height = refPage?.pageHeightPt ? Math.round(refPage.pageHeightPt) : 842;
    const blank: RenderedPage = {
      id,
      source: null,
      width: Math.round(width * LAYOUT_SCALE),
      height: Math.round(height * LAYOUT_SCALE),
      pageWidthPt: width,
      pageHeightPt: height,
      fields: [],
      textBlocks: [],
    };
    const updated = [...pages];
    updated.splice(insertIndex, 0, blank);
    pushHistory();
    setPages(updated);
    setSelectedPageId(id);
  }

  function movePage(from: number, to: number) {
    if (from === to || to < 0 || to >= pages.length) return;
    if (preflight && !preflight.restrictions.canReorderPages) {
      setError(
        'Reordering pages is disabled on this PDF to preserve tagged structure reading order or page-label numbering.',
      );
      return;
    }
    const updated = [...pages];
    const [moved] = updated.splice(from, 1);
    updated.splice(to, 0, moved);
    pushHistory();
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
    if (group.id === 'forms' && preflight?.hasAcroForm) {
      setTool('check');
      setCropDraft(null);
      return;
    }
    setTool(group.defaultTool);
    setCropDraft(null);
  }



  async function save() {
    if (exceedsServerExportLimit) {
      setError(
        `Server export is currently capped at ${exportMaxPages} pages (this document has ${pages.length} pages). Split the PDF into sections of ${exportMaxPages} pages or fewer before saving.`,
      );
      return;
    }
    if (preflight?.restrictions.canModify === false) {
      setError(
        preflight.restrictions.warnings[0] ??
          'Saving modifications is blocked for this protected or unsupported PDF structure.',
      );
      return;
    }
    const fingerprint = createEditorDocumentFingerprint(editorState);
    const exportKey = createEditorExportCacheKey(editorState, fingerprint);
    const downloadName = `${file.name.replace(/\.pdf$/i, '')}-edited.pdf`;
    const controller = exportControllerRef.current;
    if (!controller) return;

    if (controller.hasCached(exportKey)) {
      await controller.save({
        key: exportKey,
        downloadName,
        exportChanges: async () =>
          applyEditorChanges(file, toEditorExportOperations(editorState) as unknown as EditOperations),
      });
      setError('');
      return;
    }

    setSaving(true);
    setError('');
    try {
      const result = await controller.save({
        key: exportKey,
        downloadName,
        exportChanges: async () =>
          applyEditorChanges(file, toEditorExportOperations(editorState) as unknown as EditOperations),
      });
      if (result.status === 'stale') return;
    } catch (cause) {
      if (exportControllerRef.current !== controller) return;
      setError(cause instanceof Error ? cause.message : 'Could not save your edits.');
    } finally {
      if (exportControllerRef.current === controller) setSaving(false);
    }
  }

  const displayedPages = scrollMode === 'scroll' ? pages : selectedPage ? [selectedPage] : [];

  return (
    <div className="editor-overlay sejda-studio">
      <input
        ref={imageInputRef}
        type="file"
        data-testid="image-input"
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={(event) => {
          handleInsertImage(event.target.files?.[0]);
          event.target.value = '';
        }}
      />

      {/* Row 1: Studio Top Header */}
      <header className="editor-header" data-testid="editor-header">
        <div className="editor-header-left">
          <button type="button" className="editor-back" onClick={onClose} data-testid="editor-exit">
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
            disabled={history.past.length === 0}
            onClick={undo}
            title="Undo (Ctrl+Z)"
            aria-label="Undo"
          >
            <Undo2 size={15} />
          </button>
          <button
            type="button"
            className="icon-button icon-button-small"
            disabled={history.future.length === 0}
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
            data-testid="editor-save"
            disabled={
              busy ||
              saving ||
              !pages.length ||
              exceedsServerExportLimit ||
              preflight?.restrictions.canModify === false
            }
            title={
              exceedsServerExportLimit
                ? `Server export is capped at ${exportMaxPages} pages`
                : preflight?.restrictions.canModify === false
                  ? 'Modification is blocked for signed, certified, or unsupported protected PDFs'
                  : undefined
            }
            onClick={save}
          >
            {saving ? <Loader2 size={15} className="spin" /> : <Download size={15} />} Apply changes
          </button>
        </div>
      </header>

      {/* Row 2: Sejda Primary Tool Ribbon */}
      <nav className="sejda-ribbon" aria-label="PDF editing tools" data-testid="editor-ribbon">
        {RIBBON_GROUPS.map((group) => {
          const Icon = group.icon;
          const active = activeGroup === group.id;
          return (
            <button
              key={group.id}
              type="button"
              className={`ribbon-btn${active ? ' is-active' : ''}`}
              data-testid={`ribbon-${group.id}`}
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
      <div className="sejda-subbar" data-testid="editor-subbar">
        {activeGroup === 'forms' && (
          <div className="subbar-group">
            <button
              type="button"
              className={`sub-pill${tool === 'field' ? ' is-active' : ''}`}
              disabled={Boolean(preflight?.hasAcroForm)}
              title={
                preflight?.hasAcroForm
                  ? 'Temporarily restricted on interactive AcroForm PDFs so fillable fields are never silently flattened'
                  : undefined
              }
              onClick={() => setTool('field')}
            >
              <Plus size={13} /> Text Input
            </button>
            <button
              type="button"
              className={`sub-pill${tool === 'checkbox-field' ? ' is-active' : ''}`}
              disabled={Boolean(preflight?.hasAcroForm)}
              title={
                preflight?.hasAcroForm
                  ? 'Temporarily restricted on interactive AcroForm PDFs so fillable checkboxes are never silently flattened'
                  : undefined
              }
              onClick={() => setTool('checkbox-field')}
            >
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
            {preflight?.hasAcroForm && (
              <span className="subbar-hint">
                Interactive AcroForm detected ({preflight.acroFormFieldCount} fillable field{preflight.acroFormFieldCount === 1 ? '' : 's'} preserved automatically on save; direct form-field editing is restricted so forms are never silently flattened).
              </span>
            )}
          </div>
        )}

        {activeGroup === 'whiteout' && (
          <div className="subbar-group">
            <button type="button" className={`sub-pill${tool === 'whiteout' ? ' is-active' : ''}`} onClick={() => setTool('whiteout')}>
              <Eraser size={13} /> Whiteout Cover (Visual Mask Only)
            </button>
            <span className="subbar-hint">
              Visual overlay only — underlying PDF text remains selectable/extractable. Need permanent removal?{' '}
              {onOpenRedactTool ? (
                <button type="button" className="cookie-link" onClick={onOpenRedactTool}>
                  Open Redact PDF →
                </button>
              ) : (
                <a href="/redact-pdf" className="cookie-link">
                  Open Redact PDF →
                </a>
              )}
            </span>
          </div>
        )}

        {activeGroup === 'annotate' && (
          <div className="subbar-group">
            <button type="button" className={`sub-pill${tool === 'highlight' ? ' is-active' : ''}`} data-testid="tool-highlight" onClick={() => { setColor('#facc15'); setTool('highlight'); }}>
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
              <PenTool size={13} /> {signature ? 'Change visual signature' : 'Create visual signature'}
            </button>
            <span className="subbar-hint">
              {signature
                ? 'Click anywhere on a page to stamp visual electronic signature (image appearance only — not a cryptographic PKCS#7 certificate).'
                : 'Visual electronic signature appearance only — does not apply a cryptographic digital certificate.'}
            </span>
          </div>
        )}

        {activeGroup === 'crop' && (
          <div className="subbar-group">
            <span className="subbar-hint">Drag on the active page to select area to keep:</span>
            <button type="button" className="button button-primary button-small" data-testid="apply-crop" disabled={!cropDraft} onClick={applyCrop}>
              <Check size={14} /> Apply crop
            </button>
            {selectedPage?.crop && (
              <button type="button" className="button button-ghost button-small" data-testid="reset-crop" onClick={resetCrop}>
                Reset crop
              </button>
            )}
          </div>
        )}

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

        {tool !== 'crop' && tool !== 'whiteout' && tool !== 'link' && (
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
            Hover &amp; click PDF text to mask &amp; replace visually (underlying stream remains selectable; use Redact PDF for permanent removal).
          </span>
        )}
        {tool === 'link' && !selectedAnnotation && (
          <span className="subbar-hint">
            Drag a box over any text or image to turn it into a clickable URL or page-jump link.
          </span>
        )}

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
            Mask &amp; overlay all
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

      {exceedsServerExportLimit && (
        <div className="editor-error" role="status">
          <ShieldAlert size={17} />
          <span>
            <strong>Browser Preview Mode ({pages.length} pages):</strong> Browser-native virtualized viewing supports up to{' '}
            {pdfSession?.policy.maxBrowserPages ?? 200} pages, while server-side export is currently limited to{' '}
            {exportMaxPages} pages. Use Split PDF first if you need to edit and save sections of {exportMaxPages} pages or fewer.
          </span>
        </div>
      )}

      {preflight?.hasDigitalSignature && (
        <div className="editor-error" role="status">
          <ShieldAlert size={17} />
          <span>
            <strong>Cryptographically Signed / Certified PDF (Read-Only View):</strong> Digital signature or DocMDP/FieldMDP restriction detected. Saving modifications is blocked so the document&apos;s cryptographic byte-range signature is never silently invalidated. (Visual electronic signatures add an image appearance only, whereas cryptographic digital signatures seal document bytes.)
          </span>
        </div>
      )}

      {!preflight?.hasDigitalSignature && preflight?.restrictions.canModify === false && (
        <div className="editor-error" role="status">
          <ShieldAlert size={17} />
          <span>
            <strong>Unsupported Protected PDF Structure:</strong>{' '}
            {preflight.restrictions.warnings[0] ?? 'This document structure cannot be safely modified in the editor.'}
          </span>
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
          <aside className="editor-sidebar" data-testid="editor-sidebar">
            <div className="sidebar-head">
              <span>Pages ({pages.length})</span>
              <button
                type="button"
                className="icon-button icon-button-small"
                disabled={exceedsServerExportLimit || preflight?.restrictions.canInsertBlankPages === false}
                onClick={() => insertBlankPageAt(pageIndex + 1)}
                title="Insert blank page"
              >
                <FilePlus2 size={15} />
              </button>
            </div>
            <div ref={setThumbScrollEl} className="page-thumbnails">
              {pages.map((page, index) => (
                <div
                  key={page.id}
                  draggable={!exceedsServerExportLimit && preflight?.restrictions.canReorderPages !== false}
                  className={`page-thumb${page.id === selectedPage?.id ? ' is-active' : ''}`}
                  data-testid={`page-thumb-${page.id}`}
                  data-page-id={page.id}
                  onDragStart={() => { dragIndex.current = index; }}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (dragIndex.current !== null) movePage(dragIndex.current, index);
                    dragIndex.current = null;
                  }}
                >
                  <LazyPageThumbnail
                    page={page}
                    pageNumber={index + 1}
                    pdfSession={pdfSession}
                    scrollContainer={thumbScrollEl}
                    onSelect={() => jumpToPage(page.id)}
                  />
                  <div className="thumb-meta">
                    <span>{index + 1}</span>
                    <button type="button" title="Rotate page 90°" onClick={() => rotatePageById(page.id)}>
                      <RotateCw size={12} />
                    </button>
                    <button
                      type="button"
                      title="Duplicate page"
                      disabled={exceedsServerExportLimit || preflight?.restrictions.canDuplicatePages === false}
                      onClick={() => duplicatePageById(page.id)}
                    >
                      <Copy size={12} />
                    </button>
                    <button
                      type="button"
                      title="Delete page"
                      disabled={pages.length === 1 || preflight?.restrictions.canDeletePages === false}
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

        <main ref={scrollStageRef} className="editor-main sejda-scroll-stage" data-testid="editor-stage">
          {busy ? (
            <div className="editor-loading"><Loader2 size={28} className="spin" /><p>Opening PDF in isolated browser worker…</p></div>
          ) : displayedPages.length > 0 ? (
            <div className="sejda-pages-stack">
              {scrollMode === 'scroll' && (
                <button
                  type="button"
                  className="sejda-insert-between"
                  disabled={exceedsServerExportLimit || preflight?.restrictions.canInsertBlankPages === false}
                  onClick={() => insertBlankPageAt(0)}
                >
                  <Plus size={13} /> Insert page here
                </button>
              )}

              {displayedPages.map((page) => {
                const realIdx = pages.findIndex((p) => p.id === page.id);
                const pageAnns = annotations.filter((a) => a.pageId === page.id);
                const winEntry = renderWindow.get(page.id);
                const isWithinRenderWindow = Boolean(winEntry?.inWindow);
                const renderPriority: RenderPriority = winEntry?.priority ?? 2;

                return (
                  <div
                    key={page.id}
                    data-page-id={page.id}
                    data-testid={`editor-page-${page.id}`}
                    ref={(el) => { pageRefs.current[page.id] = el; }}
                    className="sejda-page-unit"
                  >
                    <div className="sejda-page-topbar">
                      <span>Page {realIdx + 1} of {pages.length}</span>
                      <div className="sejda-page-quickbtns">
                        <button type="button" onClick={() => rotatePageById(page.id)} title="Rotate 90°">
                          <RotateCw size={13} /> Rotate
                        </button>
                        <button
                          type="button"
                          disabled={exceedsServerExportLimit || preflight?.restrictions.canDuplicatePages === false}
                          onClick={() => duplicatePageById(page.id)}
                          title="Duplicate page"
                        >
                          <Copy size={13} /> Duplicate
                        </button>
                        {pages.length > 1 && (
                          <button
                            type="button"
                            className="danger-text"
                            disabled={preflight?.restrictions.canDeletePages === false}
                            onClick={() => deletePageById(page.id)}
                            title="Delete page"
                          >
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
                      pdfSession={pdfSession}
                      isWithinRenderWindow={isWithinRenderWindow}
                      renderPriority={renderPriority}
                      stageWidthPx={stageWidthPx}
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
                      onCommitHistory={() => pushHistory()}
                      onCropDraft={setCropDraft}
                      onPlaceSignature={placeSignature}
                      onPageMetadataLoaded={handlePageMetadataLoaded}
                      onRenderComplete={handlePageRenderComplete}
                    />

                    {scrollMode === 'scroll' && (
                      <button
                        type="button"
                        className="sejda-insert-between"
                        disabled={exceedsServerExportLimit || preflight?.restrictions.canInsertBlankPages === false}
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
