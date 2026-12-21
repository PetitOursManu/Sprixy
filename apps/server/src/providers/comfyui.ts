import { randomUUID } from 'node:crypto';
import { getDb, parseJson } from '../db/index.js';
import { decryptSecret } from '../lib/crypto.js';
import { HttpError, ProviderError } from '../lib/errors.js';
import type { Capability, ImageInput, ModelDef, ProviderAdapter, ProviderHandle, RunContext, TaskRequest, TaskResult } from './types.js';

/**
 * Self-hosted ComfyUI (stock server API: POST /prompt, GET /history/{id}, GET /view, POST /upload/image, POST /interrupt,
 * POST /queue). The administrator sets the server URL and imports workflows in ComfyUI's API format, declaring which
 * node fields receive the prompt, the image, the seed… and which node saves the result. Each workflow is a model.
 * There is no per-user key and no provider cost (it runs on your own GPU).
 */

export interface NodeField { node: string; field: string }

/** Where Sprixy writes its parameters in a workflow, and which node's images are the result. */
export interface ComfyIo {
  prompt?: NodeField;
  negativePrompt?: NodeField;
  seed?: NodeField;
  width?: NodeField;
  height?: NodeField;
  /** A LoadImage node field: receives the uploaded input image. */
  image?: NodeField;
  strength?: NodeField;
  /** Number of images per run (e.g. EmptyLatentImage.batch_size). */
  batch?: NodeField;
  /** Node whose `images` are the result (SaveImage). */
  output: string;
}

export interface ComfyConfig { baseUrl: string; authEnc?: string | null }

export interface ComfyWorkflowRow {
  id: string;
  name: string;
  description: string;
  capability: Capability;
  workflow_json: string;
  io_json: string;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export const COMFY_CAPABILITIES = ['txt2img', 'edit', 'img2img', 'removeBg'] as const;

export function getComfyConfig(): ComfyConfig | null {
  const row = getDb().get<{ value_json: string }>(`SELECT value_json FROM instance_settings WHERE key = 'comfyui'`);
  const c = parseJson<ComfyConfig | null>(row?.value_json, null);
  return c?.baseUrl ? c : null;
}

/** Only http(s), no credentials in the URL, no query or fragment. Set by an administrator only. */
export function normalizeComfyUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new HttpError(400, 'INVALID_URL', 'Invalid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, 'INVALID_URL', 'The ComfyUI URL must use http or https');
  if (u.username || u.password) throw new HttpError(400, 'INVALID_URL', 'Put credentials in the authorization header field, not in the URL');
  if (u.search || u.hash) throw new HttpError(400, 'INVALID_URL', 'The ComfyUI URL must not have a query string or fragment');
  return u.toString().replace(/\/+$/, '');
}

function requestInit(c: ComfyConfig, init: RequestInit = {}): RequestInit {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (c.authEnc) headers.Authorization = decryptSecret(c.authEnc);
  // Never follow redirects: the server must answer at the URL the administrator set.
  return { ...init, headers, redirect: 'error' };
}

export async function comfyFetch(c: ComfyConfig, path: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<Response> {
  const signal = init.signal ?? AbortSignal.timeout(timeoutMs);
  return fetch(`${c.baseUrl}${path}`, { ...requestInit(c, init), signal });
}

async function comfyJson<T>(res: Response, what: string): Promise<T> {
  const text = await res.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* text */ }
  if (!res.ok) {
    const e = (body as { error?: { message?: string; type?: string } | string; node_errors?: unknown })?.error;
    const msg = typeof e === 'string' ? e : e?.message ?? String(text).slice(0, 300);
    throw new ProviderError('comfyui', `${what} failed (${res.status}): ${msg}`, res.status, body);
  }
  return body as T;
}

export function listWorkflows(): ComfyWorkflowRow[] {
  return getDb().all<ComfyWorkflowRow>('SELECT * FROM comfy_workflows ORDER BY name');
}

function workflowModel(w: ComfyWorkflowRow): ModelDef {
  const io = parseJson<ComfyIo>(w.io_json, { output: '' });
  return {
    id: `comfyui:${w.id}`, provider: 'comfyui', name: w.name, description: w.description || 'ComfyUI workflow on your own server.',
    capabilities: [w.capability], endpoint: w.id, maxRefs: io.image ? 1 : 0,
    pricing: { unit: 'request', usd: 0, note: 'Self-hosted: no provider cost' }, quality: 3, speed: 3, tags: ['self-hosted', 'comfyui'],
    singleImage: !io.batch,
  };
}

/** Workflow in ComfyUI's API format: an object keyed by node id, each node with `class_type` and `inputs`. */
export type ComfyWorkflow = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

/** Check a workflow and its declared inputs/outputs. Returns the problems (empty when valid). */
export function validateWorkflow(wf: unknown, io: ComfyIo, capability: Capability): string[] {
  const problems: string[] = [];
  if (!wf || typeof wf !== 'object' || Array.isArray(wf)) return ['The workflow must be a JSON object in ComfyUI’s API format (Workflow → Export (API)).'];
  const nodes = wf as Record<string, unknown>;
  for (const [id, n] of Object.entries(nodes)) {
    const node = n as { class_type?: unknown; inputs?: unknown };
    if (typeof node?.class_type !== 'string' || !node.inputs || typeof node.inputs !== 'object') problems.push(`Node ${id} has no class_type/inputs: export the workflow in API format.`);
  }
  if (problems.length) return problems;
  const w = wf as ComfyWorkflow;
  const check = (label: string, f: NodeField | undefined) => {
    if (!f) return;
    if (!w[f.node]) problems.push(`${label}: node ${f.node} does not exist`);
    else if (!(f.field in w[f.node].inputs)) problems.push(`${label}: node ${f.node} (${w[f.node].class_type}) has no input "${f.field}"`);
  };
  check('prompt', io.prompt); check('negativePrompt', io.negativePrompt); check('seed', io.seed); check('width', io.width);
  check('height', io.height); check('image', io.image); check('strength', io.strength); check('batch', io.batch);
  if (!io.output || !w[io.output]) problems.push(`output: node ${io.output || '(none)'} does not exist`);
  if (capability === 'txt2img' && !io.prompt) problems.push('A text-to-image workflow needs a prompt field');
  if ((capability === 'edit' || capability === 'img2img' || capability === 'removeBg') && !io.image) problems.push(`A ${capability} workflow needs an image field (a LoadImage node)`);
  if (capability === 'img2img' && !io.strength) problems.push('An image-to-image workflow needs a strength (denoise) field');
  return problems;
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('Cancelled')); }, { once: true });
});

