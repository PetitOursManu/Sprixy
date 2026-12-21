import type { RGBAImage } from './image.js';
import { blit, contentBounds, createImage } from './image.js';

/**
 * Puts several animations of the same character on one canvas with one ground line, so they can be swapped in a game
 * without the sprite jumping: every frame keeps its pixels, and each animation is shifted so that
 * - its lowest opaque row across all frames (the feet at rest) sits on the shared ground line, and
 * - the horizontal centre of its first frame's content sits on the canvas's vertical centre line.
 * Deterministic and idempotent: unifying already unified animations changes nothing.
 */
export interface UnifiedAnimations {
  width: number;
  height: number;
  /** Row (from the top) of the ground line: the first transparent row under the feet. */
  groundY: number;
  /** The animations' frames, same order, all `width`×`height`. */
  animations: RGBAImage[][];
}

export function unifyAnimations(animations: RGBAImage[][], opts: { alphaThreshold?: number; padding?: number } = {}): UnifiedAnimations {
  const thr = opts.alphaThreshold ?? 0;
  const pad = opts.padding ?? 0;
  interface Measure { cx: number; ground: number; left: number; right: number; up: number; down: number }
  const measures: (Measure | null)[] = animations.map((frames) => {
    if (!frames.length) return null;
    let ground = -1, minX = Infinity, maxX = -1, minY = Infinity;
    for (const f of frames) {
      const b = contentBounds(f, thr);
      if (!b) continue;
      ground = Math.max(ground, b.y + b.h);
      minX = Math.min(minX, b.x);
      maxX = Math.max(maxX, b.x + b.w);
      minY = Math.min(minY, b.y);
    }
    if (ground < 0) return null;
    const first = frames.map((f) => contentBounds(f, thr)).find((b) => !!b)!;
    const cx = first.x + first.w / 2;
    return { cx, ground, left: cx - minX, right: maxX - cx, up: ground - minY, down: 0 };
  });
  const valid = measures.filter((m): m is Measure => !!m);
  if (!valid.length) {
    const w = Math.max(1, ...animations.flat().map((f) => f.width)), h = Math.max(1, ...animations.flat().map((f) => f.height));
    return { width: w, height: h, groundY: h, animations: animations.map((fr) => fr.map((f) => { const c = createImage(w, h); blit(c, f, 0, 0); return c; })) };
  }
  const half = Math.ceil(Math.max(...valid.map((m) => Math.max(m.left, m.right)))) + pad;
  const up = Math.ceil(Math.max(...valid.map((m) => m.up))) + pad;
  const width = half * 2;
  const height = up + pad;
  const groundY = up;
  const out = animations.map((frames, i) => {
    const m = measures[i];
    return frames.map((f) => {
      const c = createImage(width, height);
      if (m) blit(c, f, Math.round(half - m.cx), groundY - m.ground);
      return c;
    });
  });
  return { width, height, groundY, animations: out };
}
