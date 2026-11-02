// Turning recorded frames into an animated GIF with gifenc. Each frame gets its own 256
// colours (quantized, then mapped to them), the delay comes from the frame rate, and the
// animation loops forever. This module is only ever loaded with a first recording: in
// the GIF worker, or on the page where a browser has no workers.
import { GIFEncoder, applyPalette, quantize } from 'gifenc';

export type GifOptions = { width: number; height: number; delayMs: number };

/** A GIF written a frame at a time, so a recording is encoded as it arrives. */
export function gifWriter({ width, height, delayMs }: GifOptions) {
  const gif = GIFEncoder();
  let first = true;
  return {
    /** One frame of RGBA bytes, `width` by `height`. */
    add(rgba: Uint8Array | Uint8ClampedArray) {
      const palette = quantize(rgba, 256);
      const index = applyPalette(rgba, palette);
      // Zero repeats on the first frame means loop forever.
      gif.writeFrame(index, width, height, {
        palette,
        delay: delayMs,
        ...(first ? { repeat: 0 } : {}),
      });
      first = false;
    },
    /** The finished file's bytes. */
    finish(): Uint8Array {
      gif.finish();
      return gif.bytes();
    },
  };
}

/** Frames of RGBA bytes, all one size, as a looping GIF. */
export function encodeGif(frames: (Uint8Array | Uint8ClampedArray)[], opts: GifOptions): Blob {
  const w = gifWriter(opts);
  for (const f of frames) w.add(f);
  return new Blob([w.finish() as BlobPart], { type: 'image/gif' });
}
