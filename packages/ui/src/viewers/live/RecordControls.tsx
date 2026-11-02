// Recording a live pane as a GIF, in its controls: Record, then Stop with the seconds
// so far (it stops by itself at MAX_GIF_SECONDS), then the GIF to download, copy or
// discard. A paused pane plays for the recording and pauses again after, since only
// frames it draws can be recorded.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, Record, Stop, X } from '../../icons/index.js';
import { downloadBlob } from '../../stage/image.js';
import { inTauri } from '../../source/TauriSource.js';
import type { ToFrame } from './frame.js';
import { GIF_FPS, MAX_GIF_SECONDS, startRecording, type Recording } from './record.js';

export const NO_COPY = "This browser can't copy GIFs; download instead";

/** The app copies through leaf itself (its webview can't put a GIF on the clipboard);
 *  once that has failed, as it does off macOS, it stops offering. */
let appCanCopy = true;

/** How a GIF can be copied here: by the app, by the browser, by trying, or not at all. */
function copyWay(): 'app' | 'yes' | 'try' | 'no' {
  if (inTauri()) return appCanCopy ? 'app' : 'no';
  if (typeof ClipboardItem === 'undefined' || typeof navigator.clipboard?.write !== 'function')
    return 'no';
  const supports = (ClipboardItem as { supports?: (type: string) => boolean }).supports;
  if (typeof supports === 'function') return supports('image/gif') ? 'yes' : 'no';
  return 'try';
}

async function copyGif(gif: Promise<Blob>, way: 'app' | 'yes' | 'try', name: string) {
  if (way === 'app') {
    // The bytes go as the request's body, not as JSON; the file is named as a download is.
    const bytes = new Uint8Array(await (await gif).arrayBuffer());
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      await invoke('leaf_copy_gif', bytes, { headers: { 'leaf-name': name } });
    } catch (e) {
      appCanCopy = false;
      throw e;
    }
    return;
  }
  // Begun inside the click, with the bytes to follow: WebKit only honors a write made
  // during the click, and takes a promise for what it carries.
  await navigator.clipboard.write([new ClipboardItem({ 'image/gif': gif })]);
}

type Made = { gif: Promise<Blob>; blob?: Blob; error?: string };
type Phase = { at: 'idle' } | { at: 'recording'; since: number } | ({ at: 'made' } & Made);

export type GifRecorder = ReturnType<typeof useGifRecorder>;

