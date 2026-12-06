export interface RecolorPalette {
  bg: number; // 0xAARRGGBB
  fg: number; // 0xAARRGGBB
  intensity: number; // 0..1
  flat: number; // 0..0.49
}

export interface TileMask {
  alpha: Uint8Array;
  size: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  fillRatio: number;
}

/** Parses "#RRGGBB" or "RRGGBB" into 0xFFRRGGBB, or null if invalid. */
export function parseHexColor(text: string): number | null {
  const t = text.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(t)) return null;
  return (0xff000000 | parseInt(t, 16)) >>> 0;
}

export function argbToCssHex(argb: number | null): string {
  if (argb === null) return '#808080';
  const rgb = (argb & 0xffffff).toString(16).padStart(6, '0');
  return `#${rgb}`;
}

/** Reads width from PNG IHDR chunk without decoding pixels. */
export function readPngWidth(bytes: Uint8Array): number | null {
  if (bytes.length < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w = view.getUint32(16, false);
  return w > 0 ? w : null;
}

async function decodePng(bytes: Uint8Array): Promise<ImageBitmap> {
  const blob = new Blob([new Uint8Array(bytes)], { type: 'image/png' });
  return createImageBitmap(blob);
}

type CanvasPair = [HTMLCanvasElement | OffscreenCanvas, CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D];
const canvasPool = new Map<string, CanvasPair[]>();

function createCanvas(w: number, h: number): CanvasPair {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    return [canvas, ctx];
  }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return [canvas, ctx];
}

function acquireCanvas(w: number, h: number): CanvasPair {
  const key = `${w}x${h}`;
  const list = canvasPool.get(key);
  if (list && list.length > 0) {
    const pair = list.pop()!;
    pair[1].clearRect(0, 0, w, h);
    return pair;
  }
  return createCanvas(w, h);
}

function releaseCanvas(w: number, h: number, pair: CanvasPair): void {
  const key = `${w}x${h}`;
  let list = canvasPool.get(key);
  if (!list) {
    list = [];
    canvasPool.set(key, list);
  }
  if (list.length < 4) {
    list.push(pair);
  }
}

async function canvasToPngBytes(canvas: HTMLCanvasElement | OffscreenCanvas): Promise<Uint8Array> {
  if ('convertToBlob' in canvas) {
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return new Uint8Array(await blob.arrayBuffer());
  }
  const blob = await new Promise<Blob>((resolve, reject) => {
    (canvas as HTMLCanvasElement).toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('Failed to encode PNG'));
    }, 'image/png');
  });
  return new Uint8Array(await blob.arrayBuffer());
}

function imageDataToArgb(data: Uint8ClampedArray): Uint32Array {
  const len = data.length >>> 2;
  const out = new Uint32Array(len);
  for (let i = 0, j = 0; i < len; i++, j += 4) {
    out[i] = ((data[j + 3] << 24) | (data[j] << 16) | (data[j + 1] << 8) | data[j + 2]) >>> 0;
  }
  return out;
}

function argbToImageData(argb: Uint32Array, data: Uint8ClampedArray): void {
  const len = argb.length;
  for (let i = 0, j = 0; i < len; i++, j += 4) {
    const px = argb[i];
    data[j] = (px >>> 16) & 0xff;
    data[j + 1] = (px >>> 8) & 0xff;
    data[j + 2] = px & 0xff;
    data[j + 3] = (px >>> 24) & 0xff;
  }
}

function analyzeAlphaShape(
  alpha: Uint8Array,
  w: number,
  h: number
): { solidCount: number; x1: number; y1: number; x2: number; y2: number; fillRatio: number } {
  let solidCount = 0;
  let opaqueCount = 0;
  let x1 = w;
  let y1 = h;
  let x2 = -1;
  let y2 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const a = alpha[row + x];
      if (a >= 235) solidCount++;
      if (a >= 128) {
        opaqueCount++;
        if (x < x1) x1 = x;
        if (x > x2) x2 = x;
        if (y < y1) y1 = y;
        if (y > y2) y2 = y;
      }
    }
  }
  const bw = x2 >= x1 ? x2 - x1 + 1 : 0;
  const bh = y2 >= y1 ? y2 - y1 + 1 : 0;
  const fillRatio = bw > 0 && bh > 0 ? opaqueCount / (bw * bh) : 0;
  return { solidCount, x1, y1, x2, y2, fillRatio };
}

function computeMedianAlpha(alphas: Uint8Array[], len: number): Uint8Array {
  const n = alphas.length;
  const medianAlpha = new Uint8Array(len);
  const scratch = new Uint8Array(n);
  const mid = n >>> 1;

  for (let i = 0; i < len; i++) {
    const first = alphas[0][i];
    let allSame = true;
    scratch[0] = first;
    for (let k = 1; k < n; k++) {
      const v = alphas[k][i];
      scratch[k] = v;
      if (v !== first) allSame = false;
    }
    if (allSame) {
      medianAlpha[i] = first;
    } else {
      scratch.sort();
      medianAlpha[i] = scratch[mid];
    }
  }
  return medianAlpha;
}

const resizedMaskCache = new WeakMap<TileMask, Map<number, TileMask>>();

