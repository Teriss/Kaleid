import { describe, expect, it } from "vitest";
import {
  normalizeWheelDeltaY,
  pagedClickDirection,
  pagedDragDirection,
} from "../../src/shared/readerGestures";
import { clampComicPan, comicPanBounds } from "../../src/shared/comic";

describe("reader page gestures", () => {
  it("requires a deliberate horizontal drag", () => {
    expect(pagedDragDirection(-48, 0)).toBe(1);
    expect(pagedDragDirection(70, 0)).toBe(-1);
    expect(pagedDragDirection(-47, 0)).toBe(0);
    expect(pagedDragDirection(-90, 76)).toBe(0);
  });

  it("keeps the outer page edges for previous and next", () => {
    expect(pagedClickDirection(22, 0, 100)).toBe(-1);
    expect(pagedClickDirection(50, 0, 100)).toBe(0);
    expect(pagedClickDirection(78, 0, 100)).toBe(1);
  });

  it("converts line and page wheel deltas to pixel distances", () => {
    expect(normalizeWheelDeltaY(2, 1, 24, 700)).toBe(48);
    expect(normalizeWheelDeltaY(-1, 2, 24, 700)).toBe(-700);
    expect(normalizeWheelDeltaY(36, 0, 24, 700)).toBe(36);
  });

  it("disables comic panning and stays centered unless zoomed beyond viewport", () => {
    const viewport = { width: 1200, height: 800 };
    const content = { width: 520, height: 760 };

    // Zoomed out (e.g. 87%): cannot pan, stays centered
    const zoomedOut = comicPanBounds(content, viewport, 0.87);
    expect(zoomedOut).toEqual({
      maxX: 0,
      maxY: 0,
      canPanX: false,
      canPanY: false,
      canPan: false,
    });
    expect(clampComicPan({ x: 120, y: -80 }, zoomedOut)).toEqual({ x: 0, y: 0 });

    // Slightly zoomed in but still fits inside viewport: cannot pan
    const stillFits = comicPanBounds(content, viewport, 1.05);
    expect(stillFits.canPan).toBe(false);
    expect(clampComicPan({ x: 40, y: 40 }, stillFits)).toEqual({ x: 0, y: 0 });

    // Zoomed in taller than viewport, narrower than viewport: vertical pan only
    const tallOnly = comicPanBounds(content, viewport, 1.5);
    expect(tallOnly.canPanX).toBe(false);
    expect(tallOnly.canPanY).toBe(true);
    expect(tallOnly.maxY).toBeCloseTo((760 * 1.5 - 800) / 2);
    expect(clampComicPan({ x: 100, y: 999 }, tallOnly)).toEqual({
      x: 0,
      y: tallOnly.maxY,
    });

    // Zoomed in beyond both axes: clamped to both bounds
    const bothAxes = comicPanBounds(content, viewport, 2.5);
    expect(bothAxes.canPanX).toBe(true);
    expect(bothAxes.canPanY).toBe(true);
    expect(clampComicPan({ x: -999, y: 999 }, bothAxes)).toEqual({
      x: -bothAxes.maxX,
      y: bothAxes.maxY,
    });
  });
});
