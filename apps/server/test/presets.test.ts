import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { prepareEnv, startApp, fakeAiPng, type TestApp } from './helpers/app.js';
import { startProviderMock, type ProviderMock } from './helpers/providerHttp.js';

prepareEnv('presets');

let t: TestApp;
let mock: ProviderMock;
let projectId = '';
let png: Buffer;

/** Minimal fal queue: every submit succeeds with the fake AI image. */
function fal(m: ProviderMock) {
  m.on('POST', 'queue.fal.run', /^\/fal-ai\//, (r) => {
    const app = r.path.split('/').slice(1, 3).join('/');
    return { json: { request_id: 'r1', status_url: `https://queue.fal.run/${app}/requests/r1/status`, response_url: `https://queue.fal.run/${app}/requests/r1` } };
  });
  m.on('GET', 'queue.fal.run', /\/requests\/r1\/status$/, () => ({ json: { status: 'COMPLETED' } }));
  m.on('GET', 'queue.fal.run', /\/requests\/r1$/, () => ({ json: { images: [{ url: 'https://v3.fal.media/files/out.png' }] } }));
  m.on('GET', 'v3.fal.media', '/files/out.png', () => ({ body: png, headers: { 'content-type': 'image/png' } }));
  m.on('POST', 'rest.fal.ai', '/storage/upload/initiate', () => ({ status: 500, json: {} }));
  m.on('GET', 'api.fal.ai', '/v1/models/pricing', (r) => ({ json: { prices: [{ endpoint_id: r.query.get('endpoint_id'), unit_price: 0.005, unit: 'megapixels', currency: 'USD' }] } }));
}

beforeAll(async () => {
  t = await startApp();
  png = await fakeAiPng();
  mock = await startProviderMock(['queue.fal.run', 'api.fal.ai', 'rest.fal.ai', 'v3.fal.media']);
  projectId = (await t.call('POST', '/api/v1/projects', { name: 'Heroes', artDirection: { spriteSize: { width: 32, height: 32 }, perspective: 'top-down' } })).json().id;
  await t.call('PUT', '/api/v1/keys/fal', { key: 'fal-test-key-0000', skipValidation: true });
});

afterAll(async () => {
  await mock?.close();
  await t?.close();
});

beforeEach(() => mock.reset());

describe('guided characters', () => {
  it('puts height, camera angle and proportions in the prompt', async () => {
    await t.call('PUT', `/api/v1/projects/${projectId}/art-direction`, { character: { height: null, cameraAngle: 'overhead', proportions: 'chibi' } });
    const est = (await t.call('POST', '/api/v1/generations/estimate', { task: 'generate', projectId, kind: 'character', prompt: 'a knight' })).json();
    expect(est.finalPrompt).toContain('camera directly overhead');
    expect(est.finalPrompt).toContain('chibi proportions');
    const side = (await t.call('POST', '/api/v1/generations/estimate', { task: 'generate', projectId, kind: 'character', prompt: 'a knight', character: { perspective: 'side', height: 48 } })).json();
    expect(side.finalPrompt).toContain('exactly 48 pixels tall');
    expect(side.finalPrompt).not.toContain('camera directly overhead');
    expect(side.finalPrompt).toContain('side view');
  });

  it('draws the character at the exact target height on a canvas that holds it', async () => {
    fal(mock);
    const g = await t.waitJob((await t.call('POST', '/api/v1/generations', { task: 'generate', projectId, kind: 'character', prompt: 'a knight', character: { height: 48 } })).json().id);
    expect(g.status, String(g.error)).toBe('succeeded');
    const id = (g.outputAssetIds as string[])[0];
    const a = (await t.call('GET', `/api/v1/assets/${id}`)).json();
    expect([a.width, a.height]).toEqual([56, 56]);
    const { getDb } = await import('../src/db/index.js');
    const { readStored } = await import('../src/lib/storage.js');
    const { decodeImage } = await import('../src/lib/images.js');
    const { contentBounds } = await import('@sprixy/core');
    const img = await decodeImage(await readStored(getDb().get<{ file: string }>('SELECT file FROM assets WHERE id = ?', id)!.file));
    expect(contentBounds(img, 127)!.h).toBe(48);
    expect((await t.call('POST', '/api/v1/generations/estimate', { task: 'generate', projectId, kind: 'character', prompt: 'x', character: { height: 64 }, height: 40 })).statusCode).toBe(400);
  });
});

describe('generation presets', () => {
  let presetId = '';

  it('saves validated settings and drops per-run ids', async () => {
    const bad = await t.call('POST', `/api/v1/projects/${projectId}/presets`, { name: 'Bad', task: 'generate', spec: { count: 9 } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('INVALID_PRESET');
    const res = await t.call('POST', `/api/v1/projects/${projectId}/presets`, {
      name: 'Hero 48 px', task: 'generate',
      spec: { kind: 'character', modelId: 'fal:z-image-turbo', count: 2, character: { height: 48, proportions: 'realistic' }, assetId: 'ast_should_not_stay', seed: 3, tags: ['hero'] },
    });
    expect(res.statusCode).toBe(201);
    presetId = res.json().id;
    expect(res.json().spec).toEqual({ kind: 'character', modelId: 'fal:z-image-turbo', count: 2, character: { height: 48, proportions: 'realistic' }, tags: ['hero'] });
    expect((await t.call('GET', `/api/v1/projects/${projectId}/presets`)).json().items).toHaveLength(1);
  });

  it('estimates and runs a job from a preset, the request winning over the saved settings', async () => {
    const est = (await t.call('POST', `/api/v1/presets/${presetId}/estimate`, { prompt: 'an archer', count: 1 })).json();
    expect(est.finalPrompt).toContain('an archer');
    expect(est.finalPrompt).toContain('exactly 48 pixels tall');
    expect(est.calls).toBe(1);
    expect((await t.call('POST', `/api/v1/presets/${presetId}/run`, {})).json().error.code).toBe('VALIDATION_ERROR');
    fal(mock);
    const run = await t.call('POST', `/api/v1/presets/${presetId}/run`, { prompt: 'an archer', count: 1 });
    expect(run.statusCode).toBe(202);
    const g = await t.waitJob(run.json().id);
    expect(g.status, String(g.error)).toBe('succeeded');
    expect(g.params).toMatchObject({ kind: 'character', count: 1, projectId, tags: ['hero'] });
  });

  it('is usable from MCP', async () => {
    const list = await t.mcp('sprixy_list_presets', { projectId });
    expect(list.data.items[0]).toMatchObject({ id: presetId, task: 'generate' });
    const est = await t.mcp('sprixy_run_preset', { presetId, overrides: { prompt: 'a mage', count: 1 }, estimateOnly: true });
    expect(est.data.finalPrompt).toContain('a mage');
    fal(mock);
    const r = await t.mcp('sprixy_generate_asset', { projectId, kind: 'character', prompt: 'a monk', presetId, count: 1 });
    expect(r.isError, JSON.stringify(r.data)).toBeFalsy();
    expect(r.data).toMatchObject({ status: 'succeeded' });
  });
});
