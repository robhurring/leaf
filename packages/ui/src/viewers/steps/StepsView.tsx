// SPIKE. A Mermaid diagram stepped through like a small deck: each step lights the pieces
// it names and keeps what came before; arrows flow as they arrive. Mermaid draws the
// picture; this finds its boxes and arrows by the names the author wrote and sets each
// one's state from the step number.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ViewerProps } from '../types.js';
import { DiagramError } from '../diagramError.js';
import { useAppearance } from '../appearance.js';
import { contentHash } from '../hash.js';
import { renderMermaid } from '../mermaid/index.js';
import { Chevron } from '../../icons/index.js';
import { Markdown } from '../../components/Markdown.js';
import { edgeKey, parseSpec, plan, stateAt, type Pieces, type Plan } from './model.js';
import './steps.css';

type Side = 'below' | 'above' | 'right' | 'left';

type Found = Pieces & {
  /** Every element that belongs to a piece, by the piece's key. */
  els: Map<string, SVGElement[]>;
  /** The line of each arrow, for the dot that travels it. */
  lines: Map<string, SVGGeometryElement>;
};

/** Reads a rendered Mermaid diagram: what it holds, and which elements are which. */
function find(svg: SVGSVGElement): Found {
  const els = new Map<string, SVGElement[]>();
  const lines = new Map<string, SVGGeometryElement>();
  const add = (key: string, el: Element | null | undefined) =>
    el && els.set(key, [...(els.get(key) ?? []), el as SVGElement]);
  const out: Found = { nodes: [], edges: [], groups: [], els, lines };

  // Sequence diagrams: the messages are the pieces, each a line and the text above it.
  const messages = [...svg.querySelectorAll<SVGGeometryElement>('[data-et="message"]')];
  if (messages.length) {
    const seen = new Map<string, number>();
    for (const line of messages) {
      const [from, to] = [line.dataset.from ?? '', line.dataset.to ?? ''];
      // The same two may talk more than once: later messages are `a -> b #2`.
      const n = (seen.get(edgeKey(from, to)) ?? 0) + 1;
      seen.set(edgeKey(from, to), n);
      const end = n > 1 ? `${to} #${n}` : to;
      const text = line.previousElementSibling?.matches('.messageText')
        ? line.previousElementSibling
        : null;
      out.edges.push({ from, to: end, label: text?.textContent ?? '' });
      add(edgeKey(from, end), line);
      add(edgeKey(from, end), text);
      lines.set(edgeKey(from, end), line);
    }
    return out;
  }

  // Flowcharts (and their kin): nodes are named in their ids, arrows by both ends.
  for (const g of svg.querySelectorAll<SVGGElement>('g.node')) {
    const name = /flowchart-(.+)-\d+$/.exec(g.id)?.[1];
    if (!name) continue;
    out.nodes.push(name);
    add(name, g);
  }
  for (const g of svg.querySelectorAll<SVGGElement>('g.cluster')) {
    const name = g.id.slice(svg.id.length + 1);
    if (!name) continue;
    out.groups.push(name);
    add(name, g);
  }
  for (const path of svg.querySelectorAll<SVGGeometryElement>('path[data-id^="L_"]')) {
    // `L_from_to_0`, and a name may hold underscores itself: try each split.
    const parts = (path.dataset.id ?? '').slice(2).replace(/_\d+$/, '').split('_');
    let ends: [string, string] | null = null;
    for (let i = 1; i < parts.length && !ends; i++) {
      const [a, b] = [parts.slice(0, i).join('_'), parts.slice(i).join('_')];
      if (out.nodes.includes(a) && out.nodes.includes(b)) ends = [a, b];
    }
    if (!ends) continue;
    const key = edgeKey(...ends);
    const label = svg.querySelector(`g.edgeLabel > g.label[data-id="${path.dataset.id}"]`);
    out.edges.push({ from: ends[0], to: ends[1], label: label?.textContent?.trim() ?? '' });
    add(key, path);
    add(key, label?.parentElement);
    lines.set(key, path);
  }
  return out;
}