function getResizedTileMask(mask: TileMask, targetSize: number): TileMask {
  if (mask.size === targetSize) return mask;
  let bySize = resizedMaskCache.get(mask);
  if (!bySize) {
    bySize = new Map<number, TileMask>();
    resizedMaskCache.set(mask, bySize);
  }
  const cached = bySize.get(targetSize);
  if (cached) return cached;

  const srcSize = mask.size;
  const dstAlpha = new Uint8Array(targetSize * targetSize);
  const scale = srcSize / targetSize;
  for (let y = 0; y < targetSize; y++) {
    const sy = Math.min(srcSize - 1, Math.max(0, (y + 0.5) * scale - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcSize - 1, y0 + 1);
    const fy = sy - y0;
    const row0 = y0 * srcSize;
    const row1 = y1 * srcSize;
    const dstRow = y * targetSize;
    for (let x = 0; x < targetSize; x++) {
      const sx = Math.min(srcSize - 1, Math.max(0, (x + 0.5) * scale - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcSize - 1, x0 + 1);
      const fx = sx - x0;
      const a00 = mask.alpha[row0 + x0];
      const a10 = mask.alpha[row0 + x1];
      const a01 = mask.alpha[row1 + x0];
      const a11 = mask.alpha[row1 + x1];
      const top = a00 + (a10 - a00) * fx;
      const bot = a01 + (a11 - a01) * fx;
      dstAlpha[dstRow + x] = Math.min(255, Math.max(0, Math.round(top + (bot - top) * fy)));
    }
  }

  const shape = analyzeAlphaShape(dstAlpha, targetSize, targetSize);
  const resized: TileMask = {
    alpha: dstAlpha,
    size: targetSize,
    x1: shape.x1,
    y1: shape.y1,
    x2: shape.x2,
    y2: shape.y2,
    fillRatio: shape.fillRatio,
  };
  bySize.set(targetSize, resized);
  return resized;
}

/**
 * Extracts a consistent smooth tile alpha mask from a list of donor (.mtz) PNGs.
 * Returns null if the donor icons do not share a uniform tiled silhouette.
 */
export async function extractMtzTileMask(
  pngSamples: Uint8Array[],
  targetSize: number
): Promise<TileMask | null> {
  if (pngSamples.length < 4 || targetSize <= 0) return null;

  const len = targetSize * targetSize;
  const [, ctx] = createCanvas(targetSize, targetSize);
  const alphas: Uint8Array[] = [];

  for (const bytes of pngSamples) {
    if (alphas.length >= 20) break;
    let bmp: ImageBitmap;
    try {
      bmp = await decodePng(bytes);
    } catch {
      continue;
    }
    try {
      ctx.clearRect(0, 0, targetSize, targetSize);
      ctx.drawImage(bmp, 0, 0, targetSize, targetSize);
      const data = ctx.getImageData(0, 0, targetSize, targetSize).data;
      const alpha = new Uint8Array(len);
      let solid = 0;
      for (let i = 0, j = 3; i < len; i++, j += 4) {
        const a = data[j];
        alpha[i] = a;
        if (a >= 235) solid++;
      }
      if (solid >= len * 0.32) {
        alphas.push(alpha);
      }
    } finally {
      bmp.close();
    }
  }

  const n = alphas.length;
  if (n < 4) return null;

  let medianAlpha = computeMedianAlpha(alphas, len);

  // Filter out occasional outlier donor icons (e.g. badges) and recompute median from consistent tiles
  const consistentAlphas: Uint8Array[] = [];
  for (let k = 0; k < n; k++) {
    const a = alphas[k];
    let inter = 0;
    let union = 0;
    for (let i = 0; i < len; i++) {
      const mOn = medianAlpha[i] >= 128;
      const aOn = a[i] >= 128;
      if (mOn && aOn) inter++;
      if (mOn || aOn) union++;
    }
    if (union > 0 && inter / union >= 0.92) {
      consistentAlphas.push(a);
    }
  }

  if (consistentAlphas.length < Math.max(4, Math.floor(n * 0.6))) {
    return null;
  }

  if (consistentAlphas.length < n) {
    medianAlpha = computeMedianAlpha(consistentAlphas, len);
  }

  const shape = analyzeAlphaShape(medianAlpha, targetSize, targetSize);
  if (shape.solidCount < len * 0.32 || shape.fillRatio < 0.72) return null;

  return {
    alpha: medianAlpha,
    size: targetSize,
    x1: shape.x1,
    y1: shape.y1,
    x2: shape.x2,
    y2: shape.y2,
    fillRatio: shape.fillRatio,
  };
}

export async function tileMaskToPng(mask: TileMask): Promise<Uint8Array> {
  const s = mask.size;
  const [canvas, ctx] = createCanvas(s, s);
  const img = ctx.createImageData(s, s);
  const data = img.data;
  const len = s * s;
  for (let i = 0, j = 0; i < len; i++, j += 4) {
    const a = mask.alpha[i];
    data[j] = 255;
    data[j + 1] = 255;
    data[j + 2] = 255;
    data[j + 3] = a;
  }
  ctx.putImageData(img, 0, 0);
  return canvasToPngBytes(canvas);
}

export async function compositeLayersPng(
  bgBytes: Uint8Array,
  fgBytes: Uint8Array,
  maskBytes: Uint8Array | null,
  targetSize: number,
  mtzMask: TileMask | null = null
): Promise<Uint8Array> {
  const pair = acquireCanvas(targetSize, targetSize);
  const [canvas, ctx] = pair;
  try {
    const [bg, fg] = await Promise.all([decodePng(bgBytes), decodePng(fgBytes)]);
    try {
      ctx.drawImage(bg, 0, 0, targetSize, targetSize);
      ctx.drawImage(fg, 0, 0, targetSize, targetSize);
    } finally {
      bg.close();
      fg.close();
    }

    if (mtzMask) {
      const mask = getResizedTileMask(mtzMask, targetSize);
      const img = ctx.getImageData(0, 0, targetSize, targetSize);
      const data = img.data;
      const len = targetSize * targetSize;
      for (let i = 0, j = 3; i < len; i++, j += 4) {
        const m = mask.alpha[i];
        if (m < data[j]) data[j] = m;
      }
      ctx.putImageData(img, 0, 0);
    } else if (maskBytes) {
      const mask = await decodePng(maskBytes);
      try {
        ctx.globalCompositeOperation = 'destination-in';
        ctx.drawImage(mask, 0, 0, targetSize, targetSize);
        ctx.globalCompositeOperation = 'source-over';
      } finally {
        mask.close();
      }
    }

    return await canvasToPngBytes(canvas);
  } finally {
    releaseCanvas(targetSize, targetSize, pair);
  }
}

export async function compositeAndRecolorPng(
  bgBytes: Uint8Array,
  fgBytes: Uint8Array,
  maskBytes: Uint8Array | null,
  palette: RecolorPalette,
  targetSize: number,
  mtzMask: TileMask | null = null
): Promise<Uint8Array> {
  const pair = acquireCanvas(targetSize, targetSize);
  const [canvas, ctx] = pair;
  try {
    const [bg, fg] = await Promise.all([decodePng(bgBytes), decodePng(fgBytes)]);
    try {
      ctx.drawImage(bg, 0, 0, targetSize, targetSize);
      ctx.drawImage(fg, 0, 0, targetSize, targetSize);
    } finally {
      bg.close();
      fg.close();
    }

    if (!mtzMask && maskBytes) {
      const mask = await decodePng(maskBytes);
      try {
        ctx.globalCompositeOperation = 'destination-in';
        ctx.drawImage(mask, 0, 0, targetSize, targetSize);
        ctx.globalCompositeOperation = 'source-over';
      } finally {
        mask.close();
      }
    }

    const img = ctx.getImageData(0, 0, targetSize, targetSize);
    const src = imageDataToArgb(img.data);
    let activeMtzAlpha: Uint8Array | null = null;
    if (mtzMask && mtzMask.fillRatio >= 0.72) {
      const workMask = getResizedTileMask(mtzMask, targetSize);
      activeMtzAlpha = workMask.alpha;
    }

    const out = recolorPixels(src, targetSize, targetSize, palette, activeMtzAlpha, 1);
    argbToImageData(out, img.data);
    ctx.putImageData(img, 0, 0);
    return await canvasToPngBytes(canvas);
  } finally {
    releaseCanvas(targetSize, targetSize, pair);
  }
}

export async function resizePng(bytes: Uint8Array, targetSize: number): Promise<Uint8Array> {
  const w = readPngWidth(bytes);
  if (w === targetSize) {
    return bytes;
  }
  const bmp = await decodePng(bytes);
  try {
    if (bmp.width === targetSize && bmp.height === targetSize) {
      return bytes;
    }
    const pair = acquireCanvas(targetSize, targetSize);
    try {
      pair[1].drawImage(bmp, 0, 0, targetSize, targetSize);
      return await canvasToPngBytes(pair[0]);
    } finally {
      releaseCanvas(targetSize, targetSize, pair);
    }
  } finally {
    bmp.close();
  }
}

export async function fillSolidPng(
  bytes: Uint8Array,
  bgArgb: number,
  mtzMask: TileMask | null = null
): Promise<Uint8Array> {
  const bmp = await decodePng(bytes);
  try {
    const w = bmp.width;
    const h = bmp.height;
    const pair = acquireCanvas(w, h);
    const [workCanvas, workCtx] = pair;
    try {
      workCtx.drawImage(bmp, 0, 0, w, h);
      const img = workCtx.getImageData(0, 0, w, h);
      const px = imageDataToArgb(img.data);
      const len = w * h;
      const rawAlpha = new Uint8Array(len);
      let solidCount = 0;
      for (let i = 0; i < len; i++) {
        const a = px[i] >>> 24;
        rawAlpha[i] = a;
        if (a >= 235) solidCount++;
      }

      const shape = analyzeAlphaShape(rawAlpha, w, h);
      let finalAlpha: Uint8Array;
      if (solidCount >= len * 0.25 && shape.fillRatio >= 0.72 && mtzMask && w === h) {
        finalAlpha = getResizedTileMask(mtzMask, w).alpha;
      } else {
        finalAlpha = smoothAlphaContour(rawAlpha, w, h, 1);
      }

      const rgb = bgArgb & 0xffffff;
      for (let i = 0; i < len; i++) {
        const a = finalAlpha[i];
        px[i] = a === 0 ? 0 : ((a << 24) | rgb) >>> 0;
      }
      argbToImageData(px, img.data);
      workCtx.putImageData(img, 0, 0);

      return await canvasToPngBytes(workCanvas);
    } finally {
      releaseCanvas(w, h, pair);
    }
  } finally {
    bmp.close();
  }
}

export async function tintGlyphPng(bytes: Uint8Array, fgArgb: number): Promise<Uint8Array> {
  return fillSolidPng(bytes, fgArgb, null);
}

export async function recolorPng(
  bytes: Uint8Array,
  palette: RecolorPalette,
  targetSize: number | null,
  mtzMask: TileMask | null = null
): Promise<Uint8Array> {
  const bmp = await decodePng(bytes);
  try {
    const w = targetSize ?? bmp.width;
    const h = targetSize ?? bmp.height;

    const pair = acquireCanvas(w, h);
    const [workCanvas, workCtx] = pair;
    try {
      workCtx.drawImage(bmp, 0, 0, w, h);
      let img = workCtx.getImageData(0, 0, w, h);
      let src = imageDataToArgb(img.data);

      let activeMtzAlpha: Uint8Array | null = null;
      if (mtzMask && w === h && mtzMask.fillRatio >= 0.72) {
        const workMask = getResizedTileMask(mtzMask, w);
        const len = w * h;
        const rawAlpha = new Uint8Array(len);
        for (let i = 0; i < len; i++) rawAlpha[i] = src[i] >>> 24;
        const shape = analyzeAlphaShape(rawAlpha, w, h);
        const hw = shape.x2 - shape.x1 + 1;
        const hh = shape.y2 - shape.y1 + 1;
        if (shape.solidCount >= len * 0.25 && shape.fillRatio >= 0.72 && hw > 0 && hh > 0) {
          const mtzW = workMask.x2 - workMask.x1 + 1;
          const mtzH = workMask.y2 - workMask.y1 + 1;
          const neededScale = Math.max(mtzW / hw, mtzH / hh);
          const scale = Math.min(1.22, Math.max(0.92, neededScale > 0.99 ? neededScale + 0.015 : neededScale));
          const hwtCx = (shape.x1 + shape.x2) / 2;
          const hwtCy = (shape.y1 + shape.y2) / 2;
          const mtzCx = (workMask.x1 + workMask.x2) / 2;
          const mtzCy = (workMask.y1 + workMask.y2) / 2;

          workCtx.clearRect(0, 0, w, h);
          workCtx.drawImage(
            bmp,
            mtzCx - hwtCx * scale,
            mtzCy - hwtCy * scale,
            w * scale,
            h * scale
          );
          img = workCtx.getImageData(0, 0, w, h);
          src = imageDataToArgb(img.data);
          activeMtzAlpha = workMask.alpha;
        }
      }

      const out = recolorPixels(src, w, h, palette, activeMtzAlpha, 1);
      argbToImageData(out, img.data);
      workCtx.putImageData(img, 0, 0);

      return await canvasToPngBytes(workCanvas);
    } finally {
      releaseCanvas(w, h, pair);
    }
  } finally {
    bmp.close();
  }
}

// ------------------------------------------------------------------ //
//  Clean Vector-Style Pixel Recoloring & Contour Smoothing           //
// ------------------------------------------------------------------ //

export function recolorPixels(
  src: Uint32Array,
  w: number,
  h: number,
  p: RecolorPalette,
  mtzMaskAlpha: Uint8Array | null = null,
  scaleFactor = 1
): Uint32Array {
  const len = w * h;
  const rawAlpha = new Uint8Array(len);
  const solidMask = new Uint8Array(len);
  let solidCount = 0;
  for (let i = 0; i < len; i++) {
    const a = src[i] >>> 24;
    rawAlpha[i] = a;
    if (a >= 225) {
      solidMask[i] = 1;
      solidCount++;
    }
  }

  const shape = analyzeAlphaShape(rawAlpha, w, h);
  const isTile = solidCount >= len * 0.24 && shape.fillRatio >= 0.72;
  if (isTile) {
    const tiled = recolorTiled(src, w, h, p, rawAlpha, solidMask, mtzMaskAlpha, scaleFactor);
    if (tiled) return tiled;
  }
  return recolorFreeform(src, w, h, p, rawAlpha, scaleFactor);
}

interface BgPlane {
  cr: Float64Array;
  cg: Float64Array;
  cb: Float64Array;
  minR: number;
  maxR: number;
  minG: number;
  maxG: number;
  minB: number;
  maxB: number;
}

function solveLinearSystem4(A: number[][], b: number[]): Float64Array | null {
  const n = 4;
  const M = A.map((row, idx) => [...row, b[idx]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let best = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > best) {
        best = v;
        pivot = r;
      }
    }
    if (best < 1e-9) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const div = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let j = col; j <= n; j++) {
        M[r][j] -= factor * M[col][j];
      }
    }
  }
  return Float64Array.from([M[0][n], M[1][n], M[2][n], M[3][n]]);
}

