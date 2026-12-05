import type { DocumentPreflight, EditOperations } from './editorTypes';

export type EditorNetworkTelemetry = {
  renderRequests: number;
  preflightRequests: number;
  applyRequests: number;
  bytesUploaded: number;
  bytesDownloaded: number;
};

const networkTelemetry: EditorNetworkTelemetry = {
  renderRequests: 0,
  preflightRequests: 0,
  applyRequests: 0,
  bytesUploaded: 0,
  bytesDownloaded: 0,
};

export function getEditorNetworkTelemetry(): EditorNetworkTelemetry {
  return { ...networkTelemetry };
}

export function resetEditorNetworkTelemetry(): void {
  networkTelemetry.renderRequests = 0;
  networkTelemetry.preflightRequests = 0;
  networkTelemetry.applyRequests = 0;
  networkTelemetry.bytesUploaded = 0;
  networkTelemetry.bytesDownloaded = 0;
}

export async function preflightEditorDocument(file: File): Promise<DocumentPreflight> {
  const form = new FormData();
  form.append('file', file);
  networkTelemetry.preflightRequests += 1;
  networkTelemetry.bytesUploaded += file.size;

  const response = await fetch('/api/edit/preflight', {
    method: 'POST',
    credentials: 'same-origin',
    body: form,
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(payload?.error ?? 'Could not inspect PDF document integrity.');
  }
  const rawText = await response.text();
  networkTelemetry.bytesDownloaded += rawText.length;
  const body = JSON.parse(rawText) as { preflight: DocumentPreflight };
  return body.preflight;
}

export async function applyEditorChanges(file: File, operations: EditOperations): Promise<Blob> {
  const opsJson = JSON.stringify(operations);
  const form = new FormData();
  form.append('file', file);
  form.append('operations', opsJson);
  networkTelemetry.applyRequests += 1;
  networkTelemetry.bytesUploaded += file.size + opsJson.length;

  const response = await fetch('/api/edit/apply', {
    method: 'POST',
    credentials: 'same-origin',
    body: form,
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(payload?.error ?? 'Could not save your edits.');
  }
  const blob = await response.blob();
  networkTelemetry.bytesDownloaded += blob.size;
  return blob;
}
