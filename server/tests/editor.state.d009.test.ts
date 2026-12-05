import { beforeAll, describe, expect, it } from 'vitest';

let mod: any;

const FULL: any = { x: 0, y: 0, width: 1, height: 1 };
const RESTRICTIONS: any = {
  canReorderPages: true,
  canDeletePages: true,
  canDuplicatePages: true,
  canInsertBlankPages: true,
};

function makePage(id: string, source: number | null = 0, overrides: Record<string, unknown> = {}): any {
  return {
    id,
    source,
    width: 800,
    height: 1134,
    pageWidthPt: 500,
    pageHeightPt: 709,
    fields: [],
    textBlocks: undefined,
    ...overrides,
  };
}

function makeObject(id: string, pageId = 'page-1', overrides: Record<string, unknown> = {}): any {
  return {
    id,
    pageId,
    type: 'highlight',
    x: 0.1,
    y: 0.2,
    width: 0.3,
    height: 0.1,
    color: '#facc15',
    ...overrides,
  };
}

function makeState(pages: any[] = [], objects: any[] = []) {
  const effectivePages = pages.length > 0 ? pages : [makePage('page-1'), makePage('page-2', 1)];
  return mod.createEditorDocumentState({
    sessionId: 'session-test',
    sourceSignature: 'fixture.pdf|2|123',
    pages: effectivePages,
    objects,
    restrictions: { ...RESTRICTIONS },
  });
}

beforeAll(async () => {
  const modulePath = '../../client/src/editorState';
  mod = await import(modulePath);
});

