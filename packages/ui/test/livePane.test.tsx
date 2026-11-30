import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';

vi.mock('../src/viewers/live/libs.js', () => ({
  loadThreeLibs: vi.fn(async () => ({ three: 'window.THREE = {};' })),
}));
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const { viewers } = await import('../src/viewers/index.js');
const { registries } = await import('../src/render/registries/index.js');
const { useStage } = await import('../src/store/stage.js');
const { contentHash } = await import('../src/viewers/hash.js');

const intersect = (
  globalThis as unknown as {
    intersect: (el: Element, isIntersecting?: boolean) => void;
  }
).intersect;
const ctx = { docPath: 'doc.md', config: {} };
const SINE = 'onFrame((t) => ctx.fillRect(0, 0, t % 10, 1));';

const block = (code: string, meta = '', lang = 'canvas') =>
  registries.blocks.resolve(lang)!.render(code, meta, ctx) as ReactElement;

const pane = () => document.querySelector<HTMLElement>('.leaf-live')!;
const frame = () => document.querySelector<HTMLIFrameElement>('.leaf-live iframe')!;

/** A message as if from `source`, as the pane sees it. */
function fromFrame(data: unknown, source: unknown) {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, source: source as Window }));
  });
}

let sent: unknown[];
function watchFrame() {
  sent = [];
  vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation(
    (m: unknown) => void sent.push(m),
  );
  act(() => {
    frame().dispatchEvent(new Event('load'));
  });
}
const types = () => sent.map((m) => (m as { type: string }).type);

