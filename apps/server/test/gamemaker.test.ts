import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { prepareEnv, startApp, type TestApp } from './helpers/app.js';

prepareEnv('gamemaker');

let t: TestApp;
let projectId = '';

async function importPng(img: import('@sprixy/core').RGBAImage, name: string, kind: string) {
  const { encodePng, toDataUri } = await import('../src/lib/images.js');
  return (await t.call('POST', '/api/v1/assets/import', { projectId, image: toDataUri(await encodePng(img)), name, kind })).json().id as string;
}

async function exported(assetId: string) {
  const res = await t.call('GET', `/api/v1/assets/${assetId}/export?format=gamemaker`);
  expect(res.statusCode).toBe(200);
  return unzipSync(new Uint8Array(res.rawPayload));
}

beforeAll(async () => {
  t = await startApp();
  projectId = (await t.call('POST', '/api/v1/projects', { name: 'GM', artDirection: { tileSize: 16 } })).json().id;
});
afterAll(async () => { await t?.close(); });

describe('GameMaker export', () => {
  it('writes an animation as a horizontal _stripN image, frames padded bottom-centred', async () => {
    const { createImage, setPixel, crop } = await import('@sprixy/core');
    const { decodeImage } = await import('../src/lib/images.js');
    const sheet = createImage(20, 10, [0, 0, 0, 0]);
    for (let x = 0; x < 8; x++) for (let y = 0; y < 10; y++) setPixel(sheet, x, y, [200, 0, 0, 255]);
    for (let x = 8; x < 20; x++) for (let y = 4; y < 10; y++) setPixel(sheet, x, y, [0, 0, 200, 255]);
    const id = await importPng(sheet, 'Hero Walk', 'sprite');
    await t.call('PATCH', `/api/v1/assets/${id}`, { kind: 'animation', meta: { fps: 12 }, frames: [{ name: 'a', rect: { x: 0, y: 0, w: 8, h: 10 } }, { name: 'b', rect: { x: 8, y: 4, w: 12, h: 6 } }] });
    const files = await exported(id);
    const strip = await decodeImage(Buffer.from(files['spr_hero_walk_strip2.png']!));
    expect([strip.width, strip.height]).toEqual([24, 10]);
    // Frame 1 (8×10) is centred in its 12px cell; frame 2 fills the bottom of the second cell.
    expect(Buffer.from(crop(strip, { x: 2, y: 0, w: 8, h: 10 }).data).equals(Buffer.from(crop(sheet, { x: 0, y: 0, w: 8, h: 10 }).data))).toBe(true);
    expect(Buffer.from(crop(strip, { x: 12, y: 4, w: 12, h: 6 }).data).equals(Buffer.from(crop(sheet, { x: 8, y: 4, w: 12, h: 6 }).data))).toBe(true);
    const readme = strFromU8(files['README.md']!);
    expect(readme).toContain('Frame Speed: 12, "Frames per second"');
    expect(readme).toContain('Interpolate colours between pixels');
  });

  it('adds an empty first row to a tile set and lists each tile\'s neighbours', async () => {
    const { createImage, crop } = await import('@sprixy/core');
    const { decodeImage } = await import('../src/lib/images.js');
    const dirt = await importPng(createImage(16, 16, [120, 80, 40, 255]), 'Dirt', 'texture');
    const grass = await importPng(createImage(16, 16, [60, 170, 70, 255]), 'Grass', 'texture');
    const ts = (await t.call('POST', '/api/v1/tilesets', { projectId, type: 'wang16', lowerAssetId: dirt, upperAssetId: grass, lowerName: 'dirt', upperName: 'grass' })).json();
    const original = await decodeImage((await t.call('GET', `/api/v1/assets/${ts.id}/export?format=png`)).rawPayload);
    const files = await exported(ts.id);
    const name = Object.keys(files).find((n) => n.startsWith('ts_') && n.endsWith('.png'))!;
    const img = await decodeImage(Buffer.from(files[name]!));
    expect([img.width, img.height]).toEqual([original.width, original.height + 16]);
    expect(crop(img, { x: 0, y: 0, w: img.width, h: 16 }).data.every((v, i) => i % 4 !== 3 || v === 0)).toBe(true);
    expect(Buffer.from(crop(img, { x: 0, y: 16, w: original.width, h: original.height }).data).equals(Buffer.from(original.data))).toBe(true);
    const readme = strFromU8(files['README.md']!);
    expect(readme).toContain('Tile Width 16, Tile Height 16');
    expect(readme).toContain("GameMaker's 16-tile template");
    expect(readme).toMatch(/- column \d+, row \d+: corners NW [01] · NE [01] · SW [01] · SE [01]/);
  });
});
