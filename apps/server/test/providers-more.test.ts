import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { prepareEnv, startApp, fakeAiPng, type TestApp } from './helpers/app.js';
import { startProviderMock, type ProviderMock } from './helpers/providerHttp.js';

prepareEnv('providers-more');

const REP = 'api.replicate.com';
const DELIVERY = 'pbxt.replicate.delivery';
const COMFY = 'comfy.test';

let t: TestApp;
let mock: ProviderMock;
let projectId = '';
let spriteId = '';
let png: Buffer;

/** Replicate-style OpenAPI schema (Input / Output under components.schemas, enums behind allOf refs). */
function replicateModel(owner: string, name: string, opts: { official?: boolean; image?: boolean } = {}) {
  const input = {
    type: 'object', required: ['prompt', ...(opts.image ? ['input_image'] : [])],
    properties: {
      prompt: { type: 'string' },
      ...(opts.image ? { input_image: { type: 'string', format: 'uri' } } : {}),
      aspect_ratio: { allOf: [{ $ref: '#/components/schemas/aspect_ratio' }], default: '1:1' },
      num_outputs: { type: 'integer', minimum: 1, maximum: 4, default: 1 },
      output_format: { allOf: [{ $ref: '#/components/schemas/output_format' }], default: 'webp' },
      seed: { type: 'integer' },
    },
  };
  return {
    owner, name, description: 'test model', visibility: 'public', is_official: !!opts.official, run_count: 1, cover_image_url: null,
    latest_version: {
      id: 'a'.repeat(64),
      openapi_schema: {
        openapi: '3.0.2',
        components: {
          schemas: {
            Input: input,
            Output: { type: 'array', items: { type: 'string', format: 'uri' } },
            aspect_ratio: { type: 'string', enum: ['1:1', '16:9', '2:3', '3:2', '9:16'] },
            output_format: { type: 'string', enum: ['webp', 'jpg', 'png'] },
          },
        },
      },
    },
  };
}

function replicateApi(m: ProviderMock, models: Record<string, ReturnType<typeof replicateModel>>, statuses = ['processing', 'succeeded']) {
  const queue = [...statuses];
  m.on('GET', REP, '/v1/hardware', (r) => (r.headers.authorization === 'Bearer r8_test_token_000' ? { json: [{ name: 'CPU', sku: 'cpu' }] } : { status: 401, json: { detail: 'Invalid token.' } }));
  m.on('GET', REP, /^\/v1\/models\/[^/]+\/[^/]+$/, (r) => {
    const id = r.path.replace('/v1/models/', '');
    return models[id] ? { json: models[id] } : { status: 404, json: { detail: 'Not found.' } };
  });
  m.on('GET', REP, '/v1/search', () => ({ json: { query: 'x', models: Object.values(models).map((model) => ({ model, metadata: { tags: [], score: 1 } })), collections: [], pages: [] } }));
  const created = () => ({ status: 201, json: { id: 'pred1', status: 'starting', urls: { get: `https://${REP}/v1/predictions/pred1`, cancel: `https://${REP}/v1/predictions/pred1/cancel` } } });
  m.on('POST', REP, '/v1/predictions', created);
  m.on('POST', REP, /^\/v1\/models\/[^/]+\/[^/]+\/predictions$/, created);
  m.on('GET', REP, '/v1/predictions/pred1', () => {
    const status = queue.length > 1 ? queue.shift()! : queue[0];
    return { json: { id: 'pred1', status, output: status === 'succeeded' ? [`https://${DELIVERY}/out-0.png`] : null, error: null, metrics: { predict_time: 1.2 }, urls: { get: `https://${REP}/v1/predictions/pred1` } } };
  });
  m.on('POST', REP, '/v1/predictions/pred1/cancel', () => ({ json: { id: 'pred1', status: 'canceled' } }));
  // Output files need the token (the docs say they may).
  m.on('GET', DELIVERY, '/out-0.png', (r) => (r.headers.authorization ? { body: png, headers: { 'content-type': 'image/png' } } : { status: 401, body: 'unauthorized' }));
}

