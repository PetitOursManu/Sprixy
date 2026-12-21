import { describe, it, expect } from 'vitest';
import {
  createImage, setPixel, getPixel, contentBounds, trim, cloneImage,
  hexToRgb, rgbToHex, rgbToOklab, oklabToRgb,
  extractPalette, applyPalette, reduceColors, countColors,
  resizeNearest, upscaleInteger,
  detectPixelGrid, pixelize,
  removeBackgroundFlood, hardenAlpha,
  removeOrphans, addOutline, fillPinholes,
  sliceGrid, autoSlice, alignFrames, packSheet,
  paletteSwap, adjustHsl, replaceColors,
  makeSeamless, seamScore,
  runPipeline, PROCESS_OPS, PALETTE_PRESETS,
  type RGBAImage, type RGBA,
} from '../src/index.js';

function checker(w: number, h: number, cell: number, a: RGBA, b: RGBA): RGBAImage {
  const img = createImage(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) setPixel(img, x, y, ((Math.floor(x / cell) + Math.floor(y / cell)) % 2 ? a : b));
  return img;
}

/** Build a small "logical" sprite then upscale it to simulate AI pseudo pixel art. */
function logicalSprite(): RGBAImage {
  const img = createImage(16, 16, [40, 200, 90, 255]);
  for (let y = 4; y < 12; y++) for (let x = 4; x < 12; x++) setPixel(img, x, y, [220, 40, 60, 255]);
  setPixel(img, 7, 7, [250, 250, 250, 255]);
  setPixel(img, 2, 13, [30, 30, 200, 255]);
  // a few more details, like a real sprite
  for (let x = 1; x < 15; x += 3) setPixel(img, x, 1, [240, 220, 60, 255]);
  for (let y = 2; y < 15; y += 4) setPixel(img, 14, y, [90, 60, 30, 255]);
  return img;
}

describe('color', () => {
  it('round-trips hex', () => {
    expect(rgbToHex(hexToRgb('#1d2b53'))).toBe('#1d2b53');
    expect(hexToRgb('#fff')).toEqual([255, 255, 255]);
  });
  it('round-trips OKLab', () => {
    const lab = rgbToOklab(123, 45, 210);
    expect(oklabToRgb(...lab)).toEqual([123, 45, 210]);
  });
});

describe('quantize', () => {
  it('extracts at most N colors', () => {
    const img = createImage(32, 32);
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) setPixel(img, x, y, [x * 8, y * 8, 128, 255]);
    const pal = extractPalette(img, 8);
    expect(pal.length).toBeLessThanOrEqual(8);
    const { image } = reduceColors(img, 8);
    expect(countColors(image)).toBeLessThanOrEqual(8);
  });
  it('maps to a fixed palette with every dither mode', () => {
    const img = createImage(16, 16);
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) setPixel(img, x, y, [x * 16, x * 16, x * 16, 255]);
    const pal = [hexToRgb('#000000'), hexToRgb('#ffffff')];
    for (const dither of ['none', 'floyd-steinberg', 'atkinson', 'bayer2', 'bayer4', 'bayer8'] as const) {
      const out = applyPalette(img, pal, { dither });
      expect(countColors(out)).toBeLessThanOrEqual(2);
    }
    // Dithering should mix both colors in the middle gradient.
    const fs = applyPalette(img, pal, { dither: 'floyd-steinberg' });
    expect(countColors(fs)).toBe(2);
  });
  it('keeps transparent pixels transparent', () => {
    const img = createImage(4, 4);
    setPixel(img, 1, 1, [200, 10, 10, 255]);
    const out = applyPalette(img, [hexToRgb('#ff0000')]);
    expect(getPixel(out, 0, 0)[3]).toBe(0);
    expect(getPixel(out, 1, 1)).toEqual([255, 0, 0, 255]);
  });
});

