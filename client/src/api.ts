import { getSessionToken } from './authApi';
import type { JobStage, ProcessResult, ToolConfig, ToolOptions } from './types';

const POLL_INTERVAL_MS = 800;
const JOB_TIMEOUT_MS = 5 * 60 * 1000;

type JobStatus = 'queued' | 'processing' | 'completed' | 'failed';

type JobResponse = {
  id: string;
  status: JobStatus;
  output?: { name: string; mime: string; size: number; downloadUrl: string };
  error?: { message: string; code: string };
};

type CreateJobResponse = {
  job: JobResponse;
  ownerToken: string;
};

function filenameFromHeader(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (utf8?.[1]) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      return utf8[1];
    }
  }
  const plain = /filename="([^"]+)"/i.exec(header);
  return plain?.[1] ?? fallback;
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  const payload = (await response.json().catch(() => null)) as { error?: string } | null;
  return payload?.error ?? fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function processFiles(
  tool: ToolConfig,
  files: File[],
  options: ToolOptions,
  onStage?: (stage: JobStage) => void,
): Promise<ProcessResult> {
  onStage?.('uploading');
  const form = new FormData();
  form.append('tool', tool.id);
  files.forEach((file) => form.append('files', file));
  Object.entries(options).forEach(([key, value]) => {
    if (value !== undefined && value !== '') form.append(key, String(value));
  });

  const sessionToken = getSessionToken();
  const create = await fetch('/api/jobs', {
    method: 'POST',
    credentials: 'same-origin',
    body: form,
    headers: sessionToken ? { Authorization: `Bearer ${sessionToken}` } : undefined,
  });
  if (!create.ok) {
    throw new Error(await errorMessage(create, `Request failed (${create.status}). Please try again.`));
  }

  const created = (await create.json()) as CreateJobResponse;
  if (!created.job?.id || !created.ownerToken) {
    throw new Error('The server returned an invalid job. Please try again.');
  }

  onStage?.('queued');
  const started = Date.now();
  let outputName = tool.outputName;

  while (Date.now() - started < JOB_TIMEOUT_MS) {
    const statusResponse = await fetch(`/api/jobs/${created.job.id}`, {
      credentials: 'same-origin',
      headers: {
        'x-job-token': created.ownerToken,
        ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
      },
      cache: 'no-store',
    });
    if (!statusResponse.ok) {
      if (statusResponse.status === 404) {
        throw new Error('This job expired before it finished. Please try again.');
      }
      throw new Error(
        await errorMessage(statusResponse, `Status check failed (${statusResponse.status}).`),
      );
    }

    const job = (await statusResponse.json()) as JobResponse;
    if (job.status === 'processing') {
      onStage?.('processing');
    }
    if (job.status === 'failed') {
      throw new Error(job.error?.message ?? 'Processing failed. Please try again.');
    }
    if (job.status === 'completed') {
      onStage?.('downloading');
      outputName = job.output?.name ?? outputName;
      const download = await fetch(`/api/jobs/${created.job.id}/download`, {
        credentials: 'same-origin',
        headers: {
          'x-job-token': created.ownerToken,
          ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
        },
        cache: 'no-store',
      });
      if (!download.ok) {
        throw new Error(
          await errorMessage(download, `Download failed (${download.status}). Please try again.`),
        );
      }
      return {
        blob: await download.blob(),
        filename: filenameFromHeader(download.headers.get('content-disposition'), outputName),
        headers: download.headers,
        jobId: created.job.id,
        ownerToken: created.ownerToken,
      };
    }

    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error('Processing took too long. Please try again with a smaller file.');
}

export async function deleteRemoteJob(jobId: string, ownerToken: string): Promise<boolean> {
  const sessionToken = getSessionToken();
  const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: {
      'x-job-token': ownerToken,
      ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
    },
  });
  return response.ok || response.status === 404;
}

export async function submitToolFeedback(tool: string, rating: 'up' | 'down'): Promise<void> {
  await fetch('/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool, rating }),
  }).catch(() => undefined);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
