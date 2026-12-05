import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config';
import { AppError } from '../errors';
import type {
  CompressOptions,
  CropPdfOptions,
  ExtractPagesOptions,
  FlattenOptions,
  HeaderFooterOptions,
  HtmlToPdfOptions,
  ImageOptions,
  MetadataOptions,
  OcrPdfOptions,
  OrganizePdfOptions,
  PageNumbersOptions,
  PdfToImagesOptions,
  PdfToPdfAOptions,
  PdfToTextOptions,
  ProtectPdfOptions,
  RedactPdfOptions,
  RemovePagesOptions,
  RotateOptions,
  SplitOptions,
  UnlockPdfOptions,
  WatermarkOptions,
} from '../pipeline/options';
import type { JobMeta } from '../pipeline/types';
import type { OutputFile, UploadedFile } from '../services/pdf.service';
import type {
  EditApplyOptions,
  EditRenderOptions,
  ParentToWorkerMessage,
  WorkerToParentMessage,
} from './types';

if (process.env.PDFLY_ISOLATED_WORKER !== '1') {
  process.exit(2);
}

const MAX_IPC_MESSAGE_BYTES = 256 * 1024;
const sandboxRoot = path.resolve(process.env.PDFLY_SANDBOX_ROOT ?? process.cwd());
const allowTestOps = process.env.PDFLY_ALLOW_TEST_OPS === '1';

