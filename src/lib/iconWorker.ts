import {
  compositeAndRecolorPng,
  fillSolidPng,
  recolorPng,
  RecolorPalette,
  resizePng,
  TileMask,
  tintGlyphPng,
} from './iconRecolorer';

export type WorkerInitMessage = {
  type: 'init';
  palette: RecolorPalette;
  targetSize: number;
  mtzMask: TileMask | null;
  maskBytes: Uint8Array | null;
};

export type WorkerTaskMessage = {
  type: 'task';
  id: number;
  op: 'resize' | 'recolor' | 'fillSolid' | 'tintGlyph' | 'compositeAndRecolor';
  bytes?: ArrayBuffer;
  bgBytes?: ArrayBuffer;
  fgBytes?: ArrayBuffer;
  targetSize?: number | null;
  useMtzMask?: boolean;
};

export type WorkerIncomingMessage = WorkerInitMessage | WorkerTaskMessage;

export type WorkerResponseMessage =
  | { id: number; ok: true; result: ArrayBuffer }
  | { id: number; ok: false; error: string };

interface WorkerScopeLike {
  onmessage: ((ev: MessageEvent<WorkerIncomingMessage>) => void) | null;
  postMessage: (message: WorkerResponseMessage, transfer?: Transferable[]) => void;
}

const workerScope = self as unknown as WorkerScopeLike;

let cfgPalette: RecolorPalette | null = null;
let cfgTargetSize = 240;
let cfgMtzMask: TileMask | null = null;
let cfgMaskBytes: Uint8Array | null = null;

workerScope.onmessage = async (ev: MessageEvent<WorkerIncomingMessage>) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    cfgPalette = msg.palette;
    cfgTargetSize = msg.targetSize;
    cfgMtzMask = msg.mtzMask;
    cfgMaskBytes = msg.maskBytes;
    return;
  }

  try {
    let out: Uint8Array;
    if (msg.op === 'resize') {
      out = await resizePng(new Uint8Array(msg.bytes!), msg.targetSize ?? cfgTargetSize);
    } else if (msg.op === 'recolor') {
      out = await recolorPng(
        new Uint8Array(msg.bytes!),
        cfgPalette!,
        msg.targetSize === undefined ? cfgTargetSize : msg.targetSize,
        msg.useMtzMask === false ? null : cfgMtzMask
      );
    } else if (msg.op === 'fillSolid') {
      out = await fillSolidPng(
        new Uint8Array(msg.bytes!),
        cfgPalette!.bg,
        msg.useMtzMask === false ? null : cfgMtzMask
      );
    } else if (msg.op === 'tintGlyph') {
      out = await tintGlyphPng(new Uint8Array(msg.bytes!), cfgPalette!.fg);
    } else if (msg.op === 'compositeAndRecolor') {
      out = await compositeAndRecolorPng(
        new Uint8Array(msg.bgBytes!),
        new Uint8Array(msg.fgBytes!),
        cfgMaskBytes,
        cfgPalette!,
        cfgTargetSize,
        cfgMtzMask
      );
    } else {
      throw new Error(`Unknown worker op`);
    }

    // Ensure a standalone buffer for zero-copy transfer
    const buf =
      out.byteOffset === 0 && out.byteLength === out.buffer.byteLength
        ? (out.buffer as ArrayBuffer)
        : out.slice().buffer;
    workerScope.postMessage({ id: msg.id, ok: true, result: buf }, [buf]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    workerScope.postMessage({ id: msg.id, ok: false, error: message });
  }
};
