/**
 * Importing a house design (PDF sheet or picture) as a tracing underlay.
 *
 * A PDF page knows its paper size in points (1/72 inch), so a drawing made at a
 * known scale such as 1:100 can be placed at its real size without calibration.
 * A picture has no physical size, so it is calibrated afterwards by two points.
 */
import { writable } from 'svelte/store';

/** Resolution used to rasterise a PDF sheet; enough to trace 5 cm details at 1:100. */
export const PDF_RENDER_DPI = 200;
/** Browsers (iOS Safari in particular) refuse canvases above ~16.7 megapixels. */
export const PLAN_PIXEL_LIMIT = 16_000_000;
export const PLAN_SIDE_LIMIT = 8192;
/** Common Polish architectural drawing scales (1:N). */
export const DRAWING_SCALES = [50, 100, 200] as const;
/** Architects' sheets exported from CAD often exceed 50 MB. */
export const PLAN_FILE_LIMIT = 100 * 1024 * 1024;
/** A full set of architectural drawings is about 20 sheets; each open PDF holds memory. */
export const PLAN_FILE_COUNT_LIMIT = 30;

/** macOS leaves "._name.pdf" metadata files beside copied files; they are not drawings. */
export function isMacMetadataFile(name: string): boolean {
  return /^\._/.test(name.split(/[\\/]/).pop() ?? name);
}

const CM_PER_POINT = 2.54 / 72;

/** Pixels per PDF point for a sheet of the given size, bounded by the pixel limits. */
export function pdfRenderScale(widthPt: number, heightPt: number, dpi = PDF_RENDER_DPI): number {
  if (!(widthPt > 0) || !(heightPt > 0)) throw new Error('Invalid page size');
  return Math.min(
    dpi / 72,
    Math.sqrt(PLAN_PIXEL_LIMIT / (widthPt * heightPt)),
    PLAN_SIDE_LIMIT / widthPt,
    PLAN_SIDE_LIMIT / heightPt,
  );
}

/** Real-world centimetres per rendered pixel for a sheet drawn at 1:`ratio`. */
export function cmPerPixelForDrawing(ratio: number, renderScale: number): number {
  if (!(ratio > 0) || !(renderScale > 0)) throw new Error('Invalid drawing scale');
  return CM_PER_POINT * ratio / renderScale;
}

const SCALE_KEY = 'plandom.planImport.scale';

/**
 * The last scale used for a PDF. A design's sheets share one scale (executive drawings
 * are often 1:50), and the scale cannot be read from a sheet whose text is outlined.
 */
export function loadDrawingScale(): string | null {
  try {
    const value = localStorage.getItem(SCALE_KEY);
    return value && parseDrawingScale(value) !== null ? value : null;
  } catch { return null; }
}

export function saveDrawingScale(ratio: number) {
  try { localStorage.setItem(SCALE_KEY, String(ratio)); } catch { /* the default stays 1:100 */ }
}

/** Validates a typed drawing scale such as "100" or "1:100"; returns N or null. */
export function parseDrawingScale(value: string): number | null {
  const match = value.trim().replace(/\s+/g, '').match(/^(?:1:)?(\d{1,4}(?:[.,]\d+)?)$/);
  if (!match) return null;
  const ratio = Number(match[1].replace(',', '.'));
  return ratio >= 1 && ratio <= 5000 ? ratio : null;
}

export function isPdfFile(file: { name: string; type: string }): boolean {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
}

export function isPdfBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && String.fromCharCode(...bytes.subarray(0, 5)) === '%PDF-';
}

const startsWith = (bytes: Uint8Array, signature: number[], offset = 0) =>
  bytes.length >= offset + signature.length && signature.every((byte, i) => bytes[offset + i] === byte);

/**
 * Recognises a sheet by its first bytes. Some phone file pickers hand over a PDF
 * with no extension and no type, so neither can be trusted on its own.
 */
export function sniffPlanFile(bytes: Uint8Array): { kind: 'pdf' } | { kind: 'image'; mime: string } | null {
  if (isPdfBytes(bytes)) return { kind: 'pdf' };
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return { kind: 'image', mime: 'image/png' };
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { kind: 'image', mime: 'image/jpeg' };
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return { kind: 'image', mime: 'image/gif' };
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return { kind: 'image', mime: 'image/webp' };
  return null;
}

/** File name without folders and extension, for naming a new floor. */
export function sheetBaseName(name: string): string {
  return (name.split(/[\\/]/).pop() ?? name).replace(/\.[a-z0-9]{1,5}$/i, '').trim().slice(0, 60) || name;
}

const plain = (text: string) => text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l');

/**
 * Reads the storey from a sheet's file name, e.g. "Rzut parteru.pdf" → 0.
 * Elevations, sections and the site plan are not floor plans, so they are left out.
 */
export function guessFloorLevel(name: string): number | 'skip' | null {
  const text = plain(sheetBaseName(name)).replace(/[_\-.]+/g, ' ');
  if (/elewac|przekr|sytuac|zagospodar|wizualiz|detal|zestawien|opis|okladk|strona tytul|wiezb|dach(?!ow)/.test(text)) return 'skip';
  if (/piwnic|suteren|podziem/.test(text)) return -1;
  if (/parter|\bkondygnacja 0\b/.test(text)) return 0;
  if (/\b(ii|2)\s*pietr|drugie pietro/.test(text)) return 2;
  if (/pietr|poddasz|strych|\bkondygnacja 1\b/.test(text)) return 1;
  return null;
}

