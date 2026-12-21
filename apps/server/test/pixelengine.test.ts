import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { prepareEnv, startApp, fakeAiPng, type TestApp } from './helpers/app.js';
import { startProviderMock, type ProviderMock, type MockRequest } from './helpers/providerHttp.js';

prepareEnv('pixelengine');

const PE = 'api.pixelengine.ai';
const CDN = 'cdn.pixelengine.test';

let t: TestApp;
let mock: ProviderMock;
let projectId = '';
let spriteId = '';
let endPoseId = '';

/** A sprite sheet of `n` frames of `w`×`h`: a small block that moves one pixel per frame. */
async function sheetPng(n: number, w: number, h: number): Promise<Buffer> {
  const { encodePng } = await import('../src/lib/images.js');
  const { createImage, setPixel } = await import('@sprixy/core');
  const img = createImage(w * n, h, [0, 0, 0, 0]);
  for (let i = 0; i < n; i++) for (let y = 6; y < 18; y++) for (let x = 8 + (i % 3); x < 14 + (i % 3); x++) setPixel(img, i * w + x, y, [40, 90, 200, 255]);
  return encodePng(img);
}

/** Pixel Engine job API: submit (idempotent), poll, download. */
function peJobs(m: ProviderMock, opts: { frames: number; w: number; h: number; path?: string; statuses?: string[] }) {
  const byKey = new Map<string, string>();
  const statuses = [...(opts.statuses ?? ['pending', 'success'])];
  let n = 0;
  m.on('POST', PE, `/functions/v1${opts.path ?? '/animate'}`, (r) => {
    const key = String(r.headers['idempotency-key'] ?? '');
    const replayed = byKey.has(key);
    if (!replayed) byKey.set(key, `00000000-0000-4000-8000-00000000000${++n}`);
    return { json: { api_job_id: byKey.get(key), status: 'queued', error: null, ...(replayed ? { replayed: true } : {}) } };
  });
  m.on('GET', PE, '/functions/v1/jobs', async (r) => {
    const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
    if (status !== 'success') return { json: { api_job_id: r.query.get('id'), status, progress: 0.5, billing: { credits_held: 20, credits_charged: null, hold_status: 'open' } } };
    return {
      json: {
        api_job_id: r.query.get('id'), status: 'success', progress: 1,
        billing: { credits_held: 20, credits_charged: 20, hold_status: 'captured' },
        output: { url: `https://${CDN}/out/sheet.png?token=signed`, content_type: 'image/png', metadata: { width: opts.w * opts.frames, height: opts.h, output_format: 'spritesheet', frame_count: opts.frames, frame_w: opts.w, frame_h: opts.h } },
        error: null,
      },
    };
  });
  m.on('GET', CDN, '/out/sheet.png', async () => ({ body: await sheetPng(opts.frames, opts.w, opts.h), headers: { 'content-type': 'image/png' } }));
  m.on('POST', PE, '/functions/v1/cancel', (r) => ({ json: { api_job_id: r.json<{ api_job_id: string }>().api_job_id, status: 'cancelled' } }));
  m.on('GET', PE, '/functions/v1/balance', () => ({ json: { monthly_balance: 100, purchased_balance: 400, total_balance: 500, reserved: 20, available: 480 } }));
}

beforeAll(async () => {
  t = await startApp();
  mock = await startProviderMock([PE, CDN, 'queue.fal.run', 'api.fal.ai', 'rest.fal.ai']);
  projectId = (await t.call('POST', '/api/v1/projects', { name: 'PE', artDirection: { spriteSize: { width: 16, height: 16 } } })).json().id;
  const { toDataUri } = await import('../src/lib/images.js');
  const png = await fakeAiPng();
  const imp = (name: string) => t.call('POST', '/api/v1/assets/import', { projectId, image: toDataUri(png), name, kind: 'character', pipeline: [{ op: 'removeBackground' }, { op: 'pixelize', width: 16, height: 16 }] });
  spriteId = (await imp('Hero')).json().id;
  endPoseId = (await imp('Hero end pose')).json().id;
});

