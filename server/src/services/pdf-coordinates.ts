export type SupportedRotation = 0 | 90 | 180 | 270;

export type PdfBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type ViewRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type ViewPoint = {
  x: number;
  y: number;
};

export type ProjectedTextRun = {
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
  angleDeg: number;
};

export class CoordinateSpaceError extends Error {
  readonly code = 'UNSUPPORTED_COORDINATE_SPACE';
  readonly status = 422;

  constructor(message: string) {
    super(message);
    this.name = 'CoordinateSpaceError';
  }
}

export function clampUnit(value: number, min = 0, max = 1): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Validates and normalizes a PDF /Rotate or editor rotation delta.
 * Rejects non-orthogonal angles instead of silently misplacing coordinates.
 */
export function parseSupportedRotation(deg: unknown): SupportedRotation {
  if (deg === undefined || deg === null) return 0;
  const num = Number(deg);
  if (!Number.isFinite(num)) {
    throw new CoordinateSpaceError('Page rotation is non-finite.');
  }
  const nearest90 = Math.round(num / 90) * 90;
  if (Math.abs(num - nearest90) > 0.01) {
    throw new CoordinateSpaceError(`Unsupported non-orthogonal page rotation (${num}°).`);
  }
  const mod = ((nearest90 % 360) + 360) % 360;
  if (mod === 0 || mod === 90 || mod === 180 || mod === 270) {
    return mod;
  }
  throw new CoordinateSpaceError(`Unsupported page rotation (${num}°).`);
}

export function combineRotations(intrinsicDeg: unknown, extraDeg: unknown): SupportedRotation {
  const a = parseSupportedRotation(intrinsicDeg);
  const b = parseSupportedRotation(extraDeg);
  return (((a + b) % 360) as SupportedRotation);
}

/**
 * Validates PDF 1.6+ /UserUnit scale factor (default 1.0 = 1/72 inch).
 */
export function validateUserUnit(userUnit: unknown): number {
  if (userUnit === undefined || userUnit === null) return 1;
  const num = Number(userUnit);
  if (!Number.isFinite(num) || num <= 0 || num > 100) {
    throw new CoordinateSpaceError(`Unsupported PDF /UserUnit value (${String(userUnit)}).`);
  }
  return num;
}

export function pdfViewArrayToBox(view: readonly number[]): PdfBox {
  if (!Array.isArray(view) || view.length < 4) {
    throw new CoordinateSpaceError('PDF view box array requires 4 coordinates.');
  }
  const [x0, y0, x1, y1] = view.map(Number);
  if (![x0, y0, x1, y1].every(Number.isFinite)) {
    throw new CoordinateSpaceError('PDF view box contains non-finite coordinates.');
  }
  const minX = Math.min(x0, x1);
  const minY = Math.min(y0, y1);
  const width = Math.abs(x1 - x0);
  const height = Math.abs(y1 - y0);
  if (width < 1 || height < 1) {
    throw new CoordinateSpaceError('PDF view box has zero or degenerate dimensions.');
  }
  return { x: minX, y: minY, width, height };
}

/**
 * Resolves the active visible CropBox in raw PDF user space per ISO 32000-1 Section 14.11.2
 * (intersecting CropBox with MediaBox when CropBox is present).
 */
export function resolveActiveCropBox(mediaBox: PdfBox, cropBox?: PdfBox | null): PdfBox {
  if (!cropBox) return { ...mediaBox };
  const x0 = Math.max(mediaBox.x, cropBox.x);
  const y0 = Math.max(mediaBox.y, cropBox.y);
  const x1 = Math.min(mediaBox.x + mediaBox.width, cropBox.x + cropBox.width);
  const y1 = Math.min(mediaBox.y + mediaBox.height, cropBox.y + cropBox.height);
  const width = x1 - x0;
  const height = y1 - y0;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new CoordinateSpaceError('PDF CropBox and MediaBox intersection is empty or degenerate.');
  }
  return { x: x0, y: y0, width, height };
}

/**
 * Returns the visual page width and height in display points (accounting for rotation and /UserUnit)
 * as well as raw unscaled PDF user-space units along the horizontal and vertical view axes.
 */
export function getViewDimensionsPt(
  activeBox: PdfBox,
  totalRotation: SupportedRotation,
  userUnit = 1,
): {
  viewWidthPt: number;
  viewHeightPt: number;
  viewWidthUnits: number;
  viewHeightUnits: number;
} {
  const unit = validateUserUnit(userUnit);
  const swapped = totalRotation === 90 || totalRotation === 270;
  const viewWidthUnits = swapped ? activeBox.height : activeBox.width;
  const viewHeightUnits = swapped ? activeBox.width : activeBox.height;
  return {
    viewWidthPt: viewWidthUnits * unit,
    viewHeightPt: viewHeightUnits * unit,
    viewWidthUnits,
    viewHeightUnits,
  };
}

