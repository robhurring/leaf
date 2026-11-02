import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MAX_GIF_WIDTH, gifSize, startRecording } from '../src/viewers/live/record.js';

// The page has no canvas pixels here: a stand-in context records what was drawn and
// hands back blank pixels of the size asked for.
let drawn: { what: unknown; w: number; h: number }[];
let fills: string[];
beforeEach(() => {
  drawn = [];
  fills = [];
  // No workers and no OffscreenCanvas here, as in some browsers: the page encodes.
  vi.stubGlobal('Worker', undefined);
  vi.stubGlobal('OffscreenCanvas', undefined);
  HTMLCanvasElement.prototype.getContext = vi.fn(function (this: HTMLCanvasElement) {
    const self = this;
    const ctx = {
      fillStyle: '',
      fillRect: () => fills.push(ctx.fillStyle),
      drawImage: (what: unknown, _x: number, _y: number, w: number, h: number) =>
        drawn.push({ what, w, h }),
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4).fill(200),
        width: self.width,
        height: self.height,
      }),
    };
    return ctx;
  }) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const bitmap = (width: number, height: number) => ({ width, height, close: vi.fn() });

describe('recording a GIF', () => {
  it('fits a frame to 640 pixels wide, keeping its shape, and never enlarges it', () => {
    expect(MAX_GIF_WIDTH).toBe(640);
    expect(gifSize(1280, 720)).toEqual({ width: 640, height: 360 });
    expect(gifSize(300, 150)).toEqual({ width: 300, height: 150 });
    expect(gifSize(1281, 1)).toEqual({ width: 640, height: 1 });
  });

  it('downscales each frame onto the page color, then encodes them as a GIF', async () => {
    const rec = startRecording({ fps: 15, background: 'rgb(1, 2, 3)' });
    const a = bitmap(1280, 640);
    const b = bitmap(1280, 640);
    rec.add(a as unknown as ImageBitmap);
    rec.add(b as unknown as ImageBitmap);
    expect(rec.frames()).toBe(2);
    expect(drawn.map((d) => [d.what, d.w, d.h])).toEqual([
      [a, 640, 320],
      [b, 640, 320],
    ]);
    expect(fills).toEqual(['rgb(1, 2, 3)', 'rgb(1, 2, 3)']);
    // Each bitmap is let go once its pixels are read.
    expect(a.close).toHaveBeenCalled();
    const blob = await rec.stop();
    expect(blob.type).toBe('image/gif');
    const head = new Uint8Array(await blob.arrayBuffer());
    expect(String.fromCharCode(...head.slice(0, 6))).toBe('GIF89a');
    expect(head[6]! | (head[7]! << 8)).toBe(640);
  });

  it('a frame of another size (the pane was resized) is drawn at the first one’s', () => {
    const rec = startRecording({ fps: 15, background: '#fff' });
    rec.add(bitmap(600, 300) as unknown as ImageBitmap);
    rec.add(bitmap(900, 300) as unknown as ImageBitmap);
    expect(drawn.at(-1)).toMatchObject({ w: 600, h: 300 });
  });

  it('encodes in a worker, handing it each frame as it comes', async () => {
    const workers: FakeWorker[] = [];
    class FakeWorker {
      posted: { m: { type: string }; transfer?: unknown[] }[] = [];
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      constructor(public url: URL) {
        workers.push(this);
      }
      postMessage(m: { type: string }, transfer?: unknown[]) {
        this.posted.push({ m, transfer });
      }
      terminate = vi.fn();
    }
    vi.stubGlobal('Worker', FakeWorker);
    const rec = startRecording({ fps: 15, background: '#fff' });
    rec.add(bitmap(20, 10) as unknown as ImageBitmap);
    const w = workers[0]!;
    expect(String(w.url)).toMatch(/gifWorker/);
    expect(w.posted[0]!.m).toMatchObject({ type: 'start', width: 20, height: 10, delayMs: 67 });
    // Frames wait until the worker says it has loaded, then go across without a copy.
    expect(w.posted).toHaveLength(1);
    w.onmessage!({ data: { ready: true } });
    rec.add(bitmap(20, 10) as unknown as ImageBitmap);
    const frames = w.posted.filter((p) => p.m.type === 'frame');
    expect(frames).toHaveLength(2);
    expect(frames[1]!.transfer).toHaveLength(1);
    const done = rec.stop();
    expect(w.posted.at(-1)!.m.type).toBe('finish');
    w.onmessage!({ data: { bytes: new TextEncoder().encode('GIF89a;') } });
    expect((await done).type).toBe('image/gif');
    expect(w.terminate).toHaveBeenCalled();
  });

  it('a worker that fails to load leaves the page to encode', async () => {
    let worker: { onerror: ((e: unknown) => void) | null; terminate: () => void } | null = null;
    vi.stubGlobal(
      'Worker',
      class {
        onmessage = null;
        onerror: ((e: unknown) => void) | null = null;
        constructor() {
          worker = this;
        }
        postMessage() {}
        terminate() {}
      },
    );
    const rec = startRecording({ fps: 15, background: '#fff' });
    rec.add(bitmap(8, 8) as unknown as ImageBitmap);
    worker!.onerror!(new Event('error'));
    rec.add(bitmap(8, 8) as unknown as ImageBitmap);
    const head = new Uint8Array(await (await rec.stop()).arrayBuffer());
    expect(String.fromCharCode(...head.slice(0, 6))).toBe('GIF89a');
  });

  it('stopping with nothing recorded says so', async () => {
    await expect(startRecording({ fps: 15, background: '#fff' }).stop()).rejects.toThrow(
      /nothing/i,
    );
  });

  it('frames after stopping are let go, not kept', async () => {
    const rec = startRecording({ fps: 15, background: '#fff' });
    rec.add(bitmap(10, 10) as unknown as ImageBitmap);
    const done = rec.stop();
    const late = bitmap(10, 10);
    rec.add(late as unknown as ImageBitmap);
    expect(late.close).toHaveBeenCalled();
    expect(rec.frames()).toBe(1);
    await done;
  });
});
