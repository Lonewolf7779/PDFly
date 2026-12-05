import type { Annotation, Crop, DocumentPreflightRestrictions, RenderedPage } from './editorTypes';
import {
  composeViewCrops,
  parseSupportedRotation,
  rotateViewPoint90CW,
  rotateViewRect90CW,
} from './pdf/coordinates';

export type EditorRestrictions = Partial<
  Pick<
    DocumentPreflightRestrictions,
    'canReorderPages' | 'canDeletePages' | 'canDuplicatePages' | 'canInsertBlankPages'
  >
>;

export type EditorDocumentState = {
  sessionId: string;
  sourceSignature: string;
  pages: RenderedPage[];
  objects: Annotation[];
  selectedPageId: string | null;
  selectedObjectId: string | null;
  restrictions: EditorRestrictions;
  revision: number;
};

export type EditorHistoryEntry = {
  label: string;
  state: EditorDocumentState;
};

export type EditorHistory = {
  past: EditorHistoryEntry[];
  future: EditorHistoryEntry[];
};

export type EditorCommand =
  | { type: 'selectPage'; pageId: string | null }
  | { type: 'selectObject'; objectId: string | null }
  | { type: 'addObject'; object: Annotation }
  | { type: 'replaceObjects'; objects: Annotation[] }
  | { type: 'updateObject'; objectId: string; patch: Record<string, unknown>; recordHistory?: boolean }
  | { type: 'deleteObject'; objectId: string }
  | {
      type: 'cropPage';
      pageId: string;
      draftCrop: Crop | null;
      layout: { pageWidthPt: number; pageHeightPt: number };
      reset?: boolean;
    }
  | {
      type: 'rotatePage';
      pageId: string;
      rotation: number;
      layout: { pageWidthPt: number; pageHeightPt: number };
    }
  | { type: 'duplicatePage'; pageId: string; page: RenderedPage; objects: Annotation[] }
  | { type: 'deletePage'; pageId: string }
  | { type: 'insertPage'; index: number; page: RenderedPage }
  | { type: 'movePage'; from: number; to: number };

export type EditorCommandResult = {
  state: EditorDocumentState;
  history: EditorHistory;
  changed: boolean;
};

export const EDITOR_HISTORY_LIMIT = 100;

export class EditorStateError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'EditorStateError';
    this.code = code;
  }
}

function cloneCrop(crop: Crop | undefined): Crop | undefined {
  return crop ? { ...crop } : undefined;
}

function cloneAnnotation(annotation: Annotation): Annotation {
  if (annotation.type === 'pen') {
    return { ...annotation, points: annotation.points.map((point) => ({ ...point })) };
  }
  if (annotation.type === 'text' && annotation.mask) {
    return { ...annotation, mask: { ...annotation.mask } };
  }
  return { ...annotation };
}

function clonePage(page: RenderedPage): RenderedPage {
  return {
    ...page,
    crop: cloneCrop(page.crop),
    fields: page.fields.map((field) => ({ ...field })),
    textBlocks: page.textBlocks?.map((block) => ({ ...block })),
  };
}

export function cloneEditorDocumentState(state: EditorDocumentState): EditorDocumentState {
  return {
    sessionId: state.sessionId,
    sourceSignature: state.sourceSignature,
    pages: state.pages.map(clonePage),
    objects: state.objects.map(cloneAnnotation),
    selectedPageId: state.selectedPageId,
    selectedObjectId: state.selectedObjectId,
    restrictions: { ...state.restrictions },
    revision: state.revision,
  };
}

export function createEditorDocumentState(params: {
  sessionId: string;
  sourceSignature: string;
  pages?: RenderedPage[];
  objects?: Annotation[];
  restrictions?: EditorRestrictions;
  selectedPageId?: string | null;
  revision?: number;
}): EditorDocumentState {
  const pages = (params.pages ?? []).map(clonePage);
  const objects = (params.objects ?? []).map(cloneAnnotation);
  return {
    sessionId: params.sessionId,
    sourceSignature: params.sourceSignature,
    pages,
    objects,
    selectedPageId: params.selectedPageId ?? pages[0]?.id ?? null,
    selectedObjectId: null,
    restrictions: { ...(params.restrictions ?? {}) },
    revision: params.revision ?? 0,
  };
}

