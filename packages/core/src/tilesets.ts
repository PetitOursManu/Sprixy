import type { RGBAImage } from './image.js';
import { createImage } from './image.js';
import { rgbToHsl, hslToRgb } from './color.js';
import { buildWangTileset, sampleWrapped, valueNoise, type WangOptions, type WangTile } from './autotile.js';

/**
 * More autotile layouts, all deterministic from two textures:
 * - blob-47 (corners and sides, 8 neighbours): top-down terrains, or side-view platforms (`mode: 'platform'`, ground on
 *   transparent air with a surface layer on top);
 * - dual-grid (the 16 corner tiles, the display grid offset by half a tile; the all-lower tile is the empty piece);
 * - isometric corner tiles (the 16 corner tiles projected onto 2:1 diamonds).
 * Plus the resolvers that pick the tile of every cell, used by the paintable preview and by tests.
 */

// ───────────────────────────── blob-47 ─────────────────────────────

/** Neighbour bits of a blob tile, clockwise from north. */
export const BLOB = { N: 1, NE: 2, E: 4, SE: 8, S: 16, SW: 32, W: 64, NW: 128 } as const;

/** A corner only counts when both sides next to it are set (otherwise it cannot be seen). */
export function normalizeBlob(mask: number): number {
  let m = mask & (BLOB.N | BLOB.E | BLOB.S | BLOB.W);
  const corner = (c: number, a: number, b: number) => { if (mask & c && mask & a && mask & b) m |= c; };
  corner(BLOB.NE, BLOB.N, BLOB.E);
  corner(BLOB.SE, BLOB.S, BLOB.E);
  corner(BLOB.SW, BLOB.S, BLOB.W);
  corner(BLOB.NW, BLOB.N, BLOB.W);
  return m;
}

/** The 47 distinct blob tiles (normalized masks), in increasing order. */
export const BLOB_MASKS: number[] = [...new Set(Array.from({ length: 256 }, (_, i) => normalizeBlob(i)))].sort((a, b) => a - b);

export interface BlobTile {
  /** Slot in the sheet (0–46 blob tiles, 47 = the lower fill tile in terrain mode). */
  index: number;
  col: number;
  row: number;
  /** Normalized neighbour mask; -1 for the lower fill tile. */
  mask: number;
  /** Terrain of the tile itself: 1 = upper (or ground), 0 = lower fill. */
  center: 0 | 1;
}

export interface BlobOptions {
  tileSize: number;
  seed?: number;
  roughness?: number;
  /** Darken the upper terrain along its border (terrain mode). */
  edge?: boolean;
  /** terrain: upper terrain over a lower one (top-down). platform: ground over transparent air (side view). */
  mode?: 'terrain' | 'platform';
  columns?: number;
}

const darkenRgb = (r: number, g: number, b: number, k: number): [number, number, number] => {
  const [h, s, l] = rgbToHsl(r, g, b);
  return hslToRgb(h, Math.min(1, s * 1.05), l * k);
};

/**
 * blob-47 tileset. In terrain mode, `upper` fills the tile's own cell and `lower` shows where a neighbour is lower;
 * band widths are constant on tile borders (noise vanishes there), so any valid placement is seamless. In platform
 * mode the ground (`lower` texture) fills the tile up to its open sides, `upper` is the surface along an open top.
 */
