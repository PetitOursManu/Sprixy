/**
 * @sprixy/client — minimal typed client for the Sprixy REST API.
 * Works in Node ≥ 18 and browsers (uses fetch). Used by the MCP server and by external apps (Mocky, Muse…).
 */

export interface SprixyClientOptions {
  /** Base URL of the Sprixy instance, e.g. https://sprixy.example.com */
  baseUrl: string;
  /** API token created in Settings → API tokens (spx_…). */
  token?: string;
  /** Custom transport (used by the server-hosted MCP endpoint). */
  transport?: (req: { method: string; path: string; body?: unknown; headers: Record<string, string> }) => Promise<{ status: number; body: unknown; headers?: Record<string, string> }>;
  fetch?: typeof fetch;
}

export class SprixyError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export type JobTask = 'generate' | 'variant' | 'directions' | 'animate' | 'removeBg' | 'inpaint' | 'train' | 'reskin';

export interface Generation {
  id: string;
  projectId: string | null;
  task: JobTask;
  kind: string | null;
  modelId: string;
  provider: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';
  progress: string | null;
  prompt: string;
  finalPrompt: string | null;
  estimatedCost: number | null;
  actualCost: number | null;
  costSource: string | null;
  error: string | null;
  warnings: string[];
  extra: Record<string, unknown> | null;
  outputAssetIds: string[];
  createdAt: number;
  finishedAt: number | null;
}

export interface Asset {
  id: string;
  projectId: string;
  parentId: string | null;
  kind: string;
  name: string;
  width: number;
  height: number;
  frames: { name: string; rect: { x: number; y: number; w: number; h: number }; duration?: number }[] | null;
  meta: Record<string, unknown>;
  favorite: boolean;
  tags: string[];
  fileUrl: string;
  createdAt: number;
}

/** A model added by its provider id (any fal.ai endpoint…), with how Sprixy maps its parameters. */
export interface CustomModel {
  id: string;
  modelId: string;
  provider: string;
  endpoint: string;
  name: string;
  description: string;
  category: string | null;
  status: 'ready' | 'needs_confirmation';
  capabilities: string[];
  mapping: Record<string, unknown> | null;
  choices: { key: 'image' | 'capability'; options: string[]; selected: string | null; reason: string }[];
  warnings: string[];
  usedFields: string[];
  price: { unit: string; usd: number; currency: string } | null;
}

/** One animation of a series (an action in one direction). */
export interface SeriesItem {
  key: string; name: string; action: string; presetId: string | null; direction: string; assetId: string; frames: number; fps: number; loop: boolean;
  generationId: string | null; attempts: number; status: Generation['status']; progress: string | null; error: string | null;
  outputAssetId: string | null; estimatedCost: number | null; actualCost: number | null;
}

export interface AnimationSeries {
  id: string; projectId: string; baseAssetId: string; name: string;
  /** running → finishing (shared canvas being computed) → succeeded | partial | failed */
  status: 'running' | 'finishing' | 'succeeded' | 'partial' | 'failed';
  canvas: { width: number; height: number; groundY: number } | null;
  items: SeriesItem[];
  cost: { estimated: number; actual: number };
}

/** A part of a UI kit sheet. */
export interface UiKitPart {
  id: string; name: string; group: string; state: 'normal' | 'hover' | 'pressed' | 'disabled' | null;
  rect: { x: number; y: number; w: number; h: number };
  slice9: { left: number; top: number; right: number; bottom: number } | null;
}

export interface UiKit {
  id: string; projectId: string; name: string; brief: string; step: 'mockups' | 'sheet' | 'review' | 'final';
  mockups: { assetId: string; url: string | null }[]; chosenMockupId: string | null;
  sheet: { assetId: string; url: string | null; width: number; height: number } | null;
  parts: UiKitPart[];
  jobs: { mockups: { id: string; status: string; progress: string | null; error: string | null; cost: number | null } | null; sheet: { id: string; status: string; progress: string | null; error: string | null; cost: number | null } | null };
  finalAssetId: string | null;
}