/**
 * Maps normalized top-left view coordinates (nx, ny in [0..1]) into raw unrotated PDF user-space (X, Y)
 * for /Rotate in {0, 90, 180, 270} and arbitrary non-zero activeBox origins.
 */
export function viewNormalizedToPdfPoint(
  nx: number,
  ny: number,
  activeBox: PdfBox,
  totalRotation: SupportedRotation,
): { x: number; y: number } {
  const u = clampUnit(nx, -0.5, 1.5);
  const v = clampUnit(ny, -0.5, 1.5);
  const { x: bx, y: by, width: bw, height: bh } = activeBox;

  switch (totalRotation) {
    case 0:
      return { x: bx + u * bw, y: by + (1 - v) * bh };
    case 90:
      return { x: bx + v * bw, y: by + u * bh };
    case 180:
      return { x: bx + (1 - u) * bw, y: by + v * bh };
    case 270:
      return { x: bx + (1 - v) * bw, y: by + (1 - u) * bh };
  }
}

/**
 * Exact inverse of viewNormalizedToPdfPoint: maps raw PDF user-space (X, Y) to normalized view (nx, ny).
 */
export function pdfPointToViewNormalized(
  pdfX: number,
  pdfY: number,
  activeBox: PdfBox,
  totalRotation: SupportedRotation,
): ViewPoint {
  const { x: bx, y: by, width: bw, height: bh } = activeBox;
  switch (totalRotation) {
    case 0:
      return { x: (pdfX - bx) / bw, y: 1 - (pdfY - by) / bh };
    case 90:
      return { x: (pdfY - by) / bh, y: (pdfX - bx) / bw };
    case 180:
      return { x: 1 - (pdfX - bx) / bw, y: (pdfY - by) / bh };
    case 270:
      return { x: 1 - (pdfY - by) / bh, y: 1 - (pdfX - bx) / bw };
  }
}

/**
 * Maps an axis-aligned rectangle in normalized view space into an axis-aligned PdfBox in raw PDF user space.
 */
export function viewNormalizedRectToPdfBox(
  rect: ViewRect,
  activeBox: PdfBox,
  totalRotation: SupportedRotation,
): PdfBox {
  const c1 = viewNormalizedToPdfPoint(rect.x, rect.y, activeBox, totalRotation);
  const c2 = viewNormalizedToPdfPoint(rect.x + rect.width, rect.y, activeBox, totalRotation);
  const c3 = viewNormalizedToPdfPoint(rect.x, rect.y + rect.height, activeBox, totalRotation);
  const c4 = viewNormalizedToPdfPoint(rect.x + rect.width, rect.y + rect.height, activeBox, totalRotation);

  const minX = Math.min(c1.x, c2.x, c3.x, c4.x);
  const maxX = Math.max(c1.x, c2.x, c3.x, c4.x);
  const minY = Math.min(c1.y, c2.y, c3.y, c4.y);
  const maxY = Math.max(c1.y, c2.y, c3.y, c4.y);

  return {
    x: minX,
    y: minY,
    width: Math.max(0.01, maxX - minX),
    height: Math.max(0.01, maxY - minY),
  };
}

/**
 * Exact inverse of viewNormalizedRectToPdfBox.
 */
export function pdfBoxToViewNormalizedRect(
  box: PdfBox,
  activeBox: PdfBox,
  totalRotation: SupportedRotation,
): ViewRect {
  const c1 = pdfPointToViewNormalized(box.x, box.y, activeBox, totalRotation);
  const c2 = pdfPointToViewNormalized(box.x + box.width, box.y, activeBox, totalRotation);
  const c3 = pdfPointToViewNormalized(box.x, box.y + box.height, activeBox, totalRotation);
  const c4 = pdfPointToViewNormalized(box.x + box.width, box.y + box.height, activeBox, totalRotation);

  const minU = Math.min(c1.x, c2.x, c3.x, c4.x);
  const maxU = Math.max(c1.x, c2.x, c3.x, c4.x);
  const minV = Math.min(c1.y, c2.y, c3.y, c4.y);
  const maxV = Math.max(c1.y, c2.y, c3.y, c4.y);

  return {
    x: minU,
    y: minV,
    width: Math.max(0, maxU - minU),
    height: Math.max(0, maxV - minV),
  };
}

