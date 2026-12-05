import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const repoRoot = path.resolve(__dirname, '../..');
const sourcePath = path.join(repoRoot, 'client/src/editorState.ts');
const compiledPath = path.join(repoRoot, 'client/.tmp-editorState.d009a.test.mjs');
let mod: any;

const require = createRequire(__filename);

beforeAll(async () => {
  const esbuild = require('esbuild') as typeof import('esbuild');
  await esbuild.build({
    entryPoints: [sourcePath],
    outfile: compiledPath,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    logLevel: 'silent',
  });
  mod = await import(pathToFileURL(compiledPath).href);
}, 60000);

afterAll(async () => {
  if (existsSync(compiledPath)) {
    await import('node:fs/promises').then((fs) => fs.unlink(compiledPath).catch(() => {}));
  }
});

const FULL: any = { x: 0, y: 0, width: 1, height: 1 };

function page(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    source: 0,
    width: 800,
    height: 1134,
    pageWidthPt: 500,
    pageHeightPt: 709,
    fields: [],
    textBlocks: undefined,
    ...overrides,
  };
}

function state(pages: any[], objects: any[] = []) {
  return mod.createEditorDocumentState({
    sessionId: 's',
    sourceSignature: 'f|1|1',
    pages,
    objects,
    restrictions: {
      canReorderPages: true,
      canDeletePages: true,
      canDuplicatePages: true,
      canInsertBlankPages: true,
    },
  });
}

describe('D009A editorState regression coverage', () => {
  it('preserves highlight identity through history, reorder, and export object mapping', () => {
    const initial = state([page('page-1', { source: 0 }), page('page-2', { source: 1 })], [
      { id: 'h1', pageId: 'page-1', type: 'highlight', x: 0.1, y: 0.1, width: 0.2, height: 0.05, color: '#facc15' },
    ]);
    let history = mod.createEditorHistory();
    const moved = mod.applyEditorCommand(initial, history, {
      type: 'updateObject',
      objectId: 'h1',
      patch: { x: 0.2, y: 0.2 },
    });
    history = moved.history;
    const undo = mod.undoEditorCommand(moved.state, history);
    history = undo.history;
    const redo = mod.redoEditorCommand(undo.state, history);
    history = redo.history;
    const reordered = mod.applyEditorCommand(redo.state, history, {
      type: 'movePage',
      from: 0,
      to: 1,
    });

    const highlight = reordered.state.objects.find((o: any) => o.type === 'highlight');
    expect(highlight.id).toBe('h1');
    expect(highlight.pageId).toBe('page-1');
    expect(reordered.state.pages.map((p: any) => p.id)).toEqual(['page-2', 'page-1']);

    const ops = mod.toEditorExportOperations(reordered.state);
    const exportedHighlight = ops.annotations.find((a: any) => a.type === 'highlight');
    expect(exportedHighlight.id).toBeUndefined();
    expect(exportedHighlight.pageId).toBe('page-1');
  });

  it('restores crop geometry and page dimensions on undo/redo', () => {
    const initial = state([page('page-1', { source: 0 })]);
    let history = mod.createEditorHistory();
    const cropped = mod.applyEditorCommand(initial, history, {
      type: 'cropPage',
      pageId: 'page-1',
      draftCrop: { x: 0.1, y: 0.1, width: 0.8, height: 0.4 },
      layout: { pageWidthPt: 400, pageHeightPt: 284 },
    });
    history = cropped.history;
    expect(cropped.state.pages[0].crop).toEqual({ x: 0.1, y: 0.1, width: 0.8, height: 0.4 });
    expect(cropped.state.pages[0].pageWidthPt).toBe(400);
    expect(cropped.state.pages[0].pageHeightPt).toBe(284);

    const undo = mod.undoEditorCommand(cropped.state, history);
    expect(undo.state.pages[0].crop).toBeUndefined();
    expect(undo.state.pages[0].pageWidthPt).toBe(500);
    expect(undo.state.pages[0].pageHeightPt).toBe(709);

    const redo = mod.redoEditorCommand(undo.state, undo.history);
    expect(redo.state.pages[0].crop).toEqual({ x: 0.1, y: 0.1, width: 0.8, height: 0.4 });
    expect(redo.state.pages[0].pageWidthPt).toBe(400);
    expect(redo.state.pages[0].pageHeightPt).toBe(284);
  });

  it('keeps logical page identity stable after reorder for virtualized targeting', () => {
    const initial = state([
      page('page-1', { source: 0 }),
      page('page-2', { source: 1 }),
      page('page-3', { source: 2 }),
    ]);
    const result = mod.applyEditorCommand(initial, mod.createEditorHistory(), {
      type: 'movePage',
      from: 2,
      to: 0,
    });
    expect(result.state.pages.map((p: any) => p.id)).toEqual(['page-3', 'page-1', 'page-2']);
    expect(result.state.pages.map((p: any) => p.source)).toEqual([2, 0, 1]);
    const target = result.state.pages.find((p: any) => p.id === 'page-1');
    expect(target?.source).toBe(0);
  });

  it('transforms crop back to full when reset crop is undone/redone through command path', () => {
    const initial = state([
      page('page-1', { source: 0, crop: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 } }),
    ], [
      { id: 'r1', pageId: 'page-1', type: 'rect', x: 0.2, y: 0.2, width: 0.2, height: 0.2, color: '#000' },
    ]);
    let history = mod.createEditorHistory();
    const reset = mod.applyEditorCommand(initial, history, {
      type: 'cropPage',
      pageId: 'page-1',
      draftCrop: FULL,
      layout: { pageWidthPt: 500, pageHeightPt: 709 },
      reset: true,
    });
    history = reset.history;
    expect(reset.state.pages[0].crop).toBeUndefined();
    expect(reset.state.objects[0].x).toBeCloseTo(0.2, 5);

    const undo = mod.undoEditorCommand(reset.state, history);
    expect(undo.state.pages[0].crop).toEqual({ x: 0.1, y: 0.1, width: 0.5, height: 0.5 });
    expect(undo.state.objects[0].x).toBeCloseTo(0.2, 5);
  });
});