export function createEditorSnapshot(state: EditorDocumentState): EditorDocumentState {
  return cloneEditorDocumentState(state);
}

export function createEditorHistory(): EditorHistory {
  return { past: [], future: [] };
}

export function pushEditorHistory(
  history: EditorHistory,
  snapshot: EditorDocumentState,
  label = 'edit',
): EditorHistory {
  return {
    past: [...history.past.slice(-(EDITOR_HISTORY_LIMIT - 1)), { label, state: createEditorSnapshot(snapshot) }],
    future: [],
  };
}

function restoreSnapshot(state: EditorDocumentState, snapshot: EditorDocumentState): EditorDocumentState {
  return {
    sessionId: state.sessionId,
    sourceSignature: state.sourceSignature,
    pages: snapshot.pages.map(clonePage),
    objects: snapshot.objects.map(cloneAnnotation),
    selectedPageId: snapshot.selectedPageId,
    selectedObjectId: snapshot.selectedObjectId,
    restrictions: { ...snapshot.restrictions },
    revision: snapshot.revision,
  };
}

export function undoEditorCommand(
  state: EditorDocumentState,
  history: EditorHistory,
): EditorCommandResult {
  if (history.past.length === 0) return { state, history, changed: false };
  const previous = history.past[history.past.length - 1];
  return {
    state: restoreSnapshot(state, previous.state),
    history: {
      past: history.past.slice(0, -1),
      future: [
        { label: previous.label, state: createEditorSnapshot(state) },
        ...history.future.slice(0, EDITOR_HISTORY_LIMIT - 1),
      ],
    },
    changed: true,
  };
}

export function redoEditorCommand(
  state: EditorDocumentState,
  history: EditorHistory,
): EditorCommandResult {
  if (history.future.length === 0) return { state, history, changed: false };
  const next = history.future[0];
  return {
    state: restoreSnapshot(state, next.state),
    history: {
      past: [
        ...history.past.slice(-(EDITOR_HISTORY_LIMIT - 1)),
        { label: next.label, state: createEditorSnapshot(state) },
      ],
      future: history.future.slice(1),
    },
    changed: true,
  };
}

function requirePage(state: EditorDocumentState, pageId: string): number {
  const index = state.pages.findIndex((page) => page.id === pageId);
  if (index < 0) {
    throw new EditorStateError('UNKNOWN_PAGE', `Page ${pageId} is not part of this editing session.`);
  }
  return index;
}

function requireRestriction(state: EditorDocumentState, key: keyof EditorRestrictions): void {
  if (state.restrictions[key] === false) {
    throw new EditorStateError('RESTRICTED', `${key} is disabled for this document.`);
  }
}

function unchanged(state: EditorDocumentState, history: EditorHistory): EditorCommandResult {
  return { state, history, changed: false };
}

function commit(
  state: EditorDocumentState,
  history: EditorHistory,
  next: EditorDocumentState,
  label: string,
  recordHistory = true,
): EditorCommandResult {
  const committed: EditorDocumentState = { ...next, revision: state.revision + 1 };
  return {
    state: committed,
    history: recordHistory ? pushEditorHistory(history, state, label) : history,
    changed: true,
  };
}

function cropPoint(point: { x: number; y: number }, from: Crop, to: Crop): { x: number; y: number } {
  return {
    x: (from.x + point.x * from.width - to.x) / to.width,
    y: (from.y + point.y * from.height - to.y) / to.height,
  };
}

function cropSize(size: number, from: Crop, to: Crop): number {
  return (size * from.width) / to.width;
}

function cropHeight(size: number, from: Crop, to: Crop): number {
  return (size * from.height) / to.height;
}