export function useGifRecorder(opts: {
  send: (msg: ToFrame) => void;
  /** The color under the pane, for the GIF's background. */
  background: () => string;
  /** The file name a download is saved as. */
  name: string;
  paused: boolean;
  setPaused: (paused: boolean) => void;
}) {
  const [phase, setPhase] = useState<Phase>({ at: 'idle' });
  const [seconds, setSeconds] = useState(0);
  const recording = useRef<Recording | null>(null);
  const resumed = useRef(false);
  const latest = useRef(opts);
  latest.current = opts;

  const start = () => {
    const { send, background, paused, setPaused } = latest.current;
    recording.current = startRecording({ fps: GIF_FPS, background: background() });
    resumed.current = paused;
    if (paused) setPaused(false);
    send({ leaf: 'live', type: 'record', fps: GIF_FPS });
    setSeconds(0);
    setPhase({ at: 'recording', since: Date.now() });
  };

  const stop = () => {
    const rec = recording.current;
    if (!rec) return;
    recording.current = null;
    latest.current.send({ leaf: 'live', type: 'record-stop' });
    if (resumed.current) latest.current.setPaused(true);
    resumed.current = false;
    const gif = rec.stop();
    setPhase({ at: 'made', gif });
    gif.then(
      (blob) => setPhase((p) => (p.at === 'made' && p.gif === gif ? { ...p, blob } : p)),
      (e: unknown) =>
        setPhase((p) =>
          p.at === 'made' && p.gif === gif
            ? { ...p, error: e instanceof Error ? e.message : String(e) }
            : p,
        ),
    );
  };
  /** Ends a recording without making anything of it (the pane started over). */
  const cancel = useCallback(() => {
    if (!recording.current) return;
    recording.current = null;
    resumed.current = false;
    setPhase({ at: 'idle' });
  }, []);

  const stopRef = useRef(stop);
  stopRef.current = stop;

  // The seconds so far, and the cap.
  const since = phase.at === 'recording' ? phase.since : null;
  useEffect(() => {
    if (since === null) return;
    const tick = setInterval(() => setSeconds(Math.floor((Date.now() - since) / 1000)), 250);
    const cap = setTimeout(() => stopRef.current(), MAX_GIF_SECONDS * 1000);
    return () => {
      clearInterval(tick);
      clearTimeout(cap);
    };
  }, [since]);

  // A pane taken away mid-recording stops its frame recording too.
  useEffect(
    () => () => {
      if (recording.current) latest.current.send({ leaf: 'live', type: 'record-stop' });
      recording.current = null;
    },
    [],
  );

  return {
    phase,
    seconds,
    name: opts.name,
    start,
    stop,
    cancel,
    discard: () => setPhase({ at: 'idle' }),
    /** A frame from the pane, kept only while recording. */
    frame: (bitmap: ImageBitmap) => {
      if (recording.current) recording.current.add(bitmap);
      else bitmap.close?.();
    },
  };
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

export function RecordControls({ rec }: { rec: GifRecorder }) {
  const { phase } = rec;
  // Copy and download report by turning their icon into a check or an x for a moment;
  // a copy that fails also says why.
  const [result, setResult] = useState<{ id: string; ok: boolean } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const later = (fn: () => void, ms: number) => timers.current.push(setTimeout(fn, ms));
  const run = async (id: string, fn: () => Promise<void>, failure?: string) => {
    let ok = true;
    try {
      await fn();
    } catch {
      ok = false;
    }
    setResult({ id, ok });
    later(() => setResult((r) => (r?.id === id ? null : r)), 1500);
    if (!ok && failure) {
      setNote(failure);
      later(() => setNote((n) => (n === failure ? null : n)), 3000);
    }
  };
  const iconOr = (id: string, icon: React.ReactNode) =>
    result?.id === id ? result.ok ? <Check size={15} /> : <X size={15} /> : icon;

  if (phase.at === 'idle')
    return (
      <button
        type="button"
        className="leaf-tool"
        aria-label="Record GIF"
        title={`Record a GIF (up to ${MAX_GIF_SECONDS} seconds)`}
        onClick={rec.start}
      >
        <Record size={15} />
      </button>
    );

  if (phase.at === 'recording')
    return (
      <button
        type="button"
        className="leaf-tool leaf-tool-text leaf-live-rec"
        aria-label="Stop recording"
        title="Stop recording"
        onClick={rec.stop}
      >
        <Stop size={13} />
        <span>{clock(rec.seconds)}</span>
      </button>
    );

  const way = copyWay();
  const encoding = !phase.blob && !phase.error;
  return (
    <span className="leaf-live-gif" role="group" aria-label="Recorded GIF">
      <span className="leaf-tool-sep" />
      {phase.error ? (
        <span className="leaf-live-note" role="status">
          {phase.error}
        </span>
      ) : (
        <>
          {encoding && <span className="leaf-live-note">Encoding…</span>}
          <button
            type="button"
            className="leaf-tool"
            aria-label="Download GIF"
            title="Download GIF"
            data-result={result?.id === 'download' ? (result.ok ? 'ok' : 'failed') : undefined}
            onClick={() => run('download', async () => downloadBlob(await phase.gif, rec.name))}
          >
            {iconOr('download', <Download size={15} />)}
          </button>
          <button
            type="button"
            className="leaf-tool"
            aria-label="Copy GIF"
            title={way === 'no' ? NO_COPY : 'Copy GIF'}
            disabled={way === 'no'}
            data-result={result?.id === 'copy' ? (result.ok ? 'ok' : 'failed') : undefined}
            onClick={() =>
              way !== 'no' && run('copy', () => copyGif(phase.gif, way, rec.name), NO_COPY)
            }
          >
            {iconOr('copy', <Copy size={15} />)}
          </button>
        </>
      )}
      <button
        type="button"
        className="leaf-tool"
        aria-label="Discard GIF"
        title="Discard GIF"
        onClick={rec.discard}
      >
        <X size={15} />
      </button>
      {note && (
        <span className="leaf-live-note" role="status">
          {note}
        </span>
      )}
    </span>
  );
}
