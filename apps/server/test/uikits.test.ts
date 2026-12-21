import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { prepareEnv, startApp, type TestApp } from './helpers/app.js';
import { startProviderMock, type ProviderMock } from './helpers/providerHttp.js';

prepareEnv('uikits');

let t: TestApp;
let mock: ProviderMock;
let projectId = '';
let mockupPng: Buffer;
let sheetPng: Buffer;

/** Framed component: dark outline, light bevel, flat centre. */
async function framed(w: number, h: number, fill: [number, number, number]) {
  const { createImage, setPixel } = await import('@sprixy/core');
  const img = createImage(w, h, [...fill, 255]);
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) {
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1) setPixel(img, x, y, [20, 20, 30, 255]);
    else if (x === 1 || y === 1) setPixel(img, x, y, [240, 240, 240, 255]);
  }
  return img;
}

/** What an edit model would return: the components on magenta, at 4x (the sheet is 256 art pixels wide). */
async function makeSheet(background: [number, number, number] = [255, 0, 255]): Promise<Buffer> {
  const { createImage, blit, upscaleInteger } = await import('@sprixy/core');
  const { encodePng } = await import('../src/lib/images.js');
  const art = createImage(256, 256, [...background, 255]);
  for (let i = 0; i < 4; i++) blit(art, await framed(40, 16, [70 + i * 30, 110, 190]), 8 + i * 56, 10);
  blit(art, await framed(100, 70, [60, 60, 80]), 8, 60);
  blit(art, await framed(14, 14, [200, 60, 60]), 150, 80);
  return encodePng(upscaleInteger(art, 4));
}

function models(m: ProviderMock) {
  const queue = (endpoint: string, id: string, png: () => Buffer) => {
    const app = endpoint.split('/').slice(0, 2).join('/');
    m.on('POST', 'queue.fal.run', `/${endpoint}`, () => ({ json: { request_id: id, status_url: `https://queue.fal.run/${app}/requests/${id}/status`, response_url: `https://queue.fal.run/${app}/requests/${id}` } }));
    m.on('GET', 'queue.fal.run', `/${app}/requests/${id}/status`, () => ({ json: { status: 'COMPLETED' } }));
    m.on('GET', 'queue.fal.run', `/${app}/requests/${id}`, () => ({ json: { images: [{ url: `https://v3.fal.media/files/${id}.png` }, { url: `https://v3.fal.media/files/${id}.png` }] } }));
    m.on('GET', 'v3.fal.media', `/files/${id}.png`, () => ({ body: png(), headers: { 'content-type': 'image/png' } }));
  };
  queue('fal-ai/z-image/turbo', 'mk', () => mockupPng);
  queue('fal-ai/flux-2/klein/9b/edit', 'sh', () => sheetPng);
  m.on('POST', 'rest.fal.ai', '/storage/upload/initiate', () => ({ status: 500, json: {} }));
  m.on('GET', 'api.fal.ai', '/v1/models/pricing', (r) => ({ json: { prices: [{ endpoint_id: r.query.get('endpoint_id'), unit_price: 0.005, unit: 'megapixels', currency: 'USD' }] } }));
}

