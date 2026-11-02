// The GIF encoder, off the page: a recording's frames arrive one at a time as RGBA bytes
// and are encoded as they come, so the page never stops for it and stopping is quick.
import { gifWriter, type GifOptions } from './gifEncode.js';

type In =
  | ({ type: 'start' } & GifOptions)
  | { type: 'frame'; rgba: Uint8ClampedArray }
  | { type: 'finish' };

let gif: ReturnType<typeof gifWriter> | null = null;

addEventListener('message', (e: MessageEvent<In>) => {
  const m = e.data;
  if (m.type === 'start') gif = gifWriter(m);
  else if (m.type === 'frame') gif?.add(m.rgba);
  else if (m.type === 'finish' && gif) {
    const bytes = gif.finish();
    gif = null;
    postMessage({ bytes }, { transfer: [bytes.buffer] });
  }
});

// Loaded, gifenc and all: the page can stop holding frames for a fallback.
postMessage({ ready: true });
