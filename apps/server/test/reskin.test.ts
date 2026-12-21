import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { prepareEnv, startApp, fakeAiPng, type TestApp } from './helpers/app.js';
import { startProviderMock, type ProviderMock } from './helpers/providerHttp.js';

prepareEnv('reskin');

let t: TestApp;
let mock: ProviderMock;
let projectId = '';
let animId = '';
let lastRepaint: Buffer | null = null;

/**
 * A simulated edit model that really repaints what it receives: blue becomes red (slightly uneven, like a model),
 * and it paints a "wing" outside the silhouette, which Sprixy must cut back.
 */
function editModel(m: ProviderMock) {
  m.on('POST', 'queue.fal.run', '/fal-ai/flux-2/klein/9b/edit', async (r) => {
    const { decodeImage, encodePng, fetchBinary } = await import('../src/lib/images.js');
    const body = r.json<{ image_urls: string[] }>();
    const img = await decodeImage(await fetchBinary(body.image_urls[0]));
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const blue = d[i + 2] > 150 && d[i] < 100;
      if (blue) { d[i] = 200 + ((i / 4) % 7 === 0 ? 8 : 0); d[i + 1] = 30; d[i + 2] = 30; }
    }
    // A wing: red pixels over the empty left columns of the first frame (outside the character).
    for (let y = 0; y < img.height; y++) for (let x = 0; x < Math.round(img.width * 5 / 64); x++) { const i = (y * img.width + x) * 4; d[i] = 200; d[i + 1] = 30; d[i + 2] = 30; d[i + 3] = 255; }
    lastRepaint = await encodePng(img);
    return { json: { request_id: 'rk', status_url: 'https://queue.fal.run/fal-ai/flux-2/requests/rk/status', response_url: 'https://queue.fal.run/fal-ai/flux-2/requests/rk' } };
  });
  m.on('GET', 'queue.fal.run', '/fal-ai/flux-2/requests/rk/status', () => ({ json: { status: 'COMPLETED' } }));
  m.on('GET', 'queue.fal.run', '/fal-ai/flux-2/requests/rk', () => ({ json: { images: [{ url: 'https://v3.fal.media/files/repaint.png' }] } }));
  m.on('GET', 'v3.fal.media', '/files/repaint.png', () => ({ body: lastRepaint!, headers: { 'content-type': 'image/png' } }));
  m.on('POST', 'rest.fal.ai', '/storage/upload/initiate', () => ({ status: 500, json: {} }));
  m.on('GET', 'api.fal.ai', '/v1/models/pricing', (r) => ({ json: { prices: [{ endpoint_id: r.query.get('endpoint_id'), unit_price: 0.011, unit: 'megapixels', currency: 'USD' }] } }));
}

beforeAll(async () => {
  t = await startApp();
  mock = await startProviderMock(['queue.fal.run', 'api.fal.ai', 'rest.fal.ai', 'v3.fal.media']);
  projectId = (await t.call('POST', '/api/v1/projects', { name: 'Reskin', artDirection: { spriteSize: { width: 16, height: 16 } } })).json().id;
  await t.call('PUT', '/api/v1/keys/fal', { key: 'fal-test-key-0000', skipValidation: true });
  const { toDataUri } = await import('../src/lib/images.js');
  const png = toDataUri(await fakeAiPng());
  const a = (await t.call('POST', '/api/v1/assets/import', { projectId, image: png, name: 'Hero', kind: 'character', pipeline: [{ op: 'removeBackground' }, { op: 'pixelize', width: 16, height: 16 }] })).json().id;
  const b = (await t.call('POST', `/api/v1/assets/${a}/process`, { steps: [{ op: 'flip', direction: 'horizontal' }], mode: 'new' })).json().id;
  animId = (await t.call('POST', '/api/v1/animations', { projectId, assetIds: [a, b, a, b], fps: 8, name: 'Walk', align: 'none' })).json().id;
});

afterAll(async () => {
  await mock?.close();
  await t?.close();
});

beforeEach(() => mock.reset());

