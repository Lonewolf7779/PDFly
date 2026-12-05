import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRef,
  PDFString,
} from 'pdf-lib';
import { AppError } from '../errors';
import { MAX_PDF_PAGES, validatePageDimensionsPt } from '../security/guards';
import { hasSignature } from '../utils/files';
import type { UploadedFile } from './pdf.service';

export const MAX_PREFLIGHT_OBJECTS = 25_000;
export const MAX_PREFLIGHT_DEPTH = 32;

export type AcroFormFieldKind = 'text' | 'checkbox' | 'radio' | 'choice' | 'button' | 'unknown';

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
  acroFormFieldTypes: AcroFormFieldKind[];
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

const INSPECTION_NOTE =
  'Structural PDF inspection only; PDFly does not perform cryptographic PKCS#7/PAdES certificate or digest validation.';

function nameStr(obj: PDFObject | undefined): string {
  if (!obj) return '';
  if (obj instanceof PDFName) return obj.asString();
  return String(obj);
}

function numVal(obj: PDFObject | undefined): number | null {
  if (obj instanceof PDFNumber) return obj.asNumber();
  return null;
}

function hasEncryptTrailerMarker(buffer: Buffer): boolean {
  const tailSize = Math.min(buffer.length, 65_536);
  const tail = buffer.subarray(buffer.length - tailSize).toString('latin1');
  return /\/Encrypt\b/.test(tail);
}

/**
 * Passively inspects an explicit or named destination object without executing actions.
 */
function inspectDestination(
  doc: PDFDocument,
  destObj: PDFObject | undefined,
  state: { hasInternal: boolean; hasInteger: boolean },
): void {
  if (!destObj) return;
  const resolved = destObj instanceof PDFRef ? doc.context.lookup(destObj) : destObj;
  if (!resolved) return;
  if (resolved instanceof PDFName || resolved instanceof PDFString || resolved instanceof PDFHexString) {
    state.hasInternal = true;
    return;
  }
  if (resolved instanceof PDFArray && resolved.size() > 0) {
    const target = resolved.get(0);
    if (target instanceof PDFRef) {
      state.hasInternal = true;
    } else if (target instanceof PDFNumber) {
      state.hasInternal = true;
      state.hasInteger = true;
    } else {
      const targetResolved = doc.context.lookup(target);
      if (targetResolved instanceof PDFNumber) {
        state.hasInternal = true;
        state.hasInteger = true;
      } else if (targetResolved instanceof PDFDict) {
        state.hasInternal = true;
      }
    }
  } else if (resolved instanceof PDFDict) {
    const dEntry = resolved.get(PDFName.of('D'));
    if (dEntry) inspectDestination(doc, dEntry, state);
  }
}

/**
 * Passively inspects an Action (/A) or Additional-Actions (/AA) dictionary for JavaScript or GoTo links.
 * Never executes any action or script.
 */
function inspectActionPassive(
  doc: PDFDocument,
  actionObj: PDFObject | undefined,
  state: { hasInternal: boolean; hasInteger: boolean; hasJs: boolean },
  depth = 0,
): void {
  if (!actionObj || depth > 8) return;
  const resolved = actionObj instanceof PDFRef ? doc.context.lookup(actionObj) : actionObj;
  if (resolved instanceof PDFDict) {
    const actionType = nameStr(resolved.get(PDFName.of('S')));
    if (actionType === '/JavaScript' || resolved.has(PDFName.of('JS'))) {
      state.hasJs = true;
    }
    if (actionType === '/GoTo') {
      state.hasInternal = true;
      inspectDestination(doc, resolved.get(PDFName.of('D')), state);
    }
    const next = resolved.get(PDFName.of('Next'));
    if (next instanceof PDFArray) {
      for (let i = 0; i < Math.min(next.size(), 16); i += 1) {
        inspectActionPassive(doc, next.get(i), state, depth + 1);
      }
    } else if (next) {
      inspectActionPassive(doc, next, state, depth + 1);
    }
  }
}

