import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { prepareEnv, startApp, fakeAiPng, type TestApp } from './helpers/app.js';
import { startProviderMock, type ProviderMock } from './helpers/providerHttp.js';

prepareEnv('providers');

const FAL_HOSTS = ['queue.fal.run', 'api.fal.ai', 'rest.fal.ai', 'v3.fal.media', 'evil.example'];

let t: TestApp;
let mock: ProviderMock;
let projectId = '';
let png: Buffer;

/** fal queue for one endpoint: submit → status (scripted) → result → image download. */
function falQueue(m: ProviderMock, endpoint: string, opts: { statuses?: string[]; statusUrl?: string; requestId?: string } = {}) {
  const app = endpoint.split('/').slice(0, 2).join('/');
  const id = opts.requestId ?? 'req-1';
  const statuses = [...(opts.statuses ?? ['IN_QUEUE', 'COMPLETED'])];
  m.on('POST', 'queue.fal.run', `/${endpoint}`, () => ({
    json: {
      status: 'IN_QUEUE', request_id: id,
      status_url: opts.statusUrl ?? `https://queue.fal.run/${app}/requests/${id}/status`,
      response_url: `https://queue.fal.run/${app}/requests/${id}`,
      cancel_url: `https://queue.fal.run/${app}/requests/${id}/cancel`,
    },
  }));
  m.on('GET', 'queue.fal.run', `/${app}/requests/${id}/status`, () => ({ json: { status: statuses.length > 1 ? statuses.shift() : statuses[0], queue_position: 0 } }));
  m.on('GET', 'queue.fal.run', `/${app}/requests/${id}`, () => ({ json: { images: [{ url: 'https://v3.fal.media/files/out.png' }], seed: 42 } }));
  m.on('PUT', 'queue.fal.run', `/${app}/requests/${id}/cancel`, () => ({ status: 202, json: { status: 'CANCELLATION_REQUESTED' } }));
  m.on('GET', 'v3.fal.media', '/files/out.png', () => ({ body: png, headers: { 'content-type': 'image/png' } }));
  m.on('POST', 'rest.fal.ai', '/storage/upload/initiate', () => ({ status: 500, json: { error: 'no storage in tests' } }));
  m.on('GET', 'api.fal.ai', '/v1/models/pricing', (r) => ({ json: { prices: [{ endpoint_id: r.query.get('endpoint_id'), unit_price: 0.005, unit: 'megapixels', currency: 'USD' }], next_cursor: null, has_more: false } }));
}

beforeAll(async () => {
  t = await startApp();
  png = await fakeAiPng();
  mock = await startProviderMock(FAL_HOSTS);
  projectId = (await t.call('POST', '/api/v1/projects', { name: 'Providers', artDirection: { spriteSize: { width: 16, height: 16 } } })).json().id;
  const key = await t.call('PUT', '/api/v1/keys/fal', { key: 'fal-test-key-0000', skipValidation: true });
  expect(key.statusCode).toBe(200);
});

afterAll(async () => {
  await mock?.close();
  await t?.close();
});

beforeEach(() => mock.reset());

describe('provider registry', () => {
  it('describes every provider from the server (no list in the web app)', async () => {
    const items = (await t.call('GET', '/api/v1/providers')).json().items as { id: string; description: string; configured: boolean; supportsBalance: boolean; billingKeyHelp: string | null }[];
    const { PROVIDER_IDS } = await import('../src/providers/types.js');
    expect(items.map((p) => p.id)).toEqual([...PROVIDER_IDS]);
    for (const p of items) expect(p.description.length).toBeGreaterThan(20);
    expect(items.find((p) => p.id === 'fal')).toMatchObject({ configured: true, supportsBalance: true });
    expect(items.find((p) => p.id === 'fal')!.billingKeyHelp).toContain('ADMIN');
  });

  it('rejects an unknown provider id in key routes', async () => {
    expect((await t.call('PUT', '/api/v1/keys/nope', { key: 'whatever-key' })).statusCode).toBe(400);
  });
});