function fitBackgroundPlane(
  xs: number[],
  ys: number[],
  cols: number[],
  w: number,
  h: number,
  fallback: number
): BgPlane | null {
  const m = xs.length;
  if (m < 8) return null;

  const A = [
    [0, 0, 0, 0],
    [0, 1e-2, 0, 0],
    [0, 0, 1e-2, 0],
    [0, 0, 0, 1e-2],
  ];
  const br = [0, 0, 0, 0];
  const bg = [0, 0, 0, 0];
  const bb = [0, 0, 0, 0];

  let minR = 255,
    maxR = 0,
    minG = 255,
    maxG = 0,
    minB = 255,
    maxB = 0;

  for (let k = 0; k < m; k++) {
    const nx = xs[k] / w - 0.5;
    const ny = ys[k] / h - 0.5;
    const nr2 = nx * nx + ny * ny;
    const phi = [1, nx, ny, nr2];

    const c = cols[k];
    const r = (c >>> 16) & 0xff;
    const g = (c >>> 8) & 0xff;
    const b = c & 0xff;

    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    if (g < minG) minG = g;
    if (g > maxG) maxG = g;
    if (b < minB) minB = b;
    if (b > maxB) maxB = b;

    for (let i = 0; i < 4; i++) {
      br[i] += phi[i] * r;
      bg[i] += phi[i] * g;
      bb[i] += phi[i] * b;
      for (let j = 0; j < 4; j++) {
        A[i][j] += phi[i] * phi[j];
      }
    }
  }

  const cr = solveLinearSystem4(A, br);
  const cg = solveLinearSystem4(A, bg);
  const cb = solveLinearSystem4(A, bb);
  if (!cr || !cg || !cb) {
    const fr = (fallback >>> 16) & 0xff;
    const fg = (fallback >>> 8) & 0xff;
    const fb = fallback & 0xff;
    return {
      cr: Float64Array.from([fr, 0, 0, 0]),
      cg: Float64Array.from([fg, 0, 0, 0]),
      cb: Float64Array.from([fb, 0, 0, 0]),
      minR: fr,
      maxR: fr,
      minG: fg,
      maxG: fg,
      minB: fb,
      maxB: fb,
    };
  }

  return {
    cr,
    cg,
    cb,
    minR: Math.max(0, minR - 12),
    maxR: Math.min(255, maxR + 12),
    minG: Math.max(0, minG - 12),
    maxG: Math.min(255, maxG + 12),
    minB: Math.max(0, minB - 12),
    maxB: Math.min(255, maxB + 12),
  };
}

