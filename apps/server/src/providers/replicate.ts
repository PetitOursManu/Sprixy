import type { ProviderAdapter, ModelDef, TaskRequest, TaskResult, RunContext, CostEstimate, ProviderHandle, ImageInput, RemoteModel, RemoteModelDetail } from './types.js';
import { HttpError, ProviderError } from '../lib/errors.js';
import { buildMappedInput, mappedOutputUrls, type JsonSchema, type MappedRequest } from './schemaMapping.js';

/**
 * Replicate (https://replicate.com/docs/reference/http). Models are added by `owner/name`: Sprixy reads the latest
 * version's OpenAPI schema (`components.schemas.Input` / `Output`) and maps its parameters like any added model.
 *
 * - Community models run with `POST /v1/predictions` and `version: owner/name:<version id>`; official models with
 *   `POST /v1/models/{owner}/{name}/predictions`.
 * - Replicate bills compute time and its API exposes no price: the cost is always unknown, so jobs need a ceiling.
 * - Outputs are removed after an hour: they are downloaded as soon as the prediction succeeds.
 * - Every prediction gets `Cancel-After: 15m` so a stuck run cannot bill for long.
 */

const API = 'https://api.replicate.com/v1';
const API_HOST = 'api.replicate.com';
/** Hosts where output files may be served with the token (the docs say output URLs may need it). */
const DELIVERY = /(^|\.)replicate\.delivery$/;
/** Data URLs above this size are refused (Replicate recommends data URLs only for small files). */
const MAX_DATA_URL_BYTES = 1024 * 1024;

export const REPLICATE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

const auth = (key: string) => ({ Authorization: `Bearer ${key}` });

async function repJson<T>(res: Response, what: string): Promise<T> {
  const text = await res.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* text */ }
  if (!res.ok) {
    const b = body as { detail?: string; title?: string };
    throw new ProviderError('replicate', `${what} failed (${res.status}): ${b?.detail ?? b?.title ?? String(text).slice(0, 300)}`, res.status, body);
  }
  return body as T;
}

interface RepModel {
  owner: string;
  name: string;
  description?: string | null;
  cover_image_url?: string | null;
  is_official?: boolean;
  visibility?: string;
  run_count?: number;
  latest_version?: { id: string; openapi_schema?: JsonSchema } | null;
}

interface Prediction {
  id: string;
  status: 'starting' | 'processing' | 'succeeded' | 'failed' | 'canceled' | 'aborted';
  output?: unknown;
  error?: unknown;
  metrics?: { predict_time?: number; total_time?: number };
  urls?: { get?: string; cancel?: string };
}

function remote(m: RepModel): RemoteModel {
  const cover = typeof m.cover_image_url === 'string' && m.cover_image_url.startsWith('https://') ? m.cover_image_url : null;
  return { endpoint: `${m.owner}/${m.name}`, name: `${m.owner}/${m.name}`, category: null, description: (m.description ?? '').slice(0, 500), thumbnailUrl: cover, status: m.visibility ?? null };
}

/** URLs returned by Replicate are only followed on its API host (the token is sent along). */
function apiUrl(url: string | null | undefined, fallback: string): string {
  try {
    const u = new URL(url ?? '');
    return u.protocol === 'https:' && u.hostname === API_HOST ? u.toString() : fallback;
  } catch {
    return fallback;
  }
}

function dataUrl(im: ImageInput): string {
  if (im.data.length > MAX_DATA_URL_BYTES) throw new ProviderError('replicate', `Input image too large to send inline (${Math.round(im.data.length / 1024)} KB, 1 MB max)`);
  return `data:${im.mime};base64,${im.data.toString('base64')}`;
}