export function normalizeCropRect(crop?: ViewRect | null): ViewRect {
  if (!crop) return { x: 0, y: 0, width: 1, height: 1 };
  const x = clampUnit(crop.x, 0, 0.95);
  const y = clampUnit(crop.y, 0, 0.95);
  return {
    x,
    y,
    width: clampUnit(crop.width, 0.05, 1 - x),
    height: clampUnit(crop.height, 0.05, 1 - y),
  };
}

/**
 * Resolves BUG-ED-004: computes a nested CropBox relative to the page's active CropBox (not raw MediaBox),
 * accounting for any active page rotation (0, 90, 180, 270).
 */
export function applyNestedViewCrop(
  currentActiveCropBox: PdfBox,
  viewCrop: ViewRect,
  totalRotation: SupportedRotation,
): PdfBox {
  const normalized = normalizeCropRect(viewCrop);
  return viewNormalizedRectToPdfBox(normalized, currentActiveCropBox, totalRotation);
}

/**
 * Composes two sequential view-space crop rectangles so client multi-step crops stay exact.
 */
export function composeViewCrops(outerCrop: ViewRect | undefined, innerDraft: ViewRect): ViewRect {
  const base = normalizeCropRect(outerCrop);
  const inner = normalizeCropRect(innerDraft);
  return normalizeCropRect({
    x: base.x + inner.x * base.width,
    y: base.y + inner.y * base.height,
    width: inner.width * base.width,
    height: inner.height * base.height,
  });
}

/**
 * Rotates a normalized view-space point 90° clockwise: (u, v) -> (1 - v, u).
 */
export function rotateViewPoint90CW(pt: ViewPoint): ViewPoint {
  return {
    x: clampUnit(1 - pt.y, 0, 1),
    y: clampUnit(pt.x, 0, 1),
  };
}

/**
 * Rotates a normalized view-space rectangle 90° clockwise so crops and overlays stay locked to page features.
 */
export function rotateViewRect90CW(rect: ViewRect): ViewRect {
  return {
    x: clampUnit(1 - (rect.y + rect.height), 0, 1),
    y: clampUnit(rect.x, 0, 1),
    width: clampUnit(rect.height, 0.001, 1),
    height: clampUnit(rect.width, 0.001, 1),
  };
}

/**
 * Converts CSS display coordinates (e.g. pointer offset inside canvas) to normalized view coordinates
 * and back, plus computes DPR-aware canvas backing-store dimensions within hard safety caps.
 */
export function cssPointToViewNormalized(
  cssX: number,
  cssY: number,
  displayWidthPx: number,
  displayHeightPx: number,
): ViewPoint {
  return {
    x: clampUnit(cssX / Math.max(1, displayWidthPx), 0, 1),
    y: clampUnit(cssY / Math.max(1, displayHeightPx), 0, 1),
  };
}

export function viewNormalizedToCssPoint(
  nx: number,
  ny: number,
  displayWidthPx: number,
  displayHeightPx: number,
): ViewPoint {
  return {
    x: nx * displayWidthPx,
    y: ny * displayHeightPx,
  };
}

export function computeResponsiveDisplayDimensions(
  viewWidthPt: number,
  viewHeightPt: number,
  zoom: number,
  availableStageWidthPx?: number,
): { displayWidthPx: number; displayHeightPx: number } {
  const safeW = Math.max(1, viewWidthPt);
  const safeH = Math.max(1, viewHeightPt);
  const aspect = safeW / safeH;
  const idealBase = aspect >= 1 ? 820 : 680;
  const fittedBase =
    availableStageWidthPx && Number.isFinite(availableStageWidthPx) && availableStageWidthPx > 180
      ? Math.min(idealBase, Math.max(240, availableStageWidthPx - 32))
      : idealBase;
  const safeZoom = clampUnit(zoom, 0.25, 4);
  const displayWidthPx = Math.max(120, Math.round(fittedBase * safeZoom));
  const displayHeightPx = Math.max(120, Math.round(displayWidthPx / aspect));
  return { displayWidthPx, displayHeightPx };
}