function evalBgPlane(plane: BgPlane, x: number, y: number, w: number, h: number): number {
  const nx = x / w - 0.5;
  const ny = y / h - 0.5;
  const nr2 = nx * nx + ny * ny;

  const rRaw = plane.cr[0] + plane.cr[1] * nx + plane.cr[2] * ny + plane.cr[3] * nr2;
  const gRaw = plane.cg[0] + plane.cg[1] * nx + plane.cg[2] * ny + plane.cg[3] * nr2;
  const bRaw = plane.cb[0] + plane.cb[1] * nx + plane.cb[2] * ny + plane.cb[3] * nr2;

  const r = Math.min(plane.maxR, Math.max(plane.minR, Math.round(rRaw)));
  const g = Math.min(plane.maxG, Math.max(plane.minG, Math.round(gRaw)));
  const b = Math.min(plane.maxB, Math.max(plane.minB, Math.round(bRaw)));
  return ((0xff << 24) | (r << 16) | (g << 8) | b) >>> 0;
}

const BILATERAL_EXP_LUT = new Float32Array(4096);
const INV_TWO_SIGMA_C2 = 1 / (2 * 22 * 22);
for (let i = 0; i < 4096; i++) {
  BILATERAL_EXP_LUT[i] = Math.exp(-i * INV_TWO_SIGMA_C2);
}

function bilateralDenoiseRgb(
  src: Uint32Array,
  w: number,
  h: number,
  radius: number,
  _sigmaColor: number
): Uint32Array {
  const len = w * h;
  const out = new Uint32Array(len);
  const r = Math.max(1, Math.min(2, radius));
  const sigmaS = Math.max(0.8, r * 0.9);
  const invTwoSigmaS2 = 1 / (2 * sigmaS * sigmaS);
  const swCenter = 1.0;
  const swOrtho = Math.exp(-1 * invTwoSigmaS2);
  const swDiag = Math.exp(-2 * invTwoSigmaS2);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      const center = src[idx];
      const ca = center >>> 24;
      if (ca < 128) {
        out[idx] = center;
        continue;
      }
      if (x > 0 && x < w - 1 && y > 0 && y < h - 1) {
        if (
          src[idx - 1] === center &&
          src[idx + 1] === center &&
          src[idx - w] === center &&
          src[idx + w] === center
        ) {
          out[idx] = center;
          continue;
        }
      }
      const cr = (center >>> 16) & 0xff;
      const cg = (center >>> 8) & 0xff;
      const cb = center & 0xff;

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let wSum = 0;
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);

      for (let yy = y0; yy <= y1; yy++) {
        const dy = yy - y;
        const nRow = yy * w;
        for (let xx = x0; xx <= x1; xx++) {
          const nPx = src[nRow + xx];
          if ((nPx >>> 24) < 128) continue;
          const nr = (nPx >>> 16) & 0xff;
          const ng = (nPx >>> 8) & 0xff;
          const nb = nPx & 0xff;
          const dr = nr - cr;
          const dg = ng - cg;
          const db = nb - cb;
          const dc2 = ((2 * dr * dr + 4 * dg * dg + 3 * db * db) / 9) | 0;
          if (dc2 >= 4096) continue;
          const dx = xx - x;
          const sw = (dx === 0 && dy === 0) ? swCenter : ((dx === 0 || dy === 0) ? swOrtho : swDiag);
          const wt = sw * BILATERAL_EXP_LUT[dc2];
          rSum += nr * wt;
          gSum += ng * wt;
          bSum += nb * wt;
          wSum += wt;
        }
      }

      if (wSum > 0) {
        const rr = Math.min(255, Math.max(0, (rSum / wSum + 0.5) | 0));
        const gg = Math.min(255, Math.max(0, (gSum / wSum + 0.5) | 0));
        const bb = Math.min(255, Math.max(0, (bSum / wSum + 0.5) | 0));
        out[idx] = ((ca << 24) | (rr << 16) | (gg << 8) | bb) >>> 0;
      } else {
        out[idx] = center;
      }
    }
  }
  return out;
}

