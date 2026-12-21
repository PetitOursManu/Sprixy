import { randomUUID } from 'node:crypto';
import type { ProviderAdapter, ModelDef, TaskRequest, TaskResult, RunContext, CostEstimate, ProviderHandle, ImageInput } from './types.js';
import { ProviderError } from '../lib/errors.js';

/**
 * Pixel Engine (https://pixelengine.ai/docs/api-reference): pixel-art animation and image models billed in credits.
 *
 * - Every job-creating request carries an `Idempotency-Key`, saved with the generation before it is sent: a retry or
 *   a resume after a restart replays the same job instead of paying twice.
 * - `training_opt_out: true` is always sent.
 * - Results are signed URLs valid one hour: they are downloaded as soon as the job succeeds.
 * - Prices are in credits; `CostEstimate.credits` / `TaskResult.credits` let Sprixy convert them with the dollar rate
 *   the user configured (0.01 $ per credit by default, the price of purchased credits).
 */

const API = 'https://api.pixelengine.ai/functions/v1';
export const PE_DEFAULT_USD_PER_CREDIT = 0.01;

interface PeModel {
  kind: 'animate' | 'keyframes' | 'image' | 'removeBg';
  /** Pixel Engine model name sent in the request. */
  model?: string;
  renderMode?: 'pixel';
  credits: number;
}

const PE: Record<string, PeModel> = {
  'pixelengine:pixel-engine-v1.1': { kind: 'animate', model: 'pixel-engine-v1.1', credits: 20 },
  'pixelengine:pixel-engine-v1.5': { kind: 'animate', model: 'pixel-engine-v1.5', renderMode: 'pixel', credits: 26 },
  'pixelengine:frame-engine-v1.1': { kind: 'animate', model: 'frame-engine-v1.1', credits: 20 },
  'pixelengine:keyframes': { kind: 'keyframes', renderMode: 'pixel', credits: 24 },
  'pixelengine:pe-image-v1': { kind: 'image', model: 'pe_image_v1', credits: 6 },
  'pixelengine:remove-background': { kind: 'removeBg', credits: 2 },
};

const price = (credits: number) => ({ unit: 'request' as const, usd: credits * PE_DEFAULT_USD_PER_CREDIT, credits, note: `${credits} credits per call` });

export const PIXELENGINE_MODELS: ModelDef[] = [
  {
    id: 'pixelengine:pixel-engine-v1.1', provider: 'pixelengine', name: 'Pixel Engine v1.1', endpoint: 'animate',
    description: 'Animates a pixel-art sprite at its native size (frames keep the input dimensions). 2–16 frames (even). PNG input up to 256 px.',
    capabilities: ['animate'], pricing: price(20), quality: 4, speed: 3, tags: ['pixel-art', 'frames', 'batch'],
    frames: { output: 'sheet', min: 2, max: 16, even: true, maxSide: 256, nativePixels: true },
  },
  {
    id: 'pixelengine:pixel-engine-v1.5', provider: 'pixelengine', name: 'Pixel Engine v1.5', endpoint: 'animate',
    description: 'Newest pixel-art animation model (pixel mode): 3–16 frames, input up to 320 px. Not available in batches.',
    capabilities: ['animate'], pricing: price(26), quality: 5, speed: 3, tags: ['pixel-art', 'frames'],
    frames: { output: 'sheet', min: 3, max: 16, even: false, maxSide: 320, nativePixels: true },
  },
  {
    id: 'pixelengine:frame-engine-v1.1', provider: 'pixelengine', name: 'Frame Engine v1.1', endpoint: 'animate',
    description: 'General animation model (frames 640 px on the long side, re-pixelized by Sprixy). 2–24 frames (even). Input 256–2048 px.',
    capabilities: ['animate'], pricing: price(20), quality: 4, speed: 3, tags: ['frames', 'batch'],
    frames: { output: 'sheet', min: 2, max: 24, even: true, minSide: 256, maxSide: 2048, nativePixels: false },
  },
  {
    id: 'pixelengine:keyframes', provider: 'pixelengine', name: 'Pixel Engine keyframes', endpoint: 'keyframes',
    description: 'In-between frames from a start pose to an end pose (pixel mode). 3–20 frames, images up to 256 px.',
    capabilities: ['animate'], pricing: price(24), quality: 4, speed: 3, tags: ['pixel-art', 'frames', 'keyframes'],
    frames: { output: 'sheet', min: 3, max: 20, even: false, maxSide: 256, nativePixels: true, keyframes: true },
  },
  {
    id: 'pixelengine:pe-image-v1', provider: 'pixelengine', name: 'Pixel Engine image v1', endpoint: 'generate-image',
    description: 'Native pixel-art images from 16 to 128 px, background removed. One image per call.',
    capabilities: ['txt2img'], pricing: price(6), quality: 4, speed: 4, tags: ['pixel-art', 'native'], singleImage: true,
    nativeSize: { min: 16, max: 128 },
  },
  {
    id: 'pixelengine:remove-background', provider: 'pixelengine', name: 'Pixel Engine background removal', endpoint: 'remove-background',
    description: 'Background removal (2 credits).', capabilities: ['removeBg'], pricing: price(2), quality: 4, speed: 4, tags: [],
  },
];

