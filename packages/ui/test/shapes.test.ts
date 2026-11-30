import { describe, it, expect } from 'vitest';
import { shapePoints } from '../src/stage/shapes.js';

describe('shapes drawn as strokes', () => {
  it('a rectangle is its four corners and back to the first', () => {
    expect(shapePoints('rect', [10, 20], [50, 80])).toEqual([
      [10, 20],
      [50, 20],
      [50, 80],
      [10, 80],
      [10, 20],
    ]);
  });

  it('an ellipse fills the box that was dragged, and closes', () => {
    const points = shapePoints('ellipse', [0, 0], [200, 100]);
    expect(points.length).toBeGreaterThan(24);
    expect(points[0]).toEqual(points.at(-1));
    for (const [x, y] of points)
      expect(((x - 100) / 100) ** 2 + ((y - 50) / 50) ** 2).toBeCloseTo(1, 2);
    expect(Math.min(...points.map((p) => p[0]))).toBeCloseTo(0, 1);
    expect(Math.max(...points.map((p) => p[0]))).toBeCloseTo(200, 1);
    expect(Math.min(...points.map((p) => p[1]))).toBeCloseTo(0, 1);
    expect(Math.max(...points.map((p) => p[1]))).toBeCloseTo(100, 1);
  });

  it('an arrow runs from the press to the release, with a head of two barbs at the release', () => {
    const [from, tip, barb1, back, barb2] = shapePoints('arrow', [0, 0], [100, 0]);
    expect(from).toEqual([0, 0]);
    expect(tip).toEqual([100, 0]);
    // One line: out to a barb, back to the tip, out to the other.
    expect(back).toEqual(tip);
    expect(barb1![0]).toBeLessThan(100);
    expect(barb1![0]).toBeCloseTo(barb2![0], 2);
    expect(barb1![1]).toBeCloseTo(-barb2![1], 2);
    expect(Math.abs(barb1![1])).toBeGreaterThan(3);
  });

  it('a short arrow has a head no longer than itself', () => {
    const [, tip, barb] = shapePoints('arrow', [0, 0], [8, 0]);
    expect(Math.hypot(barb![0] - tip![0], barb![1] - tip![1])).toBeLessThan(8);
  });

  it('a press with no drag is no shape', () => {
    for (const kind of ['rect', 'ellipse', 'arrow'] as const)
      expect(shapePoints(kind, [5, 5], [5, 5])).toEqual([]);
  });
});