export function transformAnnotationForCrop(annotation: Annotation, from: Crop, to: Crop): Annotation {
  if (annotation.type === 'pen') {
    return { ...annotation, points: annotation.points.map((point) => cropPoint(point, from, to)) };
  }
  if (annotation.type === 'arrow' || annotation.type === 'line') {
    const start = cropPoint({ x: annotation.x1, y: annotation.y1 }, from, to);
    const end = cropPoint({ x: annotation.x2, y: annotation.y2 }, from, to);
    return { ...annotation, x1: start.x, y1: start.y, x2: end.x, y2: end.y };
  }
  if (annotation.type === 'symbol') {
    return { ...annotation, ...cropPoint({ x: annotation.x, y: annotation.y }, from, to) };
  }
  if (annotation.type === 'text') {
    const point = cropPoint({ x: annotation.x, y: annotation.y }, from, to);
    const mask = annotation.mask
      ? {
          ...cropPoint({ x: annotation.mask.x, y: annotation.mask.y }, from, to),
          width: cropSize(annotation.mask.width, from, to),
          height: cropHeight(annotation.mask.height, from, to),
        }
      : undefined;
    return { ...annotation, x: point.x, y: point.y, ...(mask ? { mask } : {}) };
  }
  return {
    ...annotation,
    ...cropPoint({ x: annotation.x, y: annotation.y }, from, to),
    width: cropSize(annotation.width, from, to),
    height: cropHeight(annotation.height, from, to),
  };
}

export function transformAnnotationsForPageCrop(
  objects: Annotation[],
  pageId: string,
  from: Crop,
  to: Crop,
): Annotation[] {
  return objects.map((object) =>
    object.pageId === pageId ? transformAnnotationForCrop(object, from, to) : object,
  );
}

export function rotateAnnotation90CW(annotation: Annotation): Annotation {
  if (annotation.type === 'pen') {
    return { ...annotation, points: annotation.points.map((point) => rotateViewPoint90CW(point)) };
  }
  if (annotation.type === 'arrow' || annotation.type === 'line') {
    const start = rotateViewPoint90CW({ x: annotation.x1, y: annotation.y1 });
    const end = rotateViewPoint90CW({ x: annotation.x2, y: annotation.y2 });
    return { ...annotation, x1: start.x, y1: start.y, x2: end.x, y2: end.y };
  }
  if (annotation.type === 'symbol') {
    const point = rotateViewPoint90CW({ x: annotation.x, y: annotation.y });
    return { ...annotation, x: point.x, y: point.y };
  }
  if (annotation.type === 'text') {
    const point = rotateViewPoint90CW({ x: annotation.x, y: annotation.y });
    const mask = annotation.mask ? rotateViewRect90CW(annotation.mask) : undefined;
    return { ...annotation, x: point.x, y: point.y, ...(mask ? { mask } : {}) };
  }
  return {
    ...annotation,
    ...rotateViewRect90CW({
      x: annotation.x,
      y: annotation.y,
      width: annotation.width,
      height: annotation.height,
    }),
  };
}

export function rotateAnnotationsForPage(objects: Annotation[], pageId: string): Annotation[] {
  return objects.map((object) =>
    object.pageId === pageId ? rotateAnnotation90CW(object) : object,
  );
}