export function computeCanvasBackingStore(
  viewWidthPt: number,
  viewHeightPt: number,
  displayWidthPx: number,
  displayHeightPx: number,
  devicePixelRatio: number,
  limits: {
    maxEffectiveDpr: number;
    maxCanvasDimensionPx: number;
    maxSingleCanvasPixels: number;
  },
): {
  backingWidthPx: number;
  backingHeightPx: number;
  effectiveDpr: number;
  pdfScale: number;
  pixelArea: number;
} {
  const rawDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  let dpr = Math.min(rawDpr, limits.maxEffectiveDpr);

  let backingW = Math.max(1, Math.round(displayWidthPx * dpr));
  let backingH = Math.max(1, Math.round(displayHeightPx * dpr));

  if (backingW > limits.maxCanvasDimensionPx || backingH > limits.maxCanvasDimensionPx) {
    const dimRatio = Math.min(
      limits.maxCanvasDimensionPx / backingW,
      limits.maxCanvasDimensionPx / backingH,
    );
    dpr *= dimRatio;
    backingW = Math.max(1, Math.floor(displayWidthPx * dpr));
    backingH = Math.max(1, Math.floor(displayHeightPx * dpr));
  }

  if (backingW * backingH > limits.maxSingleCanvasPixels) {
    const areaRatio = Math.sqrt(limits.maxSingleCanvasPixels / (backingW * backingH));
    dpr *= areaRatio;
    backingW = Math.max(1, Math.floor(displayWidthPx * dpr));
    backingH = Math.max(1, Math.floor(displayHeightPx * dpr));
  }

  const pdfScale = backingW / Math.max(1, viewWidthPt);
  return {
    backingWidthPx: backingW,
    backingHeightPx: backingH,
    effectiveDpr: +(backingW / Math.max(1, displayWidthPx)).toFixed(4),
    pdfScale,
    pixelArea: backingW * backingH,
  };
}

function mapFontFamilyName(rawFamily: string): 'helvetica' | 'times' | 'courier' {
  const lower = rawFamily.toLowerCase();
  if (lower.includes('mono') || lower.includes('courier') || lower.includes('consol')) return 'courier';
  if (lower.includes('serif') && !lower.includes('sans')) return 'times';
  if (lower.includes('times') || lower.includes('georgia') || lower.includes('garamond')) return 'times';
  return 'helvetica';
}

/**
 * Resolves BUG-ED-002 & BUG-ED-003: extracts text blocks across all 4 page rotations (0, 90, 180, 270)
 * AND arbitrary rotated text matrices (diagonal/vertical runs), projecting exact 4-corner glyph boxes
 * into active cropped view coordinates.
 */