function sendToParent(msg: WorkerToParentMessage): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (typeof process.send !== 'function') {
      reject(new Error('IPC channel unavailable'));
      return;
    }
    const serialized = JSON.stringify(msg);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_IPC_MESSAGE_BYTES) {
      reject(new Error('Outbound IPC message exceeded control limit'));
      return;
    }
    process.send(msg, undefined, undefined, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function runOperation(
  msg: Extract<ParentToWorkerMessage, { type: 'exec' }>,
  files: UploadedFile[],
): Promise<
  | { kind: 'file'; output: OutputFile; meta?: JobMeta }
  | { kind: 'json'; data: unknown; meta?: JobMeta }
> {
  const baseOpts =
    msg.options && typeof msg.options === 'object' && !Array.isArray(msg.options)
      ? { ...(msg.options as Record<string, unknown>) }
      : {};
  if (msg.secrets?.password !== undefined) {
    baseOpts.password = msg.secrets.password;
  }
  if (msg.secrets?.ownerPassword !== undefined) {
    baseOpts.ownerPassword = msg.secrets.ownerPassword;
  }

  try {
    switch (msg.operation) {
      case 'merge': {
        const { mergePdfs } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await mergePdfs(files) };
      }
      case 'split': {
        const { splitPdf } = await import('../services/pdf.service.js');
        const { zipFiles } = await import('../utils/zip.js');
        return {
          kind: 'file',
          output: {
            name: 'pdfly-split-pages.zip',
            mime: 'application/zip',
            data: await zipFiles(await splitPdf(files[0], baseOpts as SplitOptions)),
          },
        };
      }
      case 'compress': {
        const { compressPdf } = await import('../services/compress.service.js');
        const opts = baseOpts as CompressOptions;
        const result = await compressPdf(files[0], opts.level, opts.targetKb);
        return {
          kind: 'file',
          output: { name: 'pdfly-compressed.pdf', mime: 'application/pdf', data: result.data },
          meta: {
            originalSize: result.originalSize,
            optimized: result.optimized,
            replacedImages: result.replacedImages,
          },
        };
      }
      case 'rotate': {
        const { rotatePdf } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await rotatePdf(files[0], baseOpts as RotateOptions) };
      }
      case 'images-to-pdf': {
        const { imagesToPdf } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await imagesToPdf(files, baseOpts as ImageOptions) };
      }
      case 'pdf-to-images': {
        const { pdfToImages } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await pdfToImages(files[0], baseOpts as PdfToImagesOptions) };
      }
      case 'watermark': {
        const { watermarkPdf } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await watermarkPdf(files[0], baseOpts as WatermarkOptions) };
      }
      case 'page-numbers': {
        const { addPageNumbers } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await addPageNumbers(files[0], baseOpts as PageNumbersOptions) };
      }
      case 'remove-pages': {
        const { removePagesPdf } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await removePagesPdf(files[0], baseOpts as RemovePagesOptions) };
      }
      case 'extract-pages': {
        const { extractPagesPdf } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await extractPagesPdf(files[0], baseOpts as ExtractPagesOptions) };
      }
      case 'flatten': {
        const { flattenPdf } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await flattenPdf(files[0], baseOpts as FlattenOptions) };
      }
      case 'crop-pdf': {
        const { cropPdfMargins } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await cropPdfMargins(files[0], baseOpts as CropPdfOptions) };
      }
      case 'header-footer': {
        const { addHeaderFooterPdf } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await addHeaderFooterPdf(files[0], baseOpts as HeaderFooterOptions) };
      }
      case 'pdf-to-text': {
        const { pdfToText } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await pdfToText(files[0], baseOpts as PdfToTextOptions) };
      }
      case 'metadata': {
        const { editMetadataPdf } = await import('../services/pdf.service.js');
        return { kind: 'file', output: await editMetadataPdf(files[0], baseOpts as MetadataOptions) };
      }
      case 'protect-pdf': {
        const { protectPdf } = await import('../services/advanced-pdf.service.js');
        return { kind: 'file', output: await protectPdf(files[0], baseOpts as ProtectPdfOptions) };
      }
      case 'unlock-pdf': {
        const { unlockPdf } = await import('../services/advanced-pdf.service.js');
        return { kind: 'file', output: await unlockPdf(files[0], baseOpts as UnlockPdfOptions) };
      }
      case 'organize-pdf': {
        const { organizePdf } = await import('../services/advanced-pdf.service.js');
        return { kind: 'file', output: await organizePdf(files[0], baseOpts as OrganizePdfOptions) };
      }
      case 'redact-pdf': {
        const { redactPdf } = await import('../services/advanced-pdf.service.js');
        return { kind: 'file', output: await redactPdf(files[0], baseOpts as RedactPdfOptions) };
      }
      case 'compare-pdf': {
        const { comparePdfs } = await import('../services/advanced-pdf.service.js');
        return { kind: 'file', output: await comparePdfs(files) };
      }
      case 'repair-pdf': {
        const { repairPdf } = await import('../services/advanced-pdf.service.js');
        return { kind: 'file', output: await repairPdf(files[0]) };
      }
      case 'pdf-to-pdfa': {
        const { pdfToPdfA } = await import('../services/advanced-pdf.service.js');
        return { kind: 'file', output: await pdfToPdfA(files[0], baseOpts as PdfToPdfAOptions) };
      }
      case 'pdf-to-word': {
        const { pdfToWord } = await import('../services/convert.service.js');
        return { kind: 'file', output: await pdfToWord(files[0]) };
      }
      case 'pdf-to-excel': {
        const { pdfToExcel } = await import('../services/convert.service.js');
        return { kind: 'file', output: await pdfToExcel(files[0]) };
      }
      case 'pdf-to-ppt': {
        const { pdfToPpt } = await import('../services/convert.service.js');
        return { kind: 'file', output: await pdfToPpt(files[0]) };
      }
      case 'office-to-pdf': {
        const { officeToPdf } = await import('../services/convert.service.js');
        return { kind: 'file', output: await officeToPdf(files[0]) };
      }
      case 'html-to-pdf': {
        const { htmlToPdf } = await import('../services/convert.service.js');
        return { kind: 'file', output: await htmlToPdf(files[0], baseOpts as HtmlToPdfOptions) };
      }
      case 'ocr-pdf': {
        const { ocrPdf } = await import('../services/convert.service.js');
        return { kind: 'file', output: await ocrPdf(files[0], baseOpts as OcrPdfOptions) };
      }
      case 'edit-preflight': {
        const { inspectPdfPreflight } = await import('../services/editor.service.js');
        const preflight = await inspectPdfPreflight(files[0]);
        return { kind: 'json', data: preflight };
      }
      case 'edit-render': {
        const { renderPagesWithPreflight } = await import('../services/editor.service.js');
        const opts = baseOpts as EditRenderOptions;
        const result = await renderPagesWithPreflight(files[0], { dpi: opts.dpi, pages: opts.pages });
        return { kind: 'json', data: result };
      }
      case 'edit-inspect-text': {
        const { inspectGenuineTextReplacements } = await import('../services/pdfTextContentStream.js');
        const opts = (baseOpts || {}) as { pageIndexes?: number[]; maxRefs?: number };
        const inspection = await inspectGenuineTextReplacements(files[0].buffer, {
          pageIndexes: Array.isArray(opts.pageIndexes) ? opts.pageIndexes : undefined,
          maxRefs: opts.maxRefs,
          deadlineEpochMs: Date.now() + Math.max(1000, msg.timeoutMs - 250),
        });
        const refs = (inspection.refs || []).map((r: any) => ({
          ...r,
          fontRefTag: r.fontRefTag ?? '',
          replacementEligible: true,
          unsupportedReasonCode: null,
        }));
        return {
          kind: 'json',
          data: {
            contractVersion: (inspection as any).contractVersion ?? 1,
            documentFingerprint: (inspection as any).documentFingerprint ?? (inspection as any).fingerprint,
            pageCount: (inspection as any).pageCount ?? inspection.pageRefTags?.length ?? 0,
            inspectedPageIndexes: (inspection as any).inspectedPageIndexes ?? Array.from({ length: inspection.pageRefTags?.length ?? 0 }, (_, i) => i),
            truncated: Boolean((inspection as any).truncated),
            totalOccurrences: Number((inspection as any).totalOccurrences ?? refs.length),
            refs,
          },
        };
      }
      case 'edit-apply': {
        const { applyEdits } = await import('../services/editor.service.js');
        const opts = baseOpts as EditApplyOptions;
        return { kind: 'file', output: await applyEdits(files[0], opts.operations) };
      }
      case '__test-hang': {
        if (!allowTestOps) throw new AppError('Unsupported operation.', 400, 'UNKNOWN_TOOL');
        await writeFile(path.join(msg.workDir, 'tmp', 'hang-scratch.tmp'), 'ephemeral-data');
        // Tight synchronous CPU spin blocking event loop completely to verify hard OS termination
        const spinUntil = Date.now() + 60_000;
        let sink = 0;
        while (Date.now() < spinUntil) {
          sink += Math.sqrt(sink + 1);
        }
        return { kind: 'json', data: { sink } };
      }
      case '__test-grandchild-hang': {
        if (!allowTestOps) throw new AppError('Unsupported operation.', 400, 'UNKNOWN_TOOL');
        const grandchild = spawn(
          process.execPath,
          ['-e', 'setInterval(() => {}, 1000);'],
          { stdio: 'ignore', windowsHide: true },
        );
        await writeFile(path.join(msg.workDir, 'tmp', 'tree-scratch.tmp'), 'tree-artifact');
        await sendToParent({
          type: 'progress',
          id: msg.id,
          grandchildPid: grandchild.pid,
        });
        const spinUntil = Date.now() + 60_000;
        while (Date.now() < spinUntil) {
          Math.imul(spinUntil, 3);
        }
        return { kind: 'json', data: {} };
      }
      case '__test-crash': {
        if (!allowTestOps) throw new AppError('Unsupported operation.', 400, 'UNKNOWN_TOOL');
        await writeFile(path.join(msg.workDir, 'tmp', 'crash-scratch.tmp'), 'crash-artifact');
        process.exit(139);
        return { kind: 'json', data: {} };
      }
      case '__test-env-probe': {
        if (!allowTestOps) throw new AppError('Unsupported operation.', 400, 'UNKNOWN_TOOL');
        await writeFile(path.join(msg.workDir, 'tmp', 'probe.tmp'), 'probe');
        return {
          kind: 'json',
          data: {
            cwd: process.cwd(),
            pid: process.pid,
            envKeys: Object.keys(process.env).sort(),
            hasDatabaseUrl: Boolean(process.env.DATABASE_URL),
            hasRedisUrl: Boolean(process.env.REDIS_URL),
            hasS3Secret: Boolean(process.env.S3_SECRET_ACCESS_KEY),
            hasJobSecretKey: Boolean(process.env.JOB_SECRET_KEY),
            hasMetricsToken: Boolean(process.env.METRICS_TOKEN),
          },
        };
      }
    }
  } finally {
    delete baseOpts.password;
    delete baseOpts.ownerPassword;
  }
}

