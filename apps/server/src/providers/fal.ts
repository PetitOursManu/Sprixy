import type { ProviderAdapter, ModelDef, TaskRequest, TaskResult, RunContext, CostEstimate, ImageInput, ProviderHandle, RemoteModel, RemoteModelDetail } from './types.js';
import { megapixels } from './types.js';
import { FAL_MODELS } from './catalog.js';
import { HttpError, ProviderError } from '../lib/errors.js';
import { buildMappedInput, falSchemaSet, isValidEndpointId, mappedOutputUrls, type JsonSchema, type MappedRequest } from './schemaMapping.js';

const QUEUE = 'https://queue.fal.run';
const PLATFORM = 'https://api.fal.ai/v1';
const STORAGE = 'https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3';

const auth = (key: string) => ({ Authorization: `Key ${key}` });

async function falJson<T>(res: Response, what: string): Promise<T> {
  const text = await res.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* keep text */ }
  if (!res.ok) {
    const b = body as { error?: { message?: string } | string; detail?: unknown; message?: string };
    const msg = typeof b === 'object' && b
      ? (typeof b.error === 'object' ? b.error?.message : b.error) ?? b.message ?? (b.detail ? JSON.stringify(b.detail) : undefined)
      : undefined;
    throw new ProviderError('fal', `${what} failed (${res.status}): ${msg ?? String(text).slice(0, 300)}`, res.status, body);
  }
  return body as T;
}

/** Upload bytes to fal storage; falls back to a data URI if the upload API is unavailable. */
export async function falUpload(key: string, img: ImageInput | { data: Buffer; mime: string }, fileName = 'input'): Promise<string> {
  try {
    const init = await fetch(STORAGE, {
      method: 'POST',
      headers: { ...auth(key), 'Content-Type': 'application/json' },
      body: JSON.stringify({ content_type: img.mime, file_name: `${fileName}.${img.mime.split('/')[1] ?? 'bin'}` }),
    });
    const { upload_url, file_url } = await falJson<{ upload_url: string; file_url: string }>(init, 'Storage initiate');
    const put = await fetch(upload_url, { method: 'PUT', headers: { 'Content-Type': img.mime }, body: new Uint8Array(img.data) });
    if (!put.ok) throw new Error(`upload PUT ${put.status}`);
    return file_url;
  } catch (e) {
    if (img.mime === 'application/zip') throw e; // trainers need a real URL
    return `data:${img.mime};base64,${img.data.toString('base64')}`;
  }
}