describe('fal jobs over HTTP', () => {
  it('runs a job and stores the full handle, cancel URL included', async () => {
    falQueue(mock, 'fal-ai/z-image/turbo');
    const res = await t.call('POST', '/api/v1/generations', { task: 'generate', projectId, kind: 'sprite', prompt: 'a coin', modelId: 'fal:z-image-turbo' });
    expect(res.statusCode).toBe(202);
    const g = await t.waitJob(res.json().id);
    expect(g.status, String(g.error)).toBe('succeeded');
    expect(mock.unmatched.filter((c) => c.host !== 'rest.fal.ai')).toEqual([]);
    const submit = mock.callsTo('queue.fal.run', '/fal-ai/z-image/turbo', 'POST')[0];
    expect(submit.headers.authorization).toBe('Key fal-test-key-0000');
    expect(submit.json()).toMatchObject({ prompt: expect.stringContaining('a coin'), num_images: 1 });
    const { getDb } = await import('../src/db/index.js');
    const row = getDb().get<{ provider_handle_json: string }>('SELECT provider_handle_json FROM generations WHERE id = ?', res.json().id)!;
    expect(JSON.parse(row.provider_handle_json)).toMatchObject({ provider: 'fal', call: 0, handle: { requestId: 'req-1', cancelUrl: 'https://queue.fal.run/fal-ai/z-image/requests/req-1/cancel' } });
  });

  it('cancels through the adapter (PUT on the cancel URL)', async () => {
    falQueue(mock, 'fal-ai/z-image/turbo', { statuses: ['IN_PROGRESS'] });
    const res = await t.call('POST', '/api/v1/generations', { task: 'generate', projectId, kind: 'sprite', prompt: 'a shield', modelId: 'fal:z-image-turbo' });
    const id = res.json().id;
    for (let i = 0; i < 200 && !mock.callsTo('queue.fal.run', /\/status$/).length; i++) await new Promise((r) => setTimeout(r, 5));
    const c = await t.call('POST', `/api/v1/generations/${id}/cancel`);
    expect(c.json().status).toBe('canceled');
    expect(mock.callsTo('queue.fal.run', '/fal-ai/z-image/requests/req-1/cancel', 'PUT')).toHaveLength(1);
    const g = await t.waitJob(id);
    expect(g.status).toBe('canceled');
  });

  it('never follows a status URL outside fal queue hosts', async () => {
    falQueue(mock, 'fal-ai/z-image/turbo', { statusUrl: 'https://evil.example/steal' });
    const res = await t.call('POST', '/api/v1/generations', { task: 'generate', projectId, kind: 'sprite', prompt: 'a gem', modelId: 'fal:z-image-turbo' });
    const g = await t.waitJob(res.json().id);
    expect(g.status).toBe('succeeded');
    expect(mock.callsTo('evil.example')).toHaveLength(0);
    expect(mock.callsTo('queue.fal.run', /\/status$/).length).toBeGreaterThan(0);
  });

  it('resumes a submitted job after a restart without submitting it again', async () => {
    falQueue(mock, 'fal-ai/z-image/turbo', { requestId: 'req-restart' });
    const { getDb } = await import('../src/db/index.js');
    const { recoverJobs } = await import('../src/services/jobs.js');
    const spec = { task: 'generate', projectId, kind: 'sprite', prompt: 'a key', modelId: 'fal:z-image-turbo', count: 1 };
    const handle = { provider: 'fal', call: 0, handle: { requestId: 'req-restart', endpoint: 'fal-ai/z-image/turbo', statusUrl: 'https://queue.fal.run/fal-ai/z-image/requests/req-restart/status', responseUrl: 'https://queue.fal.run/fal-ai/z-image/requests/req-restart' } };
    getDb().run(
      `INSERT INTO generations (id,user_id,project_id,task,kind,model_id,provider,endpoint,prompt,params_json,status,estimated_cost,created_at,provider_handle_json)
       VALUES ('gen_restart',?,?,'generate','sprite','fal:z-image-turbo','fal','fal-ai/z-image/turbo','a key',?,'running',0.001,?,?)`,
      t.userId, projectId, JSON.stringify(spec), Date.now(), JSON.stringify(handle),
    );
    const logs: string[] = [];
    await recoverJobs((m) => logs.push(m));
    const g = await t.waitJob('gen_restart');
    expect(g.status, String(g.error)).toBe('succeeded');
    expect(logs).toEqual(['Resuming generation gen_restart']);
    expect(mock.callsTo('queue.fal.run', '/fal-ai/z-image/turbo', 'POST')).toHaveLength(0);
  });

  it('marks interrupted jobs without a resumable handle as failed', async () => {
    const { getDb } = await import('../src/db/index.js');
    const { recoverJobs } = await import('../src/services/jobs.js');
    getDb().run(
      `INSERT INTO generations (id,user_id,project_id,task,model_id,provider,params_json,status,created_at) VALUES ('gen_lost',?,?,'generate','openrouter:x','openrouter','{}','running',?)`,
      t.userId, projectId, Date.now(),
    );
    await recoverJobs(() => undefined);
    expect((await t.call('GET', '/api/v1/generations/gen_lost')).json()).toMatchObject({ status: 'failed', error: 'Interrupted by a server restart' });
  });
});