function inspectSignatureDict(
  doc: PDFDocument,
  sigDict: PDFDict,
  sigState: {
    sigDictRefs: Set<string>;
    hasByteRange: boolean;
    hasCert: boolean;
    docMdpP: 1 | 2 | 3 | null;
    hasFieldMdp: boolean;
  },
  refKey?: string,
): void {
  if (refKey) sigState.sigDictRefs.add(refKey);
  else sigState.sigDictRefs.add(`inline-${sigState.sigDictRefs.size + 1}`);

  const byteRange = sigDict.lookupMaybe(PDFName.of('ByteRange'), PDFArray);
  if (byteRange && byteRange.size() >= 4) {
    sigState.hasByteRange = true;
  } else if (sigDict.has(PDFName.of('ByteRange'))) {
    sigState.hasByteRange = true;
  }

  const refArr = sigDict.lookupMaybe(PDFName.of('Reference'), PDFArray);
  if (refArr) {
    const cap = Math.min(refArr.size(), 32);
    for (let i = 0; i < cap; i += 1) {
      const refEntry = doc.context.lookupMaybe(refArr.get(i), PDFDict);
      if (!refEntry) continue;
      const method = nameStr(refEntry.get(PDFName.of('TransformMethod')));
      const params = refEntry.lookupMaybe(PDFName.of('TransformParams'), PDFDict);
      if (method === '/DocMDP') {
        sigState.hasCert = true;
        const pNum = numVal(params?.get(PDFName.of('P')));
        if (pNum === 1 || pNum === 2 || pNum === 3) {
          sigState.docMdpP = pNum;
        } else if (sigState.docMdpP === null) {
          sigState.docMdpP = 2; // ISO 32000 default /P for DocMDP is 2
        }
      } else if (method === '/FieldMDP') {
        sigState.hasFieldMdp = true;
      }
    }
  }
}

function isSignatureDictionary(dict: PDFDict): boolean {
  const t = nameStr(dict.get(PDFName.of('Type')));
  if (t === '/Sig' || t === '/DocTimeStamp') return true;
  if (dict.has(PDFName.of('ByteRange')) && (dict.has(PDFName.of('Contents')) || dict.has(PDFName.of('Filter')))) {
    return true;
  }
  return false;
}

/**
 * Inspects an already-loaded PDFDocument within strict object and recursion bounds.
 */
