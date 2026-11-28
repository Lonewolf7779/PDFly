export type ToolId = 'edit' | 'merge' | 'split' | 'compress' | 'rotate' | 'images-to-pdf';

export type ToolOptions = {
  mode?: 'pages' | 'ranges';
  selection?: string;
  degrees?: 90 | 180 | 270;
  level?: 'light' | 'balanced' | 'strong';
  pageSize?: 'fit' | 'a4' | 'letter';
  orientation?: 'auto' | 'portrait' | 'landscape';
  margin?: number;
  quality?: number;
};

export type ProcessResult = {
  blob: Blob;
  filename: string;
  headers: Headers;
};

export type ToolConfig = {
  id: ToolId;
  name: string;
  shortName: string;
  description: string;
  detail: string;
  accept: string;
  multiple: boolean;
  endpoint: string;
  outputName: string;
  accent: string;
};