export interface FloorChoice { id: string; level: number }

/**
 * Proposes a floor ('new', 'skip' or a floor id) for each sheet. A storey named
 * in the file wins; a named upper storey the project lacks becomes a new floor.
 * When some names say their storey, the unnamed sheets (boards, schedules) are
 * skipped; when none do, the sheets fill the free floors from the active one up.
 * A floor gets at most one sheet.
 */
export function suggestFloorTargets(names: string[], floors: FloorChoice[], activeFloorId: string): string[] {
  if (names.length === 1) return [floors.some(f => f.id === activeFloorId) ? activeFloorId : floors[0]?.id ?? 'skip'];
  const taken = new Set<string>();
  const guesses = names.map(guessFloorLevel);
  const named = guesses.some(guess => typeof guess === 'number');
  const topLevel = Math.max(...floors.map(f => f.level));
  const created = new Set<number>();
  const targets = guesses.map(guess => {
    if (guess === 'skip' || (guess === null && named)) return 'skip';
    if (guess === null) return '';
    const floor = floors.find(f => f.level === guess);
    if (floor) {
      if (taken.has(floor.id)) return 'skip';
      taken.add(floor.id);
      return floor.id;
    }
    if (guess > topLevel && !created.has(guess)) { created.add(guess); return 'new'; }
    return 'skip';
  });
  const active = floors.find(f => f.id === activeFloorId);
  const order = [...floors].sort((a, b) => a.level - b.level);
  const free = [...(active ? [active] : []), ...order.filter(f => f !== active && (!active || f.level > active.level)), ...order.filter(f => active && f.level < active.level)];
  return targets.map(target => {
    if (target) return target;
    const floor = free.find(f => !taken.has(f.id));
    if (!floor) return 'skip';
    taken.add(floor.id);
    return floor.id;
  });
}

/** Files dropped on the plan, waiting for the import dialog to pick them up. */
export const droppedPlanFiles = writable<File[] | null>(null);

export interface RenderedPage {
  dataUrl: string;
  width: number;
  height: number;
  /** Pixels per PDF point used for this render. */
  renderScale: number;
  widthPt: number;
  heightPt: number;
}

export interface PdfPlan {
  pageCount: number;
  render(pageNumber: number): Promise<RenderedPage>;
  thumbnail(pageNumber: number, maxSide?: number): Promise<string>;
  destroy(): Promise<void>;
}

/** Chooses the smaller of a lossless PNG and a high-quality JPEG; line drawings usually stay PNG. */
export function smallerEncoding(canvas: HTMLCanvasElement): string {
  const png = canvas.toDataURL('image/png');
  const jpeg = canvas.toDataURL('image/jpeg', 0.88);
  const valid = [png, jpeg].filter(url => /^data:image\/(?:png|jpeg);base64,/.test(url));
  if (!valid.length) throw new Error('This browser could not encode the page.');
  return valid.sort((a, b) => a.length - b.length)[0];
}

async function drawPage(page: import('pdfjs-dist').PDFPageProxy, scale: number) {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is unavailable in this browser.');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: context, viewport }).promise;
  return canvas;
}

/** One pdf.js worker for every open sheet; a worker per file would cost memory for each of 20 sheets. */
let sharedWorker: import('pdfjs-dist').PDFWorker | null = null;

/** Opens a PDF with pdf.js, loaded only when a PDF is actually chosen. */
export async function openPdfPlan(bytes: Uint8Array): Promise<PdfPlan> {
  if (!isPdfBytes(bytes)) throw new Error('This file is not a PDF.');
  const [pdfjs, worker] = await Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  if (sharedWorker?.destroyed) sharedWorker = null;
  sharedWorker ??= new pdfjs.PDFWorker();
  const task = pdfjs.getDocument({ data: bytes, enableXfa: false, worker: sharedWorker });
  const document = await task.promise;
  const page = (n: number) => {
    if (!Number.isInteger(n) || n < 1 || n > document.numPages) throw new Error('No such page.');
    return document.getPage(n);
  };
  return {
    pageCount: document.numPages,
    async render(pageNumber) {
      const pdfPage = await page(pageNumber);
      const base = pdfPage.getViewport({ scale: 1 });
      const renderScale = pdfRenderScale(base.width, base.height);
      const canvas = await drawPage(pdfPage, renderScale);
      const dataUrl = smallerEncoding(canvas);
      canvas.width = canvas.height = 0;
      return { dataUrl, width: Math.floor(base.width * renderScale), height: Math.floor(base.height * renderScale), renderScale, widthPt: base.width, heightPt: base.height };
    },
    async thumbnail(pageNumber, maxSide = 320) {
      const pdfPage = await page(pageNumber);
      const base = pdfPage.getViewport({ scale: 1 });
      const canvas = await drawPage(pdfPage, maxSide / Math.max(base.width, base.height));
      const url = canvas.toDataURL('image/jpeg', 0.8);
      canvas.width = canvas.height = 0;
      return url;
    },
    destroy: () => task.destroy(),
  };
}
