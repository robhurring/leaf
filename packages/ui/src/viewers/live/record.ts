// Recording a live pane as an animated GIF. The pane's frame hands over a bitmap of its
// canvas after each frame it draws; here each one is fitted to MAX_GIF_WIDTH, laid on
// the page's color (a pane is transparent), read back as pixels and sent on to be
// encoded as it arrives. The encoder runs in a worker; a browser without one, or whose
// worker won't load, encodes on the page, a frame per task so the page keeps answering.
// This module and gifenc come with the first recording, never at startup.
import type { GifOptions } from './gifEncode.js';
import { GIF_FPS, MAX_GIF_SECONDS, MAX_GIF_WIDTH } from './gifLimits.js';

export { GIF_FPS, MAX_GIF_SECONDS, MAX_GIF_WIDTH };

/** How long a worker may take to finish a GIF once asked before it counts as failed. */
export const ENCODE_TIMEOUT_MS = 60_000;

const FAILED = "The GIF couldn't be made.";

/** A frame's size in the GIF: no wider than `max`, the same shape, never enlarged. */
export function gifSize(width: number, height: number, max = MAX_GIF_WIDTH) {
  if (width <= max) return { width, height };
  return { width: max, height: Math.max(1, Math.round((height * max) / width)) };
}

/** Where frames go to be encoded. */
type Encoder = {
  add(rgba: Uint8ClampedArray): void;
  finish(): Promise<Blob>;
  /** Stops encoding and lets go of everything held. */
  cancel(): void;
};

const gifBlob = (bytes: Uint8Array) => new Blob([bytes as BlobPart], { type: 'image/gif' });

/** The worker, once it says it has loaded; until then frames wait on the page, and a
 *  worker that never loads (a webview that won't start one) leaves them to `onPage`. */
function inWorker(opts: GifOptions): Encoder | null {
  if (typeof Worker !== 'function') return null;
  let worker: Worker;
  try {
    worker = new Worker(new URL('./gifWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
  let ready = false;
  let page: Encoder | null = null;
  let waiting: Uint8ClampedArray[] = [];
  let finishing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = (rgba: Uint8ClampedArray) =>
    worker.postMessage({ type: 'frame', rgba }, [rgba.buffer]);
  let settle: { resolve: (b: Blob) => void; reject: (e: Error) => void };
  const done = new Promise<Blob>((resolve, reject) => (settle = { resolve, reject }));
  done.catch(() => {});
  // Asked to finish, a worker that never answers is given up on.
  const finishInWorker = () => {
    worker.postMessage({ type: 'finish' });
    timer = setTimeout(() => {
      worker.terminate();
      settle.reject(new Error(FAILED));
    }, ENCODE_TIMEOUT_MS);
  };
  worker.onmessage = (e: MessageEvent<{ ready?: true; bytes?: Uint8Array }>) => {
    if (e.data.ready) {
      ready = true;
      waiting.forEach(send);
      waiting = [];
      if (finishing) finishInWorker();
    } else if (e.data.bytes) {
      clearTimeout(timer);
      settle.resolve(gifBlob(e.data.bytes));
      worker.terminate();
    }
  };
  worker.onerror = () => {
    clearTimeout(timer);
    worker.terminate();
    if (ready) return settle.reject(new Error(FAILED));
    page = onPage(opts);
    waiting.forEach((f) => page!.add(f));
    waiting = [];
    if (finishing) page.finish().then(settle.resolve, settle.reject);
  };
  worker.postMessage({ type: 'start', ...opts });
  return {
    add(rgba) {
      if (page) page.add(rgba);
      else if (ready) send(rgba);
      else waiting.push(rgba);
    },
    finish() {
      finishing = true;
      if (page) return page.finish();
      if (ready) finishInWorker();
      return done;
    },
    cancel() {
      clearTimeout(timer);
      worker.terminate();
      waiting = [];
      page?.cancel();
      settle.reject(new Error('Discarded.'));
    },
  };
}

function onPage(opts: GifOptions): Encoder {
  // Each frame waits its turn behind the last, after a pause for the page.
  const yieldToPage = () => new Promise<void>((r) => setTimeout(r, 0));
  const writer = import('./gifEncode.js').then((m) => m.gifWriter(opts));
  let chain: Promise<unknown> = writer;
  let cancelled = false;
  return {
    add(rgba) {
      chain = chain.then(yieldToPage).then(async () => {
        if (!cancelled) (await writer).add(rgba);
      });
    },
    async finish() {
      await chain;
      if (cancelled) throw new Error('Discarded.');
      return gifBlob((await writer).finish());
    },
    cancel() {
      cancelled = true;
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
  /** A frame from the pane; the bitmap is closed once read, or at once if not taken. */
  add(bitmap: ImageBitmap): void;
  /** How many frames have been taken. */
  frames(): number;
  /** Ends the recording: the GIF, once encoded. */
  stop(): Promise<Blob>;
  /** Ends the recording, or its encoding, keeping nothing. */
  cancel(): void;
};

export function startRecording({
  fps,
  background,
  now = () => performance.now(),
}: {
  fps: number;
  background: string;
  /** The clock frames are spaced by. */
  now?: () => number;
}): Recording {
  const delayMs = Math.round(1000 / fps);
  // The frame sends no more than this, whatever it is asked; a frame that does is
  // thinned out, and the GIF holds at most the cap's worth.
  const most = MAX_GIF_SECONDS * fps;
  const gap = (0.8 * 1000) / fps;
  let last = -Infinity;
  let size: { width: number; height: number } | null = null;
  let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;
  let encoder: Encoder | null = null;
  let count = 0;
  let stopped = false;
  return {
    add(bitmap) {
      try {
        if (stopped || count >= most) return;
        const t = now();
        if (t - last < gap) return;
        last = t;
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
    cancel() {
      stopped = true;
      encoder?.cancel();
    },
  };
}