describe('resize', () => {
  it('upscales and downscales losslessly with nearest neighbour', () => {
    const src = logicalSprite();
    const big = upscaleInteger(src, 8);
    expect(big.width).toBe(128);
    const back = resizeNearest(big, 16, 16);
    expect(back.data).toEqual(src.data);
  });
});

describe('pixelize', () => {
  it('detects the pseudo pixel grid of an upscaled sprite', () => {
    const big = upscaleInteger(logicalSprite(), 8);
    const g = detectPixelGrid(big);
    expect(g.scaleX).toBeCloseTo(8, 0);
    expect(g.scaleY).toBeCloseTo(8, 0);
  });
  it('recovers the logical sprite from a noisy upscale', () => {
    const src = logicalSprite();
    const big = upscaleInteger(src, 8);
    // add "AI noise": blur-ish border pixels
    for (let i = 0; i < big.data.length; i += 4 * 37) big.data[i] = Math.min(255, big.data[i] + 9);
    const out = pixelize(big, { width: 16, height: 16 });
    expect(out.width).toBe(16);
    let same = 0;
    for (let i = 0; i < src.data.length; i += 4) if (Math.abs(out.data[i] - src.data[i]) < 12 && out.data[i + 1] === src.data[i + 1]) same++;
    expect(same).toBe(256);
  });
  it('auto-detects grid when no size is given', () => {
    const big = upscaleInteger(logicalSprite(), 6);
    const out = pixelize(big);
    expect(out.width).toBe(16);
    expect(out.height).toBe(16);
  });
});

describe('background', () => {
  it('removes a flat background but keeps the subject', () => {
    const img = createImage(10, 10, [255, 0, 255, 255]);
    for (let y = 3; y < 7; y++) for (let x = 3; x < 7; x++) setPixel(img, x, y, [10, 10, 10, 255]);
    const out = removeBackgroundFlood(img);
    expect(getPixel(out, 0, 0)[3]).toBe(0);
    expect(getPixel(out, 5, 5)[3]).toBe(255);
    expect(contentBounds(out)).toEqual({ x: 3, y: 3, w: 4, h: 4 });
  });
  it('hardens alpha', () => {
    const img = createImage(2, 1);
    setPixel(img, 0, 0, [1, 2, 3, 100]);
    setPixel(img, 1, 0, [1, 2, 3, 200]);
    const out = hardenAlpha(img);
    expect(getPixel(out, 0, 0)[3]).toBe(0);
    expect(getPixel(out, 1, 0)[3]).toBe(255);
  });
});

describe('outline & cleanup', () => {
  it('removes orphans and adds outline', () => {
    const img = createImage(8, 8);
    for (let y = 2; y < 6; y++) for (let x = 2; x < 6; x++) setPixel(img, x, y, [200, 200, 0, 255]);
    setPixel(img, 0, 7, [255, 255, 255, 255]);
    const clean = removeOrphans(img);
    expect(getPixel(clean, 0, 7)[3]).toBe(0);
    const outlined = addOutline(clean, { color: [0, 0, 0, 255] });
    expect(outlined.width).toBe(10);
    expect(getPixel(outlined, 2, 3)).toEqual([0, 0, 0, 255]);
  });
  it('fills pinholes', () => {
    const img = createImage(3, 3, [9, 9, 9, 255]);
    setPixel(img, 1, 1, [0, 0, 0, 0]);
    expect(getPixel(fillPinholes(img), 1, 1)[3]).toBe(255);
  });
});

