import { z } from 'zod';
import { AppError } from '../errors';

export const toolNames = [
  'merge',
  'split',
  'compress',
  'rotate',
  'images-to-pdf',
  'pdf-to-images',
  'watermark',
  'page-numbers',
  'remove-pages',
  'extract-pages',
  'flatten',
  'crop-pdf',
  'header-footer',
  'pdf-to-text',
  'metadata',
  'protect-pdf',
  'unlock-pdf',
  'organize-pdf',
  'redact-pdf',
  'compare-pdf',
  'repair-pdf',
  'pdf-to-pdfa',
  'pdf-to-word',
  'pdf-to-excel',
  'pdf-to-ppt',
  'office-to-pdf',
  'html-to-pdf',
  'ocr-pdf',
] as const;

export type ToolName = (typeof toolNames)[number];

const optionalPositiveInt = z.preprocess(
  (value) => (value === '' || value === undefined || value === null ? undefined : value),
  z.coerce.number().int().min(20).max(50_000).optional(),
);

const booleanField = z.preprocess(
  (val) => val === true || val === 'true' || val === '1',
  z.boolean(),
);

export const splitSchema = z.object({
  mode: z.enum(['pages', 'ranges']).default('pages'),
  selection: z.string().trim().max(4000).default(''),
});

export const rotateSchema = z.object({
  degrees: z.coerce.number().refine((value) => [90, 180, 270].includes(value), {
    message: 'Choose 90, 180 or 270 degrees.',
  }) as unknown as z.ZodType<90 | 180 | 270>,
  selection: z.string().trim().max(4000).default(''),
});

export const compressSchema = z.object({
  level: z.enum(['light', 'balanced', 'strong', 'extreme']).default('balanced'),
  targetKb: optionalPositiveInt,
});

export const imageSchema = z.object({
  pageSize: z.enum(['fit', 'a4', 'letter']).default('a4'),
  orientation: z.enum(['auto', 'portrait', 'landscape']).default('auto'),
  margin: z.coerce.number().min(0).max(72).default(24),
  quality: z.coerce.number().min(40).max(100).default(85),
});

export const pdfToImagesSchema = z.object({
  format: z.enum(['jpg', 'png']).default('jpg'),
  dpi: z.coerce.number().min(72).max(220).default(150),
  quality: z.coerce.number().min(40).max(100).default(88),
  selection: z.string().trim().max(4000).default(''),
});

export const watermarkSchema = z.object({
  text: z.string().trim().min(1, 'Enter watermark text.').max(120).default('CONFIDENTIAL'),
  position: z.enum(['diagonal', 'center', 'top', 'bottom', 'tile']).default('diagonal'),
  opacity: z.coerce.number().min(5).max(100).default(25),
  fontSize: z.coerce.number().min(12).max(140).default(48),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Pick a valid hex color.').default('#dc2626'),
  selection: z.string().trim().max(4000).default(''),
});

export const pageNumbersSchema = z.object({
  position: z
    .enum([
      'bottom-center',
      'bottom-right',
      'bottom-left',
      'top-center',
      'top-right',
      'top-left',
    ])
    .default('bottom-center'),
  format: z.enum(['number', 'page-x', 'x-of-y', 'page-x-of-y']).default('page-x-of-y'),
  startFrom: z.coerce.number().int().min(1).max(9999).default(1),
  fontSize: z.coerce.number().min(8).max(32).default(11),
  margin: z.coerce.number().min(12).max(72).default(28),
  selection: z.string().trim().max(4000).default(''),
});

export const removePagesSchema = z.object({
  selection: z.string().trim().min(1, 'Enter pages to remove (e.g. 2, 4-5).').max(4000),
});

export const extractPagesSchema = z.object({
  selection: z.string().trim().max(4000).default(''),
});

export const flattenSchema = z.object({
  mode: z.enum(['forms', 'raster']).default('forms'),
  grayscale: booleanField.default(false),
  dpi: z.coerce.number().min(72).max(200).default(140),
});

export const cropPdfSchema = z.object({
  top: z.coerce.number().min(0).max(250).default(36),
  right: z.coerce.number().min(0).max(250).default(36),
  bottom: z.coerce.number().min(0).max(250).default(36),
  left: z.coerce.number().min(0).max(250).default(36),
  selection: z.string().trim().max(4000).default(''),
});

export const headerFooterSchema = z.object({
  headerText: z.string().trim().max(200).default(''),
  footerText: z.string().trim().max(200).default('Page {page} of {total}'),
  align: z.enum(['left', 'center', 'right']).default('center'),
  fontSize: z.coerce.number().min(8).max(24).default(10),
  margin: z.coerce.number().min(12).max(72).default(26),
  selection: z.string().trim().max(4000).default(''),
});

export const pdfToTextSchema = z.object({
  selection: z.string().trim().max(4000).default(''),
});