beforeAll(async () => {
  t = await startApp();
  png = await fakeAiPng();
  mock = await startProviderMock([REP, DELIVERY, COMFY, 'queue.fal.run', 'api.fal.ai']);
  projectId = (await t.call('POST', '/api/v1/projects', { name: 'More', artDirection: { spriteSize: { width: 16, height: 16 } } })).json().id;
  const { toDataUri } = await import('../src/lib/images.js');
  spriteId = (await t.call('POST', '/api/v1/assets/import', { projectId, image: toDataUri(png), name: 'Hero', kind: 'character', pipeline: [{ op: 'removeBackground' }, { op: 'pixelize', width: 16, height: 16 }] })).json().id;
});

afterAll(async () => {
  await mock?.close();
  await t?.close();
});

beforeEach(() => mock.reset());

describe('Replicate', () => {
  it('validates the token and adds models by owner/name from their schema', async () => {
    replicateApi(mock, { 'black-forest-labs/flux-schnell': replicateModel('black-forest-labs', 'flux-schnell', { official: true }), 'someone/pixel-edit': replicateModel('someone', 'pixel-edit', { image: true }) });
    expect((await t.call('PUT', '/api/v1/keys/replicate', { key: 'r8_bad_token_000' })).statusCode).toBe(400);
    expect((await t.call('PUT', '/api/v1/keys/replicate', { key: 'r8_test_token_000' })).json().status).toBe('valid');
    expect((await t.call('GET', '/api/v1/providers/replicate/models/search?q=flux')).json().items.map((m: { endpoint: string }) => m.endpoint)).toContain('black-forest-labs/flux-schnell');
    const a = (await t.call('POST', '/api/v1/models/custom', { provider: 'replicate', endpoint: 'black-forest-labs/flux-schnell' })).json();
    expect(a).toMatchObject({ status: 'ready', capabilities: ['txt2img'], modelId: 'replicate:custom/black-forest-labs/flux-schnell', price: null });
    expect(a.mapping).toMatchObject({ size: { kind: 'aspect', field: 'aspect_ratio' }, numImages: { field: 'num_outputs', max: 4 }, outputFormat: { value: 'png' }, output: { kind: 'uris', media: 'image' } });
    const b = (await t.call('POST', '/api/v1/models/custom', { provider: 'replicate', endpoint: 'someone/pixel-edit' })).json();
    expect(b).toMatchObject({ status: 'ready', capabilities: ['edit'], mapping: { image: { field: 'input_image', list: false } } });
    expect((await t.call('POST', '/api/v1/models/custom', { provider: 'replicate', endpoint: 'one/two/three' })).json().error.code).toBe('INVALID_MODEL_ID');
  });

  it('runs an official model under a cost ceiling and downloads the output right away', async () => {
    replicateApi(mock, {});
    const spec = { task: 'generate', projectId, kind: 'character', prompt: 'a knight', modelId: 'replicate:custom/black-forest-labs/flux-schnell' };
    expect((await t.call('POST', '/api/v1/generations', spec)).json().error.code).toBe('COST_UNKNOWN');
    const g = await t.waitJob((await t.call('POST', '/api/v1/generations', { ...spec, maxCostUsd: 0.02 })).json().id);
    expect(g.status, String(g.error)).toBe('succeeded');
    expect(g).toMatchObject({ actualCost: 0.02, costSource: 'ceiling' });
    const submit = mock.callsTo(REP, '/v1/models/black-forest-labs/flux-schnell/predictions', 'POST')[0];
    expect(submit.headers['cancel-after']).toBe('15m');
    expect(submit.json()).toMatchObject({ input: { prompt: expect.any(String), output_format: 'png', aspect_ratio: '1:1', num_outputs: 1 } });
    expect(submit.json()).not.toHaveProperty('version');
  });

  it('runs a community model by version and cancels upstream', async () => {
    replicateApi(mock, {}, ['processing']);
    const run = await t.call('POST', '/api/v1/generations', { task: 'variant', assetId: spriteId, prompt: 'red cape', modelId: 'replicate:custom/someone/pixel-edit', maxCostUsd: 0.05 });
    for (let i = 0; i < 300 && !mock.callsTo(REP, '/v1/predictions/pred1', 'GET').length; i++) await new Promise((r) => setTimeout(r, 5));
    const body = mock.callsTo(REP, '/v1/predictions', 'POST')[0].json<{ version: string; input: Record<string, unknown> }>();
    expect(body.version).toBe(`someone/pixel-edit:${'a'.repeat(64)}`);
    expect(String(body.input.input_image)).toMatch(/^data:image\/png;base64,/);
    await t.call('POST', `/api/v1/generations/${run.json().id}/cancel`);
    expect(mock.callsTo(REP, '/v1/predictions/pred1/cancel', 'POST')).toHaveLength(1);
  });
});

