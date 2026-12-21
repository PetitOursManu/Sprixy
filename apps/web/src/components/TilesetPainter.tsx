import { useEffect, useMemo, useRef, useState } from 'react';
import { resolveBlobTiles, resolveCornerTiles } from '@sprixy/core';

export interface TerrainInfo {
  type: 'corner' | 'blob';
  layout: 'wang16' | 'dualgrid' | 'isometric' | 'blob47' | 'platform';
  shape: 'square' | 'isometric';
  tiles: { index: number; col: number; row: number; mask?: number }[];
  tileWidth: number;
  tileHeight: number;
}

const W = 12, H = 8;

/** A starting map: an island with a lake, so every kind of border shows up. */
function initialCells(): number[] {
  const c = new Array(W * H).fill(0);
  for (let y = 1; y < H - 1; y++) for (let x = 2; x < W - 2; x++) c[y * W + x] = 1;
  c[3 * W + 5] = 0; c[3 * W + 6] = 0; c[4 * W + 6] = 0;
  c[1 * W + 2] = 0; c[6 * W + 9] = 0; c[2 * W + 10] = 1;
  return c;
}

/**
 * Paint terrain on a small grid and see the tileset placed by the same neighbour rules as the engines: blob sets pick a
 * tile per cell from its 8 neighbours, corner sets (Wang, dual-grid, isometric) put a tile on every corner of the
 * painted cells. Seams, wrong corners or missing tiles show up immediately.
 */
export function TilesetPainter({ src, terrain }: { src: string; terrain: TerrainInfo }) {
  const [cells, setCells] = useState<number[]>(initialCells);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const painting = useRef<number | null>(null);
  useEffect(() => { const i = new Image(); i.onload = () => setImg(i); i.src = src; }, [src]);

  // Display tiles: blob → one per cell; corner sets → one per corner of the painted cells (the dual grid).
  const display = useMemo(() => {
    if (terrain.type === 'blob') return { w: W, h: H, tiles: resolveBlobTiles(cells, W, H, terrain.layout === 'platform' ? 'platform' : 'terrain') };
    const vertices = new Array((W + 2) * (H + 2)).fill(0);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) vertices[(y + 1) * (W + 2) + x + 1] = cells[y * W + x];
    return { w: W + 1, h: H + 1, tiles: resolveCornerTiles(vertices, W + 1, H + 1) };
  }, [cells, terrain]);

  const tw = terrain.tileWidth, th = terrain.tileHeight;
  const zoom = Math.max(1, Math.floor(320 / ((terrain.shape === 'isometric' ? (display.w + display.h) * tw / 2 : display.w * tw))));
  const iso = terrain.shape === 'isometric';
  const cw = iso ? ((display.w + display.h) * tw) / 2 : display.w * tw;
  const ch = iso ? ((display.w + display.h) * th) / 2 + th : display.h * th;

  useEffect(() => {
    const c = canvas.current;
    if (!c || !img) return;
    const g = c.getContext('2d')!;
    g.imageSmoothingEnabled = false;
    g.clearRect(0, 0, c.width, c.height);
    const byIndex = new Map(terrain.tiles.map((t) => [t.index, t]));
    for (let y = 0; y < display.h; y++) for (let x = 0; x < display.w; x++) {
      const t = byIndex.get(display.tiles[y * display.w + x]);
      if (!t) continue;
      const dx = iso ? ((x - y) * tw) / 2 + (display.h * tw) / 2 - tw / 2 : x * tw;
      const dy = iso ? ((x + y) * th) / 2 : y * th;
      g.drawImage(img, t.col * tw, t.row * th, tw, th, dx * zoom, dy * zoom, tw * zoom, th * zoom);
    }
  }, [img, display, terrain, zoom, iso, tw, th]);

  const paint = (i: number, v: number) => setCells((c) => (c[i] === v ? c : c.map((x, k) => (k === i ? v : x))));
  return (
    <div className="row wrap" style={{ gap: 16, alignItems: 'flex-start' }}>
      <div className="col" style={{ gap: 4 }}>
        <span className="small muted">Paint: click = upper, right click = lower</span>
        <div
          style={{ display: 'grid', gridTemplateColumns: `repeat(${W}, 14px)`, gap: 1, userSelect: 'none', width: 'max-content' }}
          onMouseLeave={() => { painting.current = null; }}
          onMouseUp={() => { painting.current = null; }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {cells.map((v, i) => (
            <div key={i} role="button" aria-label={`Cell ${i % W},${Math.floor(i / W)}: ${v ? 'upper' : 'lower'}`}
              style={{ width: 14, height: 14, background: v ? 'var(--accent)' : 'var(--line)', cursor: 'crosshair' }}
              onMouseDown={(e) => { painting.current = e.button === 2 ? 0 : 1; paint(i, painting.current); }}
              onMouseEnter={() => { if (painting.current !== null) paint(i, painting.current); }} />
          ))}
        </div>
        <button className="btn ghost sm" onClick={() => setCells(initialCells())}>Reset</button>
      </div>
      <canvas ref={canvas} width={cw * zoom} height={ch * zoom} style={{ imageRendering: 'pixelated', background: 'repeating-conic-gradient(#0000 0 25%, #8881 0 50%) 0 0 / 16px 16px', maxWidth: '100%' }} />
    </div>
  );
}
