export type Crop = { x: number; y: number; width: number; height: number };

export type PageSpec = {
  id: string;
  source: number | null;
  width?: number;
  height?: number;
  crop?: Crop;
};

export type Point = { x: number; y: number };

type BaseAnnotation = { id: string; pageId: string };

export type Annotation =
  | (BaseAnnotation & { type: 'text'; x: number; y: number; text: string; color: string; fontSize: number; font: string })
  | (BaseAnnotation & { type: 'highlight'; x: number; y: number; width: number; height: number; color: string })
  | (BaseAnnotation & { type: 'rect'; x: number; y: number; width: number; height: number; color: string; widthPt: number })
  | (BaseAnnotation & { type: 'arrow'; x1: number; y1: number; x2: number; y2: number; color: string; widthPt: number })
  | (BaseAnnotation & { type: 'pen'; points: Point[]; color: string; widthPt: number })
  | (BaseAnnotation & { type: 'field'; x: number; y: number; width: number; height: number; value: string; color: string; fontSize: number; font?: string; checkbox?: boolean; name?: string });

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
};

export type EditOperations = {
  pages: PageSpec[];
  annotations: Omit<Annotation, 'id' | 'name'>[];
};

export type EditorTool = 'select' | 'text' | 'highlight' | 'rect' | 'arrow' | 'pen' | 'field' | 'sign' | 'crop';

export type Signature =
  | { kind: 'draw'; strokes: Point[][] }
  | { kind: 'type'; text: string };
