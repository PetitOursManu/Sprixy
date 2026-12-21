import type { RGBAImage, Rect } from './image.js';
import { blit, createImage, crop } from './image.js';
import { autoSlice } from './spritesheet.js';

/**
 * UI kits: cut a sheet of interface components into parts (connected opaque zones), guess what each part is, its
 * 9-slice borders, and button states, and draw a 9-slice at any size. All deterministic.
 */

export type UiState = 'normal' | 'hover' | 'pressed' | 'disabled';
export interface NineSlice { left: number; top: number; right: number; bottom: number }

export interface UiPart {
  id: string;
  name: string;
  /** button, panel, bar, icon, element… (free text, editable). */
  group: string;
  state: UiState | null;
  rect: Rect;
  slice9: NineSlice | null;
}

const same = (d: Uint8ClampedArray, i: number, j: number) => d[i] === d[j] && d[i + 1] === d[j + 1] && d[i + 2] === d[j + 2] && d[i + 3] === d[j + 3];

/**
 * 9-slice borders of a component: on each side, how far the frame (outline, bevel, shadow) reaches before the pixels
 * match the centre line. Capped at a third of the size so the centre can always stretch.
 */
export function estimateNineSlice(img: RGBAImage): NineSlice {
  const { width: w, height: h, data: d } = img;
  const cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  const at = (x: number, y: number) => (y * w + x) * 4;
  const capX = Math.max(1, Math.floor(w / 3)), capY = Math.max(1, Math.floor(h / 3));
  // Along the middle row / column: first offset from the edge whose pixel equals the centre pixel.
  const scan = (len: number, cap: number, pixel: (k: number) => number, centre: number) => {
    for (let k = 0; k < Math.min(len, cap + 1); k++) if (same(d, pixel(k), centre)) return Math.max(1, k);
    return cap;
  };
  const c = at(cx, cy);
  return {
    left: Math.min(capX, scan(w, capX, (k) => at(k, cy), c)),
    right: Math.min(capX, scan(w, capX, (k) => at(w - 1 - k, cy), c)),
    top: Math.min(capY, scan(h, capY, (k) => at(cx, k), c)),
    bottom: Math.min(capY, scan(h, capY, (k) => at(cx, h - 1 - k), c)),
  };
}

/** What a part probably is, from its size relative to the sheet. */
export function guessUiGroup(r: Rect): string {
  if (r.w <= 20 && r.h <= 20) return 'icon';
  if (r.w >= r.h * 5) return 'bar';
  if (r.w >= r.h * 1.8 && r.h <= 40) return 'button';
  if (r.w >= 40 && r.h >= 32) return 'panel';
  return 'element';
}

const STATES: UiState[] = ['normal', 'hover', 'pressed', 'disabled'];

/**
 * Parts of a component sheet: every connected opaque zone (close zones merged), read row by row. Buttons of the same
 * size on one row become the states of one button (normal, hover, pressed, disabled).
 */
export function sliceUiSheet(sheet: RGBAImage, opts: { mergeDistance?: number; minArea?: number } = {}): UiPart[] {
  const found = autoSlice(sheet, { mergeDistance: opts.mergeDistance ?? 1, minArea: opts.minArea ?? 6, alphaThreshold: 127 }).frames.map((f) => f.rect);
  // Reading order: rows of parts whose vertical spans overlap (by at least half the smaller one), then left to right.
  const overlap = (a: Rect, b: Rect) => Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const rows: Rect[][] = [];
  for (const r of [...found].sort((a, b) => a.y - b.y)) {
    const row = rows.find((rw) => rw.some((q) => overlap(q, r) >= Math.min(q.h, r.h) * 0.5));
    if (row) row.push(r); else rows.push([r]);
  }
  const rects = rows.flatMap((row) => row.sort((a, b) => a.x - b.x));
  const parts: UiPart[] = rects.map((rect, i) => {
    const group = guessUiGroup(rect);
    const stretchy = group === 'button' || group === 'panel' || group === 'bar';
    return { id: `p${i + 1}`, name: `${group} ${i + 1}`, group, state: null, rect, slice9: stretchy ? estimateNineSlice(crop(sheet, rect)) : null };
  });
  // States: 2–4 buttons of the same size in a row.
  const counters = new Map<string, number>();
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.group !== 'button' || p.state) continue;
    const run = [p];
    for (let j = i + 1; j < parts.length && run.length < 4; j++) {
      const q = parts[j];
      const sameSize = Math.abs(q.rect.w - p.rect.w) <= 1 && Math.abs(q.rect.h - p.rect.h) <= 1;
      const sameRow = Math.abs(q.rect.y + q.rect.h / 2 - (p.rect.y + p.rect.h / 2)) < p.rect.h / 2;
      if (q.group === 'button' && sameSize && sameRow) run.push(q); else break;
    }
    if (run.length < 2) continue;
    const n = (counters.get('button') ?? 0) + 1;
    counters.set('button', n);
    run.forEach((q, k) => { q.state = STATES[k]; q.name = `button ${n} ${STATES[k]}`; });
  }
  return parts;
}

/** Draw a part at a new size with its 9-slice: corners kept, edges and centre stretched (nearest neighbour). */
export function renderNineSlice(part: RGBAImage, s: NineSlice, width: number, height: number): RGBAImage {
  const out = createImage(width, height);
  const { width: w, height: h } = part;
  const L = Math.min(s.left, w), R = Math.min(s.right, w - L), T = Math.min(s.top, h), B = Math.min(s.bottom, h - T);
  const xs = [0, L, w - R, w], ys = [0, T, h - B, h];
  const dxs = [0, L, Math.max(L, width - R), width], dys = [0, T, Math.max(T, height - B), height];
  for (let yi = 0; yi < 3; yi++) for (let xi = 0; xi < 3; xi++) {
    const sw = xs[xi + 1] - xs[xi], sh = ys[yi + 1] - ys[yi], dw = dxs[xi + 1] - dxs[xi], dh = dys[yi + 1] - dys[yi];
    if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) continue;
    const src = crop(part, { x: xs[xi], y: ys[yi], w: sw, h: sh });
    const tile = createImage(dw, dh);
    for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
      const si = (Math.min(sh - 1, Math.floor((y * sh) / dh)) * sw + Math.min(sw - 1, Math.floor((x * sw) / dw))) * 4;
      const di = (y * dw + x) * 4;
      tile.data[di] = src.data[si]; tile.data[di + 1] = src.data[si + 1]; tile.data[di + 2] = src.data[si + 2]; tile.data[di + 3] = src.data[si + 3];
    }
    blit(out, tile, dxs[xi], dys[yi]);
  }
  return out;
}