/** Live unit prices (cached 6h per endpoint). */
const priceCache = new Map<string, { at: number; unitPrice: number; unit: string; currency: string }>();
async function livePrice(endpoint: string, key?: string): Promise<{ unitPrice: number; unit: string; currency: string } | null> {
  const hit = priceCache.get(endpoint);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit;
  if (!key) return null;
  try {
    const res = await fetch(`${PLATFORM}/models/pricing?endpoint_id=${encodeURIComponent(endpoint)}`, { headers: auth(key), signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { prices?: { endpoint_id: string; unit_price: number; unit: string; currency?: string }[] };
    const p = body.prices?.find((x) => x.endpoint_id === endpoint);
    if (!p || typeof p.unit_price !== 'number') return null;
    const v = { at: Date.now(), unitPrice: p.unit_price, unit: String(p.unit ?? ''), currency: String(p.currency ?? 'USD') };
    priceCache.set(endpoint, v);
    return v;
  } catch {
    return null;
  }
}

/**
 * fal's own cost estimate for a concrete input (never billed). Used for added models whose price unit Sprixy cannot
 * compute itself (GPU seconds…). Cached 10 min per input.
 */
const estimateCache = new Map<string, { at: number; usd: number | null; confidence: string }>();
async function falEstimate(endpoint: string, input: Record<string, unknown>, key: string): Promise<{ usd: number | null; confidence: string }> {
  const cacheKey = `${endpoint}:${JSON.stringify(input)}`;
  const hit = estimateCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 600_000) return hit;
  try {
    const res = await fetch(`${PLATFORM}/models/pricing/estimate`, {
      method: 'POST',
      headers: { ...auth(key), 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ endpoint_id: endpoint, input }] }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { usd: null, confidence: 'unavailable' };
    const b = (await res.json()) as { cost_total?: string | null; confidence?: string; currency?: string };
    const usd = b.cost_total != null && (b.currency ?? 'USD') === 'USD' && b.confidence !== 'unavailable' ? Number(b.cost_total) : null;
    const v = { at: Date.now(), usd: usd !== null && Number.isFinite(usd) ? usd : null, confidence: b.confidence ?? 'unavailable' };
    estimateCache.set(cacheKey, v);
    return v;
  } catch {
    return { usd: null, confidence: 'unavailable' };
  }
}

/** Requests of a task, as fields an added model understands (image URLs are not needed to price a run). */
function mappedRequest(req: TaskRequest): MappedRequest {
  switch (req.task) {
    case 'txt2img': return { prompt: req.prompt, negativePrompt: req.negativePrompt, width: req.width, height: req.height, numImages: req.numImages, seed: req.seed };
    case 'edit': return { prompt: req.prompt, width: req.width, height: req.height, numImages: req.numImages, seed: req.seed };
    case 'img2img': return { prompt: req.prompt, strength: req.strength, width: req.width, height: req.height, numImages: req.numImages, seed: req.seed };
    case 'animate': return { prompt: req.prompt, negativePrompt: req.negativePrompt, numFrames: req.numFrames, fps: req.fps, resolution: req.resolution, seed: req.seed };
    default: return {};
  }
}

/** Cost of one run of an added model, from its unit price when the unit is simple, otherwise from fal's estimate API. */
async function estimateCustom(model: ModelDef, req: TaskRequest, key?: string): Promise<CostEstimate> {
  const price = (key ? await livePrice(model.endpoint, key) : null) ?? (model.custom!.price ? { unitPrice: model.custom!.price.usd, unit: model.custom!.price.unit, currency: model.custom!.price.currency } : null);
  const n = 'numImages' in req ? req.numImages : 1;
  if (price && price.currency === 'USD') {
    const u = price.unit.toLowerCase();
    const live = key ? 'live' as const : 'catalog' as const;
    if (/megapixel|\bmp\b/.test(u) && 'width' in req) {
      const mp = megapixels(req.width || 1024, req.height || 1024) * n;
      const approx = req.task === 'edit' || req.task === 'img2img' ? ' (input megapixels may be billed too)' : '';
      return { usd: price.unitPrice * mp, source: live, breakdown: `${mp.toFixed(2)} MP × $${price.unitPrice}/MP${approx}` };
    }
    if (/image/.test(u)) return { usd: price.unitPrice * n, source: live, breakdown: `${n} image(s) × $${price.unitPrice}` };
    if (/video/.test(u)) return { usd: price.unitPrice, source: live, breakdown: `1 video × $${price.unitPrice}` };
    if (/second/.test(u) && !/gpu|compute/.test(u) && req.task === 'animate') {
      const s = req.numFrames / Math.max(1, req.fps);
      return { usd: price.unitPrice * s, source: live, breakdown: `≈ ${s.toFixed(2)} s × $${price.unitPrice}/s (the model may round the duration)` };
    }
  }
  if (key) {
    const est = await falEstimate(model.endpoint, buildMappedInput(model.custom!.mapping, mappedRequest(req)), key);
    if (est.usd !== null) return { usd: est.usd, source: 'live', breakdown: `fal.ai estimate (${est.confidence})` };
  }
  const known = price ? `$${price.unitPrice} per ${price.unit}` : 'no published price';
  return { usd: null, source: 'unknown', breakdown: `${model.name}: ${known}, cost per run unknown` };
}

interface FalModel {
  endpoint_id: string;
  metadata?: { display_name?: string; category?: string; description?: string; status?: string; tags?: string[]; thumbnail_url?: string; kind?: string };
  openapi?: JsonSchema | { error: unknown };
}

/**
 * The model catalog is public: a key only raises rate limits. A key fal rejects (revoked, expired) must not block
 * browsing or adding models, so the request is retried without it.
 */
async function catalogFetch(url: string, key: string | undefined, timeoutMs: number): Promise<Response> {
  const res = await fetch(url, { headers: key ? auth(key) : {}, signal: AbortSignal.timeout(timeoutMs) });
  if (key && (res.status === 401 || res.status === 403)) return fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return res;
}

function remoteModel(m: FalModel): RemoteModel {
  const md = m.metadata ?? {};
  const thumb = typeof md.thumbnail_url === 'string' && md.thumbnail_url.startsWith('https://') ? md.thumbnail_url : null;
  return { endpoint: m.endpoint_id, name: md.display_name ?? m.endpoint_id, category: md.category ?? null, description: (md.description ?? '').slice(0, 500), thumbnailUrl: thumb, status: md.status ?? null };
}

/** Pick the concrete fal endpoint for a request (LoRA / edit variants live on separate endpoints). */
export function resolveEndpoint(model: ModelDef, req: TaskRequest): string {
  if (model.custom) return model.endpoint;
  const hasLoras = 'loras' in req && !!req.loras?.length;
  if (req.task === 'edit') {
    if (!model.editEndpoint) throw new ProviderError('fal', `${model.name} does not support editing`);
    return hasLoras && model.editLoraEndpoint ? model.editLoraEndpoint : model.editEndpoint;
  }
  return hasLoras && model.loraEndpoint ? model.loraEndpoint : model.endpoint;
}

function imageSize(w?: number, h?: number) {
  if (!w || !h) return undefined;
  return { width: Math.round(w / 16) * 16 || 16, height: Math.round(h / 16) * 16 || 16 };
}

/** Input of a model added by id: Sprixy's request mapped onto the fields its schema declares. */
async function buildCustomInput(model: ModelDef, req: TaskRequest, key: string): Promise<Record<string, unknown>> {
  const upload = (ims: ImageInput[]) => Promise.all(ims.slice(0, model.maxRefs || 1).map((im, i) => falUpload(key, im, `input${i}`)));
  const r = mappedRequest(req);
  if (req.task === 'edit') r.imageUrls = await upload(req.images);
  else if (req.task === 'img2img' || req.task === 'animate' || req.task === 'removeBg') r.imageUrls = await upload([req.image]);
  else if (req.task !== 'txt2img') throw new ProviderError('fal', `${model.name} cannot run "${req.task}"`);
  return buildMappedInput(model.custom!.mapping, r);
}

async function buildInput(model: ModelDef, req: TaskRequest, key: string): Promise<Record<string, unknown>> {
  if (model.custom) return buildCustomInput(model, req, key);
  switch (req.task) {
    case 'txt2img':
      return {
        prompt: req.prompt,
        image_size: imageSize(req.width, req.height),
        num_images: req.numImages,
        seed: req.seed,
        output_format: 'png',
        enable_safety_checker: true,
        ...(req.loras?.length ? { loras: req.loras.map((l) => ({ path: l.path, scale: l.scale })) } : {}),
      };
    case 'edit': {
      const urls = await Promise.all(req.images.slice(0, model.maxRefs ?? 4).map((im, i) => falUpload(key, im, `ref${i}`)));
      return {
        prompt: req.prompt,
        image_urls: urls,
        ...(req.width && req.height ? { image_size: imageSize(req.width, req.height) } : {}),
        num_images: req.numImages,
        seed: req.seed,
        output_format: 'png',
        enable_safety_checker: true,
        ...(req.loras?.length ? { loras: req.loras.map((l) => ({ path: l.path, scale: l.scale })) } : {}),
      };
    }
    case 'img2img':
      return {
        prompt: req.prompt,
        image_url: await falUpload(key, req.image, 'source'),
        strength: req.strength,
        ...(req.width && req.height ? { image_size: imageSize(req.width, req.height) } : {}),
        num_images: req.numImages,
        seed: req.seed,
        output_format: 'png',
        enable_safety_checker: true,
        ...(req.loras?.length ? { loras: req.loras.map((l) => ({ path: l.path, scale: l.scale })) } : {}),
      };
    case 'animate': {
      const image_url = await falUpload(key, req.image, 'frame');
      if (model.endpoint.startsWith('wan/v2.6')) {
        return { prompt: req.prompt, image_url, resolution: req.resolution === '1080p' ? '1080p' : '720p', duration: '5', negative_prompt: req.negativePrompt, enable_prompt_expansion: false, seed: req.seed };
      }
      return {
        prompt: req.prompt,
        image_url,
        num_frames: Math.max(17, Math.min(161, req.numFrames)),
        frames_per_second: Math.max(4, Math.min(60, req.fps)),
        resolution: ['480p', '580p', '720p'].includes(req.resolution) ? req.resolution : '480p',
        aspect_ratio: 'auto',
        negative_prompt: req.negativePrompt,
        seed: req.seed,
        enable_safety_checker: false,
      };
    }
    case 'removeBg':
      return { image_url: await falUpload(key, req.image, 'cutout'), model: 'General Use (Light)', operating_resolution: '1024x1024', output_format: 'png', refine_foreground: true };
    case 'train': {
      const zipUrl = await falUpload(key, { data: req.zip, mime: 'application/zip' }, 'dataset');
      if (model.endpoint === 'fal-ai/flux-lora-fast-training') {
        return { images_data_url: zipUrl, trigger_word: req.triggerWord, is_style: req.isStyle ?? true, steps: req.steps, create_masks: !req.isStyle };
      }
      if (model.endpoint === 'fal-ai/z-image-trainer') {
        return { image_data_url: zipUrl, default_caption: req.defaultCaption, steps: Math.max(100, Math.round(req.steps / 100) * 100), learning_rate: req.learningRate ?? 1e-4, training_type: req.trainingType ?? 'style' };
      }
      return { image_data_url: zipUrl, default_caption: req.defaultCaption, steps: req.steps, learning_rate: req.learningRate ?? 5e-5, output_lora_format: 'fal' };
    }
  }
}

function parseOutput(body: Record<string, unknown>, model?: ModelDef): TaskResult {
  if (model?.custom) {
    const out = model.custom.mapping.output;
    const urls = mappedOutputUrls(out, body);
    const seed = typeof body.seed === 'number' ? body.seed : undefined;
    if (out.media === 'video') return { images: [], video: urls[0] ? { url: urls[0] } : undefined, seed, raw: body };
    return { images: urls.map((url) => ({ url })), seed, raw: body };
  }
  const images: TaskResult['images'] = [];
  const pushImg = (v: unknown) => {
    if (v && typeof v === 'object' && typeof (v as { url?: unknown }).url === 'string') images.push({ url: (v as { url: string }).url });
  };
  if (Array.isArray(body.images)) body.images.forEach(pushImg);
  if (body.image) pushImg(body.image);
  const video = body.video && typeof body.video === 'object' ? { url: String((body.video as { url: string }).url) } : undefined;
  const lf = body.diffusers_lora_file as { url?: string } | undefined;
  const cf = body.config_file as { url?: string } | undefined;
  return {
    images,
    video,
    lora: lf?.url ? { url: lf.url, configUrl: cf?.url } : undefined,
    seed: typeof body.seed === 'number' ? body.seed : undefined,
    raw: body,
  };
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('Cancelled')); }, { once: true });
  });

