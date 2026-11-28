import type { EditOperations, PageSpec, RenderedPage } from './editorTypes';

export async function renderEditorPages(
  file: File,
  pages?: PageSpec[],
  dpi = 110,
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