export function inspectLoadedPdfDocument(doc: PDFDocument): DocumentPreflight {
  let pageCount = 0;
  try {
    pageCount = doc.getPageCount();
  } catch {
    throw new AppError('Could not read pages in this PDF document. It may be corrupted.', 422, 'CORRUPT_PDF');
  }
  if (pageCount === 0) {
    throw new AppError('This PDF document contains no readable pages or is corrupted.', 422, 'EMPTY_PDF');
  }
  if (pageCount > MAX_PDF_PAGES) {
    throw new AppError(`PDFs with more than ${MAX_PDF_PAGES} pages are not supported.`, 413, 'TOO_MANY_PAGES');
  }

  let inspectionComplete = true;
  let inspectedObjects = 0;
  const bumpBudget = (): boolean => {
    inspectedObjects += 1;
    if (inspectedObjects > MAX_PREFLIGHT_OBJECTS) {
      inspectionComplete = false;
      return false;
    }
    return true;
  };

  const catalog = doc.catalog;
  const sigState = {
    sigDictRefs: new Set<string>(),
    hasByteRange: false,
    hasCert: false,
    docMdpP: null as 1 | 2 | 3 | null,
    hasFieldMdp: false,
  };
  const actionState = {
    hasInternal: false,
    hasInteger: false,
    hasJs: false,
  };

  // 1. Bounded indirect object scan to catch detached or non-standard /Sig dictionaries
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!bumpBudget()) break;
    if (obj instanceof PDFDict && isSignatureDictionary(obj)) {
      inspectSignatureDict(doc, obj, sigState, ref.toString());
    }
  }

  // 2. Catalog-level structures
  const hasStructTree = catalog.has(PDFName.of('StructTreeRoot'));
  const markInfoDict = catalog.lookupMaybe(PDFName.of('MarkInfo'), PDFDict);
  const hasMarkInfo = Boolean(markInfoDict) || catalog.has(PDFName.of('MarkInfo'));
  const markedObj = markInfoDict?.get(PDFName.of('Marked'));
  const isMarkedContent = markedObj instanceof PDFBool ? markedObj.asBoolean() : false;
  const hasPageLabels = catalog.has(PDFName.of('PageLabels'));
  const hasOptionalContent = catalog.has(PDFName.of('OCProperties'));
  const hasUnsupportedCollection = catalog.has(PDFName.of('Collection'));

  // Catalog /Perms (DocMDP certification / UR3 usage rights)
  const permsDict = catalog.lookupMaybe(PDFName.of('Perms'), PDFDict);
  if (permsDict) {
    const docMdpRaw = permsDict.get(PDFName.of('DocMDP'));
    const docMdpDict = permsDict.lookupMaybe(PDFName.of('DocMDP'), PDFDict);
    if (docMdpDict) {
      sigState.hasCert = true;
      inspectSignatureDict(
        doc,
        docMdpDict,
        sigState,
        docMdpRaw instanceof PDFRef ? docMdpRaw.toString() : undefined,
      );
      if (sigState.docMdpP === null) {
        sigState.docMdpP = 2;
      }
    }
    const urDict = permsDict.lookupMaybe(PDFName.of('UR3'), PDFDict) ?? permsDict.lookupMaybe(PDFName.of('UR'), PDFDict);
    if (urDict) {
      inspectSignatureDict(doc, urDict, sigState);
    }
  }

  // Catalog /Names (Dests, EmbeddedFiles, JavaScript) & /Dests & /AF
  let hasNamedDestinations = catalog.has(PDFName.of('Dests'));
  let hasEmbeddedAttachments = catalog.has(PDFName.of('AF'));
  const namesDict = catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  if (namesDict) {
    if (namesDict.has(PDFName.of('Dests'))) {
      hasNamedDestinations = true;
      const destsTree = namesDict.lookupMaybe(PDFName.of('Dests'), PDFDict);
      const namesArr = destsTree?.lookupMaybe(PDFName.of('Names'), PDFArray);
      if (namesArr) {
        for (let i = 1; i < Math.min(namesArr.size(), 200); i += 2) {
          inspectDestination(doc, namesArr.get(i), actionState);
        }
      }
    }
    if (namesDict.has(PDFName.of('EmbeddedFiles'))) {
      hasEmbeddedAttachments = true;
    }
    if (namesDict.has(PDFName.of('JavaScript'))) {
      actionState.hasJs = true;
    }
  }

  const legacyDestsDict = catalog.lookupMaybe(PDFName.of('Dests'), PDFDict);
  if (legacyDestsDict) {
    for (const key of legacyDestsDict.keys().slice(0, 200)) {
      inspectDestination(doc, legacyDestsDict.get(key), actionState);
    }
  }

  // Catalog /OpenAction and /AA
  const openAction = catalog.get(PDFName.of('OpenAction'));
  if (openAction instanceof PDFArray) {
    inspectDestination(doc, openAction, actionState);
  } else if (openAction) {
    inspectActionPassive(doc, openAction, actionState);
  }
  const catalogAA = catalog.lookupMaybe(PDFName.of('AA'), PDFDict);
  if (catalogAA) {
    for (const key of catalogAA.keys()) {
      inspectActionPassive(doc, catalogAA.get(key), actionState);
    }
  }

  // Catalog /Outlines bounded traversal
  const outlinesDict = catalog.lookupMaybe(PDFName.of('Outlines'), PDFDict);
  let hasOutlines = false;
  let outlineCount = 0;
  if (outlinesDict) {
    const visitedOutlines = new Set<string>();
    const walkOutlines = (nodeObj: PDFObject | undefined, depth: number): void => {
      if (!nodeObj || depth > MAX_PREFLIGHT_DEPTH || !inspectionComplete) return;
      if (nodeObj instanceof PDFRef) {
        const key = nodeObj.toString();
        if (visitedOutlines.has(key)) return;
        visitedOutlines.add(key);
      }
      if (!bumpBudget()) return;
      const item = nodeObj instanceof PDFRef ? doc.context.lookupMaybe(nodeObj, PDFDict) : nodeObj instanceof PDFDict ? nodeObj : undefined;
      if (!item) return;
      hasOutlines = true;
      outlineCount += 1;
      inspectDestination(doc, item.get(PDFName.of('Dest')), actionState);
      inspectActionPassive(doc, item.get(PDFName.of('A')), actionState);
      walkOutlines(item.get(PDFName.of('First')), depth + 1);
      walkOutlines(item.get(PDFName.of('Next')), depth);
    };
    const firstOutline = outlinesDict.get(PDFName.of('First'));
    if (firstOutline) {
      walkOutlines(firstOutline, 1);
    } else if (outlinesDict.has(PDFName.of('Count'))) {
      const c = numVal(outlinesDict.get(PDFName.of('Count')));
      if (c && c > 0) hasOutlines = true;
    }
  }

  // 3. Catalog /AcroForm bounded field hierarchy traversal
  const acroFormDict = catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  let hasXfaForm = false;
  let sigFlagsHasSig = false;
  const visitedFieldRefs = new Set<string>();
  const sigWidgetRefs = new Set<string>();
  const interactiveFieldRefs = new Set<string>();
  const fieldKindsSet = new Set<AcroFormFieldKind>();

  const classifyFieldKind = (ft: string, ff: number): AcroFormFieldKind => {
    if (ft === '/Tx') return 'text';
    if (ft === '/Ch') return 'choice';
    if (ft === '/Btn') {
      if ((ff & (1 << 16)) !== 0) return 'button';
      if ((ff & (1 << 15)) !== 0) return 'radio';
      return 'checkbox';
    }
    return 'unknown';
  };

  const walkField = (
    fieldObj: PDFObject | undefined,
    inheritedFt: string,
    inheritedFf: number,
    depth: number,
  ): void => {
    if (!fieldObj || depth > MAX_PREFLIGHT_DEPTH || !inspectionComplete) return;
    let refKey: string | undefined;
    if (fieldObj instanceof PDFRef) {
      refKey = fieldObj.toString();
      if (visitedFieldRefs.has(refKey)) return;
      visitedFieldRefs.add(refKey);
    }
    if (!bumpBudget()) return;
    const dict = fieldObj instanceof PDFRef ? doc.context.lookupMaybe(fieldObj, PDFDict) : fieldObj instanceof PDFDict ? fieldObj : undefined;
    if (!dict) return;

    const ownFt = nameStr(dict.get(PDFName.of('FT'))) || inheritedFt;
    const ownFfNum = numVal(dict.get(PDFName.of('Ff')));
    const effectiveFf = ownFfNum !== null ? ownFfNum : inheritedFf;

    if (dict.has(PDFName.of('Lock'))) {
      sigState.hasFieldMdp = true;
    }
    inspectActionPassive(doc, dict.get(PDFName.of('A')), actionState);
    const aaDict = dict.lookupMaybe(PDFName.of('AA'), PDFDict);
    if (aaDict) {
      for (const k of aaDict.keys()) inspectActionPassive(doc, aaDict.get(k), actionState);
    }

    const kids = dict.lookupMaybe(PDFName.of('Kids'), PDFArray);
    // Determine if kids are child fields (have /T) or pure widget annotations of this terminal field
    let hasNamedChildField = false;
    if (kids) {
      for (let i = 0; i < Math.min(kids.size(), 500); i += 1) {
        const kidDict = doc.context.lookupMaybe(kids.get(i), PDFDict);
        if (kidDict?.has(PDFName.of('T'))) {
          hasNamedChildField = true;
          break;
        }
      }
    }

    if (ownFt === '/Sig') {
      if (!hasNamedChildField) {
        sigWidgetRefs.add(refKey ?? `sig-field-${sigWidgetRefs.size + 1}`);
      }
      const vRaw = dict.get(PDFName.of('V'));
      const vDict = dict.lookupMaybe(PDFName.of('V'), PDFDict);
      if (vDict) {
        inspectSignatureDict(doc, vDict, sigState, vRaw instanceof PDFRef ? vRaw.toString() : undefined);
      }
    } else if (ownFt && !hasNamedChildField) {
      interactiveFieldRefs.add(refKey ?? `form-field-${interactiveFieldRefs.size + 1}`);
      fieldKindsSet.add(classifyFieldKind(ownFt, effectiveFf));
    }

    if (kids) {
      for (let i = 0; i < Math.min(kids.size(), 500); i += 1) {
        const kidObj = kids.get(i);
        const kidDict = doc.context.lookupMaybe(kidObj, PDFDict);
        if (!kidDict) continue;
        // Only recurse as field if it has /T or /FT or /Kids; pure widget kids of an already-counted terminal field don't double-count
        if (hasNamedChildField || (!ownFt && (kidDict.has(PDFName.of('FT')) || kidDict.has(PDFName.of('Kids'))))) {
          walkField(kidObj, ownFt, effectiveFf, depth + 1);
        } else {
          if (kidObj instanceof PDFRef) {
            visitedFieldRefs.add(kidObj.toString());
          }
          // Inspect widget kid for /Lock or /V /Sig
          if (kidDict.has(PDFName.of('Lock'))) sigState.hasFieldMdp = true;
          const kvRaw = kidDict.get(PDFName.of('V'));
          const kvDict = kidDict.lookupMaybe(PDFName.of('V'), PDFDict);
          if (kvDict && isSignatureDictionary(kvDict)) {
            inspectSignatureDict(doc, kvDict, sigState, kvRaw instanceof PDFRef ? kvRaw.toString() : undefined);
          }
        }
      }
    }
  };

  if (acroFormDict) {
    if (acroFormDict.has(PDFName.of('XFA'))) {
      hasXfaForm = true;
    }
    const sigFlags = numVal(acroFormDict.get(PDFName.of('SigFlags')));
    if (sigFlags !== null && (sigFlags & 1) !== 0) {
      sigFlagsHasSig = true;
    }
    const fieldsArr = acroFormDict.lookupMaybe(PDFName.of('Fields'), PDFArray);
    if (fieldsArr) {
      for (let i = 0; i < Math.min(fieldsArr.size(), 5_000); i += 1) {
        walkField(fieldsArr.get(i), '', 0, 1);
      }
    }
  }

  // 4. Per-page inspection (dimensions, annotations, orphan widgets, raster XObjects)
  let existingAnnotationCount = 0;
  const annotSubtypesSet = new Set<string>();
  const rasterXObjectRefs = new Set<string>();

  const inspectResourcesForImages = (resDict: PDFDict | undefined, depth: number): void => {
    if (!resDict || depth > 3 || !inspectionComplete) return;
    const xObjDict = resDict.lookupMaybe(PDFName.of('XObject'), PDFDict);
    if (!xObjDict) return;
    for (const key of xObjDict.keys()) {
      if (!bumpBudget()) return;
      const raw = xObjDict.get(key);
      const refStr = raw instanceof PDFRef ? raw.toString() : `inline-xobj-${rasterXObjectRefs.size}`;
      const looked = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
      const dict =
        looked && typeof looked === 'object' && 'dict' in looked && (looked as { dict?: unknown }).dict instanceof PDFDict
          ? ((looked as { dict: PDFDict }).dict)
          : looked instanceof PDFDict
            ? looked
            : undefined;
      if (!dict) continue;
      const subtype = nameStr(dict.get(PDFName.of('Subtype')));
      if (subtype === '/Image') {
        rasterXObjectRefs.add(refStr);
      } else if (subtype === '/Form') {
        const nestedRes = dict.lookupMaybe(PDFName.of('Resources'), PDFDict);
        inspectResourcesForImages(nestedRes, depth + 1);
      }
    }
  };

  for (let pageIdx = 0; pageIdx < pageCount; pageIdx += 1) {
    const page = doc.getPage(pageIdx);
    const media = page.getMediaBox();
    validatePageDimensionsPt(media.width, media.height);
    const crop = page.getCropBox();
    validatePageDimensionsPt(crop.width, crop.height);

    inspectResourcesForImages(page.node.Resources(), 0);

    const pageAA = page.node.lookupMaybe(PDFName.of('AA'), PDFDict);
    if (pageAA) {
      for (const k of pageAA.keys()) inspectActionPassive(doc, pageAA.get(k), actionState);
    }

    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) continue;
    for (let i = 0; i < Math.min(annots.size(), 2_000); i += 1) {
      if (!bumpBudget()) break;
      const rawAnnot = annots.get(i);
      const annotRefKey = rawAnnot instanceof PDFRef ? rawAnnot.toString() : undefined;
      const annotDict = doc.context.lookupMaybe(rawAnnot, PDFDict);
      if (!annotDict) continue;

      existingAnnotationCount += 1;
      const subtype = nameStr(annotDict.get(PDFName.of('Subtype'))) || '/Unknown';
      annotSubtypesSet.add(subtype);

      if (subtype === '/FileAttachment') {
        hasEmbeddedAttachments = true;
      }

      inspectDestination(doc, annotDict.get(PDFName.of('Dest')), actionState);
      inspectActionPassive(doc, annotDict.get(PDFName.of('A')), actionState);
      const annotAA = annotDict.lookupMaybe(PDFName.of('AA'), PDFDict);
      if (annotAA) {
        for (const k of annotAA.keys()) inspectActionPassive(doc, annotAA.get(k), actionState);
      }

      if (subtype === '/Widget') {
        // Resolve inherited /FT along /Parent chain if needed
        let ft = nameStr(annotDict.get(PDFName.of('FT')));
        let ff = numVal(annotDict.get(PDFName.of('Ff'))) ?? 0;
        let parentObj = annotDict.get(PDFName.of('Parent'));
        let hops = 0;
        while (!ft && parentObj && hops < 12) {
          const parentDict = doc.context.lookupMaybe(parentObj, PDFDict);
          if (!parentDict) break;
          ft = nameStr(parentDict.get(PDFName.of('FT')));
          const pFf = numVal(parentDict.get(PDFName.of('Ff')));
          if (pFf !== null) ff = pFf;
          parentObj = parentDict.get(PDFName.of('Parent'));
          hops += 1;
        }
        if (annotDict.has(PDFName.of('Lock'))) {
          sigState.hasFieldMdp = true;
        }
        const vRaw = annotDict.get(PDFName.of('V'));
        const vDict = annotDict.lookupMaybe(PDFName.of('V'), PDFDict);
        if (ft === '/Sig' || (vDict && isSignatureDictionary(vDict))) {
          if (annotRefKey && !visitedFieldRefs.has(annotRefKey)) {
            sigWidgetRefs.add(annotRefKey);
          } else if (!annotRefKey) {
            sigWidgetRefs.add(`page-${pageIdx}-sig-${i}`);
          }
          if (vDict) {
            inspectSignatureDict(doc, vDict, sigState, vRaw instanceof PDFRef ? vRaw.toString() : undefined);
          }
        } else if (ft && (!annotRefKey || !visitedFieldRefs.has(annotRefKey))) {
          // Orphan widget not listed in /AcroForm /Fields
          interactiveFieldRefs.add(annotRefKey ?? `page-${pageIdx}-widget-${i}`);
          fieldKindsSet.add(classifyFieldKind(ft, ff));
        }
      }
    }
  }

  const signatureFieldCount = sigWidgetRefs.size;
  const signatureDictCount = sigState.sigDictRefs.size;
  const hasDigitalSignature =
    signatureFieldCount > 0 ||
    signatureDictCount > 0 ||
    sigState.hasByteRange ||
    sigState.hasCert ||
    sigState.hasFieldMdp ||
    (sigFlagsHasSig && (signatureFieldCount > 0 || signatureDictCount > 0));

  const acroFormFieldCount = interactiveFieldRefs.size;
  const hasAcroForm = acroFormFieldCount > 0 || hasXfaForm;
  const hasJavaScriptActions = actionState.hasJs;

  const warnings: string[] = [];
  let blockedReasonCode: DocumentPreflightRestrictions['blockedReasonCode'];
  let canModify = true;

  if (!inspectionComplete || hasXfaForm || hasUnsupportedCollection) {
    canModify = false;
    blockedReasonCode = 'UNSUPPORTED_PDF_STRUCTURE';
    if (!inspectionComplete) {
      warnings.push('Document object graph exceeds bounded preflight inspection limits.');
    }
    if (hasXfaForm) {
      warnings.push('Document contains dynamic XFA XML form structures (/XFA) which cannot be safely edited.');
    }
    if (hasUnsupportedCollection) {
      warnings.push('Document is a PDF Portfolio/Collection (/Collection) which cannot be modified in the page editor.');
    }
  } else if (hasDigitalSignature) {
    canModify = false;
    blockedReasonCode = 'SIGNED_PDF_EDITING_UNSUPPORTED';
    warnings.push(
      'This PDF contains a cryptographic digital signature or certification (DocMDP/FieldMDP). Saving edits is blocked because modifying document bytes would invalidate the signature.',
    );
  }

  if (hasAcroForm && canModify) {
    warnings.push(
      'Interactive AcroForm fields detected. Existing fillable fields and values are preserved during unrelated edits; direct field value editing is restricted so forms are never silently flattened.',
    );
  }
  if (hasJavaScriptActions) {
    warnings.push('Embedded PDF JavaScript actions were detected passively and are never executed by PDFly.');
  }

  const canReorderPages =
    canModify && !hasStructTree && !hasPageLabels && !actionState.hasInteger;
  const canDeletePages =
    canModify &&
    !hasStructTree &&
    !hasAcroForm &&
    !hasOutlines &&
    !hasNamedDestinations &&
    !actionState.hasInternal &&
    !hasPageLabels &&
    !actionState.hasInteger;
  const canDuplicatePages =
    canModify && !hasAcroForm && !hasStructTree && !hasPageLabels && !actionState.hasInteger;
  const canInsertBlankPages =
    canModify && !hasStructTree && !hasPageLabels && !actionState.hasInteger;

  return {
    pageCount,
    isEncrypted: false,
    inspectionComplete,
    hasAcroForm,
    acroFormFieldCount,
    acroFormFieldTypes: Array.from(fieldKindsSet).sort(),
    hasXfaForm,
    hasDigitalSignature,
    signatureFieldCount,
    signatureDictCount,
    hasByteRange: sigState.hasByteRange,
    hasCertificationSignature: sigState.hasCert,
    docMdpPermission: sigState.docMdpP,
    hasFieldMdp: sigState.hasFieldMdp,
    hasOutlines,
    outlineCount,
    hasNamedDestinations,
    hasEmbeddedAttachments,
    hasStructTree,
    hasMarkInfo,
    isMarkedContent,
    hasPageLabels,
    hasOptionalContent,
    existingAnnotationCount,
    existingAnnotationSubtypes: Array.from(annotSubtypesSet).sort(),
    hasInternalLinkDestinations: actionState.hasInternal,
    hasIntegerDestinations: actionState.hasInteger,
    hasEmbeddedRasterImages: rasterXObjectRefs.size > 0,
    rasterImageCount: rasterXObjectRefs.size,
    hasJavaScriptActions: actionState.hasJs,
    hasUnsupportedCollection,
    restrictions: {
      canModify,
      canModifyInteractiveFields: !hasAcroForm && canModify,
      canReorderPages,
      canDeletePages,
      canDuplicatePages,
      canInsertBlankPages,
      ...(blockedReasonCode ? { blockedReasonCode } : {}),
      warnings,
    },
    inspectionNote: INSPECTION_NOTE,
  };
}