function appBase(endpoint: string): string {
  // Status/result URLs only use owner/app (subpaths return 405).
  const parts = endpoint.split('/');
  return parts.slice(0, 2).join('/');
}

/** Queue hosts fal documents. URLs returned by fal are only followed when they point there (the key is sent along). */
const QUEUE_HOSTS = new Set(['queue.fal.run', 'queue.falrun.com']);
function queueUrl(url: string | null | undefined, fallback: string): string {
  if (!url) return fallback;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && QUEUE_HOSTS.has(u.hostname) ? u.toString() : fallback;
  } catch {
    return fallback;
  }
}

function requestUrls(handle: ProviderHandle) {
  const base = `${QUEUE}/${appBase(handle.endpoint)}/requests/${encodeURIComponent(handle.requestId)}`;
  return {
    status: queueUrl(handle.statusUrl, `${base}/status`),
    response: queueUrl(handle.responseUrl, base),
    cancel: queueUrl(handle.cancelUrl, `${base}/cancel`),
  };
}

async function waitForResult(handle: ProviderHandle, ctx: RunContext, pollMs: number, model?: ModelDef): Promise<TaskResult> {
  const { status: statusUrl, response: responseUrl } = requestUrls(handle);
  let lastPos: unknown;
  for (;;) {
    await sleep(pollMs, ctx.signal);
    const res = await fetch(`${statusUrl}${statusUrl.includes('?') ? '&' : '?'}logs=0`, { headers: auth(ctx.apiKey), signal: ctx.signal });
    const st = await falJson<{ status: string; queue_position?: number; error?: string }>(res, 'Status');
    if (st.status === 'IN_QUEUE') {
      if (st.queue_position !== lastPos) ctx.onProgress(`In queue (position ${st.queue_position ?? '?'})`);
      lastPos = st.queue_position;
      continue;
    }
    if (st.status === 'IN_PROGRESS') { ctx.onProgress('Generating…'); continue; }
    if (st.status === 'COMPLETED') {
      if (st.error) throw new ProviderError('fal', st.error);
      const out = await fetch(responseUrl, { headers: auth(ctx.apiKey), signal: ctx.signal });
      return parseOutput(await falJson<Record<string, unknown>>(out, 'Result'), model);
    }
    throw new ProviderError('fal', `Unexpected status ${st.status}`);
  }
}