function otsuThresholdFromHist(hist: Int32Array, total: number): number {
  if (total <= 0) return 64;
  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];

  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let bestT = 64;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const diff = mB - mF;
    const betweenVar = wB * wF * diff * diff;
    if (betweenVar > maxVar) {
      maxVar = betweenVar;
      bestT = t;
    }
  }
  return bestT;
}

function recolorTiled(
  src: Uint32Array,
  w: number,
  h: number,
  p: RecolorPalette,
  rawAlpha: Uint8Array,
  solidMask: Uint8Array,
  mtzMaskAlpha: Uint8Array | null,
  scaleFactor: number
): Uint32Array | null {
  const len = w * h;
  const denoised = bilateralDenoiseRgb(src, w, h, scaleFactor, 22);

  // Sample perimeter pixels inside the opaque tile boundary
  const inset = Math.max(3 * scaleFactor, Math.round(Math.min(w, h) * 0.045));
  const rawSampleX: number[] = [];
  const rawSampleY: number[] = [];
  const rawSampleC: number[] = [];

  const rowStep = Math.max(1, scaleFactor);
  for (let y = 0; y < h; y += rowStep) {
    const row = y * w;
    let x1 = 0;
    while (x1 < w && rawAlpha[row + x1] < 200) x1++;
    if (x1 >= w) continue;
    let x2 = w - 1;
    while (x2 > x1 && rawAlpha[row + x2] < 200) x2--;
    if (x2 - x1 < inset * 3) continue;
    const lx = Math.min(x1 + inset, x2);
    const rx = Math.max(x2 - inset, x1);
    if (rawAlpha[row + lx] >= 220) {
      rawSampleX.push(lx);
      rawSampleY.push(y);
      rawSampleC.push(denoised[row + lx]);
    }
    if (rawAlpha[row + rx] >= 220) {
      rawSampleX.push(rx);
      rawSampleY.push(y);
      rawSampleC.push(denoised[row + rx]);
    }
  }

  for (let x = 0; x < w; x += rowStep) {
    let y1 = 0;
    while (y1 < h && rawAlpha[y1 * w + x] < 200) y1++;
    if (y1 >= h) continue;
    let y2 = h - 1;
    while (y2 > y1 && rawAlpha[y2 * w + x] < 200) y2--;
    if (y2 - y1 < inset * 3) continue;
    const ty = Math.min(y1 + inset, y2);
    const by = Math.max(y2 - inset, y1);
    if (rawAlpha[ty * w + x] >= 220) {
      rawSampleX.push(x);
      rawSampleY.push(ty);
      rawSampleC.push(denoised[ty * w + x]);
    }
    if (rawAlpha[by * w + x] >= 220) {
      rawSampleX.push(x);
      rawSampleY.push(by);
      rawSampleC.push(denoised[by * w + x]);
    }
  }

  const edgeCount = rawSampleC.length;
  if (edgeCount < 12) return null;

  const edgeArray = Uint32Array.from(rawSampleC);
  const bgMedian = medianRgb(edgeArray, edgeCount);

  const edgeDistHist = new Int32Array(256);
  for (let i = 0; i < edgeCount; i++) {
    const d = Math.min(255, Math.max(0, colorDist(edgeArray[i], bgMedian) | 0));
    edgeDistHist[d]++;
  }
  const edgeSpread = percentileFromHist(edgeDistHist, edgeCount, 0.78);
  const outlierLimit = Math.max(42, edgeSpread * 2.0);

  const validX: number[] = [];
  const validY: number[] = [];
  const validC: number[] = [];
  const validEdgeHist = new Int32Array(256);
  for (let i = 0; i < edgeCount; i++) {
    const d = colorDist(rawSampleC[i], bgMedian);
    if (d <= outlierLimit) {
      validX.push(rawSampleX[i]);
      validY.push(rawSampleY[i]);
      validC.push(rawSampleC[i]);
      validEdgeHist[Math.min(255, Math.max(0, d | 0))]++;
    }
  }

  const bgPlane = fitBackgroundPlane(validX, validY, validC, w, h, bgMedian);
  const bgEdgeRes =
    validC.length > 0 ? percentileFromHist(validEdgeHist, validC.length, 0.9) : 10;

  // Evaluate distance and signed luminance shift relative to the smooth 2D background model
  const dists = new Float32Array(len);
  const dLumas = new Float32Array(len);
  const bgLuts = new Uint32Array(len);
  const distHist = new Int32Array(256);
  let solidTotal = 0;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (!solidMask[i]) continue;
      const bgLocal = bgPlane ? evalBgPlane(bgPlane, x, y, w, h) : bgMedian;
      bgLuts[i] = bgLocal;
      const px = denoised[i];
      const d = colorDist(px, bgLocal);
      dists[i] = d;
      dLumas[i] = lumaOf(px) - lumaOf(bgLocal);
      distHist[Math.min(255, Math.max(0, d | 0))]++;
      solidTotal++;
    }
  }

  if (solidTotal === 0) return null;

  const hiDist = percentileFromHist(distHist, solidTotal, 0.985);
  const isBlank = hiDist < 20;

  // Determine dominant foreground luminance polarity to suppress soft drop shadows / glows
  let lightCount = 0;
  let darkCount = 0;
  if (!isBlank) {
    const strongGate = Math.max(26, hiDist * 0.45);
    for (let i = 0; i < len; i++) {
      if (!solidMask[i] || dists[i] < strongGate) continue;
      if (dLumas[i] > 16) lightCount++;
      else if (dLumas[i] < -16) darkCount++;
    }
  }
  const suppressDarkShadow = lightCount >= Math.max(20, darkCount * 3);
  const suppressLightGlow = darkCount >= Math.max(20, lightCount * 3);

  if (suppressDarkShadow || suppressLightGlow) {
    distHist.fill(0);
    for (let i = 0; i < len; i++) {
      if (!solidMask[i]) continue;
      const dl = dLumas[i];
      if (suppressDarkShadow && dl < -3) {
        const orth = orthogonalBgColorDist(denoised[i], bgLuts[i]);
        if (orth < 24 && dists[i] < hiDist * 0.7) {
          dists[i] = 0;
        }
      } else if (suppressLightGlow && dl > 3) {
        const orth = orthogonalBgColorDist(denoised[i], bgLuts[i]);
        if (orth < 20 && dists[i] < hiDist * 0.55) {
          dists[i] = 0;
        }
      }
      distHist[Math.min(255, Math.max(0, dists[i] | 0))]++;
    }
  }

  const t = Math.min(1, Math.max(0, p.intensity));
  const fgWeight = new Float32Array(len);

  if (!isBlank) {
    const otsu = otsuThresholdFromHist(distHist, solidTotal);
    const loFloor = Math.max(24, bgEdgeRes + 12);
    const mid = Math.min(Math.max(loFloor + 8, otsu * 0.88), Math.max(loFloor + 10, hiDist * 0.58));
    const halfBand = Math.max(8, Math.min(20, mid * 0.28));
    const loCut = Math.max(loFloor * 0.8, mid - halfBand);
    const hiCut = Math.min(hiDist * 0.92, mid + halfBand);
    const cutSpan = Math.max(1, hiCut - loCut);

    const rawFg = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      if (!solidMask[i]) continue;
      const u = Math.min(1, Math.max(0, (dists[i] - loCut) / cutSpan));
      rawFg[i] = u * u * (3 - 2 * u);
    }

    const smoothedFg = smoothForegroundField(rawFg, solidMask, w, h, scaleFactor);
    for (let i = 0; i < len; i++) {
      fgWeight[i] = smoothedFg[i];
    }
  }

  const out = new Uint32Array(len);
  for (let i = 0; i < len; i++) {
    if (!solidMask[i]) continue;
    const px = src[i];
    const a = px >>> 24;
    const r = (px >>> 16) & 0xff;
    const g = (px >>> 8) & 0xff;
    const b = px & 0xff;
    const rec = isBlank ? p.bg : lerpRgb(p.bg, p.fg, fgWeight[i]);
    out[i] = ((a << 24) | blendRgb(r, g, b, rec, t)) >>> 0;
  }

  // Smooth outer tile silhouette, or lock cleanly onto donor .mtz tile silhouette
  const smoothAlpha = mtzMaskAlpha ?? smoothAlphaContour(rawAlpha, w, h, scaleFactor);
  const fallbackRgb = p.bg & 0xffffff;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const finalA = smoothAlpha[i];
      if (finalA === 0) {
        out[i] = 0;
        continue;
      }
      if (solidMask[i]) {
        out[i] = ((finalA << 24) | (out[i] & 0xffffff)) >>> 0;
      } else {
        out[i] = ((finalA << 24) | fallbackRgb) >>> 0;
      }
    }
  }

  return out;
}