describe('spritesheet', () => {
  it('slices, aligns and packs', () => {
    const frames: RGBAImage[] = [];
    for (let i = 0; i < 4; i++) {
      const f = createImage(16, 16);
      for (let y = 8 - i; y < 16; y++) for (let x = 4; x < 12; x++) setPixel(f, x, y, [i * 50, 100, 100, 255]);
      frames.push(f);
    }
    const sheet = packSheet(frames, { columns: 4 });
    expect(sheet.image.width).toBe(64);
    expect(sheet.frames).toHaveLength(4);
    const sliced = sliceGrid(sheet.image, { frameWidth: 16, frameHeight: 16 });
    expect(sliced.images).toHaveLength(4);
    const auto = autoSlice(sheet.image);
    expect(auto.frames).toHaveLength(4);
    const aligned = alignFrames(auto.images, { mode: 'bottom' });
    expect(new Set(aligned.map((a) => `${a.width}x${a.height}`)).size).toBe(1);
    // bottoms aligned
    for (const a of aligned) expect(getPixel(a, Math.floor(a.width / 2), a.height - 1)[3]).toBe(255);
  });
  it('shelf-packs non-uniform frames', () => {
    const res = packSheet([createImage(10, 4, [1, 1, 1, 255]), createImage(3, 9, [1, 1, 1, 255]), createImage(5, 5, [1, 1, 1, 255])]);
    expect(res.frames).toHaveLength(3);
    for (const f of res.frames) {
      expect(f.rect.x + f.rect.w).toBeLessThanOrEqual(res.image.width);
      expect(f.rect.y + f.rect.h).toBeLessThanOrEqual(res.image.height);
    }
  });
});

describe('recolor & tiles', () => {
  it('palette swaps preserving structure', () => {
    const img = checker(8, 8, 2, [10, 10, 10, 255], [240, 240, 240, 255]);
    const out = paletteSwap(img, ['#200000', '#ff8080']);
    expect(getPixel(out, 0, 0).slice(0, 3)).toEqual([255, 128, 128]);
    expect(getPixel(out, 2, 0).slice(0, 3)).toEqual([32, 0, 0]);
  });
  it('hsl and replace', () => {
    const img = createImage(1, 1, [255, 0, 0, 255]);
    expect(getPixel(adjustHsl(img, { hue: 120 }), 0, 0).slice(0, 3)).toEqual([0, 255, 0]);
    expect(getPixel(replaceColors(img, { '#ff0000': '#0000ff' }), 0, 0).slice(0, 3)).toEqual([0, 0, 255]);
  });
  it('makes a texture more seamless', () => {
    const img = createImage(32, 32);
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) setPixel(img, x, y, [x * 8, y * 8, 0, 255]);
    expect(seamScore(makeSeamless(img))).toBeLessThan(seamScore(img));
  });
});

describe('pipeline', () => {
  it('runs a typical AI-cleanup pipeline', () => {
    const big = upscaleInteger(logicalSprite(), 8);
    const out = runPipeline(cloneImage(big), [
      { op: 'pixelize', width: 16, height: 16 },
      { op: 'applyPalette', presetId: 'pico-8' },
      { op: 'removeOrphans' },
      { op: 'trim' },
    ]);
    expect(out.width).toBeLessThanOrEqual(16);
    expect(countColors(out)).toBeLessThanOrEqual(16);
  });
  it('documents every op and has presets', () => {
    expect(PROCESS_OPS.length).toBeGreaterThan(15);
    expect(PALETTE_PRESETS.find((p) => p.id === 'pico-8')!.colors).toHaveLength(16);
    expect(trim(createImage(4, 4)).width).toBe(1);
  });
});

describe('key-color shadows (real AI output case)', () => {
  it('removes a darker key-tinted drop shadow and background enclosed between legs', async () => {
    const { removeBackgroundFlood, removeKeyColorRegions, estimateBackgroundColor } = await import('../src/index.js');
    const bg: RGBA = [183, 23, 178, 255];        // what the model actually painted
    const shadow: RGBA = [120, 10, 118, 255];    // darker magenta shadow
    const body: RGBA = [60, 50, 110, 255];       // desaturated purple subject (must survive)
    const img = createImage(20, 20, bg);
    for (let y = 2; y < 14; y++) for (let x = 6; x < 14; x++) setPixel(img, x, y, body);
    for (let y = 14; y < 17; y++) { setPixel(img, 6, y, body); setPixel(img, 7, y, body); setPixel(img, 12, y, body); setPixel(img, 13, y, body); }
    for (let x = 4; x < 16; x++) setPixel(img, x, 17, shadow); // shadow closes the gap between legs
    const key = estimateBackgroundColor(img);
    expect(key).toEqual([183, 23, 178]);
    const flood = removeBackgroundFlood(img, { tolerance: 16 });
    expect(getPixel(flood, 10, 15)[3]).toBe(255); // enclosed gap survives a plain flood…
    const out = removeKeyColorRegions(flood, { key });
    expect(getPixel(out, 10, 17)[3]).toBe(0);     // …shadow removed
    expect(getPixel(out, 10, 15)[3]).toBe(0);     // gap between legs removed
    expect(getPixel(out, 8, 8)[3]).toBe(255);     // subject intact
    expect(getPixel(out, 6, 16)[3]).toBe(255);
  });
});

