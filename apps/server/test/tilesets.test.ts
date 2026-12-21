import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { prepareEnv, startApp, type TestApp } from './helpers/app.js';

prepareEnv('tilesets');

let t: TestApp;
let projectId = '';
let dirt = '';
let grass = '';

async function texture(name: string, rgb: [number, number, number]) {
  const { encodePng, toDataUri } = await import('../src/lib/images.js');
  const { createImage, setPixel } = await import('@sprixy/core');
  const img = createImage(16, 16, [...rgb, 255]);
  for (let i = 0; i < 16; i += 3) setPixel(img, i, (i * 7) % 16, [rgb[0] * 0.8, rgb[1] * 0.8, rgb[2] * 0.8, 255]);
  return (await t.call('POST', '/api/v1/assets/import', { projectId, image: toDataUri(await encodePng(img)), name, kind: 'texture' })).json().id as string;
}

async function exportFiles(assetId: string, format: string): Promise<Record<string, string>> {
  const res = await t.call('GET', `/api/v1/assets/${assetId}/export?format=${format}`);
  expect(res.statusCode, format).toBe(200);
  const files = unzipSync(new Uint8Array(res.rawPayload));
  return Object.fromEntries(Object.entries(files).filter(([n]) => /\.(tres|tsx|gd|meta|md)$/.test(n)).map(([n, d]) => [n, strFromU8(d)]));
}

beforeAll(async () => {
  t = await startApp();
  projectId = (await t.call('POST', '/api/v1/projects', { name: 'Tiles', artDirection: { tileSize: 16 } })).json().id;
  dirt = await texture('Dirt', [120, 80, 40]);
  grass = await texture('Grass', [60, 170, 70]);
});

afterAll(async () => { await t?.close(); });

const body = (type: string, extra: Record<string, unknown> = {}) => ({ projectId, type, lowerAssetId: dirt, upperAssetId: grass, lowerName: 'dirt', upperName: 'grass', ...extra });

describe('tilesets', () => {
  it('previews every type with its tile mapping', async () => {
    const sizes: Record<string, [number, number, number]> = { wang16: [64, 64, 16], dualgrid: [64, 64, 16], blob47: [128, 96, 48], platform: [128, 96, 47], isometric: [128, 64, 16] };
    for (const [type, [w, h, n]] of Object.entries(sizes)) {
      const r = (await t.call('POST', '/api/v1/tilesets', body(type, { preview: true }))).json();
      expect([r.width, r.height], type).toEqual([w, h]);
      expect(r.terrain.tiles, type).toHaveLength(n);
      expect(r.preview).toMatch(/^data:image\/png;base64,/);
    }
  });

  it('exports blob-47 as a Godot "corners and sides" terrain set and a Tiled mixed wangset', async () => {
    const a = (await t.call('POST', '/api/v1/tilesets', body('blob47'))).json();
    expect(a.meta.terrain).toMatchObject({ type: 'blob', layout: 'blob47', terrains: ['dirt', 'grass'] });
    const godot = await exportFiles(a.id, 'godot');
    const tres = Object.entries(godot).find(([n]) => n.endsWith('.tres'))![1];
    expect(tres).toContain('terrain_set_0/mode = 0');
    expect(tres).toContain('terrains_peering_bit/top_side = 1');
    expect(tres).toContain('terrains_peering_bit/bottom_right_corner = 0');
    expect(tres).toContain('terrain_set_0/terrain_1/name = "grass"');
    const tsx = Object.entries(await exportFiles(a.id, 'phaser')).find(([n]) => n.endsWith('.tsx'))![1];
    expect(tsx).toContain('type="mixed"');
    expect(tsx).toContain('wangid="2,2,2,2,2,2,2,2"');
  });

  it('exports a platformer set with one terrain and empty neighbours left out', async () => {
    const a = (await t.call('POST', '/api/v1/tilesets', body('platform'))).json();
    const tres = Object.entries(await exportFiles(a.id, 'godot')).find(([n]) => n.endsWith('.tres'))![1];
    expect(tres).toContain('terrain_set_0/terrain_0/name = "dirt"');
    expect(tres).not.toContain('terrain_1');
    expect(tres).not.toMatch(/peering_bit\/\w+ = 1/);
    const tsx = Object.entries(await exportFiles(a.id, 'phaser')).find(([n]) => n.endsWith('.tsx'))![1];
    expect(tsx).toContain('wangid="0,0,0,0,0,0,0,0"');
  });

  it('exports isometric tiles with the isometric shape and diamond corners', async () => {
    const a = (await t.call('POST', '/api/v1/tilesets', body('isometric'))).json();
    expect(a.meta.terrain).toMatchObject({ shape: 'isometric', tileWidth: 32, tileHeight: 16 });
    const tres = Object.entries(await exportFiles(a.id, 'godot')).find(([n]) => n.endsWith('.tres'))![1];
    expect(tres).toContain('tile_shape = 1');
    expect(tres).toContain('tile_size = Vector2i(32, 16)');
    expect(tres).toContain('terrains_peering_bit/top_corner');
    const tsx = Object.entries(await exportFiles(a.id, 'phaser')).find(([n]) => n.endsWith('.tsx'))![1];
    expect(tsx).toContain('<grid orientation="isometric" width="32" height="16"/>');
    expect(tsx).not.toContain('<wangsets>');
    const meta = Object.entries(await exportFiles(a.id, 'unity')).find(([n]) => n.endsWith('.meta'))![1];
    expect(meta).toContain('width: 32');
  });

  it('ships a dual-grid helper with the dual-grid set', async () => {
    const a = (await t.call('POST', '/api/v1/tilesets', body('dualgrid'))).json();
    const files = await exportFiles(a.id, 'godot');
    expect(files['dual_grid.gd']).toContain('extends TileMapLayer');
    expect(files['dual_grid.gd']).toContain('15: Vector2i(3, 3),');
    const tres = Object.entries(files).find(([n]) => n.endsWith('.tres'))![1];
    expect(tres).toContain('terrain_set_0/mode = 1');
  });

  it('keeps the older Wang route and works from MCP', async () => {
    const legacy = await t.call('POST', '/api/v1/tilesets/wang', { projectId, lowerAssetId: dirt, upperAssetId: grass });
    expect(legacy.json().meta).toMatchObject({ wang: { type: 'corner' }, terrain: { layout: 'wang16' } });
    const r = await t.mcp('sprixy_build_tileset', { projectId, type: 'blob47', lowerAssetId: dirt, upperAssetId: grass });
    expect(r.isError, JSON.stringify(r.data)).toBeFalsy();
    expect(r.data).toMatchObject({ type: 'blob47', tiles: 48 });
  });
});