function orthogonalBgColorDist(px: number, bg: number): number {
  const pr = (px >>> 16) & 0xff;
  const pg = (px >>> 8) & 0xff;
  const pb = px & 0xff;
  const br = (bg >>> 16) & 0xff;
  const bgc = (bg >>> 8) & 0xff;
  const bb = bg & 0xff;
  const bLen2 = br * br + bgc * bgc + bb * bb;
  if (bLen2 < 16) {
    return Math.sqrt((pr * pr + pg * pg + pb * pb) / 3);
  }
  const k = Math.min(2, Math.max(0, (pr * br + pg * bgc + pb * bb) / bLen2));
  const dr = pr - br * k;
  const dg = pg - bgc * k;
  const db = pb - bb * k;
  return Math.sqrt((2 * dr * dr + 4 * dg * dg + 3 * db * db) / 9);
}

function recolorFreeform(
  src: Uint32Array,
  w: number,
  h: number,
  p: RecolorPalette,
  rawAlpha: Uint8Array,
  scaleFactor: number
): Uint32Array {
  const len = w * h;
  const denoised = bilateralDenoiseRgb(src, w, h, scaleFactor, 22);
  const [lo, hi] = lumaBounds(denoised);
  const bgIsLight = detectBgIsLight(denoised, w, h, lo, hi);
  const flat = Math.max(p.flat, 0.4);
  const t = Math.min(1, Math.max(0, p.intensity));

  const opaqueMask = new Uint8Array(len);
  const rawFg = new Float32Array(len);
  let hasOpaque = false;
  const span = Math.max(1, hi - lo);

  for (let i = 0; i < len; i++) {
    const a = rawAlpha[i];
    if (a >= 180) {
      opaqueMask[i] = 1;
      hasOpaque = true;
      const l = lumaOf(denoised[i]);
      const lt = Math.min(1, Math.max(0, (l - lo) / span));
      rawFg[i] = flatT(bgIsLight ? 1 - lt : lt, flat);
    }
  }

  const fgWeight = hasOpaque
    ? smoothForegroundField(rawFg, opaqueMask, w, h, scaleFactor)
    : rawFg;
  const smoothAlpha = smoothAlphaContour(rawAlpha, w, h, scaleFactor);
  const out = new Uint32Array(len);
  const searchRadius = Math.max(4 * scaleFactor, 4);

  for (let i = 0; i < len; i++) {
    if (!opaqueMask[i]) continue;
    const px = src[i];
    const r = (px >>> 16) & 0xff;
    const g = (px >>> 8) & 0xff;
    const b = px & 0xff;
    const rec = lerpRgb(p.bg, p.fg, fgWeight[i]);
    const rgb = blendRgb(r, g, b, rec, t);
    out[i] = ((smoothAlpha[i] << 24) | rgb) >>> 0;
  }

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (opaqueMask[i]) continue;
      const a = smoothAlpha[i];
      if (a === 0) {
        out[i] = 0;
        continue;
      }
      if (hasOpaque) {
        const nearestRgb = findNearestSolidRgb(out, opaqueMask, w, h, x, y, searchRadius);
        if (nearestRgb >= 0) {
          out[i] = ((a << 24) | nearestRgb) >>> 0;
          continue;
        }
      }
      const px = src[i];
      const r = (px >>> 16) & 0xff;
      const g = (px >>> 8) & 0xff;
      const b = px & 0xff;
      const l = lumaOf(px);
      const lt = Math.min(1, Math.max(0, (l - lo) / span));
      const rec = lerpRgb(p.bg, p.fg, flatT(bgIsLight ? 1 - lt : lt, flat));
      out[i] = ((a << 24) | blendRgb(r, g, b, rec, t)) >>> 0;
    }
  }

  return out;
}

// ------------------------------------------------------------------ //
//  Signed-Distance-Field (SDF) Vector Contour Smoothing              //
// ------------------------------------------------------------------ //