/** A one-time link that takes the raw bytes of an image (15 minutes, one use). */
export interface UploadLink {
  id: string; token: string; path: string; url: string; method: 'PUT'; expiresAt: number; maxBytes: number;
  /** Ready-to-run commands: replace <file> with the local path. */
  curl: string; powershell: string;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  artDirection: Record<string, unknown>;
  effectivePalette: string[];
  assetCount?: number;
}

export class SprixyClient {
  readonly baseUrl: string;
  private token?: string;
  private transport?: SprixyClientOptions['transport'];
  private fetchImpl: typeof fetch;

  constructor(opts: SprixyClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token;
    this.transport = opts.transport;
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** Low-level JSON request. */
  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let status: number, data: unknown;
    if (this.transport) {
      const r = await this.transport({ method, path, body, headers });
      status = r.status;
      data = r.body;
    } else {
      const res = await this.fetchImpl(this.baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      status = res.status;
      const text = await res.text();
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    }
    if (status >= 400) {
      const err = (data as { error?: { code?: string; message?: string; details?: unknown } })?.error;
      throw new SprixyError(status, err?.code ?? 'HTTP_ERROR', err?.message ?? `HTTP ${status}`, err?.details);
    }
    return data as T;
  }

  /** Raw binary download (exports, files). */
  async download(path: string): Promise<{ data: Uint8Array; contentType: string; filename?: string }> {
    if (this.transport) {
      const r = await this.transport({ method: 'GET', path, headers: this.token ? { Authorization: `Bearer ${this.token}` } : {} });
      if (r.status >= 400) throw new SprixyError(r.status, 'HTTP_ERROR', `Download failed (${r.status})`);
      const cd = r.headers?.['content-disposition'] ?? '';
      return { data: r.body as Uint8Array, contentType: r.headers?.['content-type'] ?? 'application/octet-stream', filename: /filename="([^"]+)"/.exec(cd)?.[1] };
    }
    const res = await this.fetchImpl(this.baseUrl + path, { headers: this.token ? { Authorization: `Bearer ${this.token}` } : {} });
    if (!res.ok) throw new SprixyError(res.status, 'HTTP_ERROR', `Download failed (${res.status})`);
    const cd = res.headers.get('content-disposition') ?? '';
    return { data: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? 'application/octet-stream', filename: /filename="([^"]+)"/.exec(cd)?.[1] };
  }

  /** Send raw bytes (an image file) to an upload link path from createUpload(). */
  async sendUpload(path: string, data: Uint8Array): Promise<Asset> {
    const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': 'application/octet-stream' };
    let status: number, body: unknown;
    if (this.transport) {
      const r = await this.transport({ method: 'PUT', path, body: data, headers });
      status = r.status;
      body = r.body;
    } else {
      const res = await this.fetchImpl(this.baseUrl + path, { method: 'PUT', headers, body: new Blob([data as Uint8Array<ArrayBuffer>]) });
      status = res.status;
      const t = await res.text();
      try { body = t ? JSON.parse(t) : null; } catch { body = t; }
    }
    if (status >= 400) {
      const err = (body as { error?: { code?: string; message?: string } })?.error;
      throw new SprixyError(status, err?.code ?? 'HTTP_ERROR', err?.message ?? `HTTP ${status}`);
    }
    return body as Asset;
  }

  // ── Convenience methods ──
  listProjects() { return this.request<{ items: Project[] }>('GET', '/api/v1/projects'); }
  getProject(id: string) { return this.request<Project>('GET', `/api/v1/projects/${id}`); }
  createProject(body: { name: string; description?: string; artDirection?: Record<string, unknown> }) { return this.request<Project>('POST', '/api/v1/projects', body); }
  updateArtDirection(id: string, patch: Record<string, unknown>) { return this.request('PUT', `/api/v1/projects/${id}/art-direction`, patch); }
  listModels(capability?: string) { return this.request<{ items: unknown[]; defaults: Record<string, string> }>('GET', `/api/v1/models${capability ? `?capability=${capability}` : ''}`); }
  /** `needsCostCap`: the price is unknown, so the job only runs with `maxCostUsd` (counted against the budgets). */
  estimate(spec: Record<string, unknown>) { return this.request<{ estimate: { usd: number | null; source: string; breakdown: string }; needsCostCap: boolean; finalPrompt: string; warnings: string[] }>('POST', '/api/v1/generations/estimate', spec); }
  searchProviderModels(provider: string, q: { q?: string; category?: string; cursor?: string } = {}) { return this.request<{ items: { endpoint: string; name: string; category: string | null; description: string; status: string | null; added: boolean }[]; nextCursor: string | null }>('GET', `/api/v1/providers/${encodeURIComponent(provider)}/models/search${qs(q)}`); }
  listCustomModels(provider?: string) { return this.request<{ items: CustomModel[] }>('GET', `/api/v1/models/custom${qs({ provider })}`); }
  addCustomModel(body: { provider: string; endpoint: string; choices?: { image?: string; capability?: 'removeBg' } }) { return this.request<CustomModel>('POST', '/api/v1/models/custom', body); }
  updateCustomModel(id: string, patch: { name?: string; choices?: { image?: string; capability?: 'removeBg' }; refresh?: boolean }) { return this.request<CustomModel>('PATCH', `/api/v1/models/custom/${encodeURIComponent(id)}`, patch); }
  deleteCustomModel(id: string) { return this.request<{ ok: true }>('DELETE', `/api/v1/models/custom/${encodeURIComponent(id)}`); }
  startJob(spec: Record<string, unknown>) { return this.request<Generation>('POST', '/api/v1/generations', spec); }
  getGeneration(id: string) { return this.request<Generation>('GET', `/api/v1/generations/${id}`); }
  cancelGeneration(id: string) { return this.request<Generation>('POST', `/api/v1/generations/${id}/cancel`); }
  listGenerations(q: Record<string, string | number | undefined> = {}) { return this.request<{ items: Generation[]; total: number }>('GET', `/api/v1/generations${qs(q)}`); }
  searchAssets(q: Record<string, string | number | boolean | undefined> = {}) { return this.request<{ items: Asset[]; total: number }>('GET', `/api/v1/assets${qs(q)}`); }
  getAsset(id: string) { return this.request<Asset & { variants: Asset[] }>('GET', `/api/v1/assets/${id}`); }
  updateAsset(id: string, patch: Record<string, unknown>) { return this.request<Asset>('PATCH', `/api/v1/assets/${id}`, patch); }
  processAsset(id: string, steps: unknown[], mode: 'preview' | 'replace' | 'new' = 'new') { return this.request('POST', `/api/v1/assets/${id}/process`, { steps, mode }); }
  /** Keep a draft asset (reskin preview); delete it to discard. */
  acceptDraft(id: string) { return this.request<Asset>('POST', `/api/v1/assets/${encodeURIComponent(id)}/accept`); }
  deleteAsset(id: string) { return this.request('DELETE', `/api/v1/assets/${encodeURIComponent(id)}`); }
  importImage(body: { projectId: string; image: string; name?: string; kind?: string; pipeline?: unknown[]; tags?: string[] }) { return this.request<Asset>('POST', '/api/v1/assets/import', body); }
  /** One-time upload link: { projectId, … } creates an asset, { assetId, asNew? } replaces its pixels (a retouch keeps the frames). */
  createUpload(body: { projectId?: string; assetId?: string; name?: string; kind?: string; pipeline?: unknown[]; asNew?: boolean }) { return this.request<UploadLink>('POST', '/api/v1/uploads', body); }
  /** Replace the pixels of an asset with a PNG data URI (same size when it has frames). */
  replaceAssetImage(id: string, image: string, opts: { saveAsNew?: boolean; name?: string } = {}) { return this.request<Asset>('PUT', `/api/v1/assets/${encodeURIComponent(id)}/image`, { image, ...opts }); }
  usage(days = 30) { return this.request('GET', `/api/v1/usage?days=${days}`); }
  /** Generation presets saved in a project (named job settings). */
  listPresets(projectId: string) { return this.request<{ items: { id: string; name: string; description: string; task: string; spec: Record<string, unknown> }[] }>('GET', `/api/v1/projects/${encodeURIComponent(projectId)}/presets`); }
  savePreset(projectId: string, body: { name: string; description?: string; task: 'generate' | 'variant' | 'directions' | 'animate'; spec: Record<string, unknown> }, id?: string) {
    return this.request(id ? 'PUT' : 'POST', id ? `/api/v1/presets/${encodeURIComponent(id)}` : `/api/v1/projects/${encodeURIComponent(projectId)}/presets`, body);
  }
  deletePreset(id: string) { return this.request('DELETE', `/api/v1/presets/${encodeURIComponent(id)}`); }
  estimatePreset(id: string, overrides: Record<string, unknown> = {}) { return this.request<{ estimate: { usd: number | null; source: string; breakdown: string }; needsCostCap: boolean; finalPrompt: string; warnings: string[] }>('POST', `/api/v1/presets/${encodeURIComponent(id)}/estimate`, overrides); }
  runPreset(id: string, overrides: Record<string, unknown> = {}) { return this.request<Generation>('POST', `/api/v1/presets/${encodeURIComponent(id)}/run`, overrides); }
  listAnimationPresets(projectId?: string) { return this.request<{ items: { id: string; name: string; action: string; frames: number; fps: number; loop: boolean; builtin: boolean }[] }>('GET', `/api/v1/animation-presets${qs({ projectId })}`); }
  saveAnimationPreset(body: { name: string; action: string; frames: number; fps: number; loop?: boolean; projectId?: string | null }, id?: string) {
    return this.request(id ? 'PUT' : 'POST', id ? `/api/v1/animation-presets/${encodeURIComponent(id)}` : '/api/v1/animation-presets', body);
  }
  deleteAnimationPreset(id: string) { return this.request('DELETE', `/api/v1/animation-presets/${encodeURIComponent(id)}`); }
  estimateSeries(spec: Record<string, unknown>) { return this.request<{ items: unknown[]; batches: string[][]; total: { usd: number | null; knownUsd: number }; needsCostCap: boolean; warnings: string[] }>('POST', '/api/v1/series/estimate', spec); }
  startSeries(spec: Record<string, unknown>) { return this.request<AnimationSeries>('POST', '/api/v1/series', spec); }
  getSeries(id: string) { return this.request<AnimationSeries>('GET', `/api/v1/series/${encodeURIComponent(id)}`); }
  listSeries(q: { projectId?: string; assetId?: string } = {}) { return this.request<{ items: AnimationSeries[] }>('GET', `/api/v1/series${qs(q)}`); }
  retrySeries(id: string, maxCostUsd?: number) { return this.request<AnimationSeries>('POST', `/api/v1/series/${encodeURIComponent(id)}/retry`, maxCostUsd ? { maxCostUsd } : {}); }
  cancelSeries(id: string) { return this.request<AnimationSeries>('POST', `/api/v1/series/${encodeURIComponent(id)}/cancel`); }
  listUiKits(projectId: string) { return this.request<{ items: UiKit[] }>('GET', `/api/v1/projects/${encodeURIComponent(projectId)}/ui-kits`); }
  createUiKit(body: { projectId: string; name: string; brief: string; mockups?: number; modelId?: string; maxCostUsd?: number }) { return this.request<UiKit>('POST', '/api/v1/ui-kits', body); }
  getUiKit(id: string) { return this.request<UiKit>('GET', `/api/v1/ui-kits/${encodeURIComponent(id)}`); }
  uiKitMoreMockups(id: string, body: { count?: number; modelId?: string; maxCostUsd?: number } = {}) { return this.request<UiKit>('POST', `/api/v1/ui-kits/${encodeURIComponent(id)}/mockups`, body); }
  chooseUiKitMockup(id: string, body: { assetId: string; modelId?: string; maxCostUsd?: number }) { return this.request<UiKit>('POST', `/api/v1/ui-kits/${encodeURIComponent(id)}/choose`, body); }
  useUiKitSheet(id: string, assetId: string) { return this.request<UiKit>('POST', `/api/v1/ui-kits/${encodeURIComponent(id)}/sheet`, { assetId }); }
  sliceUiKit(id: string, opts: { mergeDistance?: number; minArea?: number } = {}) { return this.request<UiKit>('POST', `/api/v1/ui-kits/${encodeURIComponent(id)}/slice`, opts); }
  saveUiKitParts(id: string, body: { parts?: UiKitPart[]; name?: string }) { return this.request<UiKit>('PUT', `/api/v1/ui-kits/${encodeURIComponent(id)}/parts`, body); }
  finalizeUiKit(id: string) { return this.request<UiKit>('POST', `/api/v1/ui-kits/${encodeURIComponent(id)}/finalize`); }
  /** ComfyUI workflows available as models (`comfyui:<id>`). Configuring the server and workflows is admin-only. */
  listComfyWorkflows() { return this.request<{ configured: boolean; items: { id: string; modelId: string; name: string; capability: string }[] }>('GET', '/api/v1/comfyui/workflows'); }
  getComfySettings() { return this.request<{ configured: boolean; baseUrl: string | null; hasAuthHeader: boolean; status: { ok: boolean; version: string | null; message: string } }>('GET', '/api/v1/admin/comfyui'); }
  setComfySettings(body: { baseUrl: string | null; authHeader?: string | null }) { return this.request('PUT', '/api/v1/admin/comfyui', body); }
  saveComfyWorkflow(body: { name: string; description?: string; capability: 'txt2img' | 'edit' | 'img2img' | 'removeBg'; workflow: Record<string, unknown>; io: Record<string, unknown> }, id?: string) {
    return this.request(id ? 'PUT' : 'POST', id ? `/api/v1/admin/comfyui/workflows/${encodeURIComponent(id)}` : '/api/v1/admin/comfyui/workflows', body);
  }
  deleteComfyWorkflow(id: string) { return this.request('DELETE', `/api/v1/admin/comfyui/workflows/${encodeURIComponent(id)}`); }
  /** Per-provider settings, e.g. `usdPerCredit` for providers billing in credits (Pixel Engine). */
  getProviderSettings(provider: string) { return this.request<{ usdPerCredit: number | null; defaultUsdPerCredit: number | null }>('GET', `/api/v1/providers/${encodeURIComponent(provider)}/settings`); }
  setProviderSettings(provider: string, body: { usdPerCredit: number | null }) { return this.request<{ usdPerCredit: number | null; defaultUsdPerCredit: number | null }>('PUT', `/api/v1/providers/${encodeURIComponent(provider)}/settings`, body); }

  /** Start a job and wait until it finishes (polling). */
  async run(spec: Record<string, unknown>, opts: { intervalMs?: number; timeoutMs?: number; onProgress?: (g: Generation) => void } = {}): Promise<Generation> {
    let g = await this.startJob(spec);
    const deadline = Date.now() + (opts.timeoutMs ?? 15 * 60_000);
    while (g.status === 'queued' || g.status === 'running') {
      if (Date.now() > deadline) throw new SprixyError(408, 'TIMEOUT', `Generation ${g.id} still ${g.status} after timeout`);
      await new Promise((r) => setTimeout(r, opts.intervalMs ?? 2000));
      g = await this.getGeneration(g.id);
      opts.onProgress?.(g);
    }
    return g;
  }
}

function qs(q: Record<string, string | number | boolean | undefined>): string {
  const p = Object.entries(q).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return p.length ? `?${p.join('&')}` : '';
}