describe('applyMask (BiRefNet cutouts)', () => {
  it('uses the alpha of a cutout even where the subject is dark and opaque', async () => {
    const { applyMask } = await import('../src/index.js');
    const img = createImage(2, 1, [200, 200, 200, 255]);
    const cutout = createImage(2, 1);
    setPixel(cutout, 0, 0, [10, 10, 20, 255]); // dark, fully opaque subject pixel
    setPixel(cutout, 1, 0, [0, 0, 0, 0]);      // background
    const out = applyMask(img, cutout, 127);
    expect(getPixel(out, 0, 0)[3]).toBe(255);
    expect(getPixel(out, 1, 0)[3]).toBe(0);
  });
  it('reads an opaque mask as grayscale', async () => {
    const { applyMask } = await import('../src/index.js');
    const img = createImage(2, 1, [200, 200, 200, 255]);
    const mask = createImage(2, 1, [0, 0, 0, 255]);
    setPixel(mask, 0, 0, [255, 255, 255, 255]);
    const out = applyMask(img, mask, 127);
    expect(getPixel(out, 0, 0)[3]).toBe(255);
    expect(getPixel(out, 1, 0)[3]).toBe(0);
  });
});

describe('Wang corner autotile', () => {
  it('builds 16 seamless tiles whose shared edges always match', async () => {
    const { buildWangTileset } = await import('../src/index.js');
    const T = 16;
    const lower = createImage(T, T, [120, 80, 40, 255]);
    const upper = createImage(T, T, [60, 180, 70, 255]);
    const { image, tiles } = buildWangTileset(lower, upper, { tileSize: T, seed: 3, edge: false });
    expect(image.width).toBe(64);
    expect(tiles).toHaveLength(16);
    const isUpper = (tile: number, x: number, y: number) => {
      const t = tiles[tile];
      return getPixel(image, t.col * T + x, t.row * T + y)[1] === 180;
    };
    // Full tiles
    for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) { expect(isUpper(0, x, y)).toBe(false); expect(isUpper(15, x, y)).toBe(true); }
    // Horizontal neighbours sharing an edge: right column of A vs left column of B must agree.
    for (let a = 0; a < 16; a++) for (let b = 0; b < 16; b++) {
      const A = tiles[a].corners, B = tiles[b].corners;
      if (A.ne !== B.nw || A.se !== B.sw) continue; // only valid placements
      for (let y = 0; y < T; y++) expect(isUpper(a, T - 1, y)).toBe(isUpper(b, 0, y));
    }
  });
});