export function extractProjectedTextBlocks(
  textContent: {
    items?: ReadonlyArray<any>;
    styles?: Record<string, { fontFamily?: string }>;
  },
  activeBox: PdfBox,
  totalRotation: SupportedRotation,
  pageId: string,
  userUnit = 1,
): ProjectedTextRun[] {
  type CandidateSpan = {
    text: string;
    baseU: number;
    baseV: number;
    minU: number;
    minV: number;
    maxU: number;
    maxV: number;
    fontSizePt: number;
    font: 'helvetica' | 'times' | 'courier';
    viewAngleDeg: number;
  };

  const styles = textContent?.styles ?? {};
  const rawItems = Array.isArray(textContent?.items) ? textContent.items : [];
  const { viewWidthPt, viewHeightPt } = getViewDimensionsPt(activeBox, totalRotation, userUnit);
  const spans: CandidateSpan[] = [];

  for (const item of rawItems) {
    if (!item || typeof item.str !== 'string' || !Array.isArray(item.transform)) continue;
    if (!item.str.trim()) continue;
    const [a, b, c, d, tx, ty] = item.transform.map(Number);
    if (![a, b, c, d, tx, ty].every(Number.isFinite)) continue;

    const scaleX = Math.hypot(a, b);
    const scaleY = Math.hypot(c, d);
    const rawFontUnits = Math.max(scaleX, scaleY, 6);
    const fontSizePt = Math.max(6, Math.min(96, Math.round(rawFontUnits * userUnit * 10) / 10));

    // Direction of glyph advance & ascent in raw PDF user space
    const anglePdf = Math.atan2(b, a);
    const cosA = Math.cos(anglePdf);
    const sinA = Math.sin(anglePdf);

    // PDF.js reports item.width along the text baseline in PDF user-space units
    const rawAdv =
      typeof item.width === 'number' && Number.isFinite(item.width) && item.width > 0
        ? item.width
        : item.str.length * rawFontUnits * 0.52;
    const advUnits = Math.max(rawFontUnits * 0.35, rawAdv);
    const ascentUnits = rawFontUnits * 0.88;
    const descentUnits = rawFontUnits * 0.24;

    // 4 corners of the rotated glyph run in raw PDF user space
    const pBaseStart = { x: tx, y: ty };
    const pBaseEnd = { x: tx + cosA * advUnits, y: ty + sinA * advUnits };

    const upX = -sinA;
    const upY = cosA;

    const cornersPdf = [
      { x: pBaseStart.x - upX * descentUnits, y: pBaseStart.y - upY * descentUnits },
      { x: pBaseEnd.x - upX * descentUnits, y: pBaseEnd.y - upY * descentUnits },
      { x: pBaseEnd.x + upX * ascentUnits, y: pBaseEnd.y + upY * ascentUnits },
      { x: pBaseStart.x + upX * ascentUnits, y: pBaseStart.y + upY * ascentUnits },
    ];

    const cornersView = cornersPdf.map((pt) => pdfPointToViewNormalized(pt.x, pt.y, activeBox, totalRotation));
    const vStart = pdfPointToViewNormalized(pBaseStart.x, pBaseStart.y, activeBox, totalRotation);
    const vEnd = pdfPointToViewNormalized(pBaseEnd.x, pBaseEnd.y, activeBox, totalRotation);

    const minU = Math.min(...cornersView.map((p) => p.x));
    const maxU = Math.max(...cornersView.map((p) => p.x));
    const minV = Math.min(...cornersView.map((p) => p.y));
    const maxV = Math.max(...cornersView.map((p) => p.y));

    if (maxU < 0.002 || minU > 0.998 || maxV < 0.002 || minV > 0.998) {
      continue; // Outside active CropBox
    }

    const dViewPxX = (vEnd.x - vStart.x) * viewWidthPt;
    const dViewPxY = (vEnd.y - vStart.y) * viewHeightPt;
    const viewAngleDeg = Math.round((Math.atan2(dViewPxY, dViewPxX) * 180) / Math.PI);

    const style = styles[String(item.fontName ?? '')];
    const font = mapFontFamilyName(style?.fontFamily ?? String(item.fontName ?? ''));

    spans.push({
      text: item.str,
      baseU: vStart.x,
      baseV: vStart.y,
      minU,
      minV,
      maxU,
      maxV,
      fontSizePt,
      font,
      viewAngleDeg,
    });
  }

  // Merge adjacent horizontal spans (~0° in view space) sharing the same baseline
  const merged: CandidateSpan[] = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    const isHoriz = Math.abs(span.viewAngleDeg) <= 3;
    const prevHoriz = prev ? Math.abs(prev.viewAngleDeg) <= 3 : false;
    const lineTolV = ( (prev?.fontSizePt ?? span.fontSizePt) * 0.3 ) / Math.max(1, viewHeightPt);
    const maxGapU = ( (prev?.fontSizePt ?? span.fontSizePt) * 1.8 ) / Math.max(1, viewWidthPt);

    if (
      prev &&
      isHoriz &&
      prevHoriz &&
      Math.abs(span.baseV - prev.baseV) <= Math.max(0.003, lineTolV) &&
      span.minU >= prev.minU - 0.004 &&
      span.minU - prev.maxU <= maxGapU
    ) {
      const spaceThresholdU = (prev.fontSizePt * 0.22) / Math.max(1, viewWidthPt);
      const joiner =
        span.minU - prev.maxU > spaceThresholdU &&
        !prev.text.endsWith(' ') &&
        !span.text.startsWith(' ')
          ? ' '
          : '';
      prev.text = `${prev.text}${joiner}${span.text}`;
      prev.maxU = Math.max(prev.maxU, span.maxU);
      prev.minV = Math.min(prev.minV, span.minV);
      prev.maxV = Math.max(prev.maxV, span.maxV);
      prev.fontSizePt = Math.round(((prev.fontSizePt + span.fontSizePt) / 2) * 10) / 10;
    } else {
      merged.push({ ...span });
    }
  }

  const padU = 1.5 / Math.max(1, viewWidthPt);
  const padV = 1.5 / Math.max(1, viewHeightPt);

  return merged.slice(0, 300).map((line, index) => {
    const boxX = clampUnit(line.minU - padU, 0, 0.99);
    const boxY = clampUnit(line.minV - padV, 0, 0.99);
    const boxWidth = clampUnit(line.maxU - line.minU + padU * 2, 0.01, 1 - boxX);
    const boxHeight = clampUnit(line.maxV - line.minV + padV * 2, 0.01, 1 - boxY);

    return {
      id: `tb-${pageId}-${index}`,
      text: line.text,
      x: clampUnit(line.baseU, 0, 0.99),
      y: clampUnit(line.baseV, 0.005, 0.995),
      boxX,
      boxY,
      boxWidth,
      boxHeight,
      fontSize: line.fontSizePt,
      font: line.font,
      angleDeg: line.viewAngleDeg,
    };
  });
}
