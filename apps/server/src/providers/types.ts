import type { ParamMapping, SchemaSet } from './schemaMapping.js';

/**
 * Every AI provider Sprixy can call. The single source of truth: API enums, the registry (which must have one adapter
 * per id, checked by the compiler) and the web UI (which reads `GET /api/v1/providers`) all derive from this list.
 */
export const PROVIDER_IDS = ['fal', 'openrouter', 'pixelengine', 'replicate', 'comfyui'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export function isProviderId(v: string): v is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(v);
}

export type Capability = 'txt2img' | 'img2img' | 'edit' | 'animate' | 'removeBg' | 'train';

/** LoRA compatibility family: a LoRA only works with models of the same family. */
export const LORA_FAMILIES = ['z-image', 'flux2-klein-4b', 'flux2-klein-9b', 'flux2-dev', 'qwen-image', 'qwen-image-edit-2511', 'flux1'] as const;
export type LoraFamily = (typeof LORA_FAMILIES)[number];

export type PriceUnit = 'megapixel' | 'image' | 'second' | 'step' | 'request' | 'token' | 'video' | 'unknown';

export interface ModelPricing {
  unit: PriceUnit;
  /** USD per unit. */
  usd: number;
  /** USD per unit when LoRAs are used (separate endpoint on fal). */
  loraUsd?: number;
  /** Edit endpoints that bill input + output megapixels. */
  countsInputMegapixels?: boolean;
  /** Per-resolution price for video models (USD per second). */
  perResolution?: Record<string, number>;
  /** Video models billed on seconds computed at a fixed fps. */
  billingFps?: number;
  /** Providers billing in credits: credits per unit (`usd` is then credits × the default dollar rate). */
  credits?: number;
  note?: string;
}

export interface ModelDef {
  id: string;
  provider: ProviderId;
  name: string;
  description: string;
  capabilities: Capability[];
  endpoint: string;
  loraEndpoint?: string;
  editEndpoint?: string;
  editLoraEndpoint?: string;
  loraFamily?: LoraFamily;
  maxLoras?: number;
  maxRefs?: number;
  pricing: ModelPricing;
  /** 1 (low) – 5 (high), curated guidance. */
  quality: number;
  speed: number;
  tags: string[];
  /** The endpoint returns one image per call (no `num_images`): Sprixy makes one call per requested image. */
  singleImage?: boolean;
  /** Approximate parameter count, shown to help pick a model (e.g. "32B"). */
  size?: string;
  /** Animation models that return frames directly (a sprite sheet), with their limits. */
  frames?: FrameModelLimits;
  /** Image models that draw native pixel art: request the target size itself (in px) instead of a large picture. */
  nativeSize?: { min: number; max: number };
  /** Discovered dynamically from the provider's catalog. */
  dynamic?: boolean;
  /** A model the user added by its provider id: how Sprixy's parameters map onto its input (see schemaMapping.ts). */
  custom?: CustomModelSpec;
}

export interface FrameModelLimits {
  output: 'sheet';
  min: number;
  max: number;
  /** Frame count must be even. */
  even: boolean;
  minSide?: number;
  maxSide: number;
  /** Frames keep the input's pixels (no re-pixelization needed). */
  nativePixels: boolean;
  /** Draws the frames between a start and an end pose. */
  keyframes?: boolean;
}

export interface CustomModelSpec {
  /** Row id in `custom_models`. */
  rowId: string;
  mapping: ParamMapping;
  /** Provider-specific data kept with the model (e.g. the Replicate version id). */
  extra?: Record<string, unknown>;
  /** Unit price as the provider reports it (unit kept verbatim, e.g. "megapixels", "images", "seconds"). */
  price: { unit: string; usd: number; currency: string } | null;
}

/** A model in a provider's own catalog, before it is added to Sprixy. */
export interface RemoteModel {
  endpoint: string;
  name: string;
  category: string | null;
  description: string;
  thumbnailUrl: string | null;
  status: string | null;
}

export interface RemoteModelDetail extends RemoteModel {
  /** Provider-specific data to keep with the added model. */
  extra?: Record<string, unknown>;
  kind: string | null;
  tags: string[];
  schemas: SchemaSet | null;
  price: { unit: string; usd: number; currency: string } | null;
}

export interface ImageInput {
  data: Buffer;
  mime: string;
}

export interface LoraRef {
  path: string;
  scale: number;
}

export type TaskRequest =
  | { task: 'txt2img'; prompt: string; negativePrompt?: string; width: number; height: number; numImages: number; seed?: number; loras?: LoraRef[] }
  | { task: 'edit'; prompt: string; images: ImageInput[]; width?: number; height?: number; numImages: number; seed?: number; loras?: LoraRef[] }
  | { task: 'img2img'; prompt: string; image: ImageInput; strength: number; width?: number; height?: number; numImages: number; seed?: number; loras?: LoraRef[] }
  | { task: 'animate'; prompt: string; image: ImageInput; numFrames: number; fps: number; resolution: string; negativePrompt?: string; seed?: number; endImage?: ImageInput; colors?: number }
  | { task: 'removeBg'; image: ImageInput }
  | { task: 'train'; zip: Buffer; steps: number; learningRate?: number; defaultCaption?: string; triggerWord?: string; trainingType?: string; isStyle?: boolean };

