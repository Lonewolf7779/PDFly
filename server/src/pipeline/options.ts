import { z } from 'zod';
import { AppError } from '../errors';

export const toolNames = ['merge', 'split', 'compress', 'rotate', 'images-to-pdf'] as const;
export type ToolName = (typeof toolNames)[number];

const splitSchema = z.object({
  mode: z.enum(['pages', 'ranges']).default('pages'),
  selection: z.string().trim().max(4000).default(''),
});
const rotateSchema = z.object({
  degrees: z.coerce.number().refine((value) => [90, 180, 270].includes(value), {
    message: 'Choose 90, 180 or 270 degrees.',
  }) as unknown as z.ZodType<90 | 180 | 270>,
  selection: z.string().trim().max(4000).default(''),
});
const compressSchema = z.object({
  level: z.enum(['light', 'balanced', 'strong']).default('balanced'),
});
const imageSchema = z.object({
  pageSize: z.enum(['fit', 'a4', 'letter']).default('a4'),
  orientation: z.enum(['auto', 'portrait', 'landscape']).default('auto'),
  margin: z.coerce.number().min(0).max(72).default(24),
  quality: z.coerce.number().min(40).max(100).default(85),
});

const toolSchemas: Record<ToolName, z.ZodTypeAny> = {
  merge: z.object({}),
  split: splitSchema,
  compress: compressSchema,
  rotate: rotateSchema,
  'images-to-pdf': imageSchema,
};

export type SplitOptions = z.output<typeof splitSchema>;
export type CompressOptions = z.output<typeof compressSchema>;
export type RotateOptions = z.output<typeof rotateSchema>;
export type ImageOptions = z.output<typeof imageSchema>;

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
