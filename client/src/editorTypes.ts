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
  angleDeg?: number;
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
  image?: string;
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

export type DocumentPreflightRestrictions = {
  canModify: boolean;
  canModifyInteractiveFields: boolean;
  canReorderPages: boolean;
  canDeletePages: boolean;
  canDuplicatePages: boolean;
  canInsertBlankPages: boolean;
  blockedReasonCode?:
    | 'ENCRYPTED_PDF_UNSUPPORTED'
    | 'SIGNED_PDF_EDITING_UNSUPPORTED'
    | 'UNSUPPORTED_PDF_STRUCTURE';
  warnings: string[];
};

export type DocumentPreflight = {
  pageCount: number;
  isEncrypted: boolean;
  inspectionComplete: boolean;
  hasAcroForm: boolean;
  acroFormFieldCount: number;
  acroFormFieldTypes: string[];
  hasXfaForm: boolean;
  hasDigitalSignature: boolean;
  signatureFieldCount: number;
  signatureDictCount: number;
  hasByteRange: boolean;
  hasCertificationSignature: boolean;
  docMdpPermission: 1 | 2 | 3 | null;
  hasFieldMdp: boolean;
  hasOutlines: boolean;
  outlineCount: number;
  hasNamedDestinations: boolean;
  hasEmbeddedAttachments: boolean;
  hasStructTree: boolean;
  hasMarkInfo: boolean;
  isMarkedContent: boolean;
  hasPageLabels: boolean;
  hasOptionalContent: boolean;
  existingAnnotationCount: number;
  existingAnnotationSubtypes: string[];
  hasInternalLinkDestinations: boolean;
  hasIntegerDestinations: boolean;
  hasEmbeddedRasterImages: boolean;
  rasterImageCount: number;
  hasJavaScriptActions: boolean;
  hasUnsupportedCollection: boolean;
  restrictions: DocumentPreflightRestrictions;
  inspectionNote: string;
};