describe('ComfyUI (self-hosted)', () => {
  const txt2img = {
    '3': { class_type: 'KSampler', inputs: { seed: 1, steps: 8, cfg: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0], denoise: 1 } },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'model.safetensors' } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: 'placeholder', clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['4', 1] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'sprixy', images: ['8', 0] } },
  };
  const io = { prompt: { node: '6', field: 'text' }, negativePrompt: { node: '7', field: 'text' }, seed: { node: '3', field: 'seed' }, width: { node: '5', field: 'width' }, height: { node: '5', field: 'height' }, batch: { node: '5', field: 'batch_size' }, output: '9' };

  function comfyServer(m: ProviderMock, opts: { pendingPolls?: number } = {}) {
    let polls = opts.pendingPolls ?? 1;
    m.on('GET', COMFY, '/system_stats', () => ({ json: { system: { comfyui_version: '0.9.0', os: 'nt' }, devices: [] } }));
    m.on('POST', COMFY, '/prompt', (r) => ({ json: { prompt_id: r.json<{ prompt_id: string }>().prompt_id, number: 1, node_errors: {} } }));
    m.on('GET', COMFY, /^\/history\//, (r) => {
      const id = r.path.split('/').pop()!;
      if (polls-- > 0) return { json: {} };
      return { json: { [id]: { outputs: { '9': { images: [{ filename: 'sprixy_00001_.png', subfolder: '', type: 'output' }] } }, status: { status_str: 'success', completed: true } } } };
    });
    m.on('GET', COMFY, '/view', () => ({ body: png, headers: { 'content-type': 'image/png' } }));
    m.on('POST', COMFY, '/upload/image', () => ({ json: { name: 'sprixy_upload.png', subfolder: '', type: 'input' } }));
    m.on('POST', COMFY, '/queue', () => ({ body: '' }));
    m.on('POST', COMFY, '/interrupt', () => ({ body: '' }));
  }

  it('is set up by an administrator only, after a connection check', async () => {
    comfyServer(mock);
    expect((await t.call('PUT', '/api/v1/keys/comfyui', { key: 'whatever-key-1' })).json().error.code).toBe('NOT_SUPPORTED');
    expect((await t.call('PUT', '/api/v1/admin/comfyui', { baseUrl: 'file:///etc/passwd' })).statusCode).toBe(400);
    expect((await t.call('PUT', '/api/v1/admin/comfyui', { baseUrl: 'http://user:pw@comfy.test:8188' })).statusCode).toBe(400);
    const set = await t.call('PUT', '/api/v1/admin/comfyui', { baseUrl: 'http://comfy.test:8188/', authHeader: 'Bearer proxy-secret' });
    expect(set.json()).toMatchObject({ configured: true, baseUrl: 'http://comfy.test:8188', hasAuthHeader: true, status: { ok: true, version: '0.9.0' } });
    expect(mock.callsTo(COMFY, '/system_stats')[0].headers.authorization).toBe('Bearer proxy-secret');
    expect((await t.call('GET', '/api/v1/providers')).json().items.find((p: { id: string }) => p.id === 'comfyui')).toMatchObject({ configured: true, instance: { help: expect.any(String) } });
  });

  it('refuses invalid workflows and imports a valid one as a model', async () => {
    const bad = await t.call('POST', '/api/v1/admin/comfyui/workflows', { name: 'Bad', capability: 'txt2img', workflow: txt2img, io: { ...io, prompt: { node: '6', field: 'nope' }, output: '42' } });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.details.problems).toEqual(['prompt: node 6 (CLIPTextEncode) has no input "nope"', 'output: node 42 does not exist']);
    const ok = await t.call('POST', '/api/v1/admin/comfyui/workflows', { name: 'Pixel SDXL', capability: 'txt2img', workflow: txt2img, io });
    expect(ok.statusCode).toBe(201);
    const models = (await t.call('GET', '/api/v1/models?capability=txt2img')).json().items;
    expect(models.find((m: { id: string }) => m.id === ok.json().modelId)).toMatchObject({ provider: 'comfyui', available: true, pricing: { usd: 0 } });
  });

  it('runs a workflow: parameters injected, history polled, images downloaded, no cost', async () => {
    comfyServer(mock, { pendingPolls: 2 });
    const wf = (await t.call('GET', '/api/v1/comfyui/workflows')).json().items[0];
    const g = await t.waitJob((await t.call('POST', '/api/v1/generations', { task: 'generate', projectId, kind: 'character', prompt: 'a wizard', modelId: wf.modelId, count: 2, seed: 7 })).json().id);
    expect(g.status, String(g.error)).toBe('succeeded');
    expect(g.actualCost).toBe(0);
    const sent = mock.callsTo(COMFY, '/prompt', 'POST')[0].json<{ prompt: typeof txt2img; client_id: string }>();
    expect(sent.prompt['6'].inputs.text).toContain('a wizard');
    expect(sent.prompt['3'].inputs.seed).toBe(7);
    expect(sent.prompt['5'].inputs.batch_size).toBe(2);
    expect(mock.callsTo(COMFY, '/view')[0].query.get('filename')).toBe('sprixy_00001_.png');
  });

  it('uploads the input image of an edit workflow and cancels a running prompt', async () => {
    comfyServer(mock, { pendingPolls: 1000 });
    const editWf = { ...txt2img, '10': { class_type: 'LoadImage', inputs: { image: 'example.png' } } };
    const w = (await t.call('POST', '/api/v1/admin/comfyui/workflows', { name: 'Restyle', capability: 'edit', workflow: editWf, io: { prompt: io.prompt, image: { node: '10', field: 'image' }, output: '9' } })).json();
    const run = await t.call('POST', '/api/v1/generations', { task: 'variant', assetId: spriteId, prompt: 'gold armor', modelId: w.modelId });
    for (let i = 0; i < 300 && !mock.callsTo(COMFY, /^\/history\//).length; i++) await new Promise((r) => setTimeout(r, 5));
    expect(mock.callsTo(COMFY, '/upload/image', 'POST')).toHaveLength(1);
    expect(mock.callsTo(COMFY, '/prompt', 'POST')[0].json<{ prompt: Record<string, { inputs: Record<string, unknown> }> }>().prompt['10'].inputs.image).toBe('sprixy_upload.png');
    await t.call('POST', `/api/v1/generations/${run.json().id}/cancel`);
    expect(mock.callsTo(COMFY, '/queue', 'POST')[0].json()).toEqual({ delete: [expect.any(String)] });
    expect(mock.callsTo(COMFY, '/interrupt', 'POST')).toHaveLength(1);
  });
});