describe('models added by id (fal.ai)', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const pathMod = require('node:path') as typeof import('node:path');
  const fixtureModel = (file: string, override: Record<string, unknown> = {}) => ({ ...JSON.parse(readFileSync(pathMod.join(__dirname, 'fixtures/fal', `${file}.json`), 'utf8')), ...override });

  /** fal Platform API: model lookup (with OpenAPI), search, price, estimate. */
  function falPlatform(m: ProviderMock, models: Record<string, ReturnType<typeof fixtureModel>>, opts: { unit?: string; estimate?: string | null } = {}) {
    m.on('GET', 'api.fal.ai', '/v1/models', (r) => {
      const id = r.query.get('endpoint_id');
      if (id) return models[id] ? { json: { models: [models[id]], next_cursor: null, has_more: false } } : { status: 404, json: { error: { type: 'not_found', message: 'Endpoint(s) not found' } } };
      const q = (r.query.get('q') ?? '').toLowerCase();
      const items = Object.values(models).filter((x) => x.endpoint_id.includes(q)).map(({ openapi: _o, ...rest }) => rest);
      return { json: { models: items, next_cursor: null, has_more: false } };
    });
    m.on('GET', 'api.fal.ai', '/v1/models/pricing', (r) => ({ json: { prices: [{ endpoint_id: r.query.get('endpoint_id'), unit_price: (opts.unit ?? 'image') === 'image' ? 0.039 : 0.0004, unit: opts.unit ?? 'image', currency: 'USD' }], next_cursor: null, has_more: false } }));
    m.on('POST', 'api.fal.ai', '/v1/models/pricing/estimate', () => ({ json: opts.estimate === null ? { currency: 'USD', status: 'partial', confidence: 'unavailable', cost_total: null } : { currency: 'USD', status: 'complete', confidence: 'approximate', cost_total: opts.estimate ?? '0.012000000' } }));
  }

  let assetId = '';

  it('searches the provider catalog and adds an edit model, ready at once', async () => {
    falPlatform(mock, { 'fal-ai/nano-banana/edit': fixtureModel('fal-ai_nano-banana_edit') });
    const found = await t.call('GET', '/api/v1/providers/fal/models/search?q=banana');
    expect(found.statusCode).toBe(200);
    expect(found.json().items).toEqual([expect.objectContaining({ endpoint: 'fal-ai/nano-banana/edit', added: false })]);

    const added = await t.call('POST', '/api/v1/models/custom', { provider: 'fal', endpoint: 'fal-ai/nano-banana/edit' });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({ status: 'ready', capabilities: ['edit'], modelId: 'fal:custom/fal-ai/nano-banana/edit', price: { unit: 'image', usd: 0.039 } });
    const edit = (await t.call('GET', '/api/v1/models?capability=edit')).json().items;
    expect(edit.find((m: { id: string }) => m.id === 'fal:custom/fal-ai/nano-banana/edit')).toMatchObject({ custom: true, available: true, pricing: { unit: 'image', usd: 0.039 } });
    expect((await t.call('GET', '/api/v1/providers/fal/models/search?q=banana')).json().items[0].added).toBe(true);
  });

  it('runs a job with the added model, its parameters mapped from the schema', async () => {
    const { toDataUri } = await import('../src/lib/images.js');
    assetId = (await t.call('POST', '/api/v1/assets/import', { projectId, image: toDataUri(png), name: 'Hero', kind: 'character', pipeline: [{ op: 'removeBackground' }, { op: 'pixelize', width: 16, height: 16 }] })).json().id;
    falPlatform(mock, { 'fal-ai/nano-banana/edit': fixtureModel('fal-ai_nano-banana_edit') });
    falQueue(mock, 'fal-ai/nano-banana/edit');
    const est = await t.call('POST', '/api/v1/generations/estimate', { task: 'variant', assetId, prompt: 'red armor', modelId: 'fal:custom/fal-ai/nano-banana/edit' });
    expect(est.json()).toMatchObject({ needsCostCap: false, estimate: { usd: 0.039, source: 'live' } });
    const job = await t.call('POST', '/api/v1/generations', { task: 'variant', assetId, prompt: 'red armor', modelId: 'fal:custom/fal-ai/nano-banana/edit' });
    expect(job.statusCode).toBe(202);
    const g = await t.waitJob(job.json().id);
    expect(g.status, String(g.error)).toBe('succeeded');
    const body = mock.callsTo('queue.fal.run', '/fal-ai/nano-banana/edit', 'POST')[0].json<Record<string, unknown>>();
    expect(body).toMatchObject({ output_format: 'png', num_images: 1 });
    expect((body.image_urls as string[])[0]).toMatch(/^data:image\/png;base64,/);
    expect(typeof body.prompt).toBe('string');
    expect(body).not.toHaveProperty('strength');
    expect(g.actualCost).toBeCloseTo(0.039);
  });

  it('refuses invalid, unknown and incompatible models without storing them', async () => {
    const t2v = fixtureModel('fal-ai_wan_v2.2-a14b_image-to-video', { endpoint_id: 'x/text-to-video' });
    const paths = t2v.openapi.paths as Record<string, { post?: { requestBody: { content: { 'application/json': { schema: { $ref: string } } } } } }>;
    const ref = Object.values(paths).find((p) => p.post)!.post!.requestBody.content['application/json'].schema.$ref.split('/').pop()!;
    const schema = t2v.openapi.components.schemas[ref];
    schema.required = ['prompt'];
    delete schema.properties.image_url;
    falPlatform(mock, { 'x/text-to-video': t2v });
    expect((await t.call('POST', '/api/v1/models/custom', { provider: 'fal', endpoint: 'https://evil.example/x' })).json().error.code).toBe('INVALID_MODEL_ID');
    expect((await t.call('POST', '/api/v1/models/custom', { provider: 'fal', endpoint: 'fal-ai/../../admin' })).json().error.code).toBe('INVALID_MODEL_ID');
    const missing = await t.call('POST', '/api/v1/models/custom', { provider: 'fal', endpoint: 'fal-ai/does-not-exist' });
    expect(missing.statusCode).toBe(404);
    const bad = await t.call('POST', '/api/v1/models/custom', { provider: 'fal', endpoint: 'x/text-to-video' });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.message).toContain('Text-to-video');
    expect(mock.callsTo('evil.example')).toHaveLength(0);
    const list = (await t.call('GET', '/api/v1/models/custom')).json().items.map((m: { endpoint: string }) => m.endpoint);
    expect(list).toEqual(['fal-ai/nano-banana/edit']);
  });

  it('waits for confirmation when the task is ambiguous', async () => {
    falPlatform(mock, { 'someone/upscaler': fixtureModel('fal-ai_birefnet_v2', { endpoint_id: 'someone/upscaler', metadata: { display_name: 'Upscaler', category: 'image-to-image', tags: [] } }) });
    const added = (await t.call('POST', '/api/v1/models/custom', { provider: 'fal', endpoint: 'someone/upscaler' })).json();
    expect(added).toMatchObject({ status: 'needs_confirmation', capabilities: [], choices: [{ key: 'capability', options: ['removeBg'] }] });
    const models = (await t.call('GET', '/api/v1/models')).json().items.map((m: { id: string }) => m.id);
    expect(models).not.toContain('fal:custom/someone/upscaler');
    const confirmed = await t.call('PATCH', `/api/v1/models/custom/${added.id}`, { choices: { capability: 'removeBg' } });
    expect(confirmed.json()).toMatchObject({ status: 'ready', capabilities: ['removeBg'], choices: [] });
    expect((await t.call('GET', '/api/v1/models?capability=removeBg')).json().items.map((m: { id: string }) => m.id)).toContain('fal:custom/someone/upscaler');
    expect((await t.call('DELETE', `/api/v1/models/custom/${added.id}`)).json()).toEqual({ ok: true });
  });

  it('asks for a cost ceiling when the price is unknown, and counts it against the budgets', async () => {
    falPlatform(mock, { 'fal-ai/flux-2/klein/9b/edit': fixtureModel('fal-ai_flux-2_klein_9b_edit') }, { unit: 'gpu seconds', estimate: null });
    await t.call('POST', '/api/v1/models/custom', { provider: 'fal', endpoint: 'fal-ai/flux-2/klein/9b/edit' });
    falQueue(mock, 'fal-ai/flux-2/klein/9b/edit');
    const spec = { task: 'variant', assetId, prompt: 'blue cape', modelId: 'fal:custom/fal-ai/flux-2/klein/9b/edit' };
    expect((await t.call('POST', '/api/v1/generations/estimate', spec)).json()).toMatchObject({ needsCostCap: true, estimate: { usd: null, source: 'unknown' } });
    const refused = await t.call('POST', '/api/v1/generations', spec);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('COST_UNKNOWN');

    await t.call('PUT', '/api/v1/budget', { monthlyBudgetUsd: null, dailyBudgetUsd: null, maxCostPerJobUsd: 0.01, dailyJobLimit: null });
    const overBudget = await t.call('POST', '/api/v1/generations', { ...spec, maxCostUsd: 0.05 });
    expect(overBudget.statusCode).toBe(402);
    await t.call('PUT', '/api/v1/budget', { monthlyBudgetUsd: null, dailyBudgetUsd: null, maxCostPerJobUsd: null, dailyJobLimit: null });

    const ok = await t.call('POST', '/api/v1/generations', { ...spec, maxCostUsd: 0.05 });
    expect(ok.statusCode).toBe(202);
    expect(ok.json()).toMatchObject({ estimatedCost: 0.05, costSource: 'ceiling' });
    const g = await t.waitJob(ok.json().id);
    expect(g).toMatchObject({ status: 'succeeded', actualCost: 0.05, costSource: 'ceiling' });
  });

  it('uses the provider estimate when the unit cannot be computed, and refuses a job above maxCostUsd', async () => {
    falPlatform(mock, { 'fal-ai/flux-2/klein/9b/edit': fixtureModel('fal-ai_flux-2_klein_9b_edit') }, { unit: 'gpu seconds', estimate: '0.012000000' });
    const spec = { task: 'variant', assetId, prompt: 'gold crown', modelId: 'fal:custom/fal-ai/flux-2/klein/9b/edit' };
    expect((await t.call('POST', '/api/v1/generations/estimate', spec)).json()).toMatchObject({ needsCostCap: false, estimate: { usd: 0.012, source: 'live' } });
    const capped = await t.call('POST', '/api/v1/generations', { ...spec, maxCostUsd: 0.005 });
    expect(capped.statusCode).toBe(402);
    expect(capped.json().error.message).toContain('maxCostUsd');
  });
});