describe('unifyAnimations', () => {
  it('shares one canvas and ground line between animations, and is idempotent', async () => {
    const { unifyAnimations, createImage, setPixel, contentBounds } = await import('../src/index.js');
    const box = (w: number, h: number, x: number, y: number, bw: number, bh: number) => {
      const img = createImage(w, h);
      for (let j = y; j < y + bh; j++) for (let i = x; i < x + bw; i++) setPixel(img, i, j, [200, 50, 50, 255]);
      return img;
    };
    // Idle: 10x12 canvas, body 4x8 standing at the bottom. Jump: taller frames, body lifted in frame 2.
    const idle = [box(10, 12, 3, 4, 4, 8), box(10, 12, 3, 5, 4, 7)];
    const jump = [box(14, 20, 5, 12, 4, 8), box(14, 20, 5, 4, 4, 8)];
    const u = unifyAnimations([idle, jump]);
    expect(u.animations.flat().every((f) => f.width === u.width && f.height === u.height)).toBe(true);
    // Feet on the same ground line at rest.
    const feet = (f: ReturnType<typeof box>) => { const b = contentBounds(f)!; return b.y + b.h; };
    expect(feet(u.animations[0][0])).toBe(u.groundY);
    expect(feet(u.animations[1][0])).toBe(u.groundY);
    // Same horizontal position.
    expect(contentBounds(u.animations[0][0])!.x).toBe(contentBounds(u.animations[1][0])!.x);
    // The jump's lifted frame stays above the ground.
    expect(feet(u.animations[1][1])).toBe(u.groundY - 8);
    const again = unifyAnimations(u.animations);
    expect(again.width).toBe(u.width);
    expect(again.height).toBe(u.height);
    expect(again.animations[1][1].data).toEqual(u.animations[1][1].data);
  });
});

describe('reskin', () => {
  it('keeps the silhouette, learns a consistent colour map and measures leaks and holes', async () => {
    const { createImage, setPixel, getPixel, reskinReport, applyReskin, keyColorTest } = await import('../src/index.js');
    const blue: [number, number, number, number] = [40, 90, 200, 255], skin: [number, number, number, number] = [240, 200, 160, 255];
    // Two frames side by side: a body (blue) with a head (skin).
    const orig = createImage(20, 10);
    for (const ox of [0, 10]) {
      for (let y = 3; y < 10; y++) for (let x = ox + 3; x < ox + 7; x++) setPixel(orig, x, y, blue);
      for (let x = ox + 4; x < ox + 6; x++) setPixel(orig, x, 2, skin);
    }
    // The model repaints the body red, mostly consistently, paints a "wing" outside the body, leaves one hole.
    const magenta: [number, number, number, number] = [255, 0, 255, 255];
    const repaint = createImage(20, 10, magenta);
    for (let y = 0; y < 10; y++) for (let x = 0; x < 20; x++) {
      const c = getPixel(orig, x, y);
      if (c[3] === 0) continue;
      setPixel(repaint, x, y, c[2] === 200 ? (x === 4 && y === 5 ? [190, 40, 40, 255] : [200, 30, 30, 255]) : [245, 205, 165, 255]);
    }
    setPixel(repaint, 8, 4, [200, 30, 30, 255]); // outside the silhouette
    setPixel(repaint, 5, 8, [250, 5, 250, 255]); // hole (background inside)
    const isBg = keyColorTest([255, 0, 255]);
    const rep = reskinReport(orig, repaint, isBg);
    expect(rep.leak).toBeGreaterThan(0);
    expect(rep.holes).toBeCloseTo(1 / 60, 5);
    expect(rep.consistency).toBeGreaterThan(0.95);
    expect(rep.mapping[0]).toMatchObject({ from: '#285ac8', to: '#c81e1e' });
    const strict = applyReskin(orig, repaint, rep, { strict: true, isBackground: isBg });
    // Silhouette unchanged: nothing outside, nothing missing; every body pixel takes the one mapped red.
    for (let y = 0; y < 10; y++) for (let x = 0; x < 20; x++) {
      expect(getPixel(strict, x, y)[3]).toBe(getPixel(orig, x, y)[3]);
      if (getPixel(orig, x, y)[2] === 200) expect(getPixel(strict, x, y)).toEqual([200, 30, 30, 255]);
    }
    const free = applyReskin(orig, repaint, rep, { strict: false, isBackground: isBg });
    expect(getPixel(free, 4, 5)).toEqual([190, 40, 40, 255]);
    expect(getPixel(free, 5, 8)).toEqual([200, 30, 30, 255]); // hole filled from the map
    expect(getPixel(free, 8, 4)[3]).toBe(0); // leak removed
  });
});