afterAll(async () => {
  await mock?.close();
  await t?.close();
});

beforeEach(() => mock.reset());

describe('Pixel Engine provider', () => {
  it('validates the key with /balance and shows credits converted to dollars', async () => {
    peJobs(mock, { frames: 8, w: 24, h: 24 });
    const saved = await t.call('PUT', '/api/v1/keys/pixelengine', { key: 'pe_sk_test_000000' });
    expect(saved.statusCode, JSON.stringify(saved.json())).toBe(200);
    expect(saved.json()).toMatchObject({ status: 'valid', info: { availableCredits: 480 } });
    expect(mock.callsTo(PE, '/functions/v1/balance')[0].headers.authorization).toBe('Bearer pe_sk_test_000000');
    const p = (await t.call('GET', '/api/v1/providers')).json().items.find((x: { id: string }) => x.id === 'pixelengine');
    expect(p).toMatchObject({ configured: true, keyHint: 'pe_sk_…', credits: { defaultUsdPerCredit: 0.01, usdPerCredit: 0.01 } });
    const bal = (await t.call('GET', '/api/v1/providers/balance?fresh=true')).json().items.find((b: { provider: string }) => b.provider === 'pixelengine');
    expect(bal).toMatchObject({ status: 'ok', balanceUsd: 4.8, detail: '480 credits' });
  });

  it('estimates in credits with the configured dollar rate', async () => {
    const spec = { task: 'animate', assetId: spriteId, action: 'walk cycle', method: 'frames', frames: 8 };
    expect((await t.call('POST', '/api/v1/generations/estimate', spec)).json()).toMatchObject({ model: { id: 'pixelengine:pixel-engine-v1.1' }, estimate: { usd: 0.2, source: 'catalog' } });
    const s = await t.call('PUT', '/api/v1/providers/pixelengine/settings', { usdPerCredit: 0.005 });
    expect(s.json()).toMatchObject({ usdPerCredit: 0.005, defaultUsdPerCredit: 0.01 });
    expect((await t.call('POST', '/api/v1/generations/estimate', spec)).json().estimate.usd).toBeCloseTo(0.1);
    expect((await t.call('PUT', '/api/v1/providers/fal/settings', { usdPerCredit: 0.01 })).statusCode).toBe(400);
  });

  it('animates a sprite: idempotent submit, training opt-out, frames sliced and palette-locked', async () => {
    peJobs(mock, { frames: 8, w: 24, h: 24 });
    const res = await t.call('POST', '/api/v1/generations', { task: 'animate', assetId: spriteId, action: 'walk cycle', method: 'frames', frames: 7, fps: 8 });
    expect(res.statusCode).toBe(202);
    const g = await t.waitJob(res.json().id);
    expect(g.status, String(g.error)).toBe('succeeded');
    expect(g.warnings).toContain('Pixel Engine v1.1 draws 8 frames (you asked 7)');
    const submit = mock.callsTo(PE, '/functions/v1/animate', 'POST')[0];
    expect(submit.headers.authorization).toBe('Bearer pe_sk_test_000000');
    expect(String(submit.headers['idempotency-key'])).toMatch(/^sprixy-/);
    const body = submit.json<Record<string, unknown>>();
    expect(body).toMatchObject({ model: 'pixel-engine-v1.1', output_frames: 8, output_format: 'spritesheet', remove_background: true, training_opt_out: true });
    expect(String(body.image)).toMatch(/^data:image\/png;base64,/);
    expect(body).not.toHaveProperty('render_mode');
    const asset = (await t.call('GET', `/api/v1/assets/${(g.outputAssetIds as string[])[0]}`)).json();
    expect(asset.frames).toHaveLength(8);
    expect(asset.meta).toMatchObject({ method: 'frames', modelId: 'pixelengine:pixel-engine-v1.1' });
    // 20 credits charged × 0.005 $ (rate set above)
    expect(g).toMatchObject({ actualCost: 0.1, costSource: 'provider' });
  });

  it('sends render_mode for v1.5 and refuses a video model for the frames method', async () => {
    peJobs(mock, { frames: 5, w: 24, h: 24 });
    const g = await t.waitJob((await t.call('POST', '/api/v1/generations', { task: 'animate', assetId: spriteId, action: 'idle', method: 'frames', frames: 5, modelId: 'pixelengine:pixel-engine-v1.5' })).json().id);
    expect(g.status, String(g.error)).toBe('succeeded');
    expect(mock.callsTo(PE, '/functions/v1/animate', 'POST')[0].json()).toMatchObject({ model: 'pixel-engine-v1.5', render_mode: 'pixel', output_frames: 5 });
    const wrong = await t.call('POST', '/api/v1/generations/estimate', { task: 'animate', assetId: spriteId, action: 'idle', method: 'frames', modelId: 'fal:wan-2.2-i2v' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.message).toContain('video');
  });

  it('draws in-between frames from a start and an end pose (keyframes)', async () => {
    peJobs(mock, { frames: 6, w: 24, h: 24, path: '/keyframes' });
    const g = await t.waitJob((await t.call('POST', '/api/v1/generations', { task: 'animate', assetId: spriteId, endAssetId: endPoseId, action: 'raise the sword', method: 'frames', frames: 6 })).json().id);
    expect(g.status, String(g.error)).toBe('succeeded');
    expect(g.modelId).toBe('pixelengine:keyframes');
    const body = mock.callsTo(PE, '/functions/v1/keyframes', 'POST')[0].json<{ frames: { index: number; image: string }[] } & Record<string, unknown>>();
    expect(body).toMatchObject({ render_mode: 'pixel', total_frames: 6, output_format: 'spritesheet', training_opt_out: true });
    expect(body.frames.map((f) => f.index)).toEqual([0, 5]);
  });

  it('resumes after a restart with the same idempotency key (no second charge) and cancels upstream', async () => {
    peJobs(mock, { frames: 8, w: 24, h: 24 });
    const { getDb } = await import('../src/db/index.js');
    const { recoverJobs } = await import('../src/services/jobs.js');
    const spec = { task: 'animate', assetId: spriteId, action: 'jump', method: 'frames', frames: 8, fps: 10, lockPalette: true };
    // The server stopped after saving the key but before Pixel Engine answered.
    const handle = { provider: 'pixelengine', call: 0, handle: { requestId: '', endpoint: 'animate', extra: { idempotencyKey: 'sprixy-crash-key' } } };
    getDb().run(
      `INSERT INTO generations (id,user_id,project_id,task,kind,model_id,provider,endpoint,prompt,params_json,status,estimated_cost,created_at,provider_handle_json)
       VALUES ('gen_pe_restart',?,?,'animate','animation','pixelengine:pixel-engine-v1.1','pixelengine','animate','jump',?,'running',0.1,?,?)`,
      t.userId, projectId, JSON.stringify(spec), Date.now(), JSON.stringify(handle),
    );
    await recoverJobs(() => undefined);
    const g = await t.waitJob('gen_pe_restart');
    expect(g.status, String(g.error)).toBe('succeeded');
    const submits = mock.callsTo(PE, '/functions/v1/animate', 'POST');
    expect(submits.map((s: MockRequest) => s.headers['idempotency-key'])).toEqual(['sprixy-crash-key']);

    mock.reset();
    peJobs(mock, { frames: 8, w: 24, h: 24, statuses: ['pending'] });
    const run = await t.call('POST', '/api/v1/generations', { task: 'animate', assetId: spriteId, action: 'run', method: 'frames', frames: 8 });
    for (let i = 0; i < 300 && !mock.callsTo(PE, '/functions/v1/jobs').length; i++) await new Promise((r) => setTimeout(r, 5));
    await t.call('POST', `/api/v1/generations/${run.json().id}/cancel`);
    expect(mock.callsTo(PE, '/functions/v1/cancel', 'POST')[0].json()).toEqual({ api_job_id: '00000000-0000-4000-8000-000000000001' });
  });

  it('generates native pixel art with pe_image_v1 at the target size', async () => {
    mock.on('POST', PE, '/functions/v1/generate-image', () => ({ json: { api_job_id: '00000000-0000-4000-8000-0000000000aa', status: 'queued', error: null } }));
    mock.on('GET', PE, '/functions/v1/jobs', () => ({ json: { api_job_id: 'x', status: 'success', billing: { credits_charged: 6 }, output: { url: `https://${CDN}/img.png`, content_type: 'image/png', metadata: { width: 16, height: 16 } } } }));
    const png = await fakeAiPng();
    mock.on('GET', CDN, '/img.png', () => ({ body: png, headers: { 'content-type': 'image/png' } }));
    const g = await t.waitJob((await t.call('POST', '/api/v1/generations', { task: 'generate', projectId, kind: 'character', prompt: 'a goblin', modelId: 'pixelengine:pe-image-v1' })).json().id);
    expect(g.status, String(g.error)).toBe('succeeded');
    expect(mock.callsTo(PE, '/functions/v1/generate-image', 'POST')[0].json()).toMatchObject({ model: 'pe_image_v1', width: 16, height: 16, remove_background: true, training_opt_out: true });
    expect(g.actualCost).toBeCloseTo(0.03);
  });
});

describe('frame canvas rules', () => {
  it('keeps native sizes, aspect ratios and frame counts within the model limits', async () => {
    const { frameCanvas, framesFor, nativeSize } = await import('../src/services/jobs.js');
    const v11 = { output: 'sheet' as const, min: 2, max: 16, even: true, maxSide: 256, nativePixels: true };
    expect(frameCanvas(32, 32, v11)).toEqual({ padW: 48, padH: 48, scale: 1 });
    expect(frameCanvas(64, 16, v11)).toEqual({ padW: 96, padH: 48, scale: 1 });
    expect(frameCanvas(200, 200, v11)).toEqual({ padW: 200, padH: 200, scale: 1 });
    expect(() => frameCanvas(300, 300, v11)).toThrow(/256/);
    const fe = { output: 'sheet' as const, min: 2, max: 24, even: true, minSide: 256, maxSide: 2048, nativePixels: false };
    expect(frameCanvas(32, 32, fe)).toEqual({ padW: 48, padH: 48, scale: 6 });
    expect(framesFor(v11, 7)).toBe(8);
    expect(framesFor(v11, 17)).toBe(16);
    expect(framesFor({ ...v11, even: false, min: 3 }, 2)).toBe(3);
    expect(nativeSize({ width: 32, height: 32 }, { min: 16, max: 128 })).toEqual({ width: 32, height: 32 });
    expect(nativeSize({ width: 256, height: 128 }, { min: 16, max: 128 })).toEqual({ width: 128, height: 64 });
    expect(nativeSize({ width: 8, height: 8 }, { min: 16, max: 128 })).toEqual({ width: 16, height: 16 });
  });
});

describe('Pixel Engine through MCP', () => {
  it('animates with the frames method and returns the frames', async () => {
    peJobs(mock, { frames: 4, w: 24, h: 24 });
    const r = await t.mcp('sprixy_animate_asset', { assetId: spriteId, action: 'idle breathing', method: 'frames', frames: 4 });
    expect(r.isError, JSON.stringify(r.data)).toBeFalsy();
    expect(r.data).toMatchObject({ status: 'succeeded', assets: [{ kind: 'animation', frames: 4 }] });
    expect(r.content.some((c) => c.type === 'image')).toBe(true);
  });
});
