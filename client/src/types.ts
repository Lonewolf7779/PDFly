export type ToolCategory = 'all' | 'organize' | 'optimize' | 'convert' | 'edit' | 'security';

export type ToolId =
  | 'edit'
  | 'sign'
  | 'merge'
  | 'split'
  | 'organize-pdf'
  | 'remove-pages'
  | 'extract-pages'
  | 'rotate'
  | 'compress'
  | 'ocr-pdf'
  | 'repair-pdf'
  | 'pdf-to-pdfa'
  | 'compare-pdf'
  | 'pdf-to-word'
  | 'pdf-to-excel'
  | 'pdf-to-ppt'
  | 'office-to-pdf'
  | 'pdf-to-images'
  | 'images-to-pdf'
  | 'html-to-pdf'
  | 'pdf-to-text'
  | 'crop-pdf'
  | 'watermark'
  | 'page-numbers'
  | 'header-footer'
  | 'protect-pdf'
  | 'unlock-pdf'
  | 'redact-pdf'
  | 'flatten'
  | 'metadata';

export type ToolOptions = {
  mode?: 'pages' | 'ranges' | 'forms' | 'raster';
  selection?: string;
  degrees?: 90 | 180 | 270;
  level?: 'light' | 'balanced' | 'strong' | 'extreme';
  targetKb?: number | '';
  pageSize?: 'fit' | 'a4' | 'letter';
  orientation?: 'auto' | 'portrait' | 'landscape';
  margin?: number;
  quality?: number;
  format?: 'jpg' | 'png' | 'number' | 'page-x' | 'x-of-y' | 'page-x-of-y';
  dpi?: number;
  text?: string;
  position?:
    | 'diagonal'
    | 'center'
    | 'top'
    | 'bottom'
    | 'tile'
    | 'bottom-center'
    | 'bottom-right'
    | 'bottom-left'
    | 'top-center'
    | 'top-right'
    | 'top-left';
  opacity?: number;
  fontSize?: number;
  color?: string;
  startFrom?: number;
  grayscale?: boolean;
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
  headerText?: string;
  footerText?: string;
  align?: 'left' | 'center' | 'right';
  stripAll?: boolean;
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
  password?: string;
  ownerPassword?: string;
  allowPrinting?: boolean;
  allowCopying?: boolean;
  order?: string;
  reverse?: boolean;
  terms?: string;
  redactEmails?: boolean;
  redactPhones?: boolean;
  redactDigits?: boolean;
  lang?: 'eng' | 'hin' | 'guj' | 'mar' | 'tam' | 'tel' | 'ben' | 'spa' | 'fra' | 'deu';
  outputFormat?: 'pdf' | 'txt';
};

export type JobStage = 'uploading' | 'queued' | 'processing' | 'downloading';

export type ProcessResult = {
  blob: Blob;
  filename: string;
  headers: Headers;
  jobId?: string;
  ownerToken?: string;
};

export type ToolConfig = {
  id: ToolId;
  slug: string;
  category: Exclude<ToolCategory, 'all'>;
  name: string;
  shortName: string;
  description: string;
  detail: string;
  accept: string;
  acceptHint?: string;
  multiple: boolean;
  endpoint: string;
  outputName: string;
  accent: string;
  badge?: string;
};