describe('tilesets', () => {
  const tex = async (c: [number, number, number]) => { const { createImage } = await import('../src/index.js'); return createImage(8, 8, [...c, 255] as [number, number, number, number]); };

  it('has the 47 blob tiles and resolves neighbours', async () => {
    const { BLOB_MASKS, normalizeBlob, resolveBlobTiles, BLOB } = await import('../src/index.js');
    expect(BLOB_MASKS).toHaveLength(47);
    expect(normalizeBlob(BLOB.NE)).toBe(0);
    expect(normalizeBlob(BLOB.N | BLOB.E | BLOB.NE)).toBe(BLOB.N | BLOB.E | BLOB.NE);
    // 3x3 square of upper terrain in a 5x5 map: the centre is the full tile, corners the outer corners.
    const cells = [0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 1, 1, 1, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0];
    const r = resolveBlobTiles(cells, 5, 5);
    expect(r[12]).toBe(BLOB_MASKS.indexOf(255));
    expect(r[6]).toBe(BLOB_MASKS.indexOf(BLOB.E | BLOB.S | BLOB.SE));
    expect(r[0]).toBe(47);
    expect(resolveBlobTiles(cells, 5, 5, 'platform')[0]).toBe(-1);
  });

  it('draws seamless blob tiles: shared borders match for every valid neighbour pair', async () => {
    const { buildBlobTileset, BLOB_MASKS, resolveBlobTiles } = await import('../src/index.js');
    const T = 16;
    const set = buildBlobTileset(await tex([40, 120, 60]), await tex([200, 180, 90]), { tileSize: T, seed: 3, edge: false });
    expect(set.tiles).toHaveLength(48);
    expect([set.image.width, set.image.height]).toEqual([T * 8, T * 6]);
    // Every real placement of a tile A above a tile B (enumerated on a 3x4 cell grid): the pixels on both sides of
    // their shared border must agree (upper on one side ⇔ upper on the other), all along the border.
    const pairs = new Set<string>();
    for (let bits = 0; bits < 1024; bits++) {
      const cells: number[] = [];
      let k = 0;
      for (let i = 0; i < 12; i++) cells.push(i === 4 || i === 7 ? 1 : (bits >> k++) & 1);
      const r = resolveBlobTiles(cells, 3, 4);
      pairs.add(`${r[4]},${r[7]}`);
    }
    const row = (i: number, y: number) => { const t = set.tiles[i]; return Array.from({ length: T }, (_, x) => set.image.data[((t.row * T + y) * set.image.width + t.col * T + x) * 4] === 200); };
    for (const p of pairs) {
      const [ia, ib] = p.split(',').map(Number);
      expect(row(ia, T - 1), `tiles ${BLOB_MASKS[ia]} over ${BLOB_MASKS[ib]}`).toEqual(row(ib, 0));
    }
    expect(pairs.size).toBeGreaterThan(50);
  });

  it('platform tiles put ground on air with a surface on open tops', async () => {
    const { buildBlobTileset, BLOB_MASKS, BLOB, getPixel } = await import('../src/index.js');
    const T = 16;
    const set = buildBlobTileset(await tex([120, 80, 40]), await tex([60, 180, 60]), { tileSize: T, mode: 'platform' });
    expect(set.tiles).toHaveLength(47);
    const top = set.tiles[BLOB_MASKS.indexOf(BLOB.E | BLOB.S | BLOB.W | BLOB.SE | BLOB.SW)];
    const px = (x: number, y: number) => getPixel(set.image, top.col * T + x, top.row * T + y);
    expect(px(8, 1)[1]).toBeGreaterThan(150); // surface (green) on top
    expect(px(8, 12)[0]).toBeGreaterThan(100); // ground (brown) below
    const isolated = set.tiles[BLOB_MASKS.indexOf(0)];
    expect(getPixel(set.image, isolated.col * T, isolated.row * T)[3]).toBe(0); // rounded corner is air
  });

  it('resolves dual-grid corners and projects corner tiles to isometric diamonds', async () => {
    const { resolveCornerTiles, buildIsoCornerTileset, getPixel } = await import('../src/index.js');
    // 2x1 cells; vertices 3x2: only the top-right vertex is upper.
    expect(resolveCornerTiles([0, 0, 1, 0, 0, 0], 2, 1)).toEqual([0, 2]);
    const iso = buildIsoCornerTileset(await tex([0, 0, 255]), await tex([255, 0, 0]), { tileSize: 16 });
    expect([iso.tileWidth, iso.tileHeight]).toEqual([32, 16]);
    expect([iso.image.width, iso.image.height]).toEqual([128, 64]);
    // Diamond: corners of the tile box are transparent, the centre is painted.
    expect(getPixel(iso.image, 0, 0)[3]).toBe(0);
    expect(getPixel(iso.image, 16, 8)[3]).toBe(255);
    // Tile 15 (all upper) is red at its centre, tile 0 (all lower) is blue.
    const t15 = iso.tiles[15], t0 = iso.tiles[0];
    expect(getPixel(iso.image, t15.col * 32 + 16, t15.row * 16 + 8)[0]).toBe(255);
    expect(getPixel(iso.image, t0.col * 32 + 16, t0.row * 16 + 8)[2]).toBe(255);
  });
});