async function waitKit(id: string, stage: 'mockups' | 'sheet') {
  for (let i = 0; i < 500; i++) {
    const k = (await t.call('GET', `/api/v1/ui-kits/${id}`)).json();
    const j = k.jobs[stage];
    if (j && j.status !== 'queued' && j.status !== 'running') return k;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('kit job still running');
}

beforeAll(async () => {
  t = await startApp();
  // The mockup shows the same components on a dark screen (the sheet is locked to the mockup's colors).
  mockupPng = await makeSheet([30, 30, 40]);
  sheetPng = await makeSheet();
  mock = await startProviderMock(['queue.fal.run', 'api.fal.ai', 'rest.fal.ai', 'v3.fal.media']);
  projectId = (await t.call('POST', '/api/v1/projects', { name: 'UI', artDirection: { sceneSize: { width: 256, height: 256 } } })).json().id;
  await t.call('PUT', '/api/v1/keys/fal', { key: 'fal-test-key-0000', skipValidation: true });
});

afterAll(async () => {
  await mock?.close();
  await t?.close();
});

beforeEach(() => mock.reset());

describe('UI kits', () => {
  let kitId = '';

  it('runs brief → mockups → component sheet → parts', async () => {
    models(mock);
    const created = await t.call('POST', '/api/v1/ui-kits', { projectId, name: 'Forest RPG', brief: 'fantasy RPG main menu and inventory, carved wood', mockups: 2 });
    expect(created.statusCode).toBe(201);
    kitId = created.json().id;
    const k1 = await waitKit(kitId, 'mockups');
    expect(k1.jobs.mockups.status, k1.jobs.mockups.error).toBe('succeeded');
    expect(k1.mockups).toHaveLength(2);
    const prompt = mock.callsTo('queue.fal.run', '/fal-ai/z-image/turbo', 'POST')[0].json<{ prompt: string }>().prompt;
    expect(prompt).toContain('fantasy RPG main menu and inventory');

    models(mock);
    await t.call('POST', `/api/v1/ui-kits/${kitId}/choose`, { assetId: k1.mockups[0].assetId });
    const k2 = await waitKit(kitId, 'sheet');
    expect(k2.jobs.sheet.status, k2.jobs.sheet.error).toBe('succeeded');
    expect(k2).toMatchObject({ step: 'review', sheet: { width: 256, height: 256 } });
    expect(k2.parts.map((p: { group: string; state: string | null }) => `${p.group}:${p.state}`)).toEqual(['button:normal', 'button:hover', 'button:pressed', 'button:disabled', 'panel:null', 'icon:null']);
    expect(k2.parts[0]).toMatchObject({ rect: { x: 8, y: 10, w: 40, h: 16 }, slice9: { left: 2, top: 2, right: 1, bottom: 1 } });
  });

  it('validates edited parts, finalizes and exports for Godot, Unity and JSON', async () => {
    const k = (await t.call('GET', `/api/v1/ui-kits/${kitId}`)).json();
    const parts = k.parts.map((p: { name: string }) => ({ ...p }));
    parts[4] = { ...parts[4], name: 'Inventory panel', slice9: { left: 4, top: 4, right: 4, bottom: 4 } };
    const outside = await t.call('PUT', `/api/v1/ui-kits/${kitId}/parts`, { parts: [{ ...parts[0], rect: { x: 250, y: 0, w: 20, h: 10 } }] });
    expect(outside.statusCode).toBe(400);
    const noCentre = await t.call('PUT', `/api/v1/ui-kits/${kitId}/parts`, { parts: [{ ...parts[0], slice9: { left: 20, top: 2, right: 20, bottom: 2 } }] });
    expect(noCentre.statusCode).toBe(400);
    expect((await t.call('PUT', `/api/v1/ui-kits/${kitId}/parts`, { parts })).json().parts[4].name).toBe('Inventory panel');

    const fin = (await t.call('POST', `/api/v1/ui-kits/${kitId}/finalize`)).json();
    expect(fin.step).toBe('final');
    const kitAsset = (await t.call('GET', `/api/v1/assets/${fin.finalAssetId}`)).json();
    expect(kitAsset.frames.map((f: { name: string }) => f.name)).toContain('Inventory panel');

    const files = async (format: string) => {
      const res = await t.call('GET', `/api/v1/ui-kits/${kitId}/export?format=${format}`);
      expect(res.statusCode, format).toBe(200);
      return unzipSync(new Uint8Array(res.rawPayload));
    };
    const json = await files('json');
    const manifest = JSON.parse(strFromU8(json['forest_rpg.json']));
    expect(manifest.parts).toHaveLength(6);
    expect(Object.keys(json).filter((n) => n.startsWith('parts/'))).toHaveLength(6);

    const godot = await files('godot');
    const panel = strFromU8(godot['styles/inventory_panel.tres']);
    expect(panel).toContain('type="StyleBoxTexture"');
    expect(panel).toContain('region_rect = Rect2(8, 60, 100, 70)');
    expect(panel).toContain('texture_margin_left = 4.0');
    const theme = strFromU8(godot['forest_rpg_theme.tres']);
    expect(theme).toContain('Button/styles/normal = ExtResource(');
    expect(theme).toContain('Button/styles/disabled = ExtResource(');
    expect(theme).toContain('PanelContainer/styles/panel = ExtResource(');

    const unity = strFromU8((await files('unity'))['forest_rpg.png.meta']);
    expect(unity).toContain('name: inventory_panel');
    expect(unity).toContain('border: {x: 4, y: 4, z: 4, w: 4}');
    expect(unity).toContain('border: {x: 2, y: 1, z: 1, w: 2}');

    const gm = await files('gamemaker');
    const stripName = Object.keys(gm).find((n) => n.endsWith('_strip4.png'))!;
    expect(stripName).toMatch(/^spr_/);
    const { decodeImage } = await import('../src/lib/images.js');
    const strip = await decodeImage(Buffer.from(gm[stripName]!));
    expect(strip.width % 4).toBe(0);
    const gmReadme = strFromU8(gm['README.md']!);
    expect(gmReadme).toContain('frames: 0 = normal, 1 = hover, 2 = pressed, 3 = disabled');
    expect(gmReadme).toContain('`spr_inventory_panel.png` — Nine Slice: Left 4, Top 4, Right 4, Bottom 4');
  });

  it('starts from your own sheet for free, and works from MCP', async () => {
    const { toDataUri } = await import('../src/lib/images.js');
    const { decodeImage, encodePng } = await import('../src/lib/images.js');
    const { resizeNearest, removeBackgroundFlood } = await import('@sprixy/core');
    const own = removeBackgroundFlood(resizeNearest(await decodeImage(sheetPng), 256, 256), { tolerance: 8 });
    const assetId = (await t.call('POST', '/api/v1/assets/import', { projectId, image: toDataUri(await encodePng(own)), name: 'My UI sheet', kind: 'ui' })).json().id;
    const r = await t.mcp('sprixy_ui_kit_create', { projectId, name: 'Own sheet', brief: 'my own components', mockups: 0 });
    expect(r.isError, JSON.stringify(r.data)).toBeFalsy();
    expect(mock.calls).toHaveLength(0);
    const used = await t.mcp('sprixy_ui_kit_use_sheet', { kitId: r.data.id, assetId });
    expect(used.data.parts).toHaveLength(6);
    expect(used.data.step).toBe('review');
    const exp = await t.mcp('sprixy_ui_kit_export', { kitId: r.data.id, format: 'godot' });
    expect(exp.content[1]).toMatchObject({ type: 'resource' });
  });
});
