import type { EditOperations, PageSpec, RenderedPage } from './editorTypes';

const CHUNK_SIZE = 30;

async function renderBatch(
  file: File,
  pages: PageSpec[] | undefined,
  dpi: number,
): Promise<RenderedPage[]> {
  const form = new FormData();
  form.append('file', file);
  form.append('dpi', String(dpi));
  if (pages?.length) form.append('pages', JSON.stringify(pages));

  const response = await fetch('/api/edit/render', { method: 'POST', body: form });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(payload?.error ?? 'Could not render this PDF.');
  }
  const body = (await response.json()) as { pages: RenderedPage[] };
  return body.pages;
}

export async function renderEditorPages(
  file: File,
  pages?: PageSpec[],
  dpi = 115,
): Promise<RenderedPage[]> {
  if (!pages || pages.length <= CHUNK_SIZE) {
    return renderBatch(file, pages, dpi);
  }
  const results: RenderedPage[] = [];
  for (let index = 0; index < pages.length; index += CHUNK_SIZE) {
    const batch = pages.slice(index, index + CHUNK_SIZE);
    const rendered = await renderBatch(file, batch, dpi);
    results.push(...rendered);
  }
  return results;
}

export async function applyEditorChanges(file: File, operations: EditOperations): Promise<Blob> {
  const form = new FormData();
  form.append('file', file);
  form.append('operations', JSON.stringify(operations));

  const response = await fetch('/api/edit/apply', { method: 'POST', body: form });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(payload?.error ?? 'Could not save your edits.');
  }
  return response.blob();
}

export function blankPageImage(width: number, height: number): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#ffffff"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}