async function pixels(assetId: string) {
  const { getDb } = await import('../src/db/index.js');
  const { readStored } = await import('../src/lib/storage.js');
  const { decodeImage } = await import('../src/lib/images.js');
  return decodeImage(await readStored(getDb().get<{ file: string }>('SELECT file FROM assets WHERE id = ?', assetId)!.file));
}

describe('reskin', () => {
  it('refuses requests that change the silhouette, before any paid call', async () => {
    for (const prompt of ['add wings', 'with a bigger sword', 'holding a shield', 'ajoute des ailes', 'une épée plus grande']) {
      const r = await t.call('POST', '/api/v1/generations/estimate', { task: 'reskin', assetId: animId, prompt });
      expect(r.statusCode, prompt).toBe(400);
      expect(r.json().error.code, prompt).toBe('SILHOUETTE_CHANGE');
    }
    expect(mock.calls).toHaveLength(0);
    expect((await t.call('POST', '/api/v1/generations/estimate', { task: 'reskin', assetId: animId, prompt: 'red plate armor' })).statusCode).toBe(200);
  });

  it('repaints the whole sheet once and keeps frames, timing and silhouette; the result is a draft', async () => {
    editModel(mock);
    const g = await t.waitJob((await t.call('POST', '/api/v1/generations', { task: 'reskin', assetId: animId, prompt: 'red plate armor' })).json().id);
    expect(g.status, String(g.error)).toBe('succeeded');
    expect(mock.callsTo('queue.fal.run', '/fal-ai/flux-2/klein/9b/edit', 'POST')).toHaveLength(1);
    const extra = g.extra as { draft: boolean; leak: number; colorConsistency: number; notes: string[] };
    expect(extra.draft).toBe(true);
    expect(extra.leak).toBeGreaterThan(0.1);
    expect(extra.notes.join(' ')).toContain('cut back to the original shape');
    const id = (g.outputAssetIds as string[])[0];
    const orig = (await t.call('GET', `/api/v1/assets/${animId}`)).json();
    const draft = (await t.call('GET', `/api/v1/assets/${id}`)).json();
    expect(draft).toMatchObject({ draft: true, parentId: animId, frames: orig.frames, width: orig.width, height: orig.height });
    const [a, b] = [await pixels(animId), await pixels(id)];
    let recolored = 0;
    for (let i = 0; i < a.data.length; i += 4) {
      expect(b.data[i + 3]).toBe(a.data[i + 3]); // same silhouette on every frame
      if (a.data[i + 3] && a.data[i + 2] > 150 && a.data[i] < 100) { expect([b.data[i], b.data[i + 1], b.data[i + 2]]).toEqual([200, 30, 30]); recolored++; }
    }
    expect(recolored).toBeGreaterThan(50);
    // Drafts stay out of the library until accepted.
    const ids = () => t.call('GET', `/api/v1/assets?projectId=${projectId}`).then((r) => r.json().items.map((x: { id: string }) => x.id));
    expect(await ids()).not.toContain(id);
    expect((await t.call('POST', `/api/v1/assets/${id}/accept`)).json().draft).toBe(false);
    expect(await ids()).toContain(id);
  });

  it('works through MCP, with accept and discard', async () => {
    editModel(mock);
    const r = await t.mcp('sprixy_reskin_asset', { assetId: animId, prompt: 'ice armor', consistency: 'free' });
    expect(r.isError, JSON.stringify(r.data)).toBeFalsy();
    const draftId = r.data.assets[0].id;
    expect(r.content.some((c) => c.type === 'image')).toBe(true);
    const refused = await t.mcp('sprixy_reskin_asset', { assetId: animId, prompt: 'add a tail' });
    expect(refused.isError).toBe(true);
    expect((await t.mcp('sprixy_discard_draft', { assetId: animId })).isError).toBe(true);
    expect((await t.mcp('sprixy_discard_draft', { assetId: draftId })).isError).toBeFalsy();
    expect((await t.call('GET', `/api/v1/assets/${draftId}`)).statusCode).toBe(404);
  });
});