export function applyEditorCommand(
  state: EditorDocumentState,
  history: EditorHistory,
  command: EditorCommand,
): EditorCommandResult {
  switch (command.type) {
    case 'selectPage': {
      if (command.pageId !== null) requirePage(state, command.pageId);
      if (state.selectedPageId === command.pageId) return unchanged(state, history);
      return { state: { ...state, selectedPageId: command.pageId }, history, changed: true };
    }
    case 'selectObject': {
      if (command.objectId !== null && !state.objects.some((object) => object.id === command.objectId)) {
        throw new EditorStateError('UNKNOWN_OBJECT', `Object ${command.objectId} does not exist.`);
      }
      if (state.selectedObjectId === command.objectId) return unchanged(state, history);
      return { state: { ...state, selectedObjectId: command.objectId }, history, changed: true };
    }
    case 'addObject': {
      requirePage(state, command.object.pageId);
      if (state.objects.some((object) => object.id === command.object.id)) {
        throw new EditorStateError('DUPLICATE_OBJECT', `Object ${command.object.id} already exists.`);
      }
      return commit(
        state,
        history,
        { ...state, objects: [...state.objects, cloneAnnotation(command.object)] },
        `add-${command.object.type}`,
      );
    }
    case 'replaceObjects': {
      for (const object of command.objects) requirePage(state, object.pageId);
      return commit(
        state,
        history,
        { ...state, objects: command.objects.map(cloneAnnotation) },
        'replace-objects',
      );
    }
    case 'updateObject': {
      const index = state.objects.findIndex((object) => object.id === command.objectId);
      if (index < 0) {
        throw new EditorStateError('UNKNOWN_OBJECT', `Object ${command.objectId} does not exist.`);
      }
      if (typeof command.patch.pageId === 'string') requirePage(state, command.patch.pageId);
      const objects = state.objects.slice();
      objects[index] = { ...objects[index], ...command.patch } as Annotation;
      return commit(
        state,
        history,
        { ...state, objects },
        `update-${objects[index].type}`,
        command.recordHistory !== false,
      );
    }
    case 'deleteObject': {
      const objects = state.objects.filter((object) => object.id !== command.objectId);
      if (objects.length === state.objects.length) {
        throw new EditorStateError('UNKNOWN_OBJECT', `Object ${command.objectId} does not exist.`);
      }
      return commit(
        state,
        history,
        {
          ...state,
          objects,
          selectedObjectId:
            state.selectedObjectId === command.objectId ? null : state.selectedObjectId,
        },
        'delete-object',
      );
    }
    case 'cropPage': {
      const index = requirePage(state, command.pageId);
      const page = state.pages[index];
      if (page.source === null) {
        throw new EditorStateError('BLANK_PAGE_CROP', 'Blank pages cannot be cropped.');
      }
      const from = page.crop ?? { x: 0, y: 0, width: 1, height: 1 };
      const crop = command.reset
        ? undefined
        : composeViewCrops(page.crop, command.draftCrop ?? { x: 0, y: 0, width: 1, height: 1 });
      const to = crop ?? { x: 0, y: 0, width: 1, height: 1 };
      const pages = state.pages.slice();
      pages[index] = {
        ...page,
        crop,
        pageWidthPt: command.layout.pageWidthPt,
        pageHeightPt: command.layout.pageHeightPt,
        width: Math.max(1, Math.round(command.layout.pageWidthPt * 1.6)),
        height: Math.max(1, Math.round(command.layout.pageHeightPt * 1.6)),
        textBlocks: undefined,
      };
      return commit(
        state,
        history,
        {
          ...state,
          pages,
          objects: transformAnnotationsForPageCrop(state.objects, command.pageId, from, to),
        },
        command.reset ? 'reset-crop' : 'apply-crop',
      );
    }
    case 'rotatePage': {
      const index = requirePage(state, command.pageId);
      const page = state.pages[index];
      const rotation = parseSupportedRotation(command.rotation);
      const nextRotation = (((page.rotation ?? 0) + rotation) % 360) as 0 | 90 | 180 | 270;
      const nextCrop = page.crop ? rotateViewRect90CW(page.crop) : undefined;
      const pages = state.pages.slice();
      if (page.source === null) {
        pages[index] = {
          ...page,
          width: page.height,
          height: page.width,
          pageWidthPt: page.pageHeightPt,
          pageHeightPt: page.pageWidthPt,
          rotation: nextRotation,
        };
      } else {
        pages[index] = {
          ...page,
          rotation: nextRotation,
          crop: nextCrop,
          pageWidthPt: command.layout.pageWidthPt,
          pageHeightPt: command.layout.pageHeightPt,
          width: Math.max(1, Math.round(command.layout.pageWidthPt * 1.6)),
          height: Math.max(1, Math.round(command.layout.pageHeightPt * 1.6)),
          textBlocks: undefined,
        };
      }
      return commit(
        state,
        history,
        {
          ...state,
          pages,
          objects: rotateAnnotationsForPage(state.objects, command.pageId),
        },
        'rotate-page',
      );
    }
    case 'duplicatePage': {
      requireRestriction(state, 'canDuplicatePages');
      const index = requirePage(state, command.pageId);
      const insertion = index + 1;
      const pages = state.pages.slice();
      pages.splice(insertion, 0, clonePage(command.page));
      for (const object of command.objects) requirePage({ ...state, pages }, object.pageId);
      return commit(
        state,
        history,
        {
          ...state,
          pages,
          objects: [...state.objects, ...command.objects.map(cloneAnnotation)],
          selectedPageId: command.page.id,
        },
        'duplicate-page',
      );
    }
    case 'deletePage': {
      requireRestriction(state, 'canDeletePages');
      const index = requirePage(state, command.pageId);
      if (state.pages.length <= 1) {
        throw new EditorStateError('LAST_PAGE', 'The document must keep at least one page.');
      }
      const pages = state.pages.filter((page) => page.id !== command.pageId);
      return commit(
        state,
        history,
        {
          ...state,
          pages,
          objects: state.objects.filter((object) => object.pageId !== command.pageId),
          selectedPageId:
            state.selectedPageId === command.pageId
              ? pages[Math.max(0, index - 1)].id
              : state.selectedPageId,
          selectedObjectId: null,
        },
        'delete-page',
      );
    }
    case 'insertPage': {
      requireRestriction(state, 'canInsertBlankPages');
      if (command.index < 0 || command.index > state.pages.length) {
        throw new EditorStateError('INVALID_INSERT_INDEX', 'Insertion index is outside the document.');
      }
      const pages = state.pages.slice();
      pages.splice(command.index, 0, clonePage(command.page));
      return commit(
        state,
        history,
        { ...state, pages, selectedPageId: command.page.id },
        'insert-page',
      );
    }
    case 'movePage': {
      requireRestriction(state, 'canReorderPages');
      if (
        command.from < 0 ||
        command.from >= state.pages.length ||
        command.to < 0 ||
        command.to >= state.pages.length ||
        command.from === command.to
      ) {
        throw new EditorStateError('INVALID_MOVE', 'Page move indices are invalid.');
      }
      const pages = state.pages.slice();
      const [moved] = pages.splice(command.from, 1);
      pages.splice(command.to, 0, moved);
      return commit(state, history, { ...state, pages }, 'move-page');
    }
  }
}

