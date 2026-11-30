// SPIKE. A stepped diagram: a Mermaid diagram and a list of steps, each a caption and the
// pieces (boxes, arrows) that arrive with it. This file is the part with no DOM in it:
// reading the block, and working out for every piece the step it first shows on and the
// steps it is lit on.
import { parse } from 'yaml';

export type Step = { caption: string; show: string[] };
export type Spec = { mermaid: string; steps: Step[] };

/** What the rendered diagram holds: boxes by name, arrows by their ends, in written order. */
export type Pieces = {
  nodes: string[];
  edges: { from: string; to: string; label: string }[];
  groups: string[];
};

/** A piece's key: a node or group by its name, an arrow as `from -> to`. */
export const edgeKey = (from: string, to: string) => `${from} -> ${to}`;

export type Plan = {
  steps: Step[];
  /** The step (from 1) a piece first shows on; 0 is there from the start. */
  first: Map<string, number>;
  /** The steps a piece is lit on. */
  lit: Map<string, Set<number>>;
  /** Names a step asked for that the diagram does not have. */
  unknown: { step: number; name: string }[];
};

const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : v === null || v === undefined ? [] : [String(v)];

function step(raw: unknown): Step | null {
  if (typeof raw === 'string') return { caption: raw, show: [] };
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.caption === 'string') return { caption: o.caption, show: list(o.show) };
  // `- The caption.: [a, b]`, a map of one key.
  const keys = Object.keys(o);
  if (keys.length === 1) return { caption: keys[0]!, show: list(o[keys[0]!]) };
  return null;
}

export function parseSpec(code: string): Spec | { error: string } {
  let raw: unknown;
  try {
    raw = parse(code);
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  const o = (raw ?? {}) as Record<string, unknown>;
  if (typeof o.mermaid !== 'string' || !o.mermaid.trim())
    return { error: 'An imermaid block needs mermaid: the diagram to step through.' };
  const steps = (Array.isArray(o.steps) ? o.steps : []).map(step);
  if (steps.some((s) => !s))
    return { error: 'Each step is a caption and what it shows: `- The caption.: [a, b]`.' };
  return { mermaid: o.mermaid.trim(), steps: steps as Step[] };
}

/** `a -> b`, `a --> b`, `a->b`: an arrow named in a step. */
const arrow = (name: string) => {
  const m = /^(.+?)\s*-+>\s*(.+)$/.exec(name);
  return m ? edgeKey(m[1]!.trim(), m[2]!.trim()) : null;
};

export function plan(spec: Spec, pieces: Pieces): Plan {
  const first = new Map<string, number>();
  const lit = new Map<string, Set<number>>();
  const unknown: Plan['unknown'] = [];
  const edges = new Set(pieces.edges.map((e) => edgeKey(e.from, e.to)));
  const light = (key: string, at: number) => {
    if (!first.has(key)) first.set(key, at);
    lit.set(key, (lit.get(key) ?? new Set()).add(at));
  };

  // With no steps written, the arrows are the steps, in the order they were written.
  const steps: Step[] = spec.steps.length
    ? spec.steps
    : pieces.edges.map((e) => ({
        caption: e.label,
        // Its ends too, where they are pieces (a sequence diagram's actors are always there).
        show: [...[e.from, e.to].filter((n) => pieces.nodes.includes(n)), edgeKey(e.from, e.to)],
      }));

  steps.forEach((s, i) => {
    for (const name of s.show) {
      const key = arrow(name) ?? name;
      const known = arrow(name)
        ? edges.has(key)
        : pieces.nodes.includes(key) || pieces.groups.includes(key);
      if (known) light(key, i + 1);
      else unknown.push({ step: i + 1, name });
    }
  });

  // An arrow nobody named arrives with the later of its two ends, and is lit then.
  for (const e of pieces.edges) {
    const key = edgeKey(e.from, e.to);
    if (first.has(key)) continue;
    const at = Math.max(first.get(e.from) ?? 0, first.get(e.to) ?? 0);
    first.set(key, at);
    if (at > 0) lit.set(key, new Set([at]));
  }
  // What no step mentions is there from the start.
  for (const key of [...pieces.nodes, ...pieces.groups]) if (!first.has(key)) first.set(key, 0);
  return { steps, first, lit, unknown };
}

export type State = 'ahead' | 'now' | 'past';

export const stateAt = (p: Plan, key: string, at: number): State =>
  (p.first.get(key) ?? 0) > at ? 'ahead' : p.lit.get(key)?.has(at) ? 'now' : 'past';