function computeChamferDistance(bin: Uint8Array, targetVal: number, w: number, h: number): Float32Array {
  const len = w * h;
  const dist = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    dist[i] = bin[i] === targetVal ? 0 : 1e6;
  }

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      let d = dist[i];
      if (d === 0) continue;
      if (x > 0) d = Math.min(d, dist[i - 1] + 1);
      if (y > 0) {
        d = Math.min(d, dist[i - w] + 1);
        if (x > 0) d = Math.min(d, dist[i - w - 1] + 1.4142);
        if (x + 1 < w) d = Math.min(d, dist[i - w + 1] + 1.4142);
      }
      dist[i] = d;
    }
  }

  for (let y = h - 1; y >= 0; y--) {
    const row = y * w;
    for (let x = w - 1; x >= 0; x--) {
      const i = row + x;
      let d = dist[i];
      if (d === 0) continue;
      if (x + 1 < w) d = Math.min(d, dist[i + 1] + 1);
      if (y + 1 < h) {
        d = Math.min(d, dist[i + w] + 1);
        if (x + 1 < w) d = Math.min(d, dist[i + w + 1] + 1.4142);
        if (x > 0) d = Math.min(d, dist[i + w - 1] + 1.4142);
      }
      dist[i] = d;
    }
  }

  return dist;
}

let blurScratch = new Float32Array(512 * 512);

function gaussianBlurFloat(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  const len = w * h;
  if (sigma <= 0.1) return new Float32Array(src);
  const radius = Math.max(1, Math.ceil(sigma * 2.5));
  const kSize = radius * 2 + 1;
  const kernel = new Float32Array(kSize);
  let kSum = 0;
  for (let k = -radius; k <= radius; k++) {
    const v = Math.exp(-(k * k) / (2 * sigma * sigma));
    kernel[k + radius] = v;
    kSum += v;
  }
  for (let k = 0; k < kSize; k++) kernel[k] /= kSum;

  if (blurScratch.length < len) {
    blurScratch = new Float32Array(len);
  }
  const tmp = blurScratch;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const xx = x + k < 0 ? 0 : x + k >= w ? w - 1 : x + k;
        acc += src[row + xx] * kernel[k + radius];
      }
      tmp[row + x] = acc;
    }
  }

  const out = new Float32Array(len);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const yy = y + k < 0 ? 0 : y + k >= h ? h - 1 : y + k;
        acc += tmp[yy * w + x] * kernel[k + radius];
      }
      out[row + x] = acc;
    }
  }
  return out;
}


let fgTmpScratch = new Float32Array(512 * 512);

function smoothForegroundField(
  rawFg: Float32Array,
  solidMask: Uint8Array,
  w: number,
  h: number,
  _scaleFactor: number
): Float32Array {
  const len = w * h;
  if (fgTmpScratch.length < len) {
    fgTmpScratch = new Float32Array(len);
  }
  const tmp = fgTmpScratch;
  const outFg = new Float32Array(len);

  // Fast separable binomial 3x3 smoothing with flat-area bypass
  for (let y = 0; y < h; y++) {
    const row = y * w;
    tmp[row] = rawFg[row];
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      const v = rawFg[idx];
      const left = rawFg[idx - 1];
      const right = rawFg[idx + 1];
      if ((v === 0 && left === 0 && right === 0) || (v === 1 && left === 1 && right === 1)) {
        tmp[idx] = v;
      } else {
        tmp[idx] = (left + v * 2 + right) * 0.25;
      }
    }
    tmp[row + w - 1] = rawFg[row + w - 1];
  }

  for (let x = 0; x < w; x++) {
    outFg[x] = tmp[x];
    for (let y = 1; y < h - 1; y++) {
      const idx = y * w + x;
      const v = tmp[idx];
      const top = tmp[idx - w];
      const bot = tmp[idx + w];
      if ((v === 0 && top === 0 && bot === 0) || (v === 1 && top === 1 && bot === 1)) {
        outFg[idx] = v;
      } else {
        const u = (top + v * 2 + bot) * 0.25;
        outFg[idx] = u <= 0.04 ? 0 : u >= 0.96 ? 1 : u * u * (3 - 2 * u);
      }
    }
    outFg[(h - 1) * w + x] = tmp[(h - 1) * w + x];
  }

  for (let i = 0; i < len; i++) {
    if (!solidMask[i]) outFg[i] = 0;
  }

  return outFg;
}

interface ContourCacheEntry {
  w: number;
  h: number;
  hash: number;
  rawAlpha: Uint8Array;
  outAlpha: Uint8Array;
}

const alphaContourCache: ContourCacheEntry[] = [];

function hashAlphaSamples(rawAlpha: Uint8Array, len: number): number {
  let h = 2166136261;
  const step = Math.max(1, len >>> 8);
  for (let i = 0; i < len; i += step) {
    h ^= rawAlpha[i];
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function alphaEquals(a: Uint8Array, b: Uint8Array, len: number): boolean {
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function smoothAlphaContour(
  rawAlpha: Uint8Array,
  w: number,
  h: number,
  scaleFactor: number
): Uint8Array {
  const len = w * h;
  const hash = hashAlphaSamples(rawAlpha, len);
  for (let idx = 0; idx < alphaContourCache.length; idx++) {
    const entry = alphaContourCache[idx];
    if (entry.w === w && entry.h === h && entry.hash === hash && alphaEquals(entry.rawAlpha, rawAlpha, len)) {
      return entry.outAlpha;
    }
  }

  const bin = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    if (rawAlpha[i] >= 128) bin[i] = 1;
  }

  const distIn = computeChamferDistance(bin, 0, w, h);
  const distOut = computeChamferDistance(bin, 1, w, h);
  const sdf = new Float32Array(len);

  for (let i = 0; i < len; i++) {
    const aNorm = rawAlpha[i] / 255;
    if (bin[i] === 1) {
      let d = Math.max(0, distIn[i] - 0.5);
      if (d <= 0.6) d += Math.min(0.45, Math.max(0, aNorm - 0.5));
      sdf[i] = d;
    } else {
      let d = Math.max(0, distOut[i] - 0.5);
      if (d <= 0.6) d += Math.min(0.45, Math.max(0, 0.5 - aNorm));
      sdf[i] = -d;
    }
  }

  const sdfSmooth = gaussianBlurFloat(sdf, w, h, 1.1 * scaleFactor);
  const outAlpha = new Uint8Array(len);
  const aaHalf = 0.85 * scaleFactor;
  const aaSpan = 2 * aaHalf;

  for (let i = 0; i < len; i++) {
    const s = sdfSmooth[i];
    if (s <= -aaHalf) {
      outAlpha[i] = 0;
    } else if (s >= aaHalf) {
      outAlpha[i] = 255;
    } else {
      const u = (s + aaHalf) / aaSpan;
      const smooth = u * u * (3 - 2 * u);
      outAlpha[i] = Math.min(255, Math.max(0, Math.round(smooth * 255)));
    }
  }

  if (alphaContourCache.length >= 12) {
    alphaContourCache.shift();
  }
  alphaContourCache.push({
    w,
    h,
    hash,
    rawAlpha: new Uint8Array(rawAlpha),
    outAlpha,
  });
  return outAlpha;
}

function medianRgb(samples: Uint32Array, count: number): number {
  const hR = new Int32Array(256);
  const hG = new Int32Array(256);
  const hB = new Int32Array(256);
  for (let i = 0; i < count; i++) {
    const c = samples[i];
    hR[(c >>> 16) & 0xff]++;
    hG[(c >>> 8) & 0xff]++;
    hB[c & 0xff]++;
  }
  const r = percentileFromHist(hR, count, 0.5);
  const g = percentileFromHist(hG, count, 0.5);
  const b = percentileFromHist(hB, count, 0.5);
  return ((0xff << 24) | (r << 16) | (g << 8) | b) >>> 0;
}

function percentileFromHist(hist: Int32Array, total: number, p: number): number {
  const target = Math.max(1, Math.floor(total * p));
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target) return v;
  }
  return 255;
}