export interface TaskResult {
  images: { url?: string; data?: Buffer }[];
  /** A video, as a URL or already downloaded (providers whose links expire or need the key). */
  video?: { url?: string; data?: Buffer };
  /** Frames returned as a horizontal sprite sheet (frame-based animation models). */
  sheet?: { url?: string; data?: Buffer; frameWidth: number; frameHeight: number; frameCount: number; /** Frames on a flat key-colour matte to remove. */ matte?: boolean };
  /** Credits charged, for providers billing in credits (converted with the user's rate). */
  credits?: number;
  lora?: { url: string; configUrl?: string };
  /** Real cost if the provider reports it. */
  cost?: number;
  seed?: number;
  raw?: unknown;
}

export interface CostEstimate {
  usd: number | null;
  /** 'live' = from provider pricing API, 'catalog' = curated static price, 'unknown'. */
  source: 'live' | 'catalog' | 'unknown';
  breakdown: string;
  /** Providers billing in credits: the estimate in credits (`usd` then uses the user's dollar rate). */
  credits?: number;
}

/**
 * What an adapter needs to find an upstream request again (resume after a restart, cancel). Stored as JSON with the
 * generation, so adapters may keep their own data in `extra` (e.g. an idempotency key).
 */
export interface ProviderHandle {
  /** Upstream request id. Empty while the request is prepared but not yet accepted by the provider. */
  requestId: string;
  endpoint: string;
  statusUrl?: string | null;
  responseUrl?: string | null;
  cancelUrl?: string | null;
  extra?: Record<string, unknown>;
}

/** @deprecated use ProviderHandle */
export type ResumeHandle = ProviderHandle;

export interface RunContext {
  apiKey: string;
  signal: AbortSignal;
  onProgress(msg: string): void;
  /**
   * Persist the upstream handle so the job can be resumed or cancelled after a restart. May be called several times
   * (e.g. once before sending with an idempotency key, then with the provider's request id).
   */
  onSubmitted(handle: ProviderHandle): void;
}

export interface KeyCheck {
  ok: boolean;
  message: string;
  info?: Record<string, unknown>;
}

export interface ProviderAdapter {
  id: ProviderId;
  name: string;
  website: string;
  keyHelpUrl: string;
  /** One or two sentences shown next to the key field in Settings. */
  description: string;
  /** Format hint for the key field, e.g. "pe_sk_…". */
  keyHint?: string;
  /** Example of a model id, for providers whose models can be added by id. */
  modelIdExample?: string;
  /** When the API key itself may not read the balance: how to get a read-only billing key. */
  billingKeyHelp?: string;
  /**
   * No per-user key: the administrator configures the provider for the whole instance (e.g. a self-hosted ComfyUI).
   * `configured()` tells whether it is set up; jobs then run with an empty key.
   */
  instance?: { configured(): boolean; help: string };
  /** The provider bills in credits: default dollar value of one credit (each user can change it) and an explanation. */
  credits?: { defaultUsdPerCredit: number; help: string };
  validateKey(key: string): Promise<KeyCheck>;
  listModels(key?: string): Promise<ModelDef[]>;
  estimate(model: ModelDef, req: TaskRequest, key?: string): Promise<CostEstimate>;
  run(model: ModelDef, req: TaskRequest, ctx: RunContext): Promise<TaskResult>;
  /** Continue a request submitted before a restart (same billing: never submits a second paid request). */
  resume?(model: ModelDef, handle: ProviderHandle, req: TaskRequest, ctx: RunContext): Promise<TaskResult>;
  /** Ask the provider to stop a submitted request (best effort). */
  cancel?(handle: ProviderHandle, key: string): Promise<void>;
  /** Search the provider's own model catalog (to add a model by its id). */
  searchModels?(query: { q?: string; category?: string; cursor?: string }, key?: string): Promise<{ items: RemoteModel[]; nextCursor: string | null }>;
  /** Metadata, input/output schemas and price of one model. Throws a 404 HttpError for an unknown id. */
  describeModel?(endpoint: string, key?: string): Promise<RemoteModelDetail>;
  /**
   * Several requests for the same model in one provider call (cheaper or faster), e.g. Pixel Engine's /animate-batch.
   * `run` returns one result per request, in order.
   */
  batch?: {
    limits(model: ModelDef): { min: number; max: number } | null;
    /** Estimated cost of each request when sent together (same order). */
    estimate(model: ModelDef, reqs: TaskRequest[]): CostEstimate[];
    run(model: ModelDef, reqs: TaskRequest[], ctxs: RunContext[]): Promise<TaskResult>[];
  };
  /** Remaining prepaid balance, when the provider exposes it to this key. */
  getBalance?(key: string): Promise<BalanceCheck>;
}

export type BalanceCheck =
  | { ok: true; usd: number; detail?: string; credits?: number }
  | { ok: false; reason: 'forbidden' | 'unavailable'; message: string };

export function megapixels(w: number, h: number): number {
  return Math.ceil(((w * h) / 1_000_000) * 100) / 100;
}
