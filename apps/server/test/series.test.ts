import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { prepareEnv, startApp, fakeAiPng, type TestApp } from './helpers/app.js';
import { startProviderMock, type ProviderMock } from './helpers/providerHttp.js';

prepareEnv('series');

const PE = 'api.pixelengine.ai';
const CDN = 'cdn.pixelengine.test';
const BASE = '/functions/v1';

let t: TestApp;
let mock: ProviderMock;
let projectId = '';
let south = '';
let east = '';

/** Sheet of `n` frames on a magenta matte (batches do not remove the background); `lift` raises the body per frame. */
async function sheetPng(n: number, w: number, h: number, bodyH: number, lift = 0): Promise<Buffer> {
  const { encodePng } = await import('../src/lib/images.js');
  const { createImage, setPixel } = await import('@sprixy/core');
  const img = createImage(w * n, h, [255, 0, 255, 255]);
  for (let i = 0; i < n; i++) {
    const bottom = h - 2 - (i % 2) * lift;
    for (let y = bottom - bodyH; y < bottom; y++) for (let x = 8; x < 14; x++) setPixel(img, i * w + x, y, [40, 90, 200, 255]);
  }
  return encodePng(img);
}

/** Pixel Engine batch API; `fail` lists job positions that fail. Records the credits charged per job. */
function peBatch(m: ProviderMock, opts: { frames: number; w: number; h: number; fail?: number[] }) {
  const jobs = new Map<string, { position: number; prompt: string }>();
  let n = 0;
  const register = (prompt: string, position: number) => {
    const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
    jobs.set(id, { position, prompt });
    return id;
  };
  m.on('POST', PE, `${BASE}/animate-batch`, (r) => {
    const body = r.json<{ jobs: { prompt: string }[] }>();
    return { json: { batch_id: 'batch-1', api_job_ids: body.jobs.map((j, i) => register(j.prompt, i)), status: 'queued' } };
  });
  m.on('POST', PE, `${BASE}/animate`, (r) => ({ json: { api_job_id: register(r.json<{ prompt: string }>().prompt, -1), status: 'queued', error: null } }));
  m.on('GET', PE, `${BASE}/jobs`, async (r) => {
    const id = r.query.get('id')!;
    const job = jobs.get(id)!;
    if (opts.fail?.includes(job.position)) return { json: { api_job_id: id, status: 'failure', error: { code: 'generation_failed', message: 'model error' }, billing: { credits_charged: job.position === 0 ? 20 : 0 } } };
    const credits = job.position === 0 || job.position === -1 ? 20 : 12;
    // The jump is taller (body lifted on odd frames): the shared canvas must keep the feet on one ground line.
    const tall = job.prompt.includes('jump');
    return {
      json: {
        api_job_id: id, status: 'success', billing: { credits_charged: credits },
        output: { url: `https://${CDN}/${tall ? 'jump' : 'other'}-${opts.frames}.png`, content_type: 'image/png', metadata: { output_format: 'spritesheet', frame_count: opts.frames, frame_w: opts.w, frame_h: tall ? opts.h + 6 : opts.h, width: opts.w * opts.frames, height: opts.h } },
      },
    };
  });
  m.on('GET', CDN, `/jump-${opts.frames}.png`, async () => ({ body: await sheetPng(opts.frames, opts.w, opts.h + 6, 10, 5), headers: { 'content-type': 'image/png' } }));
  m.on('GET', CDN, `/other-${opts.frames}.png`, async () => ({ body: await sheetPng(opts.frames, opts.w, opts.h, 10), headers: { 'content-type': 'image/png' } }));
  m.on('POST', PE, `${BASE}/cancel`, () => ({ json: { status: 'cancelled' } }));
  return jobs;
}