let reduced = false;
beforeEach(() => {
  reduced = false;
  vi.stubGlobal(
    'matchMedia',
    vi.fn((q: string) => ({
      matches: q.includes('reduced-motion') && reduced,
      media: q,
      addEventListener() {},
      removeEventListener() {},
    })),
  );
  act(() => useStage.getState().close());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('live animation blocks', () => {
  it('three and canvas fences become live panes; js stays code', () => {
    expect(viewers.forLang('three')?.id).toBe('live');
    expect(viewers.forLang('canvas')?.id).toBe('live');
    expect(viewers.forLang('js')?.id).not.toBe('live');
    expect(viewers.forLang('javascript')?.id).not.toBe('live');
  });

  it('.three and .sketch files open as live panes of their kind, filling the view', async () => {
    const file = (path: string) => ({
      type: 'file' as const,
      path,
      kind: 'text',
      lang: 'javascript',
      mime: 'text/javascript',
      encoding: 'utf8' as const,
      url: '',
      size: 1,
      mtime: 1,
    });
    expect(viewers.forFile(file('knot.three')).id).toBe('live');
    expect(viewers.forFile(file('waves.sketch')).id).toBe('live');
    const live = viewers.forFile(file('knot.three'));
    render(
      <live.Rich file={file('knot.three')} content="scene;" docPath="knot.three" config={{}} />,
    );
    await screen.findByTitle('three animation');
    expect(pane().dataset.fill).toBe('');
  });

  it('runs in a frame sealed off from leaf, sized by the fence', () => {
    render(block(SINE, 'height=480'));
    expect(frame().getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame().style.height).toBe('480px');
    expect(frame().getAttribute('srcdoc')).toContain('ctx.fillRect');
    expect(frame().getAttribute('title')).toBe('canvas animation');
  });

  it('a three block waits for three.js, then carries it in the frame', async () => {
    render(block('scene.add(new THREE.Object3D());', '', 'three'));
    await screen.findByTitle('three animation');
    expect(frame().getAttribute('srcdoc')).toContain('window.THREE = {};');
  });

  it("shows an error from its own frame, with the line; ignores anyone else's", () => {
    render(block(SINE));
    fromFrame({ leaf: 'live', type: 'error', message: 'boom', line: 3 }, window);
    expect(screen.queryByRole('alert')).toBeNull();
    fromFrame({ leaf: 'live', type: 'error', message: 'boom', line: 3 }, frame().contentWindow);
    expect(screen.getByRole('alert').textContent).toContain('line 3: boom');
    expect(pane().dataset.state).toBe('error');
  });

  it('ready from the frame makes it running', () => {
    render(block(SINE));
    intersect(pane());
    expect(pane().dataset.state).toBe('loading');
    fromFrame({ leaf: 'live', type: 'ready' }, frame().contentWindow);
    expect(pane().dataset.state).toBe('running');
  });

  it('pause and play are sent to the frame', () => {
    render(block(SINE));
    intersect(pane());
    watchFrame();
    expect(types()).toContain('play');
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(sent.at(-1)).toEqual({ leaf: 'live', type: 'pause' });
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(sent.at(-1)).toEqual({ leaf: 'live', type: 'play' });
  });

  it('step pauses the pane and moves it one frame', () => {
    render(block(SINE));
    intersect(pane());
    watchFrame();
    fireEvent.click(screen.getByRole('button', { name: 'Step' }));
    expect(sent).toContainEqual({ leaf: 'live', type: 'step' });
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
  });

  it('holding Step keeps stepping until let go', () => {
    vi.useFakeTimers();
    render(block(SINE));
    intersect(pane());
    watchFrame();
    const steps = () => sent.filter((m) => (m as { type: string }).type === 'step').length;
    const step = screen.getByRole('button', { name: 'Step' });
    fireEvent.pointerDown(step, { button: 0 });
    expect(steps()).toBe(1);
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.pointerUp(step);
    fireEvent.click(step);
    const held = steps();
    expect(held).toBeGreaterThan(10);
    act(() => vi.advanceTimersByTime(500));
    expect(steps()).toBe(held);
    // A click from the keyboard is one step.
    fireEvent.click(step, { detail: 0 });
    expect(steps()).toBe(held + 1);
    vi.useRealTimers();
  });

  it('pauses off screen and while the window is hidden', () => {
    render(block(SINE));
    intersect(pane());
    watchFrame();
    act(() => intersect(pane(), false));
    expect(sent.at(-1)).toEqual({ leaf: 'live', type: 'pause' });
    act(() => intersect(pane(), true));
    expect(sent.at(-1)).toEqual({ leaf: 'live', type: 'play' });
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(sent.at(-1)).toEqual({ leaf: 'live', type: 'pause' });
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(sent.at(-1)).toEqual({ leaf: 'live', type: 'play' });
  });

  it('keeps running through edits elsewhere; restarts when its own code changes', () => {
    const { rerender } = render(block(SINE));
    const first = frame();
    const doc = first.getAttribute('srcdoc');
    rerender(block(SINE));
    expect(frame()).toBe(first);
    expect(frame().getAttribute('srcdoc')).toBe(doc);
    rerender(block(SINE + '\n// changed'));
    expect(frame().getAttribute('srcdoc')).toContain('// changed');
  });

  it('restart starts the frame over and clears the error', () => {
    render(block(SINE));
    const first = frame();
    fromFrame({ leaf: 'live', type: 'error', message: 'boom' }, first.contentWindow);
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    expect(frame()).not.toBe(first);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a frame that navigates away is taken down, with a note why', () => {
    render(block(SINE));
    watchFrame();
    act(() => {
      frame().dispatchEvent(new Event('load'));
    });
    expect(document.querySelector('.leaf-live iframe')).toBeNull();
    expect(screen.getByRole('alert').textContent).toMatch(/tried to leave its pane/);
    expect(pane().dataset.state).toBe('error');
  });

  it('pauses while the same block is open in the Stage', () => {
    render(block(SINE));
    intersect(pane());
    watchFrame();
    const viewer = viewers.forLang('canvas')!;
    act(() =>
      useStage.getState().openStage({
        docPath: 'doc.md',
        blockHash: contentHash(SINE),
        viewer,
        props: { file: {} as never, content: SINE, docPath: 'doc.md', config: {} },
        lang: 'canvas',
      }),
    );
    expect(sent.at(-1)).toEqual({ leaf: 'live', type: 'pause' });
  });

  it('with reduced motion it starts paused, showing its first frame', () => {
    reduced = true;
    render(block(SINE));
    const controls = screen.getByRole('group', { name: 'Animation' });
    expect(within(controls).getAllByRole('button')[0]!.getAttribute('aria-label')).toBe('Play');
    expect(frame().getAttribute('srcdoc')).toContain('"paused":true');
  });

  it('a theme change is sent to the frame, not rebuilt', () => {
    render(block(SINE));
    watchFrame();
    const doc = frame().getAttribute('srcdoc');
    act(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    // The pane follows leaf's appearance; it tells the frame and keeps its document.
    expect(frame().getAttribute('srcdoc')).toBe(doc);
  });
});

describe('recording a GIF', () => {
  // Pixels the page can read back (happy-dom has none), and no workers: the page encodes.
  // Frames here are stand-ins, so there is no ImageBitmap to be one of.
  let draws: number;
  let drawn: unknown[];
  beforeEach(() => {
    draws = 0;
    drawn = [];
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('OffscreenCanvas', undefined);
    vi.stubGlobal('ImageBitmap', undefined);
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      fillRect() {},
      drawImage: (what: unknown) => void (draws++, drawn.push(what)),
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4).fill(128),
      }),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  const bitmap = () => ({ width: 40, height: 20, close() {} });
  const button = (name: string | RegExp) => screen.getByRole('button', { name });
  /** A running pane, recording two frames, then stopped. */
  async function recordTwo() {
    render(block(SINE));
    intersect(pane());
    watchFrame();
    fromFrame({ leaf: 'live', type: 'ready' }, frame().contentWindow);
    fireEvent.click(button('Record GIF'));
    fromFrame({ leaf: 'live', type: 'frame', bitmap: bitmap() }, frame().contentWindow);
    fromFrame({ leaf: 'live', type: 'frame', bitmap: bitmap() }, frame().contentWindow);
    fireEvent.click(button('Stop recording'));
    // Encoded on the page here, a frame per task.
    await screen.findByRole('button', { name: 'Download GIF' });
    await vi.waitFor(() => expect(screen.queryByText('Encoding…')).toBeNull());
  }
  /** A ClipboardItem that says whether it can carry a GIF, and keeps what it was given. */
  function clipboardItem(gif: boolean | undefined) {
    class Item {
      static supports = gif === undefined ? undefined : (type: string) => gif && !!type;
      constructor(public items: Record<string, unknown>) {}
    }
    vi.stubGlobal('ClipboardItem', Item);
    return vi.spyOn(navigator.clipboard, 'write').mockResolvedValue(undefined);
  }

  it('Record asks the frame for frames, and shows the seconds as it goes', () => {
    vi.useFakeTimers();
    try {
      render(block(SINE));
      intersect(pane());
      watchFrame();
      fireEvent.click(button('Record GIF'));
      expect(sent).toContainEqual({ leaf: 'live', type: 'record', fps: 15 });
      const stop = button('Stop recording');
      expect(stop.textContent).toContain('0:00');
      act(() => vi.advanceTimersByTime(4000));
      expect(stop.textContent).toContain('0:04');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stopping after two frames offers Download, Copy and Discard', async () => {
    clipboardItem(true);
    await recordTwo();
    expect(sent).toContainEqual({ leaf: 'live', type: 'record-stop' });
    expect(button('Copy GIF')).toBeTruthy();
    expect(button('Discard GIF')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Record GIF' })).toBeNull();
  });

  it('Download saves a .gif named for the document and block', async () => {
    const created: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      created.push(b as Blob);
      return 'blob:gif';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    await recordTwo();
    fireEvent.click(button('Download GIF'));
    await vi.waitFor(() => expect(names).toHaveLength(1));
    expect(names[0]).toBe(`doc-${contentHash(SINE)}.gif`);
    expect(created.at(-1)!.type).toBe('image/gif');
  });

  it('Copy puts the GIF on the clipboard where the browser can carry one', async () => {
    const write = clipboardItem(true);
    await recordTwo();
    fireEvent.click(button('Copy GIF'));
    await vi.waitFor(() => expect(write).toHaveBeenCalled());
    const [items] = write.mock.calls[0]! as unknown as [{ items: Record<string, unknown> }[]];
    expect(Object.keys(items[0]!.items)).toEqual(['image/gif']);
    expect(((await items[0]!.items['image/gif']) as Blob).type).toBe('image/gif');
    await vi.waitFor(() => expect(button('Copy GIF').dataset.result).toBe('ok'));
  });

  it("Copy is turned off, saying why, where the browser can't carry a GIF", async () => {
    const write = clipboardItem(false);
    await recordTwo();
    const copy = button('Copy GIF') as HTMLButtonElement;
    expect(copy.disabled).toBe(true);
    expect(copy.title).toBe("This browser can't copy GIFs; download instead");
    expect(write).not.toHaveBeenCalled();
  });

  it('a browser that can’t say tries, and a failed copy says why', async () => {
    const write = clipboardItem(undefined);
    write.mockRejectedValue(new Error('NotAllowed'));
    await recordTwo();
    fireEvent.click(button('Copy GIF'));
    expect(await screen.findByText("This browser can't copy GIFs; download instead")).toBeTruthy();
  });

  it('stops by itself at fifteen seconds', () => {
    vi.useFakeTimers();
    try {
      render(block(SINE));
      intersect(pane());
      watchFrame();
      fireEvent.click(button('Record GIF'));
      act(() => vi.advanceTimersByTime(14_900));
      expect(sent).not.toContainEqual({ leaf: 'live', type: 'record-stop' });
      act(() => vi.advanceTimersByTime(200));
      expect(sent).toContainEqual({ leaf: 'live', type: 'record-stop' });
      expect(screen.queryByRole('button', { name: 'Stop recording' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Discard takes the GIF away and brings Record back', async () => {
    await recordTwo();
    fireEvent.click(button('Discard GIF'));
    expect(screen.queryByRole('button', { name: 'Download GIF' })).toBeNull();
    expect(button('Record GIF')).toBeTruthy();
  });

  it('a paused pane plays for the recording, then pauses again', () => {
    render(block(SINE));
    intersect(pane());
    watchFrame();
    fireEvent.click(button('Pause'));
    fireEvent.click(button('Record GIF'));
    expect(sent.at(-1)).toEqual({ leaf: 'live', type: 'play' });
    fireEvent.click(button('Stop recording'));
    expect(sent.at(-1)).toEqual({ leaf: 'live', type: 'pause' });
    expect(button('Play')).toBeTruthy();
  });

  it('a restart mid-recording leaves a paused pane paused', () => {
    render(block(SINE));
    intersect(pane());
    watchFrame();
    fireEvent.click(button('Pause'));
    fireEvent.click(button('Record GIF'));
    fireEvent.click(button('Restart'));
    expect(button('Play')).toBeTruthy();
    expect(button('Record GIF')).toBeTruthy();
  });

  it('frames are taken only while recording, and only from its own frame', async () => {
    render(block(SINE));
    intersect(pane());
    watchFrame();
    // Before Record: let go at once, never drawn.
    const early = { ...bitmap(), close: vi.fn() };
    fromFrame({ leaf: 'live', type: 'frame', bitmap: early }, frame().contentWindow);
    expect(early.close).toHaveBeenCalled();
    fireEvent.click(button('Record GIF'));
    // From some other window, then from its own: only its own is drawn, though the
    // other came first.
    const stranger = bitmap();
    const own = bitmap();
    fromFrame({ leaf: 'live', type: 'frame', bitmap: stranger }, window);
    fromFrame({ leaf: 'live', type: 'frame', bitmap: own }, frame().contentWindow);
    await vi.waitFor(() => expect(drawn).toEqual([own]));
  });

  /** Workers that can be seen terminated. */
  function watchWorkers() {
    const terminated: unknown[] = [];
    vi.stubGlobal(
      'Worker',
      class {
        onmessage = null;
        onerror = null;
        postMessage() {}
        terminate() {
          terminated.push(this);
        }
      },
    );
    return terminated;
  }

  it('a pane taken away mid-recording stops its encoder', async () => {
    const terminated = watchWorkers();
    const { unmount } = render(block(SINE));
    intersect(pane());
    watchFrame();
    fireEvent.click(button('Record GIF'));
    fromFrame({ leaf: 'live', type: 'frame', bitmap: bitmap() }, frame().contentWindow);
    await vi.waitFor(() => expect(draws).toBe(1));
    unmount();
    await vi.waitFor(() => expect(terminated).toHaveLength(1));
  });

  it('a restart mid-recording stops its encoder', async () => {
    const terminated = watchWorkers();
    render(block(SINE));
    intersect(pane());
    watchFrame();
    fireEvent.click(button('Record GIF'));
    fromFrame({ leaf: 'live', type: 'frame', bitmap: bitmap() }, frame().contentWindow);
    await vi.waitFor(() => expect(draws).toBe(1));
    fireEvent.click(button('Restart'));
    await vi.waitFor(() => expect(terminated).toHaveLength(1));
  });

  it('a GIF discarded while it encodes stops its encoder', async () => {
    const terminated = watchWorkers();
    render(block(SINE));
    intersect(pane());
    watchFrame();
    fireEvent.click(button('Record GIF'));
    fromFrame({ leaf: 'live', type: 'frame', bitmap: bitmap() }, frame().contentWindow);
    await vi.waitFor(() => expect(draws).toBe(1));
    fireEvent.click(button('Stop recording'));
    expect(screen.getByText('Encoding…')).toBeTruthy();
    fireEvent.click(button('Discard GIF'));
    await vi.waitFor(() => expect(terminated).toHaveLength(1));
  });

  it('in the app, a document of any name copies, under a name made safe to send', async () => {
    (window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {};
    try {
      invoke.mockResolvedValue(undefined);
      const code = SINE + ' // 日本';
      render(
        registries.blocks
          .resolve('canvas')!
          .render(code, '', { docPath: 'notes/日本語 v2.md', config: {} }) as ReactElement,
      );
      intersect(pane());
      watchFrame();
      fireEvent.click(button('Record GIF'));
      fromFrame({ leaf: 'live', type: 'frame', bitmap: bitmap() }, frame().contentWindow);
      fireEvent.click(button('Stop recording'));
      await vi.waitFor(() => expect(screen.queryByText('Encoding…')).toBeNull());
      fireEvent.click(button('Copy GIF'));
      await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
      expect(invoke.mock.calls.at(-1)![2]).toEqual({
        headers: { 'leaf-name': `v2-${contentHash(code)}.gif` },
      });
    } finally {
      invoke.mockReset();
      delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
    }
  });

  // Last: once the app says no, it stops offering for the rest of the session.
  it('in the app, Copy hands the GIF to leaf, and is turned off where leaf says no', async () => {
    (window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {};
    try {
      invoke.mockResolvedValueOnce(undefined);
      await recordTwo();
      fireEvent.click(button('Copy GIF'));
      await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
      const [cmd, bytes, opts] = invoke.mock.calls.at(-1)!;
      expect(cmd).toBe('leaf_copy_gif');
      expect(String.fromCharCode(...(bytes as Uint8Array).slice(0, 6))).toBe('GIF89a');
      expect(opts).toEqual({ headers: { 'leaf-name': `doc-${contentHash(SINE)}.gif` } });
      await vi.waitFor(() => expect(button('Copy GIF').dataset.result).toBe('ok'));

      // A failure that may pass says so and leaves Copy on for another try.
      invoke.mockRejectedValueOnce('the pasteboard refused the GIF');
      fireEvent.click(button('Copy GIF'));
      expect(
        await screen.findByText("This browser can't copy GIFs; download instead"),
      ).toBeTruthy();
      expect((button('Copy GIF') as HTMLButtonElement).disabled).toBe(false);
      invoke.mockResolvedValueOnce(undefined);
      const before = invoke.mock.calls.length;
      fireEvent.click(button('Copy GIF'));
      await vi.waitFor(() => expect(invoke.mock.calls.length).toBe(before + 1));

      invoke.mockRejectedValueOnce('copying a GIF is only available on macOS');
      fireEvent.click(button('Copy GIF'));
      await vi.waitFor(() =>
        expect((button('Copy GIF') as HTMLButtonElement).title).toBe(
          "This browser can't copy GIFs; download instead",
        ),
      );
      expect((button('Copy GIF') as HTMLButtonElement).disabled).toBe(true);
    } finally {
      delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
    }
  });
});

describe('a pane that never starts', () => {
  it("says so instead of loading forever when its frame doesn't answer", () => {
    vi.useFakeTimers();
    try {
      render(block(SINE));
      watchFrame();
      expect(pane().dataset.state).toBe('loading');
      act(() => {
        vi.advanceTimersByTime(12_000);
      });
      expect(pane().dataset.state).toBe('error');
      expect(within(pane()).getByRole('alert').textContent).toMatch(/didn't start/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so too when its frame never even loads', () => {
    vi.useFakeTimers();
    try {
      render(block(SINE));
      expect(pane().dataset.state).toBe('loading');
      act(() => {
        vi.advanceTimersByTime(12_000);
      });
      expect(pane().dataset.state).toBe('error');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a three pane whose frame hangs after three.js arrives says so too', async () => {
    vi.useFakeTimers();
    try {
      render(block('scene.add(new THREE.Object3D());', '', 'three'));
      // three.js arrives, and the frame is made, but never loads or answers.
      await act(async () => {});
      expect(frame()).toBeTruthy();
      act(() => {
        vi.advanceTimersByTime(12_000);
      });
      expect(pane().dataset.state).toBe('error');
      expect(within(pane()).getByRole('alert').textContent).toMatch(/WebGL/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a pane that answered in time is left alone', () => {
    vi.useFakeTimers();
    try {
      render(block(SINE));
      watchFrame();
      fromFrame({ leaf: 'live', type: 'ready' }, frame().contentWindow);
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(pane().dataset.state).not.toBe('error');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a frame that answers at once', () => {
  // React attaches passive effects a task after it puts a pane on the page (always so
  // for a pane that loads lazily). Linux WebKit runs a srcdoc frame's script, and
  // delivers what it posts, inside that gap; the pane must already be listening.
  it('is heard even before React has run its effects', async () => {
    const { LivePane } = await import('../src/viewers/live/LivePane.js');
    const { createRoot } = await import('react-dom/client');
    const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const wasAct = g.IS_REACT_ACT_ENVIRONMENT;
    g.IS_REACT_ACT_ENVIRONMENT = false;
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    try {
      // The frame answers in the microtask after it is put on the page: after React's
      // commit, before any later task.
      const answered = new Promise<void>((resolve) => {
        const watch = new MutationObserver(() => {
          const f = host.querySelector('iframe');
          if (!f) return;
          watch.disconnect();
          window.dispatchEvent(
            new MessageEvent('message', {
              data: { leaf: 'live', type: 'ready' },
              source: f.contentWindow as Window,
            }),
          );
          resolve();
        });
        watch.observe(host, { childList: true, subtree: true });
      });
      root.render(
        <LivePane
          file={{
            type: 'file',
            path: 'doc.md#canvas',
            kind: 'text',
            lang: 'canvas',
            mime: 'text/plain',
            encoding: 'utf8',
            url: '',
            size: 1,
            mtime: 1,
          }}
          content={SINE}
          docPath="doc.md"
          config={{}}
        />,
      );
      await answered;
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector<HTMLElement>('.leaf-live')!.dataset.state).not.toBe('loading');
    } finally {
      root.unmount();
      host.remove();
      g.IS_REACT_ACT_ENVIRONMENT = wasAct;
    }
  });
});