function colorDist(c1: number, c2: number): number {
  const dr = ((c1 >>> 16) & 0xff) - ((c2 >>> 16) & 0xff);
  const dg = ((c1 >>> 8) & 0xff) - ((c2 >>> 8) & 0xff);
  const db = (c1 & 0xff) - (c2 & 0xff);
  return Math.sqrt((2 * dr * dr + 4 * dg * dg + 3 * db * db) / 9);
}

function findNearestSolidRgb(
  out: Uint32Array,
  solidMask: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  r: number
): number {
  let bestDist = Number.MAX_SAFE_INTEGER;
  let bestRgb = -1;
  const yStart = Math.max(0, y - r);
  const yEnd = Math.min(h - 1, y + r);
  const xStart = Math.max(0, x - r);
  const xEnd = Math.min(w - 1, x + r);
  for (let yy = yStart; yy <= yEnd; yy++) {
    const dy = yy - y;
    const row = yy * w;
    for (let xx = xStart; xx <= xEnd; xx++) {
      const idx = row + xx;
      if (!solidMask[idx]) continue;
      const dx = xx - x;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDist) {
        bestDist = d2;
        bestRgb = out[idx] & 0xffffff;
      }
    }
  }
  return bestRgb;
}

function lumaOf(px: number): number {
  const r = (px >>> 16) & 0xff;
  const g = (px >>> 8) & 0xff;
  const b = px & 0xff;
  return (77 * r + 150 * g + 29 * b) >> 8;
}

function lumaBounds(src: Uint32Array): [number, number] {
  const hist = new Int32Array(256);
  let total = 0;
  for (let i = 0; i < src.length; i++) {
    if ((src[i] >>> 24) < 235) continue;
    hist[lumaOf(src[i])]++;
    total++;
  }
  if (total === 0) {
    for (let i = 0; i < src.length; i++) {
      if ((src[i] >>> 24) < 16) continue;
      hist[lumaOf(src[i])]++;
      total++;
    }
  }
  if (total === 0) return [0, 255];

  const lowTarget = Math.max(1, Math.floor(total * 0.02));
  const highTarget = Math.max(lowTarget + 1, Math.floor(total * 0.98));
  let acc = 0;
  let lo = 0;
  for (let l = 0; l < 256; l++) {
    acc += hist[l];
    if (acc >= lowTarget) {
      lo = l;
      break;
    }
  }
  acc = 0;
  let hi = 255;
  for (let l = 0; l < 256; l++) {
    acc += hist[l];
    if (acc >= highTarget) {
      hi = l;
      break;
    }
  }
  return hi - lo < 12 ? [0, 255] : [lo, hi];
}

function detectBgIsLight(
  src: Uint32Array,
  w: number,
  h: number,
  lo: number,
  hi: number
): boolean {
  const inset = Math.max(1, Math.round(Math.min(w, h) * 0.04));
  let sum = 0;
  let n = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let x1 = 0;
    while (x1 < w && (src[row + x1] >>> 24) < 200) x1++;
    if (x1 >= w) continue;
    let x2 = w - 1;
    while (x2 > x1 && (src[row + x2] >>> 24) < 200) x2--;
    sum += lumaOf(src[row + Math.min(x1 + inset, x2)]) + lumaOf(src[row + Math.max(x2 - inset, x1)]);
    n += 2;
  }
  for (let x = 0; x < w; x++) {
    let y1 = 0;
    while (y1 < h && (src[y1 * w + x] >>> 24) < 200) y1++;
    if (y1 >= h) continue;
    let y2 = h - 1;
    while (y2 > y1 && (src[y2 * w + x] >>> 24) < 200) y2--;
    sum += lumaOf(src[Math.min(y1 + inset, y2) * w + x]) + lumaOf(src[Math.max(y2 - inset, y1) * w + x]);
    n += 2;
  }
  if (n === 0) return true;
  const mid = (lo + hi) / 2;
  return sum / n >= mid;
}

function flatT(t: number, z: number): number {
  if (z <= 0) return t;
  const zz = Math.min(z, 0.49);
  const u = (t - zz) / (1 - 2 * zz);
  return Math.min(1, Math.max(0, u));
}

function lerpRgb(c1: number, c2: number, w: number): number {
  const r1 = (c1 >>> 16) & 0xff;
  const g1 = (c1 >>> 8) & 0xff;
  const b1 = c1 & 0xff;
  const r2 = (c2 >>> 16) & 0xff;
  const g2 = (c2 >>> 8) & 0xff;
  const b2 = c2 & 0xff;
  const r = Math.round(r1 + (r2 - r1) * w);
  const g = Math.round(g1 + (g2 - g1) * w);
  const b = Math.round(b1 + (b2 - b1) * w);
  return ((0xff << 24) | (r << 16) | (g << 8) | b) >>> 0;
}

function blendRgb(r: number, g: number, b: number, rec: number, t: number): number {
  if (t >= 1) return rec & 0xffffff;
  const rr = Math.round(r + (((rec >>> 16) & 0xff) - r) * t);
  const gg = Math.round(g + (((rec >>> 8) & 0xff) - g) * t);
  const bb = Math.round(b + ((rec & 0xff) - b) * t);
  return ((rr << 16) | (gg << 8) | bb) & 0xffffff;
}
