import type { RGBA, RGBAImage } from './image.js';
import { createImage } from './image.js';

/**
 * New look on existing sprites and animations ("reskin"). An AI model repaints the sheet; these deterministic steps keep
 * the original motion intact:
 * - the original alpha mask is reapplied, so the silhouette (and therefore every pose and the timing) cannot change;
 * - a colour map is learned from the repaint (original colour → the colour the model most often used for it) and can
 *   be applied to every frame, which makes the new look identical from frame to frame;
 * - `reskinReport` measures how far the model strayed: paint outside the silhouette (leak), holes inside it, and how
 *   consistently each original colour was repainted.
 */

const key = (d: Uint8ClampedArray | Uint8Array | number[], i: number) => (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];

export interface ReskinReport {
  /** Share of the repaint's painted pixels that fall outside the original silhouette (0–1). */
  leak: number;
  /** Share of the original silhouette the repaint left as background (0–1). */
  holes: number;
  /** Average share of the dominant new colour per original colour, weighted by pixel count (1 = perfectly consistent). */
  consistency: number;
  /** Original colours (hex) and the new colour chosen for each. */
  mapping: { from: string; to: string; pixels: number; share: number }[];
}

const hex = (c: number) => `#${c.toString(16).padStart(6, '0')}`;

/**
 * Compare a repaint with the original (same size). `isBackground` tells which repaint pixels are the model's background
 * (e.g. the key colour it was asked to keep).
 */
export function reskinReport(original: RGBAImage, repaint: RGBAImage, isBackground: (c: RGBA) => boolean, alphaThreshold = 127): ReskinReport {
  if (original.width !== repaint.width || original.height !== repaint.height) throw new Error('Size mismatch');
  const o = original.data, r = repaint.data;
  let inside = 0, holes = 0, painted = 0, outside = 0;
  const votes = new Map<number, Map<number, number>>();
  for (let i = 0; i < o.length; i += 4) {
    const opaque = o[i + 3] > alphaThreshold;
    const bg = r[i + 3] <= alphaThreshold || isBackground([r[i], r[i + 1], r[i + 2], r[i + 3]]);
    if (!bg) painted++;
    if (!opaque) { if (!bg) outside++; continue; }
    inside++;
    if (bg) { holes++; continue; }
    const from = key(o, i), to = key(r, i);
    let m = votes.get(from);
    if (!m) { m = new Map(); votes.set(from, m); }
    m.set(to, (m.get(to) ?? 0) + 1);
  }
  const mapping: ReskinReport['mapping'] = [];
  let agree = 0, voted = 0;
  for (const [from, m] of votes) {
    let best = 0, bestN = 0, n = 0;
    for (const [to, c] of m) { n += c; if (c > bestN) { best = to; bestN = c; } }
    agree += bestN;
    voted += n;
    mapping.push({ from: hex(from), to: hex(best), pixels: n, share: bestN / n });
  }
  mapping.sort((a, b) => b.pixels - a.pixels);
  return {
    leak: painted ? outside / painted : 0,
    holes: inside ? holes / inside : 0,
    consistency: voted ? agree / voted : 1,
    mapping,
  };
}

/**
 * The repaint inside the original silhouette, with the original alpha. Where the model left background inside the
 * silhouette, the pixel takes the colour mapped from the original colour (or keeps the original colour when unmapped).
 * With `strict`, every pixel takes the mapped colour of its original colour: the new look is identical on every frame.
 */
export function applyReskin(original: RGBAImage, repaint: RGBAImage, report: ReskinReport, opts: { strict: boolean; isBackground: (c: RGBA) => boolean; alphaThreshold?: number }): RGBAImage {
  const thr = opts.alphaThreshold ?? 127;
  const map = new Map(report.mapping.map((m) => [parseInt(m.from.slice(1), 16), parseInt(m.to.slice(1), 16)]));
  const out = createImage(original.width, original.height);
  const o = original.data, r = repaint.data, d = out.data;
  for (let i = 0; i < o.length; i += 4) {
    if (o[i + 3] <= thr) continue;
    const mapped = map.get(key(o, i));
    const bg = r[i + 3] <= thr || opts.isBackground([r[i], r[i + 1], r[i + 2], r[i + 3]]);
    let c: number;
    if (opts.strict || bg) c = mapped ?? key(o, i);
    else c = key(r, i);
    d[i] = (c >> 16) & 255; d[i + 1] = (c >> 8) & 255; d[i + 2] = c & 255; d[i + 3] = o[i + 3];
  }
  return out;
}

/** Background test for a repaint asked to keep a flat key colour (tolerant: models never paint it exactly). */
export function keyColorTest(keyRgb: [number, number, number], tolerance = 60): (c: RGBA) => boolean {
  const t2 = tolerance * tolerance;
  return (c) => (c[0] - keyRgb[0]) ** 2 + (c[1] - keyRgb[1]) ** 2 + (c[2] - keyRgb[2]) ** 2 <= t2;
}