export const metadataSchema = z.object({
  stripAll: booleanField.default(false),
  title: z.string().trim().max(200).default(''),
  author: z.string().trim().max(200).default(''),
  subject: z.string().trim().max(200).default(''),
  keywords: z.string().trim().max(300).default(''),
});

export const protectPdfSchema = z.object({
  password: z.string().trim().min(1, 'Enter a password to protect this PDF.').max(128),
  ownerPassword: z.string().trim().max(128).optional(),
  allowPrinting: booleanField.default(true),
  allowCopying: booleanField.default(false),
});

export const unlockPdfSchema = z.object({
  password: z.string().max(128).default(''),
});

export const organizePdfSchema = z.object({
  order: z.string().trim().max(4000).default(''),
  reverse: booleanField.default(false),
});

export const redactPdfSchema = z.object({
  terms: z.string().trim().max(1000).default(''),
  redactEmails: booleanField.default(false),
  redactPhones: booleanField.default(false),
  redactDigits: booleanField.default(false),
});

export const pdfToPdfASchema = z.object({
  title: z.string().trim().max(200).default(''),
  author: z.string().trim().max(200).default(''),
});

export const htmlToPdfSchema = z.object({
  pageSize: z.enum(['a4', 'letter']).default('a4'),
});

export const ocrPdfSchema = z.object({
  lang: z
    .enum(['eng', 'hin', 'guj', 'mar', 'tam', 'tel', 'ben', 'spa', 'fra', 'deu'])
    .default('eng'),
  outputFormat: z.enum(['pdf', 'txt']).default('pdf'),
});

const emptySchema = z.object({});

const toolSchemas: Record<ToolName, z.ZodTypeAny> = {
  merge: emptySchema,
  split: splitSchema,
  compress: compressSchema,
  rotate: rotateSchema,
  'images-to-pdf': imageSchema,
  'pdf-to-images': pdfToImagesSchema,
  watermark: watermarkSchema,
  'page-numbers': pageNumbersSchema,
  'remove-pages': removePagesSchema,
  'extract-pages': extractPagesSchema,
  flatten: flattenSchema,
  'crop-pdf': cropPdfSchema,
  'header-footer': headerFooterSchema,
  'pdf-to-text': pdfToTextSchema,
  metadata: metadataSchema,
  'protect-pdf': protectPdfSchema,
  'unlock-pdf': unlockPdfSchema,
  'organize-pdf': organizePdfSchema,
  'redact-pdf': redactPdfSchema,
  'compare-pdf': emptySchema,
  'repair-pdf': emptySchema,
  'pdf-to-pdfa': pdfToPdfASchema,
  'pdf-to-word': emptySchema,
  'pdf-to-excel': emptySchema,
  'pdf-to-ppt': emptySchema,
  'office-to-pdf': emptySchema,
  'html-to-pdf': htmlToPdfSchema,
  'ocr-pdf': ocrPdfSchema,
};

export type SplitOptions = z.output<typeof splitSchema>;
export type CompressOptions = z.output<typeof compressSchema>;
export type RotateOptions = z.output<typeof rotateSchema>;
export type ImageOptions = z.output<typeof imageSchema>;
export type PdfToImagesOptions = z.output<typeof pdfToImagesSchema>;
export type WatermarkOptions = z.output<typeof watermarkSchema>;
export type PageNumbersOptions = z.output<typeof pageNumbersSchema>;
export type RemovePagesOptions = z.output<typeof removePagesSchema>;
export type ExtractPagesOptions = z.output<typeof extractPagesSchema>;
export type FlattenOptions = z.output<typeof flattenSchema>;
export type CropPdfOptions = z.output<typeof cropPdfSchema>;
export type HeaderFooterOptions = z.output<typeof headerFooterSchema>;
export type PdfToTextOptions = z.output<typeof pdfToTextSchema>;
export type MetadataOptions = z.output<typeof metadataSchema>;
export type ProtectPdfOptions = z.output<typeof protectPdfSchema>;
export type UnlockPdfOptions = z.output<typeof unlockPdfSchema>;
export type OrganizePdfOptions = z.output<typeof organizePdfSchema>;
export type RedactPdfOptions = z.output<typeof redactPdfSchema>;
export type PdfToPdfAOptions = z.output<typeof pdfToPdfASchema>;
export type HtmlToPdfOptions = z.output<typeof htmlToPdfSchema>;
export type OcrPdfOptions = z.output<typeof ocrPdfSchema>;

export function isToolName(value: unknown): value is ToolName {
  return typeof value === 'string' && (toolNames as readonly string[]).includes(value);
}

export function parseToolOptions(tool: ToolName, raw: unknown): unknown {
  const result = toolSchemas[tool].safeParse(raw ?? {});
  if (!result.success) {
    throw new AppError(result.error.issues[0]?.message ?? 'Invalid options.');
  }
  return result.data;
}