export function buildBlobTileset(lower: RGBAImage, upper: RGBAImage, opts: BlobOptions): { image: RGBAImage; tiles: BlobTile[]; columns: number; rows: number } {
  const T = Math.max(6, Math.floor(opts.tileSize));
  const mode = opts.mode ?? 'terrain';
  const cols = opts.columns ?? 8;
  const count = mode === 'terrain' ? 48 : 47;
  const rows = Math.ceil(count / cols);
  const seed = opts.seed ?? 1;
  const rough = Math.max(0, Math.min(1, opts.roughness ?? 0.55));
  const out = createImage(T * cols, T * rows);
  const tiles: BlobTile[] = [];
  const band = Math.max(1, Math.round(T * 0.28));

  for (let index = 0; index < count; index++) {
    const mask = index < 47 ? BLOB_MASKS[index] : -1;
    const col = index % cols, row = Math.floor(index / cols);
    tiles.push({ index, col, row, mask, center: mask === -1 ? 0 : 1 });
    const ox = col * T, oy = row * T;
    const has = (bit: number) => mask !== -1 && (mask & bit) !== 0;
    for (let y = 0; y < T; y++) {
      for (let x = 0; x < T; x++) {
        const px = x + 0.5, py = y + 0.5;
        const dN = py, dS = T - py, dW = px, dE = T - px;
        let kind: 'upper' | 'lower' | 'air' | 'surface' = mask === -1 ? 'lower' : 'upper';
        if (mask !== -1 && mode === 'terrain') {
          // Bands of lower terrain along open sides, with noise that vanishes at the tile corners.
          const wn = (t: number, k: number) => band + rough * band * 0.6 * Math.sin(Math.PI * t) * valueNoise(t * 4, k, seed + index * 13);
          if (!has(BLOB.N) && dN < wn(px / T, 1)) kind = 'lower';
          if (!has(BLOB.S) && dS < wn(px / T, 2)) kind = 'lower';
          if (!has(BLOB.W) && dW < wn(py / T, 3)) kind = 'lower';
          if (!has(BLOB.E) && dE < wn(py / T, 4)) kind = 'lower';
          // Rounded outer corners.
          const r = band * 0.7;
          const outer = (a: number, b: number) => a < band + r && b < band + r && Math.hypot(band + r - a, band + r - b) > r;
          if (!has(BLOB.N) && !has(BLOB.W) && outer(dW, dN)) kind = 'lower';
          if (!has(BLOB.N) && !has(BLOB.E) && outer(dE, dN)) kind = 'lower';
          if (!has(BLOB.S) && !has(BLOB.W) && outer(dW, dS)) kind = 'lower';
          if (!has(BLOB.S) && !has(BLOB.E) && outer(dE, dS)) kind = 'lower';
          // Inner corners: both sides open to upper, the diagonal is lower.
          if (has(BLOB.N) && has(BLOB.W) && !has(BLOB.NW) && Math.hypot(dW, dN) < band) kind = 'lower';
          if (has(BLOB.N) && has(BLOB.E) && !has(BLOB.NE) && Math.hypot(dE, dN) < band) kind = 'lower';
          if (has(BLOB.S) && has(BLOB.W) && !has(BLOB.SW) && Math.hypot(dW, dS) < band) kind = 'lower';
          if (has(BLOB.S) && has(BLOB.E) && !has(BLOB.SE) && Math.hypot(dE, dS) < band) kind = 'lower';
        } else if (mask !== -1) {
          // Platform: ground to the tile edge, 1 px rounding on outer corners, a surface layer along an open top.
          const cr = 1.5;
          const corner = (a: number, b: number) => a < cr && b < cr && Math.hypot(cr - a, cr - b) > cr * 0.9;
          if ((!has(BLOB.N) && !has(BLOB.W) && corner(dW, dN)) || (!has(BLOB.N) && !has(BLOB.E) && corner(dE, dN))
            || (!has(BLOB.S) && !has(BLOB.W) && corner(dW, dS)) || (!has(BLOB.S) && !has(BLOB.E) && corner(dE, dS))) kind = 'air';
          else {
            const g = Math.max(2, Math.round(T * 0.25));
            const fringe = g + Math.round(rough * 1.5 * valueNoise(px / 2, 7, seed + index));
            if (!has(BLOB.N) && dN < fringe) kind = 'surface';
          }
        }
        let rgba: [number, number, number, number];
        if (kind === 'air') rgba = [0, 0, 0, 0];
        else if (mode === 'terrain') rgba = sampleWrapped(kind === 'upper' ? upper : lower, ox + x, oy + y);
        else rgba = sampleWrapped(kind === 'surface' ? upper : lower, ox + x, oy + y);
        if (rgba[3] && mask !== -1) {
          const isLowerAt = (xx: number, yy: number) => {
            // Same rules, evaluated cheaply for the lip: a neighbouring pixel outside the tile counts as open side.
            if (xx < 0) return !has(BLOB.W);
            if (yy < 0) return !has(BLOB.N);
            if (xx >= T) return !has(BLOB.E);
            if (yy >= T) return !has(BLOB.S);
            return false;
          };
          if (mode === 'terrain' && kind === 'upper' && opts.edge !== false) {
            // Lip on the upper terrain where the next pixel is lower (computed on the band edge).
            const nearBand = (!has(BLOB.N) && dN >= band - 1 && dN < band + 1.2) || (!has(BLOB.S) && dS >= band - 1 && dS < band + 1.2)
              || (!has(BLOB.W) && dW >= band - 1 && dW < band + 1.2) || (!has(BLOB.E) && dE >= band - 1 && dE < band + 1.2);
            if (nearBand) [rgba[0], rgba[1], rgba[2]] = darkenRgb(rgba[0], rgba[1], rgba[2], 0.72);
          } else if (mode === 'platform' && kind !== 'air') {
            // 1 px darker outline on open sides (not the top, where the surface sits).
            if (isLowerAt(x - 1, y) || isLowerAt(x + 1, y) || isLowerAt(x, y + 1)) [rgba[0], rgba[1], rgba[2]] = darkenRgb(rgba[0], rgba[1], rgba[2], 0.6);
            else if (kind === 'surface' && isLowerAt(x, y - 1)) [rgba[0], rgba[1], rgba[2]] = darkenRgb(rgba[0], rgba[1], rgba[2], 1.15);
          }
        }
        const i = ((oy + y) * out.width + (ox + x)) * 4;
        out.data[i] = rgba[0]; out.data[i + 1] = rgba[1]; out.data[i + 2] = rgba[2]; out.data[i + 3] = rgba[3];
      }
    }
  }
  return { image: out, tiles, columns: cols, rows };
}