describe('Directive 009 canonical editor state', () => {
  it('creates a deterministic session with stable source page IDs', () => {
    const state = makeState();
    expect(state.pages.map((page: any) => page.id)).toEqual(['page-1', 'page-2']);
    expect(state.pages.map((page: any) => page.source)).toEqual([0, 1]);
    expect(state.selectedPageId).toBe('page-1');
    expect(state.revision).toBe(0);
  });

  it('keeps source mapping explicit for every page', () => {
    const state = makeState([makePage('page-1', 0), makePage('blank-a', null)]);
    expect(state.pages[1].source).toBeNull();
    expect(mod.toEditorExportOperations(state).pages[1]).toMatchObject({
      id: 'blank-a',
      source: null,
      width: 500,
      height: 709,
    });
  });

  it('adds an object through the command layer', () => {
    const state = makeState();
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'addObject',
      object: makeObject('obj-1'),
    });
    expect(result.changed).toBe(true);
    expect(result.state.objects).toHaveLength(1);
    expect(result.state.revision).toBe(1);
    expect(result.history.past).toHaveLength(1);
  });

  it('rejects an object attached to a missing page', () => {
    const state = makeState();
    expect(() =>
      mod.applyEditorCommand(state, mod.createEditorHistory(), {
        type: 'addObject',
        object: makeObject('obj-1', 'missing-page'),
      }),
    ).toThrow();
  });

  it('rejects duplicate object IDs', () => {
    const state = makeState([], [makeObject('obj-1')]);
    expect(() =>
      mod.applyEditorCommand(state, mod.createEditorHistory(), {
        type: 'addObject',
        object: makeObject('obj-1'),
      }),
    ).toThrow();
  });

  it('updates an object with history by default', () => {
    const state = makeState([], [makeObject('obj-1')]);
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'updateObject',
      objectId: 'obj-1',
      patch: { x: 0.5 },
    });
    expect(result.state.objects[0].x).toBe(0.5);
    expect(result.history.past).toHaveLength(1);
  });

  it('suppresses history for transient object updates', () => {
    const state = makeState([], [makeObject('obj-1')]);
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'updateObject',
      objectId: 'obj-1',
      patch: { x: 0.5 },
      recordHistory: false,
    });
    expect(result.state.objects[0].x).toBe(0.5);
    expect(result.history.past).toHaveLength(0);
  });

  it('deletes an object and clears its selection', () => {
    const state = makeState([], [makeObject('obj-1')]);
    state.selectedObjectId = 'obj-1';
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'deleteObject',
      objectId: 'obj-1',
    });
    expect(result.state.objects).toHaveLength(0);
    expect(result.state.selectedObjectId).toBeNull();
  });

  it('replaces objects atomically', () => {
    const state = makeState([], [makeObject('obj-1')]);
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'replaceObjects',
      objects: [makeObject('obj-2'), makeObject('obj-3')],
    });
    expect(result.state.objects.map((object: any) => object.id)).toEqual(['obj-2', 'obj-3']);
  });

  it('changes page selection without creating a history entry', () => {
    const state = makeState();
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'selectPage',
      pageId: 'page-2',
    });
    expect(result.state.selectedPageId).toBe('page-2');
    expect(result.history.past).toHaveLength(0);
    expect(result.state.revision).toBe(0);
  });

  it('changes object selection without creating a history entry', () => {
    const state = makeState([], [makeObject('obj-1')]);
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'selectObject',
      objectId: 'obj-1',
    });
    expect(result.state.selectedObjectId).toBe('obj-1');
    expect(result.history.past).toHaveLength(0);
  });

  it('composes nested crop rectangles with the canonical coordinates layer', () => {
    const result = mod.transformAnnotationsForPageCrop(
      [makeObject('obj-1')],
      'page-1',
      { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
      { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
    );
    expect(result[0]).toMatchObject({ x: -0.03333333333333332, y: 0.1, width: 0.4 });
  });

  it('applies crop geometry and transforms page objects', () => {
    const state = makeState([], [makeObject('obj-1')]);
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'cropPage',
      pageId: 'page-1',
      draftCrop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
      layout: { pageWidthPt: 250, pageHeightPt: 350 },
    });
    expect(result.state.pages[0].crop).toEqual({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 });
    expect(result.state.pages[0].pageWidthPt).toBe(250);
    expect(result.state.objects[0].x).toBeCloseTo(-0.3, 10);
    expect(result.state.objects[0].y).toBeCloseTo(-0.1, 10);
  });

  it('resets crop to full view and restores object coordinates', () => {
    const state = makeState([makePage('page-1', 0, { crop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 } })], [
      makeObject('obj-1', 'page-1', { x: 0.1, y: 0.3, width: 0.6, height: 0.2 }),
    ]);
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'cropPage',
      pageId: 'page-1',
      draftCrop: FULL,
      reset: true,
      layout: { pageWidthPt: 500, pageHeightPt: 709 },
    });
    expect(result.state.pages[0].crop).toBeUndefined();
    expect(result.state.objects[0]).toMatchObject({ x: 0.3, y: 0.4, width: 0.3, height: 0.1 });
  });

  it('rejects cropping blank pages', () => {
    const state = makeState([makePage('blank-a', null)]);
    expect(() =>
      mod.applyEditorCommand(state, mod.createEditorHistory(), {
        type: 'cropPage',
        pageId: 'blank-a',
        draftCrop: FULL,
        layout: { pageWidthPt: 500, pageHeightPt: 700 },
      }),
    ).toThrow();
  });

  it('rotates source page geometry and crop', () => {
    const state = makeState(
      [makePage('page-1', 0, { crop: { x: 0.1, y: 0.2, width: 0.6, height: 0.3 } })],
      [],
    );
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'rotatePage',
      pageId: 'page-1',
      rotation: 90,
      layout: { pageWidthPt: 709, pageHeightPt: 500 },
    });
    expect(result.state.pages[0].rotation).toBe(90);
    expect(result.state.pages[0].crop).toEqual({ x: 0.5, y: 0.1, width: 0.3, height: 0.6 });
  });

  it('rotates blank page width/height without a session dependency', () => {
    const state = makeState([makePage('blank-a', null)]);
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'rotatePage',
      pageId: 'blank-a',
      rotation: 90,
      layout: { pageWidthPt: 709, pageHeightPt: 500 },
    });
    expect(result.state.pages[0]).toMatchObject({
      width: 1134,
      height: 800,
      pageWidthPt: 709,
      pageHeightPt: 500,
      rotation: 90,
    });
  });

  it('rotates object coordinates with the canonical point transform', () => {
    const object = makeObject('obj-1', 'page-1', {
      type: 'symbol',
      x: 0.2,
      y: 0.3,
      symbol: 'dot',
      sizePt: 4,
      color: '#111827',
    });
    expect(mod.rotateAnnotation90CW(object)).toMatchObject({ x: 0.7, y: 0.2 });
  });

  it('blocks duplicate-page commands when restrictions disallow them', () => {
    const state = makeState();
    state.restrictions.canDuplicatePages = false;
    expect(() =>
      mod.applyEditorCommand(state, mod.createEditorHistory(), {
        type: 'duplicatePage',
        pageId: 'page-1',
        page: makePage('page-copy', 0),
        objects: [],
      }),
    ).toThrow();
  });

  it('duplicates a page and its objects with a distinct stable page ID', () => {
    const state = makeState(undefined, [makeObject('obj-1')]);
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'duplicatePage',
      pageId: 'page-1',
      page: makePage('page-1-copy', 0),
      objects: [makeObject('obj-1-copy', 'page-1-copy')],
    });
    expect(result.state.pages.map((page: any) => page.id)).toEqual(['page-1', 'page-1-copy', 'page-2']);
    expect(result.state.objects).toHaveLength(2);
    expect(result.state.selectedPageId).toBe('page-1-copy');
  });

  it('blocks delete-page commands when restrictions disallow them', () => {
    const state = makeState();
    state.restrictions.canDeletePages = false;
    expect(() =>
      mod.applyEditorCommand(state, mod.createEditorHistory(), { type: 'deletePage', pageId: 'page-1' }),
    ).toThrow();
  });

  it('deletes a page, removes its objects, and repairs selection', () => {
    const state = makeState([makePage('page-1'), makePage('page-2', 1)], [makeObject('obj-1')]);
    state.selectedPageId = 'page-1';
    state.selectedObjectId = 'obj-1';
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'deletePage',
      pageId: 'page-1',
    });
    expect(result.state.pages.map((page: any) => page.id)).toEqual(['page-2']);
    expect(result.state.objects).toHaveLength(0);
    expect(result.state.selectedPageId).toBe('page-2');
    expect(result.state.selectedObjectId).toBeNull();
  });

  it('refuses to delete the final page', () => {
    const state = makeState([makePage('page-1')]);
    expect(() =>
      mod.applyEditorCommand(state, mod.createEditorHistory(), { type: 'deletePage', pageId: 'page-1' }),
    ).toThrow();
  });

  it('blocks blank-page insertion when restrictions disallow it', () => {
    const state = makeState();
    state.restrictions.canInsertBlankPages = false;
    expect(() =>
      mod.applyEditorCommand(state, mod.createEditorHistory(), {
        type: 'insertPage',
        index: 0,
        page: makePage('blank-a', null),
      }),
    ).toThrow();
  });

  it('inserts a blank page at the requested index', () => {
    const state = makeState();
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'insertPage',
      index: 1,
      page: makePage('blank-a', null),
    });
    expect(result.state.pages.map((page: any) => page.id)).toEqual(['page-1', 'blank-a', 'page-2']);
    expect(result.state.selectedPageId).toBe('blank-a');
  });

  it('blocks page reorder when restrictions disallow it', () => {
    const state = makeState();
    state.restrictions.canReorderPages = false;
    expect(() =>
      mod.applyEditorCommand(state, mod.createEditorHistory(), { type: 'movePage', from: 0, to: 1 }),
    ).toThrow();
  });

  it('moves pages without changing page identity', () => {
    const state = makeState();
    const result = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'movePage',
      from: 0,
      to: 1,
    });
    expect(result.state.pages.map((page: any) => page.id)).toEqual(['page-2', 'page-1']);
    expect(result.state.pages.map((page: any) => page.source)).toEqual([1, 0]);
  });

  it('undoes an object addition with a deterministic sequence', () => {
    const state = makeState();
    const history = mod.createEditorHistory();
    const added = mod.applyEditorCommand(state, history, {
      type: 'addObject',
      object: makeObject('obj-1'),
    });
    const undone = mod.undoEditorCommand(added.state, added.history);
    expect(undone.state.objects).toHaveLength(0);
    expect(undone.state.revision).toBe(0);
    expect(undone.history.future).toHaveLength(1);
  });

  it('redoes an object addition with a deterministic sequence', () => {
    const state = makeState();
    const added = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'addObject',
      object: makeObject('obj-1'),
    });
    const undone = mod.undoEditorCommand(added.state, added.history);
    const redone = mod.redoEditorCommand(undone.state, undone.history);
    expect(redone.state.objects).toHaveLength(1);
    expect(redone.state.revision).toBe(1);
    expect(redone.history.future).toHaveLength(0);
  });

  it('undoes and redoes a structural page insertion', () => {
    const state = makeState();
    const inserted = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'insertPage',
      index: 0,
      page: makePage('blank-a', null),
    });
    const undone = mod.undoEditorCommand(inserted.state, inserted.history);
    expect(undone.state.pages.map((page: any) => page.id)).toEqual(['page-1', 'page-2']);
    const redone = mod.redoEditorCommand(undone.state, undone.history);
    expect(redone.state.pages.map((page: any) => page.id)).toEqual(['blank-a', 'page-1', 'page-2']);
  });

  it('undoes and redoes crop plus annotation transforms together', () => {
    const state = makeState([], [makeObject('obj-1')]);
    const cropped = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'cropPage',
      pageId: 'page-1',
      draftCrop: { x: 0.5, y: 0, width: 0.5, height: 1 },
      layout: { pageWidthPt: 250, pageHeightPt: 709 },
    });
    const undone = mod.undoEditorCommand(cropped.state, cropped.history);
    expect(undone.state.pages[0].crop).toBeUndefined();
    expect(undone.state.objects[0]).toMatchObject({ x: 0.1, width: 0.3 });
    const redone = mod.redoEditorCommand(undone.state, undone.history);
    expect(redone.state.pages[0].crop).toEqual({ x: 0.5, y: 0, width: 0.5, height: 1 });
    expect(redone.state.objects[0]).toMatchObject({ x: -0.8, width: 0.6 });
  });

  it('bounds undo history memory', () => {
    let state = makeState();
    let history = mod.createEditorHistory();
    for (let index = 0; index < 125; index += 1) {
      const result = mod.applyEditorCommand(state, history, {
        type: 'addObject',
        object: makeObject(`obj-${index}`),
      });
      state = result.state;
      history = result.history;
    }
    expect(history.past).toHaveLength(100);
    expect(history.past[0].state.objects).toHaveLength(25);
  });

  it('produces stable fingerprints for identical edit state', () => {
    const state = makeState([], [makeObject('obj-1')]);
    expect(mod.createEditorDocumentFingerprint(state)).toBe(
      mod.createEditorDocumentFingerprint(mod.cloneEditorDocumentState(state)),
    );
  });

  it('changes the fingerprint when edit content changes', () => {
    const state = makeState([], [makeObject('obj-1')]);
    const before = mod.createEditorDocumentFingerprint(state);
    const after = mod.createEditorDocumentFingerprint({
      ...state,
      objects: [{ ...state.objects[0], x: 0.9 }],
    });
    expect(after).not.toBe(before);
  });

  it('does not change the fingerprint when only selection changes', () => {
    const state = makeState([], [makeObject('obj-1')]);
    const before = mod.createEditorDocumentFingerprint(state);
    const after = mod.createEditorDocumentFingerprint({ ...state, selectedObjectId: 'obj-1' });
    expect(after).toBe(before);
  });

  it('keeps document snapshots free of engine session state', () => {
    const state = makeState();
    (state as any).pdfSession = { worker: 'live' };
    const snapshot = mod.createEditorSnapshot(state);
    expect(Object.keys(snapshot)).not.toContain('pdfSession');
    expect(snapshot.pages).not.toBe(state.pages);
  });

  it('deep-clones object state so snapshot mutation cannot leak', () => {
    const state = makeState([], [makeObject('obj-1', 'page-1', { type: 'pen', points: [{ x: 0.1, y: 0.2 }] })]);
    const snapshot = mod.createEditorSnapshot(state);
    snapshot.objects[0].points[0].x = 0.9;
    expect(state.objects[0].points[0].x).toBe(0.1);
  });

  it('creates deterministic unique entity IDs', () => {
    const factory = mod.createEditorIdFactory('fixture.pdf|2|123');
    expect(factory.next()).toBe('a-fixturepdf2123-1');
    expect(factory.next('page')).toBe('page-fixturepdf2123-2');
  });

  it('preserves session identity and restrictions across undo', () => {
    const state = makeState();
    const added = mod.applyEditorCommand(state, mod.createEditorHistory(), {
      type: 'addObject',
      object: makeObject('obj-1'),
    });
    const undone = mod.undoEditorCommand(added.state, added.history);
    expect(undone.state.sessionId).toBe('session-test');
    expect(undone.state.sourceSignature).toBe('fixture.pdf|2|123');
    expect(undone.state.restrictions).toEqual(RESTRICTIONS);
  });

  it('supports a complete load, edit, undo, redo, export transition', () => {
    const loaded = makeState([makePage('page-1'), makePage('page-2', 1)]);
    const added = mod.applyEditorCommand(loaded, mod.createEditorHistory(), {
      type: 'addObject',
      object: makeObject('obj-1'),
    });
    const rotated = mod.applyEditorCommand(added.state, added.history, {
      type: 'rotatePage',
      pageId: 'page-2',
      rotation: 90,
      layout: { pageWidthPt: 709, pageHeightPt: 500 },
    });
    const undone = mod.undoEditorCommand(rotated.state, rotated.history);
    expect(undone.state.objects).toHaveLength(1);
    expect(undone.state.pages[1].rotation).toBeUndefined();
    const redone = mod.redoEditorCommand(undone.state, undone.history);
    const operations = mod.toEditorExportOperations(redone.state);
    expect(operations.annotations).toHaveLength(1);
    expect(operations.annotations[0]).not.toHaveProperty('id');
    expect(operations.pages[1].rotation).toBe(90);
  });
});