/**
 * Inspects an uploaded PDF file buffer for capability and restriction metadata without mutating it.
 * Detects encrypted documents cleanly as structured preflight restrictions on the preflight endpoint,
 * while throwing deterministic AppErrors for non-PDF or corrupted inputs.
 */
export async function inspectPdfPreflight(file: UploadedFile): Promise<DocumentPreflight> {
  if (!hasSignature(file.buffer, 'pdf')) {
    throw new AppError('Uploaded file is not a valid PDF document.', 415, 'INVALID_PDF');
  }

  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(file.buffer, { updateMetadata: false });
  } catch {
    // Check if document is encrypted (valid xref/trailer with /Encrypt) vs corrupted
    let encryptedDoc: PDFDocument | null = null;
    try {
      const candidate = await PDFDocument.load(file.buffer, {
        ignoreEncryption: true,
        updateMetadata: false,
      });
      if (candidate.isEncrypted || hasEncryptTrailerMarker(file.buffer)) {
        encryptedDoc = candidate;
      }
    } catch {
      encryptedDoc = null;
    }

    if (encryptedDoc) {
      let pageCount = 0;
      try {
        pageCount = encryptedDoc.getPageCount();
      } catch {
        pageCount = 0;
      }
      return {
        pageCount,
        isEncrypted: true,
        inspectionComplete: false,
        hasAcroForm: false,
        acroFormFieldCount: 0,
        acroFormFieldTypes: [],
        hasXfaForm: false,
        hasDigitalSignature: false,
        signatureFieldCount: 0,
        signatureDictCount: 0,
        hasByteRange: false,
        hasCertificationSignature: false,
        docMdpPermission: null,
        hasFieldMdp: false,
        hasOutlines: false,
        outlineCount: 0,
        hasNamedDestinations: false,
        hasEmbeddedAttachments: false,
        hasStructTree: false,
        hasMarkInfo: false,
        isMarkedContent: false,
        hasPageLabels: false,
        hasOptionalContent: false,
        existingAnnotationCount: 0,
        existingAnnotationSubtypes: [],
        hasInternalLinkDestinations: false,
        hasIntegerDestinations: false,
        hasEmbeddedRasterImages: false,
        rasterImageCount: 0,
        hasJavaScriptActions: false,
        hasUnsupportedCollection: false,
        restrictions: {
          canModify: false,
          canModifyInteractiveFields: false,
          canReorderPages: false,
          canDeletePages: false,
          canDuplicatePages: false,
          canInsertBlankPages: false,
          blockedReasonCode: 'ENCRYPTED_PDF_UNSUPPORTED',
          warnings: ['Encrypted or password-protected PDFs cannot be modified directly in the editor.'],
        },
        inspectionNote: INSPECTION_NOTE,
      };
    }

    throw new AppError(
      'Could not read this PDF document. It may be password-protected or corrupted.',
      422,
      'UNREADABLE_PDF',
    );
  }

  return inspectLoadedPdfDocument(doc);
}