function mapped(req: TaskRequest): MappedRequest {
  switch (req.task) {
    case 'txt2img': return { prompt: req.prompt, negativePrompt: req.negativePrompt, width: req.width, height: req.height, numImages: req.numImages, seed: req.seed };
    case 'edit': return { prompt: req.prompt, imageUrls: req.images.map(dataUrl), width: req.width, height: req.height, numImages: req.numImages, seed: req.seed };
    case 'img2img': return { prompt: req.prompt, imageUrls: [dataUrl(req.image)], strength: req.strength, width: req.width, height: req.height, numImages: req.numImages, seed: req.seed };
    case 'animate': return { prompt: req.prompt, negativePrompt: req.negativePrompt, imageUrls: [dataUrl(req.image)], numFrames: req.numFrames, fps: req.fps, resolution: req.resolution, seed: req.seed };
    case 'removeBg': return { imageUrls: [dataUrl(req.image)] };
    default: throw new ProviderError('replicate', `Task ${req.task} is not supported`);
  }
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('Cancelled')); }, { once: true });
});

async function download(url: string, key: string, signal: AbortSignal): Promise<Buffer> {
  let res = await fetch(url, { signal });
  if ((res.status === 401 || res.status === 403) && DELIVERY.test(new URL(url).hostname)) res = await fetch(url, { headers: auth(key), signal });
  if (!res.ok) throw new ProviderError('replicate', `Output download failed (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

export function replicateAdapter(pollMs = 2000): ProviderAdapter {
  async function wait(model: ModelDef, handle: ProviderHandle, ctx: RunContext): Promise<TaskResult> {
    const getUrl = apiUrl(handle.statusUrl, `${API}/predictions/${encodeURIComponent(handle.requestId)}`);
    let last = '';
    for (;;) {
      await sleep(pollMs, ctx.signal);
      const p = await repJson<Prediction>(await fetch(getUrl, { headers: auth(ctx.apiKey), signal: ctx.signal }), 'Prediction status');
      if (p.status === 'starting' || p.status === 'processing') {
        const msg = p.status === 'starting' ? 'Starting on Replicate…' : 'Generating on Replicate…';
        if (msg !== last) { ctx.onProgress(msg); last = msg; }
        continue;
      }
      if (p.status !== 'succeeded') throw new ProviderError('replicate', p.error ? String(p.error).slice(0, 500) : `Prediction ${p.status}`);
      const out = model.custom!.mapping.output;
      const urls = mappedOutputUrls({ ...out, field: '' }, p.output);
      if (!urls.length) throw new ProviderError('replicate', 'The prediction returned no file');
      ctx.onProgress('Downloading the result…');
      const files = await Promise.all(urls.map((u) => (u.startsWith('data:') ? Buffer.from(u.slice(u.indexOf(',') + 1), 'base64') : download(u, ctx.apiKey, ctx.signal))));
      const raw = { id: p.id, metrics: p.metrics };
      if (out.media === 'video') return { images: [], video: { data: files[0] }, raw };
      return { images: files.map((data) => ({ data })), raw };
    }
  }

  return {
    id: 'replicate',
    name: 'Replicate',
    website: 'https://replicate.com',
    keyHelpUrl: 'https://replicate.com/account/api-tokens',
    description: 'Any public model of Replicate, added by its owner/name on the Models page (Sprixy reads its schema). Replicate bills compute time and publishes no price through its API: you set a maximum before each run.',
    keyHint: 'r8_…',
    modelIdExample: 'black-forest-labs/flux-schnell',

    async validateKey(key) {
      const res = await fetch(`${API}/hardware`, { headers: auth(key), signal: AbortSignal.timeout(10_000) });
      if (res.status === 401 || res.status === 403) return { ok: false, message: 'Replicate rejected this token.' };
      if (!res.ok) return { ok: false, message: `Replicate returned HTTP ${res.status}` };
      return { ok: true, message: 'Token accepted by Replicate' };
    },

    async listModels() {
      return [];
    },

    async searchModels(query, key) {
      if (!key) throw new HttpError(400, 'MISSING_API_KEY', 'Replicate needs your API token to search its models. Add it in Settings → Provider keys.');
      if (!query.q?.trim()) {
        const res = await fetch(`${API}/models`, { headers: auth(key), signal: AbortSignal.timeout(15_000) });
        const body = await repJson<{ results?: RepModel[] }>(res, 'Model list');
        return { items: (body.results ?? []).slice(0, 24).map(remote), nextCursor: null };
      }
      const qs = new URLSearchParams({ query: query.q.slice(0, 200), limit: '24' });
      const res = await fetch(`${API}/search?${qs}`, { headers: auth(key), signal: AbortSignal.timeout(15_000) });
      const body = await repJson<{ models?: { model: RepModel }[] }>(res, 'Model search');
      return { items: (body.models ?? []).map((x) => remote(x.model)), nextCursor: null };
    },

    async describeModel(endpoint, key) {
      if (!REPLICATE_ID_RE.test(endpoint)) throw new HttpError(400, 'INVALID_MODEL_ID', 'Invalid Replicate model id (expected owner/name, e.g. black-forest-labs/flux-schnell)');
      if (!key) throw new HttpError(400, 'MISSING_API_KEY', 'Replicate needs your API token to read a model. Add it in Settings → Provider keys.');
      const [owner, name] = endpoint.split('/');
      const res = await fetch(`${API}/models/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, { headers: auth(key), signal: AbortSignal.timeout(20_000) });
      if (res.status === 404) throw new HttpError(404, 'MODEL_NOT_FOUND', `Replicate has no model "${endpoint}"`);
      const m = await repJson<RepModel>(res, 'Model lookup');
      const doc = m.latest_version?.openapi_schema;
      const input = doc?.components?.schemas?.Input;
      const output = doc?.components?.schemas?.Output;
      const detail: RemoteModelDetail = {
        ...remote(m),
        kind: null,
        tags: [],
        schemas: doc && input && output ? { root: doc, input, output } : null,
        price: null,
        extra: { versionId: m.latest_version?.id ?? null, official: !!m.is_official },
      };
      return detail;
    },

    async estimate(model): Promise<CostEstimate> {
      return { usd: null, source: 'unknown', breakdown: `${model.name}: Replicate bills compute time and publishes no price through its API` };
    },

    async run(model, req, ctx) {
      if (!model.custom) throw new ProviderError('replicate', `${model.name} is not an added model`);
      const input = buildMappedInput(model.custom.mapping, mapped(req));
      const extra = model.custom.extra ?? {};
      const [owner, name] = model.endpoint.split('/');
      const official = extra.official === true;
      const versionId = typeof extra.versionId === 'string' ? extra.versionId : null;
      if (!official && !versionId) throw new ProviderError('replicate', `${model.name} has no published version: refresh it on the Models page`);
      ctx.onProgress('Submitting to Replicate…');
      const url = official ? `${API}/models/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/predictions` : `${API}/predictions`;
      const body = official ? { input } : { version: `${owner}/${name}:${versionId}`, input };
      const res = await fetch(url, { method: 'POST', headers: { ...auth(ctx.apiKey), 'Content-Type': 'application/json', 'Cancel-After': '15m' }, body: JSON.stringify(body), signal: ctx.signal });
      const p = await repJson<Prediction>(res, 'Create prediction');
      const handle: ProviderHandle = { requestId: p.id, endpoint: model.endpoint, statusUrl: p.urls?.get ?? null, cancelUrl: p.urls?.cancel ?? null };
      ctx.onSubmitted(handle);
      return wait(model, handle, ctx);
    },

    async resume(model, handle, _req, ctx) {
      return wait(model, handle, ctx);
    },

    async cancel(handle, key) {
      if (!handle.requestId) return;
      const url = apiUrl(handle.cancelUrl, `${API}/predictions/${encodeURIComponent(handle.requestId)}/cancel`);
      await fetch(url, { method: 'POST', headers: auth(key), signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    },
  };
}