/** A dot that runs the length of an arrow once, as the step that brings it arrives. */
function travel(line: SVGGeometryElement) {
  if (matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  dot.setAttribute('r', '4.5');
  dot.setAttribute('class', 'leaf-steps-dot');
  line.parentNode?.appendChild(dot);
  const length = line.getTotalLength();
  const start = performance.now();
  const tick = (now: number) => {
    const t = Math.min(1, (now - start) / 650);
    // Ease out: quick off the mark, settling into the arrowhead.
    const at = line.getPointAtLength(length * (1 - (1 - t) ** 3));
    dot.setAttribute('cx', String(at.x));
    dot.setAttribute('cy', String(at.y));
    if (t < 1 && dot.isConnected) requestAnimationFrame(tick);
    else dot.remove();
  };
  requestAnimationFrame(tick);
}

export default function StepsView({ content, appearance, docPath }: ViewerProps) {
  const code = content ?? '';
  const dark = useAppearance(appearance) === 'dark';
  const spec = useMemo(() => parseSpec(code), [code]);
  const source = 'error' in spec ? '' : spec.mermaid;
  const key = `${dark}:${contentHash(source)}`;
  const [drawn, setDrawn] = useState<{ key: string; svg?: string; error?: string }>({ key: '' });
  const art = useRef<HTMLDivElement>(null);
  const [found, setFound] = useState<Found | null>(null);
  const [at, setAt] = useState(1);
  const was = useRef(0);
  const figure = useRef<HTMLElement>(null);
  // The Stage's viewport, when the diagram is on one (a file of its own, the zoomed view).
  const [view, setView] = useState<HTMLElement | null>(null);
  const note = useRef<HTMLDivElement>(null);
  // Where the caption sits: beside what this step lights, so the words follow the action.
  const [spot, setSpot] = useState<{ x: number; y: number; caret: number; side: Side } | null>(
    null,
  );
  // Near the left or right border a click steps back or on, and the cursor says so.
  const [dir, setDir] = useState<'back' | 'next' | null>(null);

  useEffect(() => {
    if (!source) return;
    let live = true;
    renderMermaid(source, dark)
      .then((svg) => live && setDrawn({ key, svg }))
      .catch(
        (e: unknown) =>
          live && setDrawn({ key, error: e instanceof Error ? e.message : String(e) }),
      );
    return () => {
      live = false;
    };
  }, [key, source, dark]);

  // Once the picture is in the page, find its pieces.
  useEffect(() => {
    const svg = drawn.key === key ? art.current?.querySelector('svg') : null;
    setFound(svg ? find(svg) : null);
    setView(art.current?.closest<HTMLElement>('.leaf-stage-viewport') ?? null);
  }, [drawn, key]);

  const steps: Plan | null = useMemo(
    () => (found && !('error' in spec) ? plan(spec, found) : null),
    [found, spec],
  );
  const count = steps?.steps.length ?? 0;
  const step = Math.min(Math.max(at, 1), Math.max(count, 1));

  // The step number is the whole state: every piece takes its look from it.
  useEffect(() => {
    if (!found || !steps) return;
    for (const [piece, els] of found.els) {
      const state = stateAt(steps, piece, step);
      for (const el of els) {
        el.dataset.step = state;
        el.dataset.stepFirst = String(steps.first.get(piece) ?? 0);
      }
      const line = found.lines.get(piece);
      if (line && state === 'now' && step > was.current) travel(line);
    }
    was.current = step;
  }, [found, steps, step]);

  // The caption goes under what is lit (over it when there is no room), kept inside the block.
  const place = useCallback(() => {
    const stage = art.current?.parentElement;
    const box = note.current;
    if (!stage || !box || !found || !steps) return;
    const frame = stage.getBoundingClientRect();
    // A zoomed frame scales the rects it reports; positions inside it are unscaled.
    const scale = frame.width / stage.offsetWidth || 1;
    type Box = { l: number; t: number; r: number; b: number; weight: number };
    const lit: Box[] = [];
    const inTheWay: Box[] = [];
    for (const [piece, els] of found.els) {
      const state = stateAt(steps, piece, step);
      if (found.groups.includes(piece)) continue;
      // An arrow's box is mostly empty space, so covering it costs little; covering what
      // this step is about costs most, and what is still to come least.
      const weight =
        (found.lines.has(piece) ? 0.15 : 1) * (state === 'now' ? 3 : state === 'ahead' ? 0.5 : 1);
      for (const el of els) {
        const r = el.getBoundingClientRect();
        const b = {
          l: (r.left - frame.left) / scale,
          t: (r.top - frame.top) / scale,
          r: (r.right - frame.left) / scale,
          b: (r.bottom - frame.top) / scale,
          weight,
        };
        inTheWay.push(b);
        if (state === 'now') lit.push(b);
      }
    }
    if (!lit.length) return setSpot(null);
    const left = Math.min(...lit.map((b) => b.l));
    const right = Math.max(...lit.map((b) => b.r));
    const top = Math.min(...lit.map((b) => b.t));
    const bottom = Math.max(...lit.map((b) => b.b));
    const [w, h] = [box.offsetWidth, box.offsetHeight];
    const [W, H] = [stage.offsetWidth, stage.offsetHeight];
    const [midX, midY] = [(left + right) / 2, (top + bottom) / 2];
    const clamp = (v: number, most: number) => Math.max(0, Math.min(v, Math.max(0, most)));
    // Under, over, or to either side of what is lit: whichever covers the least of the
    // picture, and under when it is all the same.
    const sides = [
      { side: 'below', x: midX - w / 2, y: bottom + 12 },
      { side: 'above', x: midX - w / 2, y: top - 12 - h },
      { side: 'right', x: right + 14, y: midY - h / 2 },
      { side: 'left', x: left - 14 - w, y: midY - h / 2 },
    ] as const;
    let best: { side: Side; x: number; y: number; cost: number } | null = null;
    for (const c of sides) {
      const [x, y] = [clamp(c.x, W - w), clamp(c.y, H - h)];
      // Pushed back inside the block, it no longer sits where it meant to.
      let cost = (Math.abs(x - c.x) + Math.abs(y - c.y)) * 40;
      for (const b of inTheWay) {
        const over =
          Math.max(0, Math.min(x + w, b.r) - Math.max(x, b.l)) *
          Math.max(0, Math.min(y + h, b.b) - Math.max(y, b.t));
        cost += over * b.weight;
      }
      if (!best || cost < best.cost - 1) best = { side: c.side, x, y, cost };
    }
    if (!best) return;
    setSpot({
      x: best.x,
      y: best.y,
      caret: Math.max(14, Math.min(midX - best.x, w - 14)),
      side: best.side,
    });
  }, [found, steps, step]);
  useLayoutEffect(place, [place]);
  useEffect(() => {
    const stage = art.current?.parentElement;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    const seen = new ResizeObserver(place);
    seen.observe(stage);
    // The caption too: its markdown is drawn a moment after the step changes.
    if (note.current) seen.observe(note.current);
    return () => seen.disconnect();
  }, [place]);

  const go = useCallback(
    (to: number) => setAt(Math.min(Math.max(to, 1), Math.max(count, 1))),
    [count],
  );

  /** Which way a pointer near the left or right border of `area` would step, if any. */
  const side = (clientX: number, area: Element) => {
    const r = area.getBoundingClientRect();
    const zone = Math.max(44, Math.min(110, r.width * 0.16));
    const x = clientX - r.left;
    return x < zone && step > 1 ? 'back' : x > r.width - zone && step < count ? 'next' : null;
  };
  // A press and release in one place is a tap. Taps are read from the press, not from
  // `click`: on the Stage the viewport captures the pointer to pan, and the click that
  // follows lands on the viewport, never on a button or a box in here.
  const tap = (down: {
    button: number;
    target: EventTarget | null;
    clientX: number;
    clientY: number;
  }) => {
    if (down.button !== 0) return;
    const target = down.target as Element;
    // On the Stage with the pencil or a shape out, a press is ink.
    if (view && !view.classList.contains('leaf-stage-tool-hand')) return;
    const [x, y] = [down.clientX, down.clientY];
    // The Stage stops a press from focusing anything; take it, so the arrow keys work.
    figure.current?.focus({ preventScroll: true });
    const up = (e: PointerEvent) => {
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      if (e.type !== 'pointerup' || Math.hypot(e.clientX - x, e.clientY - y) > 4) return;
      const button = target.closest<HTMLButtonElement>('button[data-go]');
      if (button) return button.disabled ? undefined : go(step + Number(button.dataset.go));
      // The borders that step are the picture's in a document, the whole view's on the Stage.
      const area = view ?? target.closest('.leaf-steps-stage');
      if (!area) return;
      const to = side(x, area);
      if (to) return go(step + (to === 'next' ? 1 : -1));
      // A piece goes to the step that brings it.
      const piece = target.closest<SVGElement>('[data-step-first]');
      const first = Number(piece?.dataset.stepFirst ?? 0);
      if (first > 0) go(first);
    };
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
  };
  const stepKey = (e: {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    preventDefault(): void;
    stopPropagation(): void;
  }) => {
    // Left and right step; up and down are left alone, to scroll the page.
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    e.preventDefault();
    e.stopPropagation();
    go(step + (e.key === 'ArrowRight' ? 1 : -1));
  };
  // The latest of both, for listeners that outlive a render.
  const handlers = useRef({ tap, side, stepKey });
  handlers.current = { tap, side, stepKey };

  // On the Stage (a file of its own, or the zoomed view) the diagram is the whole page:
  // the arrow keys step it without a click first, and the borders that step are the
  // view's own, wherever the picture has been panned or zoomed to.
  useEffect(() => {
    if (!view) return;
    const typing = (t: EventTarget | null) =>
      t instanceof HTMLElement &&
      (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    const onKey = (e: KeyboardEvent) => !typing(e.target) && handlers.current.stepKey(e);
    const onDown = (e: PointerEvent) => handlers.current.tap(e);
    const onMove = (e: PointerEvent) => {
      const hand = view.classList.contains('leaf-stage-tool-hand');
      const to = hand && e.buttons === 0 ? handlers.current.side(e.clientX, view) : null;
      if (to) view.dataset.stepsDir = to;
      else delete view.dataset.stepsDir;
    };
    const onLeave = () => delete view.dataset.stepsDir;
    window.addEventListener('keydown', onKey);
    view.addEventListener('pointerdown', onDown);
    view.addEventListener('pointermove', onMove);
    view.addEventListener('pointerleave', onLeave);
    return () => {
      window.removeEventListener('keydown', onKey);
      view.removeEventListener('pointerdown', onDown);
      view.removeEventListener('pointermove', onMove);
      view.removeEventListener('pointerleave', onLeave);
      delete view.dataset.stepsDir;
    };
  }, [view]);

  // A file's text can arrive after the view: nothing to show yet is not an error, and the
  // Stage waits for a picture that is still busy before it sizes itself.
  if (!code.trim()) return <div className="leaf-diagram leaf-diagram-pending" aria-busy="true" />;
  if ('error' in spec) return <DiagramError kind="imermaid" message={spec.error} />;
  if (drawn.key !== key)
    return <div className="leaf-diagram leaf-diagram-pending" aria-busy="true" />;
  if (drawn.error) return <DiagramError kind="mermaid" message={drawn.error} />;

  return (
    <figure
      ref={figure}
      className="leaf-steps"
      tabIndex={0}
      aria-label={`Diagram, step ${step} of ${count}`}
      // On the Stage the view listens for both, over the whole of it.
      onPointerDown={view ? undefined : tap}
      onKeyDown={view ? undefined : stepKey}
    >
      <div
        className="leaf-steps-stage"
        data-dir={dir ?? undefined}
        onPointerMove={view ? undefined : (e) => setDir(side(e.clientX, e.currentTarget))}
        onPointerLeave={view ? undefined : () => setDir(null)}
      >
        <div
          ref={note}
          className="leaf-steps-note"
          aria-live="polite"
          data-placed={spot ? '' : undefined}
          data-side={spot?.side}
          style={
            spot
              ? ({
                  transform: `translate(${spot.x}px, ${spot.y}px)`,
                  '--leaf-steps-caret': `${spot.caret}px`,
                } as React.CSSProperties)
              : undefined
          }
        >
          <span className="leaf-steps-n">{step}</span>
          {/* A caption is a line of markdown: emphasis, code, a link. */}
          <div className="leaf-steps-text">
            <Markdown source={steps?.steps[step - 1]?.caption ?? ''} docPath={docPath} />
          </div>
        </div>
        <div
          ref={art}
          className="leaf-diagram leaf-mermaid leaf-steps-art"
          dangerouslySetInnerHTML={{ __html: drawn.svg ?? '' }}
        />
      </div>
      <figcaption className="leaf-steps-bar">
        <div className="leaf-steps-nav">
          <button
            type="button"
            aria-label="Previous step"
            data-go={-1}
            disabled={step <= 1}
            onClick={(e) => e.detail === 0 && go(step - 1)}
          >
            <span className="leaf-steps-back">
              <Chevron size={14} />
            </span>
          </button>
          <span className="leaf-steps-count">
            {step} / {count}
          </span>
          <button
            type="button"
            aria-label="Next step"
            data-go={1}
            disabled={step >= count}
            onClick={(e) => e.detail === 0 && go(step + 1)}
          >
            <Chevron size={14} />
          </button>
        </div>
      </figcaption>
      {steps?.unknown.map((u) => (
        <p key={`${u.step}:${u.name}`} className="leaf-steps-unknown">
          Step {u.step} shows <code>{u.name}</code>, which is not in the diagram.
        </p>
      ))}
    </figure>
  );
}