async function waitSeries(id: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = (await t.call('GET', `/api/v1/series/${id}`)).json();
    if (s.status !== 'running' && s.status !== 'finishing') return s;
    if (Date.now() > deadline) throw new Error(`series still ${s.status}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeAll(async () => {
  t = await startApp();
  mock = await startProviderMock([PE, CDN]);
  projectId = (await t.call('POST', '/api/v1/projects', { name: 'Series', artDirection: { spriteSize: { width: 16, height: 16 } } })).json().id;
  await t.call('PUT', '/api/v1/keys/pixelengine', { key: 'pe_sk_test_000000', skipValidation: true });
  const { toDataUri } = await import('../src/lib/images.js');
  const png = toDataUri(await fakeAiPng());
  const imp = async (name: string) => (await t.call('POST', '/api/v1/assets/import', { projectId, image: png, name, kind: 'character', pipeline: [{ op: 'removeBackground' }, { op: 'pixelize', width: 16, height: 16 }] })).json().id as string;
  south = await imp('Hero south');
  east = await imp('Hero east');
});

afterAll(async () => {
  await mock?.close();
  await t?.close();
});

beforeEach(() => mock.reset());

describe('animation presets', () => {
  it('lists the built-ins, keeps edits as overrides and reverts them', async () => {
    const list = (await t.call('GET', '/api/v1/animation-presets')).json().items;
    expect(list.map((p: { id: string }) => p.id)).toEqual(['idle', 'walk', 'run', 'attack', 'jump', 'hurt', 'death']);
    const edited = await t.call('PUT', '/api/v1/animation-presets/walk', { name: 'Walk', action: 'slow heavy walk cycle in place', frames: 6, fps: 8, loop: true });
    expect(edited.json()).toMatchObject({ id: 'walk', frames: 6, builtin: true, customized: true });
    expect((await t.call('GET', '/api/v1/animation-presets')).json().items.find((p: { id: string }) => p.id === 'walk')).toMatchObject({ frames: 6, action: 'slow heavy walk cycle in place' });
    await t.call('DELETE', '/api/v1/animation-presets/walk');
    expect((await t.call('GET', '/api/v1/animation-presets')).json().items.find((p: { id: string; customized?: boolean }) => p.id === 'walk')).toMatchObject({ frames: 8, builtin: true });
    const mine = await t.call('POST', '/api/v1/animation-presets', { name: 'Cast', action: 'casts a spell with both hands raised', frames: 6, fps: 10, loop: false, projectId });
    expect(mine.statusCode).toBe(201);
    expect((await t.call('GET', `/api/v1/animation-presets?projectId=${projectId}`)).json().items.at(-1)).toMatchObject({ name: 'Cast', builtin: false });
  });
});

describe('animation series', () => {
  const spec = () => ({ assetId: south, directions: { south, east }, actions: [{ presetId: 'idle' }, { presetId: 'jump' }], method: 'frames' });

  it('estimates the whole series, with Pixel Engine batch prices', async () => {
    const est = (await t.call('POST', '/api/v1/series/estimate', spec())).json();
    expect(est.items.map((i: { key: string }) => i.key)).toEqual(['idle:south', 'idle:east', 'jump:south', 'jump:east']);
    expect(est.batches).toEqual([['idle:south', 'idle:east', 'jump:south', 'jump:east']]);
    // 20 credits for the first job of the batch, 12 for the others, at $0.01.
    expect(est.total.usd).toBeCloseTo(0.56);
    expect(est.items[0].estimate.breakdown).toContain('charged even if it fails');
  });

  it('runs every animation in one batch, then puts them on one canvas with one ground line', async () => {
    peBatch(mock, { frames: 4, w: 24, h: 24 });
    const res = await t.call('POST', '/api/v1/series', spec());
    expect(res.statusCode).toBe(202);
    const s = await waitSeries(res.json().id);
    expect(s.status, JSON.stringify(s.items.map((i: { error: string }) => i.error))).toBe('succeeded');
    expect(mock.callsTo(PE, `${BASE}/animate-batch`, 'POST')).toHaveLength(1);
    const batch = mock.callsTo(PE, `${BASE}/animate-batch`, 'POST')[0].json<{ jobs: Record<string, unknown>[]; training_opt_out: boolean }>();
    expect(batch.training_opt_out).toBe(true);
    expect(batch.jobs).toHaveLength(4);
    expect(batch.jobs[0]).not.toHaveProperty('remove_background');
    expect(batch.jobs[0]).toMatchObject({ model: 'pixel-engine-v1.1', matte_color: '#FF00FF', output_format: 'spritesheet' });
    expect(s.cost.actual).toBeCloseTo(0.56);
    expect(s.canvas).toMatchObject({ width: expect.any(Number), height: expect.any(Number), groundY: expect.any(Number) });
    const { getDb } = await import('../src/db/index.js');
    const { decodeImage } = await import('../src/lib/images.js');
    const { contentBounds, crop } = await import('@sprixy/core');
    for (const it of s.items) {
      const a = (await t.call('GET', `/api/v1/assets/${it.outputAssetId}`)).json();
      expect(a.frames[0].rect).toMatchObject({ w: s.canvas.width, h: s.canvas.height });
      // Frame 0 rests on the ground line, the magenta matte is gone.
      const file = getDb().get<{ file: string }>('SELECT file FROM assets WHERE id = ?', it.outputAssetId)!;
      const { readStored } = await import('../src/lib/storage.js');
      const sheet = await decodeImage(await readStored(file.file));
      const f0 = crop(sheet, a.frames[0].rect);
      const b = contentBounds(f0)!;
      expect(b.y + b.h).toBe(s.canvas.groundY);
      expect(sheet.data.some((v: number, i: number) => i % 4 === 0 && v === 255 && sheet.data[i + 2] === 255 && sheet.data[i + 1] === 0 && sheet.data[i + 3] === 255)).toBe(false);
    }
  });

  it('retries only the failed animations', async () => {
    peBatch(mock, { frames: 4, w: 24, h: 24, fail: [2] });
    const s = await waitSeries((await t.call('POST', '/api/v1/series', spec())).json().id);
    expect(s.status).toBe('partial');
    expect(s.items.filter((i: { status: string }) => i.status === 'failed').map((i: { key: string }) => i.key)).toEqual(['jump:south']);
    mock.reset();
    peBatch(mock, { frames: 4, w: 24, h: 24 });
    const again = await t.call('POST', `/api/v1/series/${s.id}/retry`);
    expect(again.statusCode).toBe(200);
    const done = await waitSeries(s.id);
    expect(done.status).toBe('succeeded');
    expect(done.items.find((i: { key: string }) => i.key === 'jump:south')).toMatchObject({ attempts: 2, status: 'succeeded' });
    // A single animation is not batched.
    expect(mock.callsTo(PE, `${BASE}/animate-batch`, 'POST')).toHaveLength(0);
    expect(mock.callsTo(PE, `${BASE}/animate`, 'POST')).toHaveLength(1);
  });

  it('checks the budget and the daily job limit for the whole series', async () => {
    await t.call('PUT', '/api/v1/budget', { monthlyBudgetUsd: null, dailyBudgetUsd: null, maxCostPerJobUsd: null, dailyJobLimit: 3 });
    const capped = await t.call('POST', '/api/v1/series', spec());
    expect(capped.statusCode).toBe(402);
    expect(capped.json().error.message).toContain('daily limit');
    await t.call('PUT', '/api/v1/budget', { monthlyBudgetUsd: null, dailyBudgetUsd: null, maxCostPerJobUsd: null, dailyJobLimit: null });
    const over = await t.call('POST', '/api/v1/series', { ...spec(), maxCostUsd: 0.1 });
    expect(over.statusCode).toBe(402);
    expect((await t.call('GET', '/api/v1/series')).json().items).toHaveLength(2);
  });

  it('works through MCP', async () => {
    peBatch(mock, { frames: 4, w: 24, h: 24 });
    const presets = await t.mcp('sprixy_list_animation_presets');
    expect(presets.data.items.length).toBeGreaterThanOrEqual(7);
    const est = await t.mcp('sprixy_estimate_series', { assetId: south, actions: [{ presetId: 'idle' }], directions: { south, east } });
    expect(est.data.total.usd).toBeCloseTo(0.32);
    const r = await t.mcp('sprixy_animate_series', { assetId: south, actions: [{ presetId: 'idle' }], directions: { south, east } });
    expect(r.isError, JSON.stringify(r.data)).toBeFalsy();
    expect(r.data).toMatchObject({ status: 'succeeded', items: [{ key: 'idle:south', status: 'succeeded' }, { key: 'idle:east', status: 'succeeded' }] });
  });
});
