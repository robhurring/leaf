import { describe, it, expect } from 'vitest';
import { encodeGif, gifWriter } from '../src/viewers/live/gifEncode.js';

/** A frame of one color, as RGBA bytes. */
const solid = (w: number, h: number, rgb: [number, number, number]) => {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < px.length; i += 4) px.set([...rgb, 255], i);
  return px;
};

const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());
const ascii = (b: Uint8Array, from: number, to: number) =>
  String.fromCharCode(...b.slice(from, to));

describe('the GIF encoder', () => {
  it('turns two small frames into a looping animated GIF', async () => {
    const blob = encodeGif([solid(8, 4, [255, 0, 0]), solid(8, 4, [0, 0, 255])], {
      width: 8,
      height: 4,
      delayMs: 67,
    });
    expect(blob.type).toBe('image/gif');
    const b = await bytesOf(blob);
    expect(ascii(b, 0, 6)).toBe('GIF89a');
    expect(b.length).toBeGreaterThan(60);
    // Its size, little-endian, in the screen descriptor.
    expect(b[6]! | (b[7]! << 8)).toBe(8);
    expect(b[8]! | (b[9]! << 8)).toBe(4);
    // Loops forever: the NETSCAPE2.0 extension with a count of zero.
    const text = ascii(b, 0, b.length);
    const at = text.indexOf('NETSCAPE2.0');
    expect(at).toBeGreaterThan(0);
    expect(b[at + 14]! | (b[at + 15]! << 8)).toBe(0);
    // Two frames, each with a graphic control extension carrying the delay in
    // hundredths of a second.
    const gces = [...text.matchAll(/\x21\xf9\x04/g)].map((m) => m.index!);
    expect(gces).toHaveLength(2);
    for (const g of gces) expect(b[g + 4]! | (b[g + 5]! << 8)).toBe(7);
    expect(b[b.length - 1]).toBe(0x3b);
  });

  it('can be fed a frame at a time, as a recording arrives', async () => {
    const w = gifWriter({ width: 2, height: 2, delayMs: 100 });
    w.add(solid(2, 2, [0, 255, 0]));
    w.add(solid(2, 2, [0, 0, 0]));
    const b = w.finish();
    expect(ascii(b, 0, 6)).toBe('GIF89a');
  });
});
