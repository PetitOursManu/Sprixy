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
    expect(items.map((p) => p.id)).toEqual(['fal', 'openrouter']);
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