const headers = (key: string, idem?: string) => ({
  Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...(idem ? { 'Idempotency-Key': idem } : {}),
});

async function peJson<T>(res: Response, what: string): Promise<T> {
  const text = await res.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* text */ }
  if (!res.ok) {
    const e = (body as { error?: { code?: string; message?: string } })?.error;
    throw new ProviderError('pixelengine', `${what} failed (${res.status}${e?.code ? ` ${e.code}` : ''}): ${e?.message ?? String(text).slice(0, 300)}`, res.status, body);
  }
  return body as T;
}

const dataUrl = (im: ImageInput) => `data:${im.mime};base64,${im.data.toString('base64')}`;

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('Cancelled')); }, { once: true });
});

/** Request body and endpoint for a Sprixy task. Validation of sizes and frame counts happens in the job planner. */
export function peRequest(model: ModelDef, req: TaskRequest): { path: string; body: Record<string, unknown> } {
  const m = PE[model.id];
  if (!m) throw new ProviderError('pixelengine', `Unknown Pixel Engine model ${model.id}`);
  const base = { training_opt_out: true };
  if (req.task === 'animate' && m.kind === 'keyframes') {
    if (!req.endImage) throw new ProviderError('pixelengine', 'Keyframes need an end pose');
    return {
      path: '/keyframes',
      body: {
        ...base, prompt: req.prompt, render_mode: 'pixel', total_frames: req.numFrames,
        frames: [{ index: 0, image: dataUrl(req.image) }, { index: req.numFrames - 1, image: dataUrl(req.endImage) }],
        output_format: 'spritesheet', matte_color: '#FF00FF',
        ...(req.colors ? { pixel_config: { colors: req.colors } } : {}),
        ...(req.seed ? { seed: req.seed } : {}),
      },
    };
  }
  if (req.task === 'animate' && m.kind === 'animate') {
    const pixel = m.model !== 'frame-engine-v1.1';
    return {
      path: '/animate',
      body: {
        ...base, image: dataUrl(req.image), prompt: req.prompt, model: m.model, ...(m.renderMode ? { render_mode: m.renderMode } : {}),
        output_frames: req.numFrames, output_format: 'spritesheet', remove_background: true,
        ...(pixel && req.colors ? { pixel_config: { colors: req.colors } } : {}),
        ...(req.negativePrompt && m.model !== 'pixel-engine-v1.5' ? { negative_prompt: req.negativePrompt } : {}),
        ...(req.seed ? { seed: req.seed } : {}),
      },
    };
  }
  if (req.task === 'txt2img' && m.kind === 'image') {
    return {
      path: '/generate-image',
      body: { ...base, prompt: req.prompt, model: m.model, width: req.width, height: req.height, remove_background: true, ...(req.seed ? { seed: req.seed } : {}) },
    };
  }
  if (req.task === 'removeBg' && m.kind === 'removeBg') return { path: '/remove-background', body: { ...base, image: dataUrl(req.image) } };
  throw new ProviderError('pixelengine', `${model.name} cannot run "${req.task}"`);
}

