// Shapes drawn on the Stage: a rectangle, an ellipse, an arrow, each dragged from one
// corner to the other. A shape is kept as a stroke like any other (the points of its
// outline), so sticky ink, undo, copy, a .draw file and a share all carry it unchanged.
import type { StageTool } from '../store/stage.js';

export type Shape = 'rect' | 'ellipse' | 'arrow';
type Point = [number, number];

export const isShape = (tool: StageTool): tool is Shape =>
  tool === 'rect' || tool === 'ellipse' || tool === 'arrow';

const round = (n: number) => Math.round(n * 100) / 100;
/** How many points make an ellipse: enough to look round at any size the Stage zooms to. */
const AROUND = 48;
/** An arrow's barbs: this long (shorter on a short arrow), this far off its line. */
const HEAD = 14;
const SPREAD = Math.PI / 7;

/** The outline of a shape dragged from `a` to `b`; nothing when it was not dragged. */
export function shapePoints(kind: Shape, a: Point, b: Point): Point[] {
  const [ax, ay, bx, by] = [a[0], a[1], b[0], b[1]];
  if (ax === bx && ay === by) return [];
  if (kind === 'rect')
    return [
      [ax, ay],
      [bx, ay],
      [bx, by],
      [ax, by],
      [ax, ay],
    ];
  if (kind === 'ellipse') {
    const [cx, cy, rx, ry] = [(ax + bx) / 2, (ay + by) / 2, (bx - ax) / 2, (by - ay) / 2];
    const points: Point[] = [];
    for (let i = 0; i < AROUND; i++) {
      const t = (i / AROUND) * Math.PI * 2;
      points.push([round(cx + rx * Math.cos(t)), round(cy + ry * Math.sin(t))]);
    }
    return [...points, points[0]!];
  }
  // One line: along the shaft, out to a barb, back to the tip, out to the other.
  const length = Math.hypot(bx - ax, by - ay);
  const head = Math.min(HEAD, length * 0.45);
  const back = Math.atan2(ay - by, ax - bx);
  const barb = (turn: number): Point => [
    round(bx + head * Math.cos(back + turn)),
    round(by + head * Math.sin(back + turn)),
  ];
  return [[ax, ay], [bx, by], barb(SPREAD), [bx, by], barb(-SPREAD)];
}