/** Slot of the blob tile for each cell of a terrain grid (row-major, 1 = upper / ground). Outside the grid counts as 0. */
export function resolveBlobTiles(cells: ArrayLike<number>, width: number, height: number, mode: 'terrain' | 'platform' = 'terrain'): number[] {
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < width && y < height ? cells[y * width + x] : 0);
  const out: number[] = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!at(x, y)) { out.push(mode === 'terrain' ? 47 : -1); continue; }
    let m = 0;
    if (at(x, y - 1)) m |= BLOB.N;
    if (at(x + 1, y - 1)) m |= BLOB.NE;
    if (at(x + 1, y)) m |= BLOB.E;
    if (at(x + 1, y + 1)) m |= BLOB.SE;
    if (at(x, y + 1)) m |= BLOB.S;
    if (at(x - 1, y + 1)) m |= BLOB.SW;
    if (at(x - 1, y)) m |= BLOB.W;
    if (at(x - 1, y - 1)) m |= BLOB.NW;
    out.push(BLOB_MASKS.indexOf(normalizeBlob(m)));
  }
  return out;
}

// ───────────────────────── corner sets: Wang 16, dual-grid, isometric ─────────────────────────

/**
 * Tile of each display cell for a corner set: the terrain is painted on the (width+1)×(height+1) vertices; each cell
 * takes the tile whose corners match (index = NW·1 + NE·2 + SW·4 + SE·8, the Wang order). This is the dual grid: paint
 * world cells, display tiles sit on their corners.
 */
export function resolveCornerTiles(vertices: ArrayLike<number>, width: number, height: number): number[] {
  const at = (x: number, y: number) => (vertices[y * (width + 1) + x] ? 1 : 0);
  const out: number[] = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) out.push(at(x, y) + at(x + 1, y) * 2 + at(x, y + 1) * 4 + at(x + 1, y + 1) * 8);
  return out;
}

/** Dual-grid set: the 16 corner tiles; tile 0 (all lower) is the empty piece, the 15 others are drawn. */
export function buildDualGridTileset(lower: RGBAImage, upper: RGBAImage, opts: WangOptions) {
  return buildWangTileset(lower, upper, opts);
}

/**
 * Isometric corner set: each square Wang tile projected onto a 2:1 diamond (width 2T, height T). Square corners map to
 * diamond corners: NW → top, NE → right, SE → bottom, SW → left.
 */
export function buildIsoCornerTileset(lower: RGBAImage, upper: RGBAImage, opts: WangOptions): { image: RGBAImage; tiles: WangTile[]; columns: number; rows: number; tileWidth: number; tileHeight: number } {
  const T = Math.max(4, Math.floor(opts.tileSize));
  const square = buildWangTileset(lower, upper, { ...opts, tileSize: T });
  const W = T * 2, H = T;
  const out = createImage(W * square.columns, H * square.rows);
  for (const t of square.tiles) {
    const sx0 = t.col * T, sy0 = t.row * T, ox = t.col * W, oy = t.row * H;
    for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) {
      const dx = X + 0.5 - W / 2, dy = Y + 0.5;
      const s = (dx / (W / 2) + dy / (H / 2)) / 2 * T;
      const u = (dy / (H / 2) - dx / (W / 2)) / 2 * T;
      if (s < 0 || u < 0 || s >= T || u >= T) continue;
      const si = ((sy0 + Math.floor(u)) * square.image.width + sx0 + Math.floor(s)) * 4;
      const di = ((oy + Y) * out.width + ox + X) * 4;
      for (let k = 0; k < 4; k++) out.data[di + k] = square.image.data[si + k];
    }
  }
  return { image: out, tiles: square.tiles, columns: square.columns, rows: square.rows, tileWidth: W, tileHeight: H };
}
