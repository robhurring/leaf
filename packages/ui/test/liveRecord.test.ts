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

/** A recording on a clock that moves on a frame's worth (at 15 a second) per reading. */
const start = (background: string) => {
  let t = 0;
  return startRecording({ fps: 15, background, now: () => (t += 1000 / 15) });
};

/** Workers that keep what they're sent, answer when told, and can be seen terminated. */
function fakeWorkers() {
  const made: {
    posted: { type: string }[];
    onmessage: ((e: { data: unknown }) => void) | null;
    terminate: ReturnType<typeof vi.fn>;
  }[] = [];
  vi.stubGlobal(
    'Worker',
    class {
      posted: { type: string }[] = [];
      onmessage = null;
      onerror = null;
      terminate = vi.fn();
      constructor() {
        made.push(this);
      }
      postMessage(m: { type: string }) {
        this.posted.push(m);
      }
    },
  );
  return made;
}

describe('recording a GIF', () => {
  it('fits a frame to 640 pixels wide, keeping its shape, and never enlarges it', () => {
    expect(MAX_GIF_WIDTH).toBe(640);
    expect(gifSize(1280, 720)).toEqual({ width: 640, height: 360 });
    expect(gifSize(300, 150)).toEqual({ width: 300, height: 150 });
    expect(gifSize(1281, 1)).toEqual({ width: 640, height: 1 });
  });

  it('downscales each frame onto the page color, then encodes them as a GIF', async () => {
    const rec = start('rgb(1, 2, 3)');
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
    const rec = start('#fff');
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
    const rec = start('#fff');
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
    const rec = start('#fff');
    rec.add(bitmap(8, 8) as unknown as ImageBitmap);
    worker!.onerror!(new Event('error'));
    rec.add(bitmap(8, 8) as unknown as ImageBitmap);
    const head = new Uint8Array(await (await rec.stop()).arrayBuffer());
    expect(String.fromCharCode(...head.slice(0, 6))).toBe('GIF89a');
  });

  it('stopping with nothing recorded says so', async () => {
    await expect(start('#fff').stop()).rejects.toThrow(/nothing/i);
  });

  it('frames after stopping are let go, not kept', async () => {
    const rec = start('#fff');
    rec.add(bitmap(10, 10) as unknown as ImageBitmap);
    const done = rec.stop();
    const late = bitmap(10, 10);
    rec.add(late as unknown as ImageBitmap);
    expect(late.close).toHaveBeenCalled();
    expect(rec.frames()).toBe(1);
    await done;
  });

  it('cancelling stops the worker and lets go of what it held', () => {
    const workers = fakeWorkers();
    const rec = start('#fff');
    rec.add(bitmap(10, 10) as unknown as ImageBitmap);
    rec.cancel();
    expect(workers[0]!.terminate).toHaveBeenCalled();
    const late = bitmap(10, 10);
    rec.add(late as unknown as ImageBitmap);
    expect(late.close).toHaveBeenCalled();
    expect(rec.frames()).toBe(1);
  });

  it('a GIF discarded while it encodes stops its worker', () => {
    const workers = fakeWorkers();
    const rec = start('#fff');
    rec.add(bitmap(10, 10) as unknown as ImageBitmap);
    workers[0]!.onmessage!({ data: { ready: true } });
    void rec.stop().catch(() => {});
    rec.cancel();
    expect(workers[0]!.terminate).toHaveBeenCalled();
  });

  it("a worker that never finishes is given up on, so encoding can't hang", async () => {
    vi.useFakeTimers();
    try {
      const workers = fakeWorkers();
      const rec = start('#fff');
      rec.add(bitmap(10, 10) as unknown as ImageBitmap);
      workers[0]!.onmessage!({ data: { ready: true } });
      const done = rec.stop();
      const failed = expect(done).rejects.toThrow("The GIF couldn't be made.");
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
      expect(workers[0]!.terminate).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps no more than fifteen seconds of frames', () => {
    const rec = start('#fff');
    for (let i = 0; i < 300; i++) rec.add(bitmap(4, 4) as unknown as ImageBitmap);
    expect(rec.frames()).toBe(225);
    expect(drawn).toHaveLength(225);
  });

  it('a frame that sends faster than asked is thinned out', () => {
    let t = 0;
    const rec = startRecording({ fps: 15, background: '#fff', now: () => t });
    // Sixty a second for half a second: about eight kept, not thirty.
    for (let i = 0; i < 30; i++) {
      rec.add(bitmap(4, 4) as unknown as ImageBitmap);
      t += 1000 / 60;
    }
    expect(rec.frames()).toBeGreaterThanOrEqual(7);
    expect(rec.frames()).toBeLessThanOrEqual(8);
  });
});
