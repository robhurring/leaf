// SPIKE. A Mermaid diagram stepped through like a small deck: each step lights the pieces
// it names and keeps what came before; arrows flow as they arrive. Mermaid draws the
// picture; this finds its boxes and arrows by the names the author wrote and sets each
// one's state from the step number.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ViewerProps } from '../types.js';
import { DiagramError } from '../diagramError.js';
import { useAppearance } from '../appearance.js';
import { contentHash } from '../hash.js';
import { renderMermaid } from '../mermaid/index.js';
import { Chevron } from '../../icons/index.js';
import { edgeKey, parseSpec, plan, stateAt, type Pieces, type Plan } from './model.js';
import './steps.css';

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

export default function StepsView({ content, appearance }: ViewerProps) {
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

  const go = useCallback(
    (to: number) => setAt(Math.min(Math.max(to, 1), Math.max(count, 1))),
    [count],
  );

  if ('error' in spec) return <DiagramError kind="diagram" message={spec.error} />;
  if (drawn.key !== key)
    return <div className="leaf-diagram leaf-diagram-pending" aria-busy="true" />;
  if (drawn.error) return <DiagramError kind="mermaid" message={drawn.error} />;

  return (
    <figure
      className="leaf-steps"
      tabIndex={0}
      aria-label={`Diagram, step ${step} of ${count}`}
      onKeyDown={(e) => {
        const to =
          e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === ' '
            ? step + 1
            : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
              ? step - 1
              : e.key === 'Home'
                ? 1
                : e.key === 'End'
                  ? count
                  : null;
        if (to === null) return;
        e.preventDefault();
        e.stopPropagation();
        go(to);
      }}
    >
      <div
        ref={art}
        className="leaf-diagram leaf-mermaid leaf-steps-art"
        // A click on a piece goes to the step that brings it.
        onClick={(e) => {
          const piece = (e.target as Element).closest<SVGElement>('[data-step-first]');
          const first = Number(piece?.dataset.stepFirst ?? 0);
          if (first > 0) go(first);
        }}
        dangerouslySetInnerHTML={{ __html: drawn.svg ?? '' }}
      />
      <figcaption className="leaf-steps-bar">
        <p className="leaf-steps-caption" aria-live="polite">
          {steps?.steps[step - 1]?.caption}
        </p>
        <div className="leaf-steps-nav">
          <button
            type="button"
            aria-label="Previous step"
            disabled={step <= 1}
            onClick={() => go(step - 1)}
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
            disabled={step >= count}
            onClick={() => go(step + 1)}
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
