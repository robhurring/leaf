// Recording a live pane as an animated GIF. The pane's frame hands over a bitmap of its
// canvas after each frame it draws; here each one is fitted to MAX_GIF_WIDTH, laid on
// the page's color (a pane is transparent), read back as pixels and sent on to be
// encoded as it arrives. The encoder runs in a worker; a browser without one encodes on
// the page, a frame per task so the page keeps answering. gifenc comes with the first
// recording either way, never at startup.
import type { GifOptions } from './gifEncode.js';

export const MAX_GIF_SECONDS = 15;
export const MAX_GIF_WIDTH = 640;
export const GIF_FPS = 15;

/** A frame's size in the GIF: no wider than `max`, the same shape, never enlarged. */
export function gifSize(width: number, height: number, max = MAX_GIF_WIDTH) {
  if (width <= max) return { width, height };
  return { width: max, height: Math.max(1, Math.round((height * max) / width)) };
}

/** Where frames go to be encoded. */
type Encoder = { add(rgba: Uint8ClampedArray): void; finish(): Promise<Blob> };

const gifBlob = (bytes: Uint8Array) => new Blob([bytes as BlobPart], { type: 'image/gif' });

function inWorker(opts: GifOptions): Encoder | null {
  if (typeof Worker !== 'function') return null;
  let worker: Worker;
  try {
    worker = new Worker(new URL('./gifWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
  let failed: unknown = null;
  const done = new Promise<Blob>((resolve, reject) => {
    worker.onmessage = (e: MessageEvent<{ bytes: Uint8Array }>) => resolve(gifBlob(e.data.bytes));
    worker.onerror = (e) => {
      failed = e;
      reject(new Error("The GIF couldn't be made."));
    };
  });
  done.catch(() => {}).finally(() => worker.terminate());
  worker.postMessage({ type: 'start', ...opts });
  return {
    add(rgba) {
      if (!failed) worker.postMessage({ type: 'frame', rgba }, [rgba.buffer]);
    },
    finish() {
      if (!failed) worker.postMessage({ type: 'finish' });
      return done;
    },
  };
}

function onPage(opts: GifOptions): Encoder {
  // Each frame waits its turn behind the last, after a pause for the page.
  const yieldToPage = () => new Promise<void>((r) => setTimeout(r, 0));
  const writer = import('./gifEncode.js').then((m) => m.gifWriter(opts));
  let chain: Promise<unknown> = writer;
  return {
    add(rgba) {
      chain = chain.then(yieldToPage).then(async () => (await writer).add(rgba));
    },
    async finish() {
      await chain;
      return gifBlob((await writer).finish());
    },
  };
}

function surface(width: number, height: number) {
  if (typeof OffscreenCanvas === 'function') {
    const c = new OffscreenCanvas(width, height);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (ctx) return ctx;
  }
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c.getContext('2d', { willReadFrequently: true });
}

export type Recording = {
  /** A frame from the pane; the bitmap is closed once read. */
  add(bitmap: ImageBitmap): void;
  /** How many frames have been taken. */
  frames(): number;
  /** Ends the recording: the GIF, once encoded. */
  stop(): Promise<Blob>;
};

export function startRecording({ fps, background }: { fps: number; background: string }) {
  const delayMs = Math.round(1000 / fps);
  let size: { width: number; height: number } | null = null;
  let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;
  let encoder: Encoder | null = null;
  let count = 0;
  let stopped = false;
  const recording: Recording = {
    add(bitmap) {
      try {
        if (stopped) return;
        if (!size) {
          size = gifSize(bitmap.width, bitmap.height);
          ctx = surface(size.width, size.height);
          const opts = { ...size, delayMs };
          encoder = inWorker(opts) ?? onPage(opts);
        }
        if (!ctx || !encoder) return;
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, size.width, size.height);
        ctx.drawImage(bitmap, 0, 0, size.width, size.height);
        encoder.add(ctx.getImageData(0, 0, size.width, size.height).data);
        count++;
      } catch {
        // A frame that can't be read is left out.
      } finally {
        bitmap.close?.();
      }
    },
    frames: () => count,
    stop() {
      stopped = true;
      if (!encoder || count === 0) return Promise.reject(new Error('Nothing was recorded.'));
      return encoder.finish();
    },
  };
  return recording;
}