export function createEditorIdFactory(sourceSignature: string): { next: (prefix?: string) => string } {
  const cleanSignature = sourceSignature.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'doc';
  let counter = 0;
  return {
    next(prefix = 'a') {
      counter += 1;
      return `${prefix}-${cleanSignature}-${counter.toString(36)}`;
    },
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function createEditorDocumentFingerprint(state: EditorDocumentState): string {
  const projection = {
    sessionId: state.sessionId,
    sourceSignature: state.sourceSignature,
    pages: state.pages.map((page) => ({
      id: page.id,
      source: page.source,
      width: page.width,
      height: page.height,
      pageWidthPt: page.pageWidthPt,
      pageHeightPt: page.pageHeightPt,
      crop: page.crop,
      rotation: page.rotation ?? 0,
    })),
    objects: state.objects,
  };
  return fnv1a(stableStringify(projection));
}

export function toEditorExportOperations(state: EditorDocumentState): {
  pages: Array<Record<string, unknown>>;
  annotations: Array<Record<string, unknown>>;
} {
  return {
    pages: state.pages.map((page) => {
      const spec: Record<string, unknown> = { id: page.id, source: page.source };
      if (page.source === null) {
        spec.width = page.pageWidthPt;
        spec.height = page.pageHeightPt;
        spec.rotation = page.rotation ?? 0;
        return spec;
      }
      if (page.crop) spec.crop = { ...page.crop };
      if (page.rotation) spec.rotation = page.rotation;
      return spec;
    }),
    annotations: state.objects.map((object) => {
      const copy: Record<string, unknown> = { ...object };
      delete copy.id;
      delete copy.name;
      return copy;
    }),
  };
}