describe('ui kits', () => {
  /** A framed component: 1 px dark outline, 1 px light bevel, flat centre. */
  const framed = async (w: number, h: number, fill: [number, number, number]) => {
    const { createImage, setPixel } = await import('../src/index.js');
    const img = createImage(w, h, [...fill, 255]);
    for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) {
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) setPixel(img, x, y, [20, 20, 30, 255]);
      else if (x === 1 || y === 1) setPixel(img, x, y, [240, 240, 240, 255]);
    }
    return img;
  };

  it('estimates 9-slice borders and stretches them without touching the corners', async () => {
    const { estimateNineSlice, renderNineSlice, getPixel } = await import('../src/index.js');
    const b = await framed(30, 12, [90, 120, 200]);
    const s = estimateNineSlice(b);
    expect(s).toEqual({ left: 2, top: 2, right: 1, bottom: 1 });
    const big = renderNineSlice(b, s, 90, 20);
    expect([big.width, big.height]).toEqual([90, 20]);
    expect(getPixel(big, 0, 0)).toEqual([20, 20, 30, 255]);
    expect(getPixel(big, 1, 1)).toEqual([240, 240, 240, 255]);
    expect(getPixel(big, 89, 19)).toEqual([20, 20, 30, 255]);
    expect(getPixel(big, 45, 10)).toEqual([90, 120, 200, 255]);
  });

  it('slices a component sheet into parts, guesses groups and button states', async () => {
    const { createImage, blit, sliceUiSheet } = await import('../src/index.js');
    const sheet = createImage(160, 100);
    // Row 1: three buttons of the same size (normal, hover, pressed). Row 2: a panel and an icon.
    for (let i = 0; i < 3; i++) blit(sheet, await framed(36, 14, [90 + i * 30, 120, 200]), 4 + i * 44, 4);
    blit(sheet, await framed(80, 50, [60, 60, 80]), 4, 40);
    blit(sheet, await framed(12, 12, [200, 60, 60]), 120, 50);
    const parts = sliceUiSheet(sheet);
    expect(parts.map((p) => [p.group, p.state])).toEqual([['button', 'normal'], ['button', 'hover'], ['button', 'pressed'], ['panel', null], ['icon', null]]);
    expect(parts[0]).toMatchObject({ name: 'button 1 normal', rect: { x: 4, y: 4, w: 36, h: 14 }, slice9: { left: 2, top: 2, right: 1, bottom: 1 } });
    expect(parts[4].slice9).toBeNull();
  });
});
