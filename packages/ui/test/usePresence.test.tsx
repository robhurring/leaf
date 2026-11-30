import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { usePresence } from '../src/usePresence.js';

const motion = (reduce: boolean) =>
  vi.stubGlobal('matchMedia', () => ({ matches: reduce }) as unknown as MediaQueryList);

describe('usePresence', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a panel open from the start is just open: nothing slides as the page loads', () => {
    motion(false);
    const { result } = renderHook(() => usePresence(true));
    expect(result.current).toBe('open');
  });

  it('opening and closing are states of their own, from the first frame, until the slide is over', () => {
    motion(false);
    const { result, rerender } = renderHook(({ open }) => usePresence(open), {
      initialProps: { open: false },
    });
    expect(result.current).toBe(null);
    rerender({ open: true });
    expect(result.current).toBe('opening');
    act(() => void vi.advanceTimersByTime(220));
    expect(result.current).toBe('open');
    rerender({ open: false });
    expect(result.current).toBe('closing');
    act(() => void vi.advanceTimersByTime(220));
    expect(result.current).toBe(null);
  });

  it('a panel that appears or goes for a reason other than its own switch does not slide', () => {
    motion(false);
    // The files arrive after the page: the sidebar was wanted all along, and is just there.
    const { result, rerender } = renderHook(({ open, by }) => usePresence(open, 220, by), {
      initialProps: { open: false, by: true },
    });
    rerender({ open: true, by: true });
    expect(result.current).toBe('open');
    // A file with no outline takes the outline's place away: gone, not sliding.
    rerender({ open: false, by: true });
    expect(result.current).toBe(null);
    // The switch itself slides it, once what it was waiting for is back.
    rerender({ open: false, by: false });
    rerender({ open: true, by: true });
    expect(result.current).toBe('opening');
    act(() => void vi.advanceTimersByTime(220));
    expect(result.current).toBe('open');
  });

  it('nothing slides until the page is ready, whatever changes', () => {
    motion(false);
    // A saved setting that arrives while the page loads closes the panel at once.
    const { result, rerender } = renderHook(
      ({ open, by, ready }) => usePresence(open, 220, by, ready),
      { initialProps: { open: true, by: true, ready: false } },
    );
    rerender({ open: false, by: false, ready: false });
    expect(result.current).toBe(null);
    rerender({ open: false, by: false, ready: true });
    expect(result.current).toBe(null);
    rerender({ open: true, by: true, ready: true });
    expect(result.current).toBe('opening');
  });

  it('with reduced motion a panel is open or gone', () => {
    motion(true);
    const { result, rerender } = renderHook(({ open }) => usePresence(open), {
      initialProps: { open: false },
    });
    rerender({ open: true });
    expect(result.current).toBe('open');
    rerender({ open: false });
    expect(result.current).toBe(null);
  });
});
