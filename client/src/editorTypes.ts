export type Crop = { x: number; y: number; width: number; height: number };

export type PageSpec = {
  id: string;
  source: number | null;
  width?: number;
  height?: number;
  crop?: Crop;
  rotation?: number;
};

export type Point = { x: number; y: number };

export type TextMask = { x: number; y: number; width: number; height: number };

export type ExistingTextBlock = {
  id: string;
  text: string;
  x: number;
  y: number;
  boxX: number;
  boxY: number;
  boxWidth: number;
  boxHeight: number;
  fontSize: number;
  font: 'helvetica' | 'times' | 'courier';
};

type BaseAnnotation = { id: string; pageId: string };

export type Annotation =
  | (BaseAnnotation & {
      type: 'text';
      x: number;
      y: number;
      text: string;
      color: string;
      fontSize: number;
      font: string;
      bold?: boolean;
      italic?: boolean;
      backgroundColor?: string;
      opacity?: number;
      mask?: TextMask;
      sourceTextId?: string;
    })
  | (BaseAnnotation & { type: 'highlight'; x: number; y: number; width: number; height: number; color: string; opacity?: number })
  | (BaseAnnotation & { type: 'underline'; x: number; y: number; width: number; height: number; color: string })
  | (BaseAnnotation & { type: 'strikethrough'; x: number; y: number; width: number; height: number; color: string })
  | (BaseAnnotation & { type: 'whiteout'; x: number; y: number; width: number; height: number; color?: string })
  | (BaseAnnotation & {
      type: 'rect';
      x: number;
      y: number;
      width: number;
      height: number;
      color: string;
      widthPt: number;
      fillColor?: string;
      opacity?: number;
    })
  | (BaseAnnotation & {
      type: 'ellipse';
      x: number;
      y: number;
      width: number;
      height: number;
      color: string;
      widthPt: number;
      fillColor?: string;
      opacity?: number;
    })
  | (BaseAnnotation & { type: 'line'; x1: number; y1: number; x2: number; y2: number; color: string; widthPt: number; opacity?: number })
  | (BaseAnnotation & { type: 'arrow'; x1: number; y1: number; x2: number; y2: number; color: string; widthPt: number; opacity?: number })
  | (BaseAnnotation & { type: 'pen'; points: Point[]; color: string; widthPt: number; opacity?: number })
  | (BaseAnnotation & {
      type: 'field';
      x: number;
      y: number;
      width: number;
      height: number;
      value: string;
      color: string;
      fontSize: number;
      font?: string;
      checkbox?: boolean;
      name?: string;
    })
  | (BaseAnnotation & { type: 'image'; x: number; y: number; width: number; height: number; dataUrl: string; opacity?: number })
  | (BaseAnnotation & { type: 'stamp'; x: number; y: number; width: number; height: number; label: string; color: string; opacity?: number })
  | (BaseAnnotation & { type: 'symbol'; x: number; y: number; symbol: 'check' | 'cross' | 'dot'; sizePt: number; color: string })
  | (BaseAnnotation & { type: 'note'; x: number; y: number; width: number; height: number; text: string; color: string })
  | (BaseAnnotation & { type: 'link'; x: number; y: number; width: number; height: number; url?: string; targetPage?: number });

export type FormField = {
  name: string;
  type: 'text' | 'checkbox';
  value: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type RenderedPage = PageSpec & {
  image: string;
  width: number;
  height: number;
  pageWidthPt: number;
  pageHeightPt: number;
  fields: FormField[];
  textBlocks?: ExistingTextBlock[];
};

export type EditOperations = {
  pages: PageSpec[];
  annotations: Omit<Annotation, 'id' | 'name'>[];
};

export type EditorTool =
  | 'select'
  | 'text'
  | 'link'
  | 'field'
  | 'checkbox-field'
  | 'check'
  | 'cross'
  | 'dot'
  | 'image'
  | 'sign'
  | 'whiteout'
  | 'redact'
  | 'highlight'
  | 'underline'
  | 'strikethrough'
  | 'pen'
  | 'note'
  | 'rect'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'stamp'
  | 'crop';

export type Signature = {
  dataUrl: string;
  aspectRatio: number;
};