async function handleExec(msg: Extract<ParentToWorkerMessage, { type: 'exec' }>): Promise<void> {
  const prevTimeout = config.jobTimeoutMs;
  (config as { jobTimeoutMs: number }).jobTimeoutMs = msg.timeoutMs;
  const tmpDir = path.join(msg.workDir, 'tmp');

  try {
    process.env.TMP = tmpDir;
    process.env.TEMP = tmpDir;
    process.env.TMPDIR = tmpDir;
    process.chdir(msg.workDir);

    const files: UploadedFile[] = [];
    for (const descriptor of msg.inputs) {
      const diskPath = path.join(msg.workDir, 'in', path.basename(descriptor.diskName));
      files.push({
        originalname: descriptor.originalname,
        mimetype: descriptor.mimetype,
        buffer: await readFile(diskPath),
      });
    }

    const res = await runOperation(msg, files);
    if (res.kind === 'file') {
      const outPath = path.join(msg.workDir, 'out', 'output.bin');
      await writeFile(outPath, res.output.data, { mode: 0o600 });
      process.chdir(sandboxRoot);
      await sendToParent({
        type: 'ok',
        id: msg.id,
        resultKind: 'file',
        outputName: res.output.name,
        outputMime: res.output.mime,
        outputBytes: res.output.data.length,
        meta: res.meta,
        rssBytes: process.memoryUsage().rss,
        pid: process.pid,
      });
    } else {
      const outPath = path.join(msg.workDir, 'out', 'output.json');
      await writeFile(outPath, JSON.stringify(res.data), { encoding: 'utf8', mode: 0o600 });
      process.chdir(sandboxRoot);
      await sendToParent({
        type: 'ok',
        id: msg.id,
        resultKind: 'json',
        meta: res.meta,
        rssBytes: process.memoryUsage().rss,
        pid: process.pid,
      });
    }
  } catch (error) {
    try {
      process.chdir(sandboxRoot);
    } catch {
      /* ignore */
    }
    if (error instanceof AppError) {
      await sendToParent({
        type: 'err',
        id: msg.id,
        isAppError: true,
        status: error.status,
        code: error.code,
        message: error.message,
        rssBytes: process.memoryUsage().rss,
        pid: process.pid,
      });
    } else {
      await sendToParent({
        type: 'err',
        id: msg.id,
        isAppError: false,
        status: 500,
        code: 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message.slice(0, 200) : 'Worker execution error',
        rssBytes: process.memoryUsage().rss,
        pid: process.pid,
      });
    }
  } finally {
    (config as { jobTimeoutMs: number }).jobTimeoutMs = prevTimeout;
    process.env.TMP = sandboxRoot;
    process.env.TEMP = sandboxRoot;
    process.env.TMPDIR = sandboxRoot;
    if (msg.secrets) {
      msg.secrets.password = undefined;
      msg.secrets.ownerPassword = undefined;
    }
    try {
      process.chdir(sandboxRoot);
    } catch {
      /* ignore */
    }
  }
}

process.on('message', (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const serializedLen = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  if (serializedLen > MAX_IPC_MESSAGE_BYTES) {
    process.exit(3);
  }
  const msg = raw as ParentToWorkerMessage;
  if (msg.type === 'shutdown') {
    process.exit(0);
  }
  if (msg.type === 'exec') {
    void handleExec(msg);
  }
});

void sendToParent({ type: 'ready', pid: process.pid }).catch(() => process.exit(1));
