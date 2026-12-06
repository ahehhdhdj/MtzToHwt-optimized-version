import {
  compositeAndRecolorPng,
  fillSolidPng,
  readPngWidth,
  recolorPng,
  RecolorPalette,
  resizePng,
  TileMask,
  tintGlyphPng,
} from './iconRecolorer';
import type { WorkerResponseMessage, WorkerTaskMessage } from './iconWorker';

export interface IconProcessor {
  resize(bytes: Uint8Array, targetSize: number): Promise<Uint8Array>;
  recolor(bytes: Uint8Array, targetSize?: number | null, useMtzMask?: boolean): Promise<Uint8Array>;
  fillSolid(bytes: Uint8Array, useMtzMask?: boolean): Promise<Uint8Array>;
  tintGlyph(bytes: Uint8Array): Promise<Uint8Array>;
  compositeAndRecolor(bgBytes: Uint8Array, fgBytes: Uint8Array): Promise<Uint8Array>;
  runAll<T>(
    items: T[],
    task: (item: T, index: number) => Promise<void>
  ): Promise<void>;
  dispose(): void;
}

interface PendingJob {
  resolve: (bytes: Uint8Array) => void;
  reject: (err: Error) => void;
}

function toStandaloneBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

export function createIconProcessor(params: {
  palette: RecolorPalette;
  targetSize: number;
  mtzMask: TileMask | null;
  maskBytes: Uint8Array | null;
}): IconProcessor {
  const { palette, targetSize, mtzMask, maskBytes } = params;
  const canUseWorkers =
    typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';

  if (!canUseWorkers) {
    return createMainThreadProcessor(palette, targetSize, mtzMask, maskBytes);
  }

  const concurrency = Math.min(
    6,
    Math.max(2, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4)
  );

  const workers: Worker[] = [];
  const pendingByWorker: Map<number, PendingJob>[] = [];
  const busyCounts: number[] = [];
  let nextJobId = 1;
  let disposed = false;

  try {
    for (let i = 0; i < concurrency; i++) {
      const worker = new Worker(new URL('./iconWorker.ts', import.meta.url), {
        type: 'module',
      });
      const pending = new Map<number, PendingJob>();
      workers.push(worker);
      pendingByWorker.push(pending);
      busyCounts.push(0);

      worker.onmessage = (ev: MessageEvent<WorkerResponseMessage>) => {
        const msg = ev.data;
        const job = pending.get(msg.id);
        if (!job) return;
        pending.delete(msg.id);
        busyCounts[i] = Math.max(0, busyCounts[i] - 1);
        if (msg.ok) {
          job.resolve(new Uint8Array(msg.result));
        } else {
          job.reject(new Error(msg.error));
        }
      };

      worker.onerror = (ev) => {
        const err = new Error(ev.message || 'Worker error');
        for (const [, job] of pending) {
          job.reject(err);
        }
        pending.clear();
        busyCounts[i] = 0;
      };

      worker.postMessage({
        type: 'init',
        palette,
        targetSize,
        mtzMask,
        maskBytes,
      });
    }
  } catch {
    for (const w of workers) {
      w.terminate();
    }
    return createMainThreadProcessor(palette, targetSize, mtzMask, maskBytes);
  }

  function pickWorkerIndex(): number {
    let bestIdx = 0;
    let bestLoad = busyCounts[0];
    for (let i = 1; i < workers.length; i++) {
      if (busyCounts[i] < bestLoad) {
        bestLoad = busyCounts[i];
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function dispatch(
    msgWithoutId: Omit<WorkerTaskMessage, 'id' | 'type'>,
    transfer: Transferable[]
  ): Promise<Uint8Array> {
    if (disposed) {
      return Promise.reject(new Error('Processor already disposed'));
    }
    const idx = pickWorkerIndex();
    const id = nextJobId++;
    busyCounts[idx]++;

    return new Promise<Uint8Array>((resolve, reject) => {
      pendingByWorker[idx].set(id, { resolve, reject });
      const msg: WorkerTaskMessage = {
        ...msgWithoutId,
        type: 'task',
        id,
      };
      workers[idx].postMessage(msg, transfer);
    });
  }

  return {
    resize(bytes, size) {
      if (readPngWidth(bytes) === size) {
        return Promise.resolve(bytes);
      }
      const buf = toStandaloneBuffer(bytes);
      return dispatch({ op: 'resize', bytes: buf, targetSize: size }, [buf]);
    },
    recolor(bytes, size = targetSize, useMtzMask = true) {
      const buf = toStandaloneBuffer(bytes);
      return dispatch(
        { op: 'recolor', bytes: buf, targetSize: size, useMtzMask },
        [buf]
      );
    },
    fillSolid(bytes, useMtzMask = true) {
      const buf = toStandaloneBuffer(bytes);
      return dispatch({ op: 'fillSolid', bytes: buf, useMtzMask }, [buf]);
    },
    tintGlyph(bytes) {
      const buf = toStandaloneBuffer(bytes);
      return dispatch({ op: 'tintGlyph', bytes: buf }, [buf]);
    },
    compositeAndRecolor(bgBytes, fgBytes) {
      const bgBuf = toStandaloneBuffer(bgBytes);
      const fgBuf = toStandaloneBuffer(fgBytes);
      return dispatch(
        { op: 'compositeAndRecolor', bgBytes: bgBuf, fgBytes: fgBuf },
        [bgBuf, fgBuf]
      );
    },
    async runAll<T>(
      items: T[],
      task: (item: T, index: number) => Promise<void>
    ): Promise<void> {
      // Feed up to concurrency * 2 jobs into the worker pool simultaneously
      // so every worker always has a queued item ready with zero idle gaps
      const maxInFlight = workers.length * 2;
      let cursor = 0;
      const runners: Promise<void>[] = [];
      const count = Math.min(maxInFlight, items.length);
      for (let i = 0; i < count; i++) {
        runners.push(
          (async () => {
            while (cursor < items.length) {
              const idx = cursor++;
              await task(items[idx], idx);
            }
          })()
        );
      }
      await Promise.all(runners);
    },
    dispose() {
      disposed = true;
      for (const w of workers) {
        w.terminate();
      }
      workers.length = 0;
    },
  };
}

function createMainThreadProcessor(
  palette: RecolorPalette,
  targetSize: number,
  mtzMask: TileMask | null,
  maskBytes: Uint8Array | null
): IconProcessor {
  return {
    resize: (bytes, size) => resizePng(bytes, size),
    recolor: (bytes, size = targetSize, useMtzMask = true) =>
      recolorPng(bytes, palette, size, useMtzMask ? mtzMask : null),
    fillSolid: (bytes, useMtzMask = true) =>
      fillSolidPng(bytes, palette.bg, useMtzMask ? mtzMask : null),
    tintGlyph: (bytes) => tintGlyphPng(bytes, palette.fg),
    compositeAndRecolor: (bgBytes, fgBytes) =>
      compositeAndRecolorPng(bgBytes, fgBytes, maskBytes, palette, targetSize, mtzMask),
    async runAll<T>(
      items: T[],
      task: (item: T, index: number) => Promise<void>
    ): Promise<void> {
      let cursor = 0;
      const count = Math.min(4, items.length);
      const runners: Promise<void>[] = [];
      for (let i = 0; i < count; i++) {
        runners.push(
          (async () => {
            while (cursor < items.length) {
              const idx = cursor++;
              await task(items[idx], idx);
            }
          })()
        );
      }
      await Promise.all(runners);
    },
    dispose() {},
  };
}