describe('MCP tools for added models', () => {
  it('lists, adds and configures models through MCP', async () => {
    const listed = await t.mcp('sprixy_list_added_models');
    expect(listed.data.items.map((m: { endpoint: string }) => m.endpoint)).toContain('fal-ai/nano-banana/edit');
    const models = await t.mcp('sprixy_list_models', { capability: 'edit' });
    expect(models.data.items).toContainEqual(expect.objectContaining({ id: 'fal:custom/fal-ai/nano-banana/edit', custom: true }));
    const bad = await t.mcp('sprixy_add_model', { provider: 'fal', endpoint: 'not a model id' });
    expect(bad.isError).toBe(true);
    expect(String(bad.data)).toContain('INVALID_MODEL_ID');
  });
});

describe('fal catalog with a rejected key', () => {
  it('still searches and adds models (the catalog is public)', async () => {
    const { readFileSync } = await import('node:fs');
    const pathMod = await import('node:path');
    const fx = JSON.parse(readFileSync(pathMod.join(__dirname, 'fixtures/fal', 'fal-ai_z-image_turbo.json'), 'utf8'));
    mock.on('GET', 'api.fal.ai', '/v1/models', (r) => (r.headers.authorization
      ? { status: 401, json: { error: { type: 'authorization_error', message: 'Invalid API key' } } }
      : { json: { models: [{ ...fx, endpoint_id: 'someone/zimage-copy' }], next_cursor: null, has_more: false } }));
    mock.on('GET', 'api.fal.ai', '/v1/models/pricing', () => ({ status: 401, json: { error: { message: 'Invalid API key' } } }));
    expect((await t.call('GET', '/api/v1/providers/fal/models/search?q=zimage')).json().items).toHaveLength(1);
    const added = await t.call('POST', '/api/v1/models/custom', { provider: 'fal', endpoint: 'someone/zimage-copy' });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({ status: 'ready', capabilities: ['txt2img'], price: null });
  });
});