export function falAdapter(pollMs = 1500): ProviderAdapter {
  return {
    id: 'fal',
    name: 'fal.ai',
    website: 'https://fal.ai',
    keyHelpUrl: 'https://fal.ai/dashboard/keys',
    description: 'Image (Z-Image Turbo, FLUX.2 klein), video (Wan), background removal (BiRefNet) and LoRA training. Prices are refreshed from fal’s pricing API.',
    modelIdExample: 'fal-ai/nano-banana/edit',
    billingKeyHelp: 'fal.ai only shows the balance to ADMIN-scope keys. Create an ADMIN key in your fal.ai dashboard (Keys → scope ADMIN) and paste it here: Sprixy uses it only to read your balance, never to run jobs.',

    async validateKey(key) {
      // Any authenticated Platform API call: invalid keys get 401/403.
      const res = await fetch(`${PLATFORM}/models/pricing?endpoint_id=fal-ai/z-image/turbo`, { headers: auth(key), signal: AbortSignal.timeout(10_000) });
      if (res.status === 401 || res.status === 403) return { ok: false, message: 'fal.ai rejected this key (401/403).' };
      if (!res.ok) return { ok: false, message: `fal.ai returned HTTP ${res.status}` };
      const info: Record<string, unknown> = {};
      try {
        const bill = await fetch(`${PLATFORM}/account/billing?expand=credits`, { headers: auth(key), signal: AbortSignal.timeout(8000) });
        if (bill.ok) {
          const b = (await bill.json()) as { username?: string; credits?: { current_balance?: number; currency?: string } };
          info.username = b.username;
          info.balance = b.credits?.current_balance;
          info.currency = b.credits?.currency;
        }
      } catch { /* billing scope is optional */ }
      return { ok: true, message: 'Key accepted by fal.ai', info };
    },

    async listModels() {
      return FAL_MODELS;
    },

    async searchModels(query, key) {
      const qs = new URLSearchParams({ limit: '24', status: 'active' });
      if (query.q) qs.set('q', query.q.slice(0, 200));
      if (query.category) qs.set('category', query.category.slice(0, 60));
      if (query.cursor) qs.set('cursor', query.cursor.slice(0, 200));
      const res = await catalogFetch(`${PLATFORM}/models?${qs}`, key, 15_000);
      const body = await falJson<{ models?: FalModel[]; next_cursor?: string | null }>(res, 'Model search');
      return { items: (body.models ?? []).map(remoteModel), nextCursor: body.next_cursor ?? null };
    },

    async describeModel(endpoint, key) {
      if (!isValidEndpointId(endpoint)) throw new HttpError(400, 'INVALID_MODEL_ID', 'Invalid fal.ai endpoint id (expected owner/name[/sub-path], e.g. fal-ai/flux-2/klein/9b/edit)');
      const qs = new URLSearchParams({ endpoint_id: endpoint, expand: 'openapi-3.0' });
      const res = await catalogFetch(`${PLATFORM}/models?${qs}`, key, 20_000);
      if (res.status === 404) throw new HttpError(404, 'MODEL_NOT_FOUND', `fal.ai has no model "${endpoint}"`);
      const body = await falJson<{ models?: FalModel[] }>(res, 'Model lookup');
      const m = body.models?.find((x) => x.endpoint_id === endpoint);
      if (!m) throw new HttpError(404, 'MODEL_NOT_FOUND', `fal.ai has no model "${endpoint}"`);
      const doc = m.openapi && !('error' in m.openapi) ? (m.openapi as JsonSchema) : null;
      const live = key ? await livePrice(endpoint, key) : null;
      const detail: RemoteModelDetail = {
        ...remoteModel(m),
        kind: m.metadata?.kind ?? null,
        tags: Array.isArray(m.metadata?.tags) ? m.metadata!.tags!.filter((t) => typeof t === 'string').slice(0, 20) : [],
        schemas: doc ? falSchemaSet(doc) : null,
        price: live ? { unit: live.unit, usd: live.unitPrice, currency: live.currency } : null,
      };
      return detail;
    },

    async getBalance(key) {
      try {
        const res = await fetch(`${PLATFORM}/account/billing?expand=credits`, { headers: auth(key), signal: AbortSignal.timeout(8000) });
        if (res.status === 401 || res.status === 403) {
          return { ok: false, reason: 'forbidden', message: 'fal.ai only shows the balance to ADMIN-scope keys. Add a read-only billing key (an ADMIN key) in Settings.' };
        }
        if (!res.ok) return { ok: false, reason: 'unavailable', message: `fal.ai billing API returned HTTP ${res.status}` };
        const b = (await res.json()) as { credits?: { current_balance?: number; currency?: string } };
        const v = b.credits?.current_balance;
        if (typeof v !== 'number') return { ok: false, reason: 'unavailable', message: 'fal.ai did not return a balance' };
        return { ok: true, usd: v, detail: b.credits?.currency && b.credits.currency !== 'USD' ? b.credits.currency : undefined };
      } catch (e) {
        return { ok: false, reason: 'unavailable', message: (e as Error).message };
      }
    },

    async estimate(model, req, key): Promise<CostEstimate> {
      if (model.custom) return estimateCustom(model, req, key);
      const endpoint = resolveEndpoint(model, req);
      const live = await livePrice(endpoint, key);
      const p = model.pricing;
      const hasLoras = 'loras' in req && !!req.loras?.length;
      const unitUsd = (u: string) => (live && live.unit.toLowerCase().includes(u) ? live.unitPrice : null);
      switch (req.task) {
        case 'txt2img':
        case 'img2img':
        case 'edit': {
          const w = ('width' in req && req.width) || 1024;
          const h = ('height' in req && req.height) || 1024;
          let mp = megapixels(w, h) * req.numImages;
          if (req.task === 'edit' && p.countsInputMegapixels) mp += req.images.length * 1;
          const liveMp = unitUsd('megapixel') ?? unitUsd('mp');
          const liveImg = unitUsd('image');
          if (liveMp !== null) return { usd: liveMp * mp, source: 'live', breakdown: `${mp.toFixed(2)} MP × $${liveMp}/MP (${endpoint})` };
          if (liveImg !== null) return { usd: liveImg * req.numImages, source: 'live', breakdown: `${req.numImages} image(s) × $${liveImg} (${endpoint})` };
          const price = hasLoras ? p.loraUsd ?? p.usd : p.usd;
          return { usd: price * mp, source: 'catalog', breakdown: `${mp.toFixed(2)} MP × $${price}/MP (list price)` };
        }
        case 'animate': {
          const rate = p.perResolution?.[req.resolution] ?? p.usd;
          const seconds = model.endpoint.startsWith('wan/v2.6') ? 5 : req.numFrames / (p.billingFps ?? req.fps);
          return { usd: rate * seconds, source: 'catalog', breakdown: `${seconds.toFixed(2)} s × $${rate}/s @ ${req.resolution}` };
        }
        case 'removeBg': {
          if (live && live.unitPrice >= 0) return { usd: live.unitPrice, source: 'live', breakdown: `1 × $${live.unitPrice} per ${live.unit}` };
          return { usd: p.usd, source: 'catalog', breakdown: `≈ $${p.usd} per image (approximate)` };
        }
        case 'train': {
          const steps = model.endpoint === 'fal-ai/z-image-trainer' ? Math.max(100, Math.round(req.steps / 100) * 100) : req.steps;
          return { usd: p.usd * steps, source: 'catalog', breakdown: `${steps} steps × $${p.usd}/step (${p.note ?? ''})` };
        }
      }
    },

    async run(model, req, ctx) {
      const endpoint = resolveEndpoint(model, req);
      ctx.onProgress('Uploading inputs…');
      const input = await buildInput(model, req, ctx.apiKey);
      ctx.onProgress('Submitting to fal.ai…');
      const res = await fetch(`${QUEUE}/${endpoint}`, {
        method: 'POST',
        headers: { ...auth(ctx.apiKey), 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: ctx.signal,
      });
      const sub = await falJson<{ request_id: string; status_url?: string; response_url?: string; cancel_url?: string }>(res, 'Submit');
      const handle: ProviderHandle = { requestId: sub.request_id, statusUrl: sub.status_url, responseUrl: sub.response_url, cancelUrl: sub.cancel_url, endpoint };
      ctx.onSubmitted(handle);
      return waitForResult(handle, ctx, pollMs, model);
    },

    async resume(model, handle, _req, ctx) {
      return waitForResult(handle, ctx, pollMs, model);
    },

    async cancel(handle, key) {
      if (!handle.requestId) return;
      await fetch(requestUrls(handle).cancel, { method: 'PUT', headers: auth(key), signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    },
  };
}