function inputImage(req: TaskRequest): ImageInput | undefined {
  if (req.task === 'edit') return req.images[0];
  if (req.task === 'img2img' || req.task === 'removeBg' || req.task === 'animate') return req.image;
  return undefined;
}

interface HistoryEntry {
  outputs?: Record<string, { images?: { filename: string; subfolder?: string; type?: string }[] }>;
  status?: { status_str?: string; completed?: boolean; messages?: unknown[] };
}

export function comfyAdapter(pollMs = 1500): ProviderAdapter {
  const config = () => {
    const c = getComfyConfig();
    if (!c) throw new ProviderError('comfyui', 'ComfyUI is not set up on this instance');
    return c;
  };
  const workflow = (model: ModelDef) => {
    const row = getDb().get<ComfyWorkflowRow>('SELECT * FROM comfy_workflows WHERE id = ?', model.endpoint);
    if (!row) throw new ProviderError('comfyui', `Workflow ${model.name} no longer exists`);
    return { row, wf: JSON.parse(row.workflow_json) as ComfyWorkflow, io: parseJson<ComfyIo>(row.io_json, { output: '' }) };
  };

  async function wait(c: ComfyConfig, promptId: string, io: ComfyIo, ctx: RunContext): Promise<TaskResult> {
    let announced = false;
    for (;;) {
      await sleep(pollMs, ctx.signal);
      const hist = await comfyJson<Record<string, HistoryEntry>>(await comfyFetch(c, `/history/${encodeURIComponent(promptId)}`, { signal: ctx.signal }), 'History');
      const entry = hist[promptId];
      if (!entry) { if (!announced) { ctx.onProgress('Running on ComfyUI…'); announced = true; } continue; }
      if (entry.status?.status_str === 'error') throw new ProviderError('comfyui', 'The workflow failed on the ComfyUI server (see its console)');
      const images = entry.outputs?.[io.output]?.images ?? [];
      if (!images.length) {
        if (entry.status?.completed === false) continue;
        throw new ProviderError('comfyui', `The output node ${io.output} produced no image`);
      }
      ctx.onProgress('Downloading the result…');
      const files: Buffer[] = [];
      for (const im of images) {
        const q = new URLSearchParams({ filename: im.filename, subfolder: im.subfolder ?? '', type: im.type ?? 'output' });
        const res = await comfyFetch(c, `/view?${q}`, { signal: ctx.signal });
        if (!res.ok) throw new ProviderError('comfyui', `Download of ${im.filename} failed (${res.status})`);
        files.push(Buffer.from(await res.arrayBuffer()));
      }
      return { images: files.map((data) => ({ data })), raw: { promptId } };
    }
  }

  return {
    id: 'comfyui',
    name: 'ComfyUI (self-hosted)',
    website: 'https://www.comfy.org',
    keyHelpUrl: 'https://docs.comfy.org/development/comfyui-server/comms_routes',
    description: 'Your own ComfyUI server: an administrator sets its URL and imports workflows (API format) with their inputs and outputs. No provider cost.',
    instance: { configured: () => !!getComfyConfig(), help: 'An administrator sets the server URL under Settings → ComfyUI.' },

    async validateKey() {
      return { ok: true, message: 'ComfyUI needs no key' };
    },

    async listModels() {
      if (!getComfyConfig()) return [];
      return listWorkflows().map(workflowModel);
    },

    async estimate() {
      return { usd: 0, source: 'catalog', breakdown: 'Self-hosted ComfyUI: no provider cost' };
    },

    async run(model, req, ctx) {
      const c = config();
      const { wf, io } = workflow(model);
      const set = (f: NodeField | undefined, v: unknown) => { if (f && v !== undefined && wf[f.node]) wf[f.node].inputs[f.field] = v; };
      const img = inputImage(req);
      if (io.image && img) {
        ctx.onProgress('Uploading the input image to ComfyUI…');
        const form = new FormData();
        form.append('image', new Blob([new Uint8Array(img.data)], { type: img.mime }), `sprixy_${randomUUID()}.png`);
        form.append('type', 'input');
        form.append('overwrite', 'true');
        const up = await comfyJson<{ name: string; subfolder?: string }>(await comfyFetch(c, '/upload/image', { method: 'POST', body: form, signal: ctx.signal }), 'Upload');
        set(io.image, up.subfolder ? `${up.subfolder}/${up.name}` : up.name);
      }
      if ('prompt' in req) set(io.prompt, req.prompt);
      if ('negativePrompt' in req) set(io.negativePrompt, req.negativePrompt);
      set(io.seed, 'seed' in req && req.seed !== undefined ? req.seed : Math.floor(Math.random() * 2 ** 31));
      if ('width' in req && req.width) set(io.width, req.width);
      if ('height' in req && req.height) set(io.height, req.height);
      if (req.task === 'img2img') set(io.strength, req.strength);
      if ('numImages' in req) set(io.batch, req.numImages);
      const promptId = randomUUID();
      ctx.onProgress('Queueing on ComfyUI…');
      const res = await comfyFetch(c, '/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: wf, client_id: 'sprixy', prompt_id: promptId }), signal: ctx.signal });
      const sub = await comfyJson<{ prompt_id?: string }>(res, 'Queue prompt');
      const id = sub.prompt_id ?? promptId;
      ctx.onSubmitted({ requestId: id, endpoint: model.endpoint });
      return wait(c, id, io, ctx);
    },

    async resume(model, handle, _req, ctx) {
      return wait(config(), handle.requestId, workflow(model).io, ctx);
    },

    async cancel(handle: ProviderHandle) {
      const c = getComfyConfig();
      if (!c || !handle.requestId) return;
      const json = (b: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
      await comfyFetch(c, '/queue', json({ delete: [handle.requestId] }), 10_000).catch(() => undefined);
      await comfyFetch(c, '/interrupt', json({ prompt_id: handle.requestId }), 10_000).catch(() => undefined);
    },
  };
}