interface PeJob {
  api_job_id: string;
  status: 'queued' | 'pending' | 'success' | 'failure' | 'cancelled';
  progress?: number | null;
  billing?: { credits_charged?: number | null; credits_held?: number | null } | null;
  output?: { url: string; content_type?: string; metadata?: { width?: number; height?: number; frame_count?: number; frame_w?: number; frame_h?: number; fps?: number } } | null;
  error?: { code?: string; message?: string } | null;
}

function costOf(model: ModelDef, req: TaskRequest): number {
  const m = PE[model.id];
  return m ? m.credits * ('numImages' in req ? Math.max(1, req.numImages) : 1) : 0;
}

export function pixelEngineAdapter(pollMs = 3000): ProviderAdapter {
  async function submit(model: ModelDef, req: TaskRequest, ctx: RunContext, idem: string): Promise<string> {
    const { path, body } = peRequest(model, req);
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${API}${path}`, { method: 'POST', headers: headers(ctx.apiKey, idem), body: JSON.stringify(body), signal: ctx.signal });
      // The original request is still being created: resend the same key (documented behaviour).
      if (res.status === 409 && attempt < 5) {
        const code = ((await res.clone().json().catch(() => ({}))) as { error?: { code?: string } }).error?.code;
        if (code === 'idempotency_key_in_use') { await sleep(1000, ctx.signal); continue; }
      }
      const out = await peJson<{ api_job_id: string; status: string; replayed?: boolean; warnings?: string[] }>(res, 'Submit');
      if (out.warnings?.length) ctx.onProgress(`Pixel Engine: ${out.warnings.join(' · ')}`);
      return out.api_job_id;
    }
  }

  async function wait(jobId: string, ctx: RunContext, model: ModelDef): Promise<TaskResult> {
    let last = '';
    for (;;) {
      await sleep(pollMs, ctx.signal);
      const res = await fetch(`${API}/jobs?id=${encodeURIComponent(jobId)}`, { headers: headers(ctx.apiKey), signal: ctx.signal });
      const job = await peJson<PeJob>(res, 'Job status');
      if (job.status === 'queued' || job.status === 'pending') {
        const msg = job.status === 'queued' ? 'Queued at Pixel Engine…' : `Animating… ${Math.round((job.progress ?? 0) * 100)}%`;
        if (msg !== last) { ctx.onProgress(msg); last = msg; }
        continue;
      }
      if (job.status === 'cancelled') throw new ProviderError('pixelengine', 'The job was cancelled');
      if (job.status === 'failure') throw new ProviderError('pixelengine', job.error?.message ?? 'Generation failed');
      if (!job.output?.url) throw new ProviderError('pixelengine', 'The job succeeded without an output');
      // Signed URL, valid one hour: download now.
      ctx.onProgress('Downloading the result…');
      const file = await fetch(job.output.url, { signal: ctx.signal });
      if (!file.ok) throw new ProviderError('pixelengine', `Result download failed (${file.status})`);
      const data = Buffer.from(await file.arrayBuffer());
      const credits = typeof job.billing?.credits_charged === 'number' ? job.billing.credits_charged : PE[model.id]?.credits;
      const md = job.output.metadata ?? {};
      const isSheet = !!(md.frame_w && md.frame_h && md.frame_count);
      return {
        images: isSheet ? [] : [{ data }],
        sheet: isSheet ? { data, frameWidth: md.frame_w!, frameHeight: md.frame_h!, frameCount: md.frame_count! } : undefined,
        credits,
        cost: credits !== undefined ? credits * PE_DEFAULT_USD_PER_CREDIT : undefined,
        raw: { api_job_id: job.api_job_id, billing: job.billing, metadata: md },
      };
    }
  }

  return {
    id: 'pixelengine',
    name: 'Pixel Engine',
    website: 'https://pixelengine.ai',
    keyHelpUrl: 'https://pixelengine.ai/docs/api-reference',
    description: 'Pixel-art animation (Pixel Engine v1.1 / v1.5, Frame Engine, keyframes), native pixel-art images and background removal. Billed in credits, converted to dollars with your rate. Sprixy always opts your jobs out of training.',
    keyHint: 'pe_sk_…',
    credits: { defaultUsdPerCredit: PE_DEFAULT_USD_PER_CREDIT, help: 'Pixel Engine bills in credits: about 100 purchased credits or 200 monthly credits per dollar. Sprixy converts them with this rate for estimates and budgets (0.01 $ per credit, the price of purchased credits, by default).' },

    async validateKey(key) {
      const res = await fetch(`${API}/balance`, { headers: headers(key), signal: AbortSignal.timeout(10_000) });
      if (res.status === 401 || res.status === 403) return { ok: false, message: 'Pixel Engine rejected this key.' };
      if (!res.ok) return { ok: false, message: `Pixel Engine returned HTTP ${res.status}` };
      const b = (await res.json()) as { available?: number; total_balance?: number };
      return { ok: true, message: 'Key accepted by Pixel Engine', info: { availableCredits: b.available, totalCredits: b.total_balance } };
    },

    async getBalance(key) {
      try {
        const res = await fetch(`${API}/balance`, { headers: headers(key), signal: AbortSignal.timeout(8000) });
        if (res.status === 401 || res.status === 403) return { ok: false, reason: 'forbidden', message: 'Pixel Engine rejected this key.' };
        if (!res.ok) return { ok: false, reason: 'unavailable', message: `Pixel Engine returned HTTP ${res.status}` };
        const b = (await res.json()) as { available?: number };
        if (typeof b.available !== 'number') return { ok: false, reason: 'unavailable', message: 'Pixel Engine did not return a balance' };
        return { ok: true, usd: b.available * PE_DEFAULT_USD_PER_CREDIT, credits: b.available, detail: `${b.available} credits` };
      } catch (e) {
        return { ok: false, reason: 'unavailable', message: (e as Error).message };
      }
    },

    async listModels() {
      return PIXELENGINE_MODELS;
    },

    async estimate(model, req): Promise<CostEstimate> {
      const credits = costOf(model, req);
      return { usd: credits * PE_DEFAULT_USD_PER_CREDIT, credits, source: 'catalog', breakdown: `${credits} credits (${model.name})` };
    },

    async run(model, req, ctx) {
      const idem = `sprixy-${randomUUID()}`;
      const endpoint = model.endpoint;
      // Saved before sending: if the server stops now, the resume replays this exact request instead of paying twice.
      ctx.onSubmitted({ requestId: '', endpoint, extra: { idempotencyKey: idem } });
      ctx.onProgress('Submitting to Pixel Engine…');
      const jobId = await submit(model, req, ctx, idem);
      ctx.onSubmitted({ requestId: jobId, endpoint, extra: { idempotencyKey: idem } });
      return wait(jobId, ctx, model);
    },

    async resume(model, handle, req, ctx) {
      let jobId = handle.requestId;
      if (!jobId) {
        const idem = typeof handle.extra?.idempotencyKey === 'string' ? handle.extra.idempotencyKey : `sprixy-${randomUUID()}`;
        jobId = await submit(model, req, ctx, idem);
        ctx.onSubmitted({ requestId: jobId, endpoint: handle.endpoint, extra: { idempotencyKey: idem } });
      }
      return wait(jobId, ctx, model);
    },

    async cancel(handle: ProviderHandle, key) {
      if (!handle.requestId) return;
      await fetch(`${API}/cancel`, { method: 'POST', headers: headers(key), body: JSON.stringify({ api_job_id: handle.requestId }), signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    },
  };
}
