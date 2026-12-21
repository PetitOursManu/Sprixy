import { z } from 'zod';
import {
  type RGBAImage, type Frame,
  removeBackgroundFlood, estimateBackgroundColor, removeKeyColorRegions, contentBounds, crop, pixelize, resizeCanvas, runPipeline, hardenAlpha, removeOrphans,
  addOutline, makeSeamless, upscaleInteger, flipHorizontal, packSheet, autoSlice, sliceGrid, alignFrames, applyMask,
  resizeNearest, applyPalette, paletteFromHex, createImage, blit,
  reskinReport, applyReskin, keyColorTest, reduceColors,
  sliceUiSheet,
} from '@sprixy/core';
import { getDb, parseJson } from '../db/index.js';
import { newId } from '../lib/crypto.js';
import { badRequest, HttpError } from '../lib/errors.js';
import { decodeImage, encodePng, fetchBinary, flattenOnColor } from '../lib/images.js';
import { getModel, getProvider, DEFAULT_MODELS } from '../providers/registry.js';
import { PRESET_LORAS, SPRITESHEET_LORA_ID } from '../providers/catalog.js';
import type { ModelDef, TaskRequest, TaskResult, CostEstimate, Capability, LoraRef, ImageInput, ProviderHandle, RunContext } from '../providers/types.js';
import { getSecret, invalidateBalances } from './keys.js';
import { assertWithinBudget } from './budget.js';
import { usdPerCredit } from './providerSettings.js';
import {
  GENERATABLE_KINDS, KIND_SPECS, KEY_BG, buildPrompt, characterCanvas, characterSettingsSchema, generationSize, normalizeArtDirection, paletteSteps, paletteOf,
  type ArtDirection, type GeneratableKind, type PostProcessOptions, type AssetKind,
} from './artDirection.js';
import { assertProject, createAsset, getAssetRow, loadAssetImage, loadSourceImage, imagePalette, type AssetDto } from './assets.js';
import { extractFrames } from './video.js';
import { buildTrainingZip } from './datasets.js';
import { deliverWebhook } from './webhooks.js';
import { getKitRow, updateKit } from './uikitStore.js';
import { config } from '../config.js';

// ───────────────────────────── Schemas ─────────────────────────────

const loraSel = z.object({ loraId: z.string(), scale: z.number().min(0).max(4).optional() });

export const postProcessSchema = z.object({
  removeBackground: z.enum(['flood', 'ai', 'none']).optional(),
  pixelize: z.boolean().optional(),
  palette: z.enum(['project', 'auto', 'none', 'source']).optional(),
  maxColors: z.number().int().min(2).max(256).optional(),
  outline: z.boolean().optional(),
  cleanup: z.boolean().optional(),
  dither: z.enum(['none', 'floyd-steinberg', 'atkinson', 'bayer2', 'bayer4', 'bayer8']).optional(),
});

/** The most the caller accepts to pay for one job. Required when the price is unknown; refuses a job estimated above it. */
const costCap = {
  maxCostUsd: z.number().positive().max(10_000).optional()
    .describe('Most you accept to pay for this job (USD). Required when the price is unknown; counted against your budgets in that case.'),
};

export const jobSpecSchema = z.discriminatedUnion('task', [
  z.object({
    task: z.literal('generate'),
    ...costCap,
    projectId: z.string(),
    kind: z.enum(GENERATABLE_KINDS),
    prompt: z.string().min(1).max(2000),
    name: z.string().max(200).optional(),
    modelId: z.string().optional(),
    count: z.number().int().min(1).max(4).default(1),
    width: z.number().int().min(4).max(1024).optional(),
    height: z.number().int().min(4).max(1024).optional(),
    loras: z.array(loraSel).max(3).optional(),
    referenceAssetIds: z.array(z.string()).max(4).optional(),
    seed: z.number().int().min(0).optional(),
    postprocess: postProcessSchema.optional(),
    tags: z.array(z.string()).max(20).optional(),
    /** Guided character settings for this job (override the project's art direction). */
    character: characterSettingsSchema.partial().extend({ perspective: z.enum(['side', 'top-down', 'three-quarter', 'isometric', 'front']).optional() }).optional(),
  }),
  z.object({
    task: z.literal('variant'),
    ...costCap,
    assetId: z.string(),
    prompt: z.string().min(1).max(2000),
    modelId: z.string().optional(),
    count: z.number().int().min(1).max(4).default(1),
    strength: z.number().min(0.05).max(1).default(0.55),
    lockPalette: z.boolean().default(true),
    loras: z.array(loraSel).max(3).optional(),
    seed: z.number().int().min(0).optional(),
  }),
  z.object({
    task: z.literal('directions'),
    ...costCap,
    assetId: z.string(),
    directions: z.union([z.literal(4), z.literal(8)]).default(4),
    baseDirection: z.enum(['south', 'east']).default('south'),
    modelId: z.string().optional(),
    lockPalette: z.boolean().default(true),
  }),
  z.object({
    task: z.literal('animate'),
    ...costCap,
    assetId: z.string(),
    /** What the character does (required for `video`, `sheet` and `frames`; ignored by `charsheet`). */
    action: z.string().max(500).default(''),
    /**
     * `video`: image-to-video model, frames extracted. `sheet`: an edit model draws N frames at once.
     * `charsheet`: Qwen Image Edit 2511 + sprite-sheet LoRA draws a full 4-direction sheet (walk ×3, attack ×2, hurt ×1).
     * `frames`: a model that animates pixel art and returns the frames directly (Pixel Engine).
     */
    method: z.enum(['video', 'sheet', 'charsheet', 'frames']).default('video'),
    /** `frames` method: end pose; the model draws the in-between frames (keyframes). */
    endAssetId: z.string().optional(),
    frames: z.number().int().min(2).max(24).default(8),
    fps: z.number().int().min(2).max(30).default(10),
    modelId: z.string().optional(),
    resolution: z.string().optional(),
    lockPalette: z.boolean().default(true),
  }),
  z.object({
    task: z.literal('removeBg'),
    ...costCap,
    assetId: z.string(),
    modelId: z.string().optional(),
  }),
  z.object({
    task: z.literal('inpaint'),
    ...costCap,
    assetId: z.string(),
    prompt: z.string().min(1).max(1000),
    /** Region to repaint, in asset pixels. Everything outside stays byte-identical. */
    rect: z.object({ x: z.number().int().min(0), y: z.number().int().min(0), w: z.number().int().min(1), h: z.number().int().min(1) }),
    /** Current pixels (PNG data URI) when editing unsaved work in the editor; defaults to the stored asset. */
    image: z.string().startsWith('data:image/png;base64,').optional(),
    modelId: z.string().optional(),
    lockPalette: z.boolean().default(true),
    seed: z.number().int().min(0).optional(),
  }),
  z.object({
    task: z.literal('reskin'),
    ...costCap,
    assetId: z.string(),
    /** New outfit or material, e.g. "red plate armor", "made of ice". Changes that alter the silhouette are refused. */
    prompt: z.string().min(1).max(1000),
    modelId: z.string().optional(),
    /** strict: one new colour per original colour, identical on every frame. free: keep the model's pixels inside the silhouette. */
    consistency: z.enum(['strict', 'free']).default('strict'),
    /** Final palette: the project palette, or the colours of the result (reduced). */
    palette: z.enum(['project', 'auto']).default('auto'),
    seed: z.number().int().min(0).optional(),
  }),
  z.object({
    task: z.literal('uikit'),
    ...costCap,
    kitId: z.string(),
    /** mockups: whole-screen mockups from the brief. sheet: the components of the chosen mockup, isolated on a sheet. */
    stage: z.enum(['mockups', 'sheet']),
    count: z.number().int().min(1).max(4).default(2),
    modelId: z.string().optional(),
    seed: z.number().int().min(0).optional(),
  }),
  z.object({
    task: z.literal('train'),
    ...costCap,
    name: z.string().min(1).max(120),
    datasetId: z.string(),
    modelId: z.string().default(DEFAULT_MODELS.train),
    steps: z.number().int().min(100).max(10000).default(1000),
    learningRate: z.number().positive().max(0.01).optional(),
    triggerWord: z.string().max(60).optional(),
    trainingType: z.enum(['content', 'style', 'balanced']).optional(),
    projectId: z.string().optional(),
  }),
]);

export type JobSpec = z.infer<typeof jobSpecSchema>;

// ───────────────────────────── Execution context ─────────────────────────────

interface Ctx {
  genId: string;
  userId: string;
  signal: AbortSignal;
  progress(msg: string): void;
  call(model: ModelDef, req: TaskRequest): Promise<TaskResult>;
}

interface Plan {
  task: JobSpec['task'];
  projectId: string | null;
  kind: string | null;
  model: ModelDef;
  prompt: string;
  finalPrompt: string;
  estimate: CostEstimate;
  calls: { model: ModelDef; req: TaskRequest }[];
  warnings: string[];
  execute(ctx: Ctx): Promise<{ assets: AssetDto[]; extra?: Record<string, unknown> }>;
}

const running = new Map<string, AbortController>();

// ───────────────────────────── Helpers ─────────────────────────────

const DEFAULT_POST: PostProcessOptions = { removeBackground: 'flood', pixelize: true, palette: 'project', outline: false, cleanup: true };

async function pngInput(img: RGBAImage): Promise<ImageInput> {
  return { data: await encodePng(img), mime: 'image/png' };
}

/** Upscale a small sprite (nearest) and flatten it on the key color so image/video models see it clearly. */
function referenceFrom(img: RGBAImage, target = 1024): RGBAImage {
  const k = Math.max(1, Math.floor(target / Math.max(img.width, img.height)));
  return flattenOnColor(upscaleInteger(img, k), KEY_BG.rgb);
}

async function resultImages(res: TaskResult, signal: AbortSignal): Promise<{ img: RGBAImage; raw: Buffer }[]> {
  const out: { img: RGBAImage; raw: Buffer }[] = [];
  for (const im of res.images) {
    const raw = im.data ?? (im.url ? await fetchBinary(im.url, { signal }) : null);
    if (!raw) continue;
    out.push({ img: await decodeImage(raw), raw });
  }
  if (!out.length) throw new Error('The provider returned no image');
  return out;
}

function getAssetFrames(row: { frames_json: string | null }): Frame[] | null {
  return parseJson<Frame[] | null>(row.frames_json, null);
}

/** Remove the key-colored background an AI model painted (flood fill + key-tinted shadows / fringes). */
export function cutKey(img: RGBAImage, tolerance = 16, global = false): RGBAImage {
  const key = estimateBackgroundColor(img);
  return removeKeyColorRegions(removeBackgroundFlood(img, { tolerance, global }), { key });
}

export interface ToSpriteOptions {
  target: { width: number; height: number };
  transparent: boolean;
  anchor: 'center' | 'bottom-center';
  post: PostProcessOptions;
  ad: ArtDirection;
  sourcePalette?: string[];
  seamless?: boolean;
  /** Exact height of the subject in pixels (guided characters); otherwise it fills the target. */
  contentHeight?: number;
}

/** Deterministic conversion of a raw AI image into a clean, true-grid pixel-art asset. */
export function toSprite(raw: RGBAImage, o: ToSpriteOptions): RGBAImage {
  let img = raw;
  if (o.transparent && o.post.removeBackground === 'flood') {
    // Models never paint the exact key color: measure it, flood-fill it, then clear key-tinted
    // shadows and background enclosed between limbs.
    img = cutKey(img, 16);
  }
  if (o.seamless) img = makeSeamless(img);
  if (o.post.pixelize) {
    if (o.transparent) {
      const b = contentBounds(img, 127);
      if (!b) throw new Error('The generated image is empty after background removal — try another prompt or disable background removal');
      const margin = Math.min(o.target.width, o.target.height) >= 16 ? 2 : 0;
      const fit = Math.max(b.w / Math.max(1, o.target.width - margin), b.h / Math.max(1, o.target.height - margin));
      // A guided character keeps its exact height, unless it would then be too wide for the canvas.
      const s = o.contentHeight ? Math.max(b.h / o.contentHeight, b.w / Math.max(1, o.target.width - margin)) : fit;
      const w = Math.max(1, Math.min(o.target.width, Math.round(b.w / s)));
      const h = Math.max(1, Math.min(o.target.height, Math.round(b.h / s)));
      img = pixelize(crop(img, b), { width: w, height: h });
      img = resizeCanvas(img, o.target.width, o.target.height, o.anchor);
      if (o.anchor === 'bottom-center' && margin) {
        // keep a 1px floor margin
        const lifted = createImage(img.width, img.height);
        blit(lifted, img, 0, -1);
        img = lifted;
      }
    } else {
      img = pixelize(img, { width: o.target.width, height: o.target.height });
    }
  }
  img = runPipeline(img, paletteSteps(o.ad, o.post, o.sourcePalette));
  if (o.transparent) {
    img = hardenAlpha(img);
    if (o.post.cleanup) img = removeOrphans(img);
    if (o.post.outline) img = addOutline(img, { color: 'auto', mode: 'inner' });
  }
  return img;
}

function projectArtDirection(userId: string, projectId: string): ArtDirection {
  const p = assertProject(userId, projectId);
  return normalizeArtDirection(parseJson(p.art_direction, {}));
}

interface ResolvedLora { ref: LoraRef; trigger?: string; name: string }

function resolveLoras(userId: string, model: ModelDef, sel: { loraId: string; scale?: number }[], warnings: string[]): ResolvedLora[] {
  const out: ResolvedLora[] = [];
  for (const s of sel) {
    const preset = PRESET_LORAS.find((p) => p.id === s.loraId);
    const row = preset ? null : getDb().get<{ name: string; family: string; path: string; trigger_word: string | null; default_scale: number }>('SELECT * FROM loras WHERE id = ? AND user_id = ?', s.loraId, userId);
    const l = preset
      ? { name: preset.name, family: preset.family, path: preset.path, trigger: preset.triggerWord, scale: s.scale ?? preset.defaultScale }
      : row
        ? { name: row.name, family: row.family, path: row.path, trigger: row.trigger_word ?? undefined, scale: s.scale ?? row.default_scale }
        : null;
    if (!l) { warnings.push(`LoRA ${s.loraId} not found — skipped`); continue; }
    if (!model.loraFamily || l.family !== model.loraFamily || !model.loraEndpoint && !model.editLoraEndpoint) {
      warnings.push(`LoRA "${l.name}" (${l.family}) is not compatible with ${model.name} — skipped`);
      continue;
    }
    // Trigger words are joined with commas: drop trailing punctuation ("Pixel art style." → "Pixel art style").
    out.push({ ref: { path: l.path, scale: l.scale }, trigger: l.trigger?.trim().replace(/[.,;:\s]+$/, '') || undefined, name: l.name });
  }
  return out.slice(0, model.maxLoras ?? 3);
}

async function pickModel(userId: string, id: string | undefined, fallbacks: (string | undefined)[], cap: Capability, alt?: Capability): Promise<ModelDef> {
  const candidates = [id, ...fallbacks, DEFAULT_MODELS[cap]].filter((x): x is string => !!x);
  for (const c of candidates) {
    try {
      const m = await getModel(c, userId);
      if (m.capabilities.includes(cap) || (alt && m.capabilities.includes(alt))) return m;
      if (c === id) throw badRequest(`Model ${m.name} cannot do "${cap}"`);
    } catch (e) {
      if (c === id) throw e;
    }
  }
  throw badRequest(`No model available for ${cap}`);
}

async function sumEstimates(userId: string, calls: { model: ModelDef; req: TaskRequest }[]): Promise<CostEstimate> {
  let usd = 0, unknown = false, live = true;
  const parts: string[] = [];
  for (const c of calls) {
    let key: string | undefined;
    try { key = getSecret(userId, c.model.provider); } catch { key = undefined; }
    let e = await getProvider(c.model.provider).estimate(c.model, c.req, key);
    if (e.credits !== undefined) {
      // Billed in credits: the dollar value follows the rate the payer configured.
      const rate = usdPerCredit(userId, c.model.provider);
      if (rate !== null) e = { ...e, usd: e.credits * rate, breakdown: `${e.breakdown} × $${rate}/credit` };
    }
    if (e.usd === null) unknown = true; else usd += e.usd;
    if (e.source !== 'live') live = false;
    parts.push(`${c.model.name}: ${e.breakdown}`);
  }
  return { usd: unknown && usd === 0 ? null : usd, source: unknown ? 'unknown' : live ? 'live' : 'catalog', breakdown: parts.join(' + ') };
}

/**
 * Size asked from a model that draws native pixel art: the target itself, within the model's limits (sides even above
 * 64 px, longest side at most 4× the shortest).
 */
export function nativeSize(target: { width: number; height: number }, lim: { min: number; max: number }): { width: number; height: number } {
  const k = Math.min(1, lim.max / Math.max(target.width, target.height));
  let w = Math.max(lim.min, Math.round(target.width * k)), h = Math.max(lim.min, Math.round(target.height * k));
  if (w > h * 4) h = Math.ceil(w / 4);
  if (h > w * 4) w = Math.ceil(h / 4);
  if (Math.max(w, h) > 64) { w = Math.min(lim.max, even(w)); h = Math.min(lim.max, even(h)); }
  return { width: w, height: h };
}

// ───────────────────── UI kits ─────────────────────

const SHADING_HINT: Record<ArtDirection['shading'], string> = {
  flat: 'flat colors', cel: 'cel shading with 2-3 tones per color', soft: 'soft shading', dithered: 'dithered shading',
};

// ───────────────────── Reskin ─────────────────────

/** Words that ask for a new shape rather than a new look (English and French). Returns the matched words, or null. */
const SHAPE_CHANGES: RegExp[] = [
  /\b(wings?|ailes?|ailé)\b/i,
  /\b(tail|tails)\b/i,
  /\b(horns?|cornes?|antlers?)\b/i,
  /\b(capes?|cloaks?|capuche|hood(?:ed)?|backpack|sac à dos)\b/i,
  /\b(extra|additional|more|deux|trois|plus de)\s+(arms?|legs?|heads?|bras|jambes?|têtes?)\b/i,
  /\b(bigger|larger|longer|taller|wider|huge|giant|oversized|plus grande?s?|plus longue?s?|énorme|géante?)\b/i,
  /\b(hold(?:ing|s)?|carry(?:ing)?|wield(?:ing|s)?|tient|tenant|porte|portant)\b\s+(?:a|an|the|un|une|le|la|des)?\s*\w+/i,
  /\b(add|adds|adding|ajoute|ajouter|with a new|avec un nouveau|avec une nouvelle)\b.*\b(weapon|sword|shield|staff|bow|axe|spear|hat|arme|épée|bouclier|bâton|arc|hache|lance|chapeau)s?\b/i,
];

export function silhouetteChange(prompt: string): string | null {
  for (const re of SHAPE_CHANGES) {
    const m = re.exec(prompt);
    if (m) return m[0].trim();
  }
  return null;
}

/** Copy the alpha channel of `from` onto `img` (same size). */
function restoreAlpha(img: RGBAImage, from: RGBAImage): RGBAImage {
  const out = createImage(img.width, img.height);
  out.data.set(img.data);
  for (let i = 3; i < out.data.length; i += 4) out.data[i] = from.data[i];
  return out;
}

// ───────────────────── Frame models (Pixel Engine) ─────────────────────

/** Default model for the `frames` method, and for keyframes. */
export const DEFAULT_FRAMES_MODEL = 'pixelengine:pixel-engine-v1.1';
export const DEFAULT_KEYFRAMES_MODEL = 'pixelengine:keyframes';

const even = (n: number) => Math.ceil(n / 2) * 2;

/** Frame count a model accepts, closest to the request. */
export function framesFor(lim: NonNullable<ModelDef['frames']>, wanted: number): number {
  let n = Math.max(lim.min, Math.min(lim.max, wanted));
  if (lim.even && n % 2) n = n + 1 <= lim.max ? n + 1 : n - 1;
  return n;
}

/**
 * Canvas sent to a frame model: room to move around the sprite (1.5×), an aspect ratio between 1:2 and 2:1, within the
 * model's size limits. Native-pixel models get the sprite at its own size; others get an integer upscale.
 */
export function frameCanvas(w: number, h: number, lim: NonNullable<ModelDef['frames']>): { padW: number; padH: number; scale: number } {
  let padW = even(w * 1.5), padH = even(h * 1.5);
  if (lim.nativePixels && Math.max(padW, padH) > lim.maxSide) { padW = even(w); padH = even(h); }
  if (padW > padH * 2) padH = even(padW / 2);
  if (padH > padW * 2) padW = even(padH / 2);
  if (lim.nativePixels) {
    if (Math.max(padW, padH) > lim.maxSide) throw badRequest(`The sprite is too large for this model (${lim.maxSide} px max per side)`);
    return { padW, padH, scale: 1 };
  }
  const scale = Math.max(1, Math.ceil((lim.minSide ?? 1) / Math.min(padW, padH)));
  if (Math.max(padW, padH) * scale > lim.maxSide) throw badRequest(`The sprite cannot be scaled within this model's limits (${lim.minSide}–${lim.maxSide} px)`);
  return { padW, padH, scale };
}

async function planFramesAnimation(
  userId: string,
  spec: Extract<JobSpec, { task: 'animate' }>,
  base: AssetRowLike,
  img: RGBAImage,
  ad: ArtDirection,
  paletteFix: (f: RGBAImage) => RGBAImage,
  sourcePalette: string[] | undefined,
  warnings: string[],
): Promise<Plan> {
  let model = await pickModel(userId, spec.modelId, [ad.models.animate], 'animate');
  const explicit = !!spec.modelId;
  if (!model.frames) {
    if (explicit) throw badRequest(`${model.name} returns a video: use the "video" method, or pick a frame model such as ${DEFAULT_FRAMES_MODEL}`);
    model = await getModel(DEFAULT_FRAMES_MODEL, userId);
  }
  if (spec.endAssetId && !model.frames!.keyframes) {
    if (explicit) throw badRequest(`${model.name} cannot draw in-between frames: use ${DEFAULT_KEYFRAMES_MODEL} with an end pose`);
    model = await getModel(DEFAULT_KEYFRAMES_MODEL, userId);
  }
  if (!spec.endAssetId && model.frames!.keyframes) throw badRequest(`${model.name} needs an end pose (endAssetId)`);
  const lim = model.frames!;
  const n = framesFor(lim, spec.frames);
  if (n !== spec.frames) warnings.push(`${model.name} draws ${n} frames (you asked ${spec.frames})`);

  const { padW, padH, scale } = frameCanvas(img.width, img.height, lim);
  const prepare = (src: RGBAImage) => {
    const padded = resizeCanvas(src, padW, padH, 'center');
    // The general pipeline works on large pictures: upscale, on a flat key color it removes with the background.
    return lim.nativePixels ? padded : flattenOnColor(upscaleInteger(padded, scale), KEY_BG.rgb);
  };
  let endImage: ImageInput | undefined;
  if (spec.endAssetId) {
    const end = await loadAssetImage(getAssetRow(userId, spec.endAssetId));
    if (end.width > padW || end.height > padH) throw badRequest('The end pose must not be larger than the start sprite');
    endImage = await pngInput(prepare(end));
  }
  const colors = Math.max(2, Math.min(256, sourcePalette?.length || paletteOf(ad).length || ad.palette.maxColors || 32));
  const finalPrompt = `${spec.action}, performed in place, same character design, colors and facing direction, pixel art`;
  const req: TaskRequest = { task: 'animate', prompt: finalPrompt, image: await pngInput(prepare(img)), numFrames: n, fps: spec.fps, resolution: '', colors, endImage };
  if (req.image.data.length > 5 * 1024 * 1024) throw badRequest('The prepared image is larger than 5 MB');
  const calls = [{ model, req }];
  const durations = Array.from({ length: n }, () => Math.round(1000 / spec.fps));
  return {
    task: 'animate', projectId: base.project_id, kind: 'animation', model, prompt: spec.action, finalPrompt, warnings, calls,
    estimate: await sumEstimates(userId, calls),
    async execute(ctx) {
      const res = await ctx.call(model, req);
      if (!res.sheet) throw new Error(`${model.name} returned no frames`);
      const data = res.sheet.data ?? (res.sheet.url ? await fetchBinary(res.sheet.url, { signal: ctx.signal }) : null);
      if (!data) throw new Error(`${model.name} returned no frames`);
      ctx.progress('Locking the palette on every frame…');
      const sheetImg = await decodeImage(data);
      const raw = sliceGrid(sheetImg, { frameWidth: res.sheet.frameWidth, frameHeight: res.sheet.frameHeight }).images.slice(0, res.sheet.frameCount);
      let frames = raw.map((f) => {
        let g = lim.keyframes || res.sheet!.matte ? cutKey(f, 18) : f;
        if (!lim.nativePixels) g = cutKey(g, 18);
        if (g.width !== padW || g.height !== padH) g = pixelize(g, { width: padW, height: padH });
        return paletteFix(g);
      });
      let x0 = padW, y0 = padH, x1 = 0, y1 = 0;
      for (const f of frames) { const b = contentBounds(f); if (b) { x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); } }
      if (x1 > x0 && y1 > y0) frames = frames.map((f) => crop(f, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }));
      const sheet = packSheet(frames, { columns: Math.min(frames.length, 8), durations: durations.slice(0, frames.length) });
      const asset = await createAsset({
        userId, projectId: base.project_id, kind: 'animation', name: `${base.name} · ${spec.action}`.slice(0, 120), image: sheet.image, source: data, parentId: base.id, generationId: ctx.genId,
        frames: sheet.frames, meta: { fps: spec.fps, action: spec.action, method: 'frames', modelId: model.id, palette: sourcePalette, endAssetId: spec.endAssetId }, tags: ['animation'],
      });
      return { assets: [asset], extra: { credits: res.credits ?? null } };
    },
  };
}

type AssetRowLike = ReturnType<typeof getAssetRow>;

const DIRECTION_TEXT: Record<string, string> = {
  south: 'front view, facing the camera',
  east: 'side view facing right',
  north: 'back view, facing away from the camera',
  west: 'side view facing left',
  'south-east': 'three-quarter front view facing down-right',
  'north-east': 'three-quarter back view facing up-right',
  'south-west': 'three-quarter front view facing down-left',
  'north-west': 'three-quarter back view facing up-left',
};
const MIRROR: Record<string, string> = { west: 'east', east: 'west', 'south-west': 'south-east', 'north-west': 'north-east', 'south-east': 'south-west', 'north-east': 'north-west' };

/** Models without `num_images` get one call per image (seed offset so the results differ). */
function perImageRequests(model: ModelDef, req: TaskRequest): TaskRequest[] {
  if (!model.singleImage || !('numImages' in req) || req.numImages <= 1) return [req];
  return Array.from({ length: req.numImages }, (_, i) => ({ ...req, numImages: 1, seed: req.seed !== undefined ? req.seed + i : undefined }) as TaskRequest);
}

async function callAll(ctx: Ctx, model: ModelDef, reqs: TaskRequest[]): Promise<{ seed?: number; imgs: { img: RGBAImage; raw: Buffer }[] }> {
  let seed: number | undefined;
  const imgs: { img: RGBAImage; raw: Buffer }[] = [];
  for (let i = 0; i < reqs.length; i++) {
    if (reqs.length > 1) ctx.progress(`Image ${i + 1}/${reqs.length}…`);
    const res = await ctx.call(model, reqs[i]);
    seed ??= res.seed;
    imgs.push(...await resultImages(res, ctx.signal));
  }
  return { seed, imgs };
}

// ───────────────────── Character sheet (Qwen Edit 2511 + LoRA) ─────────────────────

/** Layout learned by the sprite-sheet LoRA: 6 columns × 4 rows of 32×48 frames. */
export const CHARSHEET = {
  modelId: 'fal:qwen-image-edit-2511',
  columns: 6, rows: 4, frameW: 32, frameH: 48, size: 768,
  directions: ['south', 'west', 'east', 'north'] as const,
  /** Column → action (frame index inside the action). */
  columnsLayout: [['walk', 0], ['walk', 1], ['walk', 2], ['attack', 0], ['attack', 1], ['hurt', 0]] as const,
};

/** Prompt in the exact wording the LoRA was trained on. */
export function charSheetPrompt(): string {
  const row = (n: string, dir: string, back = '') =>
    `${n} row is 3 walking frames ${back}facing ${dir}, 2 arm swing attack frames ${back}facing ${dir}, and 1 hurt frame ${back}facing ${dir}.`;
  return [
    'Create a pixel art spritesheet of the character in the image. Keep the appearance the same.',
    'The spritesheet is a 6 by 4 grid of four rows and six columns of frames -',
    row('First', 'down'), row('Second', 'left'), row('Third', 'right'), row('Fourth', 'up', 'back view '),
  ].join(' ');
}

/** Cut a generated 6×4 sheet into 24 palette-fixed 32×48 frames (row-major). */
export function sliceCharacterSheet(sheet: RGBAImage, fix: (f: RGBAImage) => RGBAImage): RGBAImage[] {
  const { columns, rows, frameW, frameH } = CHARSHEET;
  const cut = cutKey(sheet, 16, true);
  const small = pixelize(cut, { width: columns * frameW, height: rows * frameH });
  return sliceGrid(small, { columns, rows }).images.map(fix);
}

async function planCharacterSheet(
  userId: string, spec: Extract<JobSpec, { task: 'animate' }>, base: ReturnType<typeof getAssetRow>, img: RGBAImage,
  paletteFix: (f: RGBAImage) => RGBAImage, warnings: string[],
): Promise<Plan> {
  if (spec.modelId && spec.modelId !== CHARSHEET.modelId) warnings.push(`The character sheet method always uses Qwen Image Edit 2511 — ${spec.modelId} ignored`);
  const model = await getModel(CHARSHEET.modelId);
  const loras = resolveLoras(userId, model, [{ loraId: SPRITESHEET_LORA_ID }], warnings);
  const finalPrompt = charSheetPrompt();
  const ref = await pngInput(referenceFrom(img, CHARSHEET.size));
  const req: TaskRequest = { task: 'edit', prompt: finalPrompt, images: [ref], width: CHARSHEET.size, height: CHARSHEET.size, numImages: 1, loras: loras.map((l) => l.ref) };
  const calls = [{ model, req }];
  const ms = Math.round(1000 / spec.fps);
  return {
    task: 'animate', projectId: base.project_id, kind: 'animation', model, prompt: spec.action || 'character sheet', finalPrompt, warnings, calls,
    estimate: await sumEstimates(userId, calls),
    async execute(ctx) {
      const [out] = await resultImages(await ctx.call(model, req), ctx.signal);
      ctx.progress('Slicing the 6×4 sheet…');
      const frames = sliceCharacterSheet(out.img, paletteFix);
      const names: string[] = [];
      CHARSHEET.directions.forEach((d) => CHARSHEET.columnsLayout.forEach(([a, i]) => names.push(a === 'hurt' ? `hurt_${d}` : `${a}_${d}_${i}`)));
      const full = packSheet(frames, { columns: CHARSHEET.columns, names, durations: frames.map(() => ms) });
      const assets: AssetDto[] = [await createAsset({
        userId, projectId: base.project_id, kind: 'spritesheet', name: `${base.name} · character sheet`.slice(0, 120), image: full.image, source: out.raw, parentId: base.id, generationId: ctx.genId,
        frames: full.frames, meta: { method: 'charsheet', modelId: model.id, layout: { columns: CHARSHEET.columns, rows: CHARSHEET.rows, directions: CHARSHEET.directions, actions: ['walk', 'walk', 'walk', 'attack', 'attack', 'hurt'] } },
        tags: ['animation', 'spritesheet', 'directions'],
      })];
      // One looping walk cycle per direction (frames 0-1-2-1).
      for (let r = 0; r < CHARSHEET.rows; r++) {
        const row = frames.slice(r * CHARSHEET.columns, (r + 1) * CHARSHEET.columns);
        const d = CHARSHEET.directions[r];
        const walk = [row[0], row[1], row[2], row[1]];
        const sheet = packSheet(walk, { columns: walk.length, names: walk.map((_, i) => `walk_${d}_${i}`), durations: walk.map(() => ms) });
        assets.push(await createAsset({
          userId, projectId: base.project_id, kind: 'animation', name: `${base.name} · walk ${d}`.slice(0, 120), image: sheet.image, parentId: base.id, generationId: ctx.genId,
          frames: sheet.frames, meta: { fps: spec.fps, action: `walk ${d}`, method: 'charsheet', modelId: model.id, direction: d }, tags: ['animation', 'walk'],
        }));
      }
      return { assets };
    },
  };
}

// ───────────────────────────── Planning ─────────────────────────────

export async function planJob(userId: string, spec: JobSpec): Promise<Plan> {
  const warnings: string[] = [];

  if (spec.task === 'generate') {
    const projectAd = projectArtDirection(userId, spec.projectId);
    const { perspective: perspectiveOverride, ...characterOverride } = spec.character ?? {};
    const ad: ArtDirection = { ...projectAd, perspective: perspectiveOverride ?? projectAd.perspective, character: { ...projectAd.character, ...characterOverride } };
    const kind = spec.kind as GeneratableKind;
    const kspec = KIND_SPECS[kind];
    const refIds = spec.referenceAssetIds ?? ad.referenceAssetIds;
    let model = await pickModel(userId, spec.modelId, [ad.models.image], 'txt2img', 'edit');
    const useRefs = refIds.length > 0 && model.capabilities.includes('edit');
    if (refIds.length && !useRefs) warnings.push(`${model.name} cannot use reference images — references ignored`);
    if (!model.capabilities.includes('txt2img') && !useRefs) model = await getModel(DEFAULT_MODELS.txt2img);
    const loras = resolveLoras(userId, model, spec.loras ?? ad.loras, warnings);
    // Guided characters: a target height in pixels; the canvas grows to hold it unless a size is given.
    const charHeight = kind === 'character' ? ad.character.height : null;
    const baseSize = charHeight ? characterCanvas(kspec.defaultSize(ad), charHeight) : kspec.defaultSize(ad);
    const target = { width: spec.width ?? baseSize.width, height: spec.height ?? baseSize.height };
    if (charHeight && charHeight > target.height - 1) throw badRequest(`A ${charHeight} px tall character needs a canvas at least ${charHeight + 1} px high`);
    const gsize = model.nativeSize ? nativeSize(target, model.nativeSize) : generationSize(target);
    if (model.nativeSize && (gsize.width < target.width || gsize.height < target.height)) warnings.push(`${model.name} draws at most ${model.nativeSize.max} px: the result is scaled up to ${target.width}×${target.height}`);
    const post: PostProcessOptions = { ...DEFAULT_POST, ...spec.postprocess, removeBackground: kspec.transparent ? spec.postprocess?.removeBackground ?? 'flood' : 'none' };
    const finalPrompt = buildPrompt(kind, spec.prompt, ad, {
      size: target,
      triggerWords: loras.map((l) => l.trigger ?? ''),
      extra: useRefs ? 'match the art style, palette and proportions of the reference images' : '',
    });
    const refImages: ImageInput[] = [];
    if (useRefs) for (const id of refIds.slice(0, model.maxRefs ?? 4)) refImages.push(await pngInput(referenceFrom(await loadAssetImage(getAssetRow(userId, id)))));
    const req: TaskRequest = useRefs
      ? { task: 'edit', prompt: finalPrompt, images: refImages, width: gsize.width, height: gsize.height, numImages: spec.count, seed: spec.seed, loras: loras.map((l) => l.ref) }
      : { task: 'txt2img', prompt: finalPrompt, width: gsize.width, height: gsize.height, numImages: spec.count, seed: spec.seed, loras: loras.map((l) => l.ref), negativePrompt: ad.negativePrompt };
    const reqs = perImageRequests(model, req);
    const calls: { model: ModelDef; req: TaskRequest }[] = reqs.map((r) => ({ model, req: r }));
    let bgModel: ModelDef | null = null;
    if (post.removeBackground === 'ai') {
      bgModel = await pickModel(userId, ad.models.removeBg, [], 'removeBg');
      for (let i = 0; i < spec.count; i++) calls.push({ model: bgModel, req: { task: 'removeBg', image: { data: Buffer.alloc(0), mime: 'image/png' } } });
    }
    return {
      task: 'generate', projectId: spec.projectId, kind, model, prompt: spec.prompt, finalPrompt, warnings,
      calls, estimate: await sumEstimates(userId, calls),
      async execute(ctx) {
        const res = await callAll(ctx, model, reqs);
        const imgs = res.imgs;
        const assets: AssetDto[] = [];
        for (let i = 0; i < imgs.length; i++) {
          let raw = imgs[i].img;
          let p = post;
          if (bgModel) {
            ctx.progress(`AI background removal ${i + 1}/${imgs.length}…`);
            const cut = await resultImages(await ctx.call(bgModel, { task: 'removeBg', image: { data: imgs[i].raw, mime: 'image/png' } }), ctx.signal);
            raw = cut[0].img.width === raw.width ? applyMask(raw, cut[0].img, 127) : cut[0].img;
            p = { ...post, removeBackground: 'none' };
          }
          ctx.progress(`Pixel-perfect post-processing ${i + 1}/${imgs.length}…`);
          const sprite = toSprite(raw, { target, transparent: kspec.transparent, anchor: kspec.anchor, post: p, ad, seamless: !!kspec.seamless, contentHeight: charHeight ?? undefined });
          const name = (spec.name ?? spec.prompt).slice(0, 80) + (imgs.length > 1 ? ` #${i + 1}` : '');
          assets.push(await createAsset({
            userId, projectId: spec.projectId, kind: kind as AssetKind, name, image: sprite, source: imgs[i].raw, generationId: ctx.genId,
            meta: { prompt: spec.prompt, modelId: model.id, seed: res.seed, palette: imagePalette(sprite), tileSize: kind === 'tileset' || kind === 'texture' ? ad.tileSize : undefined, loras: loras.map((l) => l.name) },
            tags: spec.tags ?? [kind],
          }));
        }
        return { assets };
      },
    };
  }

  if (spec.task === 'variant') {
    const base = getAssetRow(userId, spec.assetId);
    const ad = projectArtDirection(userId, base.project_id);
    const model = await pickModel(userId, spec.modelId, [ad.models.edit], 'edit', 'img2img');
    const loras = resolveLoras(userId, model, spec.loras ?? ad.loras, warnings);
    const img = await loadAssetImage(base);
    const ref = await pngInput(referenceFrom(img));
    const kind = (GENERATABLE_KINDS as readonly string[]).includes(base.kind) ? (base.kind as GeneratableKind) : 'sprite';
    const kspec = KIND_SPECS[kind];
    const finalPrompt = [
      ...loras.map((l) => l.trigger ?? ''),
      `Variation of the pixel art ${kind} in the reference image: ${spec.prompt}`,
      'keep exactly the same pixel art style, pixel size, proportions, perspective and color palette',
      kspec.transparent ? `plain flat solid ${KEY_BG.name} (${KEY_BG.hex}) background` : '',
    ].filter(Boolean).join(', ');
    const gsize = generationSize({ width: img.width, height: img.height });
    const req: TaskRequest = model.capabilities.includes('edit')
      ? { task: 'edit', prompt: finalPrompt, images: [ref], width: gsize.width, height: gsize.height, numImages: spec.count, seed: spec.seed, loras: loras.map((l) => l.ref) }
      : { task: 'img2img', prompt: finalPrompt, image: ref, strength: spec.strength, width: gsize.width, height: gsize.height, numImages: spec.count, seed: spec.seed, loras: loras.map((l) => l.ref) };
    const sourcePalette = spec.lockPalette ? imagePalette(img) : undefined;
    const reqs = perImageRequests(model, req);
    const calls = reqs.map((r) => ({ model, req: r }));
    return {
      task: 'variant', projectId: base.project_id, kind: base.kind, model, prompt: spec.prompt, finalPrompt, warnings, calls,
      estimate: await sumEstimates(userId, calls),
      async execute(ctx) {
        const { imgs } = await callAll(ctx, model, reqs);
        const assets: AssetDto[] = [];
        for (let i = 0; i < imgs.length; i++) {
          const sprite = toSprite(imgs[i].img, {
            target: { width: img.width, height: img.height }, transparent: kspec.transparent, anchor: kspec.anchor,
            post: { ...DEFAULT_POST, palette: sourcePalette ? 'source' : 'project', removeBackground: kspec.transparent ? 'flood' : 'none' }, ad, sourcePalette,
          });
          assets.push(await createAsset({
            userId, projectId: base.project_id, kind: base.kind, name: `${base.name} · ${spec.prompt}`.slice(0, 120), image: sprite, source: imgs[i].raw,
            parentId: base.id, generationId: ctx.genId, meta: { prompt: spec.prompt, modelId: model.id, variantOf: base.id, palette: imagePalette(sprite) }, tags: ['variant'],
          }));
        }
        return { assets };
      },
    };
  }

  if (spec.task === 'directions') {
    const base = getAssetRow(userId, spec.assetId);
    const ad = projectArtDirection(userId, base.project_id);
    const model = await pickModel(userId, spec.modelId, [ad.models.edit], 'edit');
    const img = await loadAssetImage(base);
    const ref = await pngInput(referenceFrom(img));
    const order = spec.directions === 4 ? ['south', 'east', 'north', 'west'] : ['south', 'south-east', 'east', 'north-east', 'north', 'north-west', 'west', 'south-west'];
    const generated = order.filter((d) => d !== spec.baseDirection && !(MIRROR[d] && order.includes(MIRROR[d]) && ['west', 'south-west', 'north-west'].includes(d)) && !(spec.baseDirection === 'east' && d === 'west'));
    const gsize = generationSize({ width: img.width, height: img.height });
    const prompts = Object.fromEntries(generated.map((d) => [d, [
      `The exact same character as in the reference image, now shown in ${DIRECTION_TEXT[d]}`,
      'identical design, outfit, colors, proportions and pixel art style, same pixel size',
      'full body, centered, standing pose',
      `plain flat solid ${KEY_BG.name} (${KEY_BG.hex}) background`,
    ].join(', ')]));
    const calls = generated.map((d) => ({ model, req: { task: 'edit', prompt: prompts[d], images: [ref], width: gsize.width, height: gsize.height, numImages: 1 } as TaskRequest }));
    const sourcePalette = spec.lockPalette ? imagePalette(img) : undefined;
    return {
      task: 'directions', projectId: base.project_id, kind: base.kind, model, prompt: `${spec.directions} directions`, finalPrompt: Object.values(prompts).join('\n'), warnings, calls,
      estimate: await sumEstimates(userId, calls),
      async execute(ctx) {
        const views: Record<string, RGBAImage> = { [spec.baseDirection]: img };
        const raws: Record<string, Buffer> = {};
        for (const [i, c] of calls.entries()) {
          const d = generated[i];
          ctx.progress(`Generating ${d} view (${i + 1}/${calls.length})…`);
          const [out] = await resultImages(await ctx.call(c.model, c.req), ctx.signal);
          raws[d] = out.raw;
          views[d] = toSprite(out.img, {
            target: { width: img.width, height: img.height }, transparent: true, anchor: 'bottom-center',
            post: { ...DEFAULT_POST, palette: sourcePalette ? 'source' : 'project' }, ad, sourcePalette,
          });
        }
        for (const d of order) if (!views[d] && MIRROR[d] && views[MIRROR[d]]) views[d] = flipHorizontal(views[MIRROR[d]]);
        const assets: AssetDto[] = [];
        for (const d of order) {
          if (d === spec.baseDirection || !views[d]) continue;
          assets.push(await createAsset({
            userId, projectId: base.project_id, kind: base.kind, name: `${base.name} · ${d}`, image: views[d], source: raws[d], parentId: base.id, generationId: ctx.genId,
            meta: { direction: d, palette: imagePalette(views[d]), mirroredFrom: raws[d] ? undefined : MIRROR[d] }, tags: ['direction', d],
          }));
        }
        const present = order.filter((d) => views[d]);
        const sheet = packSheet(present.map((d) => views[d]), { columns: present.length, names: present });
        assets.push(await createAsset({
          userId, projectId: base.project_id, kind: 'spritesheet', name: `${base.name} · ${present.length}-direction sheet`, image: sheet.image, parentId: base.id, generationId: ctx.genId,
          frames: sheet.frames, meta: { directions: present }, tags: ['directions', 'spritesheet'],
        }));
        return { assets };
      },
    };
  }

  if (spec.task === 'animate') {
    const base = getAssetRow(userId, spec.assetId);
    const ad = projectArtDirection(userId, base.project_id);
    const img = await loadAssetImage(base);
    const sourcePalette = spec.lockPalette ? imagePalette(img) : undefined;
    const paletteFix = (f: RGBAImage) => {
      let out = sourcePalette?.length ? applyPalette(f, paletteFromHex(sourcePalette)) : runPipeline(f, paletteSteps(ad, DEFAULT_POST));
      out = removeOrphans(hardenAlpha(out));
      return out;
    };
    const durations = (n: number) => Array.from({ length: n }, () => Math.round(1000 / spec.fps));

    if (spec.method === 'charsheet') return planCharacterSheet(userId, spec, base, img, paletteFix, warnings);
    if (!spec.action.trim()) throw badRequest('"action" is required for the video, sheet and frames methods');
    if (spec.method === 'frames') return planFramesAnimation(userId, spec, base, img, ad, paletteFix, sourcePalette, warnings);
    if (spec.endAssetId) throw badRequest('endAssetId (keyframes) needs the "frames" method');

    if (spec.method === 'video') {
      const model = await pickModel(userId, spec.modelId, [ad.models.animate], 'animate');
      if (model.frames) throw badRequest(`${model.name} returns frames, not a video: use the "frames" method`);
      // Give the character room to move, then upscale for the video model.
      const padW = Math.round(img.width * 1.5 / 2) * 2, padH = Math.round(img.height * 1.5 / 2) * 2;
      const padded = resizeCanvas(img, padW, padH, 'center');
      const ref = await pngInput(referenceFrom(padded, 768));
      const wanFrames = Math.max(17, Math.min(81, Math.round((spec.frames / spec.fps) * 16)));
      const numFrames = wanFrames - ((wanFrames - 1) % 4);
      const finalPrompt = `${spec.action}. The pixel art character from the image performs this action in place, keeping exactly the same facing direction and viewing angle for the whole clip (no turning, no rotation), centered in frame, static camera, no camera movement, no zoom, no background change, flat solid ${KEY_BG.name} background, same character design and colors, crisp pixel art, smooth seamless loop`;
      const req: TaskRequest = { task: 'animate', prompt: finalPrompt, image: ref, numFrames, fps: 16, resolution: spec.resolution ?? '480p', negativePrompt: 'camera motion, zoom, blurry, background scenery, text, watermark' };
      const calls = [{ model, req }];
      return {
        task: 'animate', projectId: base.project_id, kind: 'animation', model, prompt: spec.action, finalPrompt, warnings, calls,
        estimate: await sumEstimates(userId, calls),
        async execute(ctx) {
          const res = await ctx.call(model, req);
          if (!res.video?.url && !res.video?.data) throw new Error('The video model returned no video');
          ctx.progress('Downloading video & extracting frames…');
          const video = res.video.data ?? await fetchBinary(res.video.url!, { signal: ctx.signal });
          const raw = await extractFrames(video, spec.frames, { sampleFps: 16, signal: ctx.signal, skipStart: 1 });
          ctx.progress('Pixelizing frames…');
          let frames = raw.map((f) => paletteFix(pixelize(cutKey(f, 18), { width: padW, height: padH })));
          // Crop every frame to the union of their content so the loop stays aligned.
          let x0 = padW, y0 = padH, x1 = 0, y1 = 0;
          for (const f of frames) { const b = contentBounds(f); if (b) { x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); } }
          if (x1 > x0 && y1 > y0) frames = frames.map((f) => crop(f, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }));
          const sheet = packSheet(frames, { columns: Math.min(frames.length, 8), durations: durations(frames.length) });
          const asset = await createAsset({
            userId, projectId: base.project_id, kind: 'animation', name: `${base.name} · ${spec.action}`.slice(0, 120), image: sheet.image, parentId: base.id, generationId: ctx.genId,
            frames: sheet.frames, meta: { fps: spec.fps, action: spec.action, method: 'video', modelId: model.id, palette: sourcePalette }, tags: ['animation'],
          });
          return { assets: [asset], extra: { videoUrl: res.video.url ?? null } };
        },
      };
    }

    // Sprite-sheet method: an edit model draws all frames at once from the reference.
    const model = await pickModel(userId, spec.modelId, [ad.models.edit], 'edit');
    const n = Math.min(spec.frames, 8);
    const cols = Math.min(n, 4), rows = Math.ceil(n / 4);
    const ref = await pngInput(referenceFrom(img));
    const finalPrompt = `Pixel art sprite sheet: ${n} animation frames of the exact character from the reference image performing "${spec.action}", arranged in a grid of ${cols} columns and ${rows} row(s), every frame the same size and evenly spaced with empty space between frames, identical character design and colors, consistent pixel size, plain flat solid ${KEY_BG.name} (${KEY_BG.hex}) background, no text, no grid lines, no frame borders`;
    const req: TaskRequest = { task: 'edit', prompt: finalPrompt, images: [ref], width: 512 * cols, height: 512 * rows, numImages: 1 };
    const calls = [{ model, req }];
    return {
      task: 'animate', projectId: base.project_id, kind: 'animation', model, prompt: spec.action, finalPrompt, warnings, calls,
      estimate: await sumEstimates(userId, calls),
      async execute(ctx) {
        const [out] = await resultImages(await ctx.call(model, req), ctx.signal);
        ctx.progress('Slicing frames…');
        const cut = cutKey(out.img, 16, true);
        let parts = autoSlice(cut, { mergeDistance: 10, minArea: 64 }).images;
        if (parts.length < 2) parts = sliceGrid(cut, { columns: cols, rows, skipEmpty: true }).images;
        parts = parts.slice(0, n);
        const srcBounds = contentBounds(img) ?? { x: 0, y: 0, w: img.width, h: img.height };
        const heights = parts.map((p) => (contentBounds(p, 127)?.h ?? p.height)).sort((a, b) => a - b);
        const s = Math.max(1, heights[Math.floor(heights.length / 2)] / srcBounds.h);
        const frames = alignFrames(parts.map((p) => {
          const b = contentBounds(p, 127) ?? { x: 0, y: 0, w: p.width, h: p.height };
          return paletteFix(pixelize(crop(p, b), { width: Math.max(1, Math.round(b.w / s)), height: Math.max(1, Math.round(b.h / s)) }));
        }), { mode: 'bottom', padding: 1 });
        const sheet = packSheet(frames, { columns: Math.min(frames.length, 8), durations: durations(frames.length) });
        const asset = await createAsset({
          userId, projectId: base.project_id, kind: 'animation', name: `${base.name} · ${spec.action}`.slice(0, 120), image: sheet.image, source: out.raw, parentId: base.id, generationId: ctx.genId,
          frames: sheet.frames, meta: { fps: spec.fps, action: spec.action, method: 'sheet', modelId: model.id, palette: sourcePalette }, tags: ['animation'],
        });
        return { assets: [asset] };
      },
    };
  }

  if (spec.task === 'uikit') {
    const kit = getKitRow(userId, spec.kitId);
    const ad = projectArtDirection(userId, kit.project_id);
    const palette = paletteOf(ad);
    const style = [SHADING_HINT[ad.shading], ad.styleNotes, palette.length ? `limited ${palette.length}-color palette` : 'limited color palette'].filter(Boolean).join(', ');
    if (spec.stage === 'mockups') {
      const model = await pickModel(userId, spec.modelId, [ad.models.image], 'txt2img');
      const target = ad.sceneSize;
      const gsize = generationSize(target);
      const finalPrompt = `pixel art video game user interface mockup, a complete game screen: ${kit.brief}. The interface shows its buttons, panels, windows, frames, bars and icons in one consistent style, ${style}, crisp hard-edged pixels, clear readable shapes, no real text (simple glyph shapes only), no watermark`;
      const req: TaskRequest = { task: 'txt2img', prompt: finalPrompt, width: gsize.width, height: gsize.height, numImages: spec.count, seed: spec.seed };
      const reqs = perImageRequests(model, req);
      const calls = reqs.map((r) => ({ model, req: r }));
      return {
        task: 'uikit', projectId: kit.project_id, kind: 'ui', model, prompt: kit.brief, finalPrompt, warnings, calls,
        estimate: await sumEstimates(userId, calls),
        async execute(ctx) {
          const res = await callAll(ctx, model, reqs);
          const assets: AssetDto[] = [];
          for (let i = 0; i < res.imgs.length; i++) {
            ctx.progress(`Pixel-perfect mockup ${i + 1}/${res.imgs.length}…`);
            const img = toSprite(res.imgs[i].img, { target, transparent: false, anchor: 'center', post: { ...DEFAULT_POST, removeBackground: 'none' }, ad });
            assets.push(await createAsset({
              userId, projectId: kit.project_id, kind: 'ui', name: `${kit.name} · mockup ${i + 1}`, image: img, source: res.imgs[i].raw, generationId: ctx.genId,
              meta: { uiKit: kit.id, role: 'mockup', prompt: kit.brief, modelId: model.id, palette: imagePalette(img) }, tags: ['ui-mockup'],
            }));
          }
          updateKit(kit.id, { mockups: [...parseJson<string[]>(getKitRow(userId, kit.id).mockup_asset_ids, []), ...assets.map((a) => a.id)], step: 'mockups' });
          return { assets };
        },
      };
    }
    if (!kit.chosen_mockup_id) throw badRequest('Choose a mockup first');
    const mockupRow = getAssetRow(userId, kit.chosen_mockup_id);
    const mockup = await loadAssetImage(mockupRow);
    const model = await pickModel(userId, spec.modelId, [ad.models.edit], 'edit');
    const ref = await pngInput(referenceFrom(mockup));
    // Same pixel density as the mockup: generation pixels per art pixel.
    const density = Math.max(1, referenceFrom(mockup).width / mockup.width);
    const gen = { width: 1024, height: 1024 };
    const target = { width: Math.round(gen.width / density), height: Math.round(gen.height / density) };
    const finalPrompt = `From the user interface in the reference image, draw a clean sprite sheet of its separate UI components: buttons with their normal, hover, pressed and disabled versions side by side, panels and windows, frames, bars and sliders, checkboxes, tabs and icons. Every component is isolated with empty space around it, aligned in rows, same pixel art style, same colors and outlines as the reference, ${style}, no text, no labels, plain flat ${KEY_BG.name} (${KEY_BG.hex}) background`;
    const req: TaskRequest = { task: 'edit', prompt: finalPrompt, images: [ref], width: gen.width, height: gen.height, numImages: 1, seed: spec.seed };
    const calls = [{ model, req }];
    const mockupPalette = imagePalette(mockup);
    return {
      task: 'uikit', projectId: kit.project_id, kind: 'ui', model, prompt: kit.brief, finalPrompt, warnings, calls,
      estimate: await sumEstimates(userId, calls),
      async execute(ctx) {
        const [out] = await resultImages(await ctx.call(model, req), ctx.signal);
        ctx.progress('Cutting the components out…');
        let sheet = pixelize(cutKey(out.img, 18, true), { width: target.width, height: target.height });
        sheet = mockupPalette.length ? applyPalette(sheet, paletteFromHex(mockupPalette)) : sheet;
        sheet = removeOrphans(hardenAlpha(sheet));
        const asset = await createAsset({
          userId, projectId: kit.project_id, kind: 'ui', name: `${kit.name} · components`, image: sheet, source: out.raw, parentId: mockupRow.id, generationId: ctx.genId,
          meta: { uiKit: kit.id, role: 'sheet', modelId: model.id, palette: imagePalette(sheet) }, tags: ['ui-sheet'],
        });
        updateKit(kit.id, { sheet: asset.id, parts: sliceUiSheet(sheet), step: 'review' });
        return { assets: [asset] };
      },
    };
  }

  if (spec.task === 'reskin') {
    const base = getAssetRow(userId, spec.assetId);
    const shape = silhouetteChange(spec.prompt);
    if (shape) throw new HttpError(400, 'SILHOUETTE_CHANGE', `"${shape}" would change the silhouette: a new look keeps every pose, frame and outline. Change outfits, colors or materials only.`);
    const ad = projectArtDirection(userId, base.project_id);
    const model = await pickModel(userId, spec.modelId, [ad.models.edit], 'edit');
    const img = await loadAssetImage(base);
    const frames = getAssetFrames(base);
    // The whole sheet in one call, so every frame gets the same new look.
    const ref = await pngInput(referenceFrom(img));
    const gsize = generationSize({ width: img.width, height: img.height });
    const finalPrompt = [
      `Repaint this pixel art ${frames && frames.length > 1 ? `sprite sheet of ${frames.length} animation frames` : 'sprite'}: ${spec.prompt}`,
      'change only colors, clothing and materials; keep exactly the same poses, outlines, silhouettes, positions, proportions and layout in every frame',
      'do not add or remove any part, no new objects, crisp pixel art, same pixel size',
      `keep the plain flat ${KEY_BG.name} (${KEY_BG.hex}) background`,
    ].join(', ');
    const req: TaskRequest = { task: 'edit', prompt: finalPrompt, images: [ref], width: gsize.width, height: gsize.height, numImages: 1, seed: spec.seed };
    const calls = [{ model, req }];
    return {
      task: 'reskin', projectId: base.project_id, kind: base.kind, model, prompt: spec.prompt, finalPrompt, warnings, calls,
      estimate: await sumEstimates(userId, calls),
      async execute(ctx) {
        const [out] = await resultImages(await ctx.call(model, req), ctx.signal);
        ctx.progress('Fitting the new look to the original frames…');
        const repaint = pixelize(out.img, { width: img.width, height: img.height });
        const isBackground = keyColorTest(KEY_BG.rgb);
        const report = reskinReport(img, repaint, isBackground);
        let result = applyReskin(img, repaint, report, { strict: spec.consistency === 'strict', isBackground });
        const projectPalette = paletteOf(ad);
        if (spec.palette === 'project' && projectPalette.length) result = applyPalette(result, paletteFromHex(projectPalette));
        else if (spec.consistency === 'free') result = reduceColors(result, Math.max(2, Math.min(64, imagePalette(img).length + 4))).image;
        // Colour changes never touch alpha: the silhouette stays the original one.
        result = restoreAlpha(result, img);
        const notes: string[] = [];
        if (report.leak > 0.1) notes.push(`The model painted outside the silhouette (${Math.round(report.leak * 100)}% of its pixels): it was cut back to the original shape.`);
        if (report.holes > 0.1) notes.push(`The model left ${Math.round(report.holes * 100)}% of the silhouette empty: those pixels took the mapped colours.`);
        if (report.consistency < 0.7) notes.push(`Low repaint consistency (${Math.round(report.consistency * 100)}%): the strict mode gives every frame the same look.`);
        const meta = parseJson<Record<string, unknown>>(base.meta_json, {});
        const asset = await createAsset({
          userId, projectId: base.project_id, kind: base.kind, name: `${base.name} · ${spec.prompt}`.slice(0, 120), image: result, source: out.raw, parentId: base.id, generationId: ctx.genId,
          frames, draft: true,
          meta: {
            fps: typeof meta.fps === 'number' ? meta.fps : undefined, direction: typeof meta.direction === 'string' ? meta.direction : undefined, palette: imagePalette(result),
            reskin: { prompt: spec.prompt, consistency: spec.consistency, leak: report.leak, holes: report.holes, colorConsistency: report.consistency, mapping: report.mapping.slice(0, 32) },
          },
          tags: ['reskin'],
        });
        return { assets: [asset], extra: { draft: true, leak: report.leak, holes: report.holes, colorConsistency: report.consistency, notes } };
      },
    };
  }

  if (spec.task === 'inpaint') {
    const base = getAssetRow(userId, spec.assetId);
    const ad = projectArtDirection(userId, base.project_id);
    const model = await pickModel(userId, spec.modelId, [ad.models.edit], 'edit');
    const img = spec.image ? await decodeImage(await fetchBinary(spec.image)) : await loadAssetImage(base);
    const r = { x: Math.min(spec.rect.x, img.width - 1), y: Math.min(spec.rect.y, img.height - 1), w: spec.rect.w, h: spec.rect.h };
    r.w = Math.max(1, Math.min(r.w, img.width - r.x));
    r.h = Math.max(1, Math.min(r.h, img.height - r.y));
    // Context around the selection so the model understands what it is editing.
    const m = Math.max(4, Math.round(Math.max(r.w, r.h) * 0.5));
    const ctxRect = { x: Math.max(0, r.x - m), y: Math.max(0, r.y - m), w: 0, h: 0 };
    ctxRect.w = Math.min(img.width, r.x + r.w + m) - ctxRect.x;
    ctxRect.h = Math.min(img.height, r.y + r.h + m) - ctxRect.y;
    const context = crop(img, ctxRect);
    const hadTransparency = context.data.some((v, i) => i % 4 === 3 && v < 128);
    const ref = await pngInput(referenceFrom(context));
    const gsize = generationSize({ width: ctxRect.w, height: ctxRect.h });
    const finalPrompt = [
      `Edit this pixel art image: ${spec.prompt}`,
      'keep everything else identical, same pixel art style, same pixel size, same proportions and same color palette',
      hadTransparency ? `keep the plain flat ${KEY_BG.name} (${KEY_BG.hex}) background` : '',
    ].filter(Boolean).join(', ');
    const req: TaskRequest = { task: 'edit', prompt: finalPrompt, images: [ref], width: gsize.width, height: gsize.height, numImages: 1, seed: spec.seed };
    // New content may need colors the sprite does not use yet: prefer the project palette when there is one.
    const sourcePalette = spec.lockPalette ? (paletteOf(ad).length ? paletteOf(ad) : imagePalette(img)) : undefined;
    const calls = [{ model, req }];
    return {
      task: 'inpaint', projectId: base.project_id, kind: base.kind, model, prompt: spec.prompt, finalPrompt, warnings, calls,
      estimate: await sumEstimates(userId, calls),
      async execute(ctx) {
        const [out] = await resultImages(await ctx.call(model, req), ctx.signal);
        ctx.progress('Re-pixelizing the edited region…');
        let patch = hadTransparency ? cutKey(out.img, 16) : out.img;
        patch = pixelize(patch, { width: ctxRect.w, height: ctxRect.h });
        patch = sourcePalette?.length ? applyPalette(patch, paletteFromHex(sourcePalette)) : runPipeline(patch, paletteSteps(ad, DEFAULT_POST));
        if (hadTransparency) patch = hardenAlpha(patch);
        // Composite strictly inside the selection.
        const result = { width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) };
        for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
          const si = ((r.y - ctxRect.y + y) * patch.width + (r.x - ctxRect.x + x)) * 4;
          const di = ((r.y + y) * img.width + (r.x + x)) * 4;
          for (let c = 0; c < 4; c++) result.data[di + c] = patch.data[si + c];
        }
        const asset = await createAsset({
          userId, projectId: base.project_id, kind: base.kind, name: `${base.name} · edit: ${spec.prompt}`.slice(0, 120), image: result, source: out.raw,
          parentId: base.id, generationId: ctx.genId, frames: spec.image ? null : getAssetFrames(base),
          meta: { prompt: spec.prompt, modelId: model.id, inpaintRect: r, palette: imagePalette(result) }, tags: ['ai-edit'],
        });
        return { assets: [asset], extra: { rect: r } };
      },
    };
  }

  if (spec.task === 'removeBg') {
    const base = getAssetRow(userId, spec.assetId);
    const ad = projectArtDirection(userId, base.project_id);
    const model = await pickModel(userId, spec.modelId, [ad.models.removeBg], 'removeBg');
    const img = await loadAssetImage(base);
    const k = Math.max(1, Math.floor(1024 / Math.max(img.width, img.height)));
    // Flatten transparent areas onto a neutral that contrasts with the subject (a dark sprite on black
    // would be segmented as background).
    let lum = 0, n = 0;
    for (let i = 0; i < img.data.length; i += 4) if (img.data[i + 3] > 127) { lum += 0.2126 * img.data[i] + 0.7152 * img.data[i + 1] + 0.0722 * img.data[i + 2]; n++; }
    const neutral: [number, number, number] = n && lum / n < 110 ? [232, 232, 232] : [28, 28, 32];
    const big = flattenOnColor(upscaleInteger(img, k), neutral);
    const req: TaskRequest = { task: 'removeBg', image: await pngInput(big) };
    const calls = [{ model, req }];
    return {
      task: 'removeBg', projectId: base.project_id, kind: base.kind, model, prompt: 'remove background', finalPrompt: '', warnings, calls,
      estimate: await sumEstimates(userId, calls),
      async execute(ctx) {
        const [out] = await resultImages(await ctx.call(model, req), ctx.signal);
        const mask = resizeNearest(out.img, img.width, img.height);
        // Multiply with the existing alpha: pixels that were already transparent stay transparent.
        const result = removeOrphans(applyMask(img, mask, 127));
        const asset = await createAsset({
          userId, projectId: base.project_id, kind: base.kind, name: `${base.name} · cutout`, image: result, parentId: base.id, generationId: ctx.genId,
          meta: { modelId: model.id, palette: imagePalette(result) }, tags: ['cutout'],
        });
        return { assets: [asset] };
      },
    };
  }

  // train
  const model = await pickModel(userId, spec.modelId, [], 'train');
  const ds = getDb().get<{ id: string; name: string; default_caption: string; project_id: string | null }>('SELECT * FROM datasets WHERE id = ? AND user_id = ?', spec.datasetId, userId);
  if (!ds) throw badRequest('Dataset not found');
  const images = getDb().all<{ file: string; caption: string; rights_confirmed: number }>('SELECT * FROM dataset_images WHERE dataset_id = ? ORDER BY created_at', ds.id);
  if (images.length < 4) throw badRequest('A dataset needs at least 4 images (10+ recommended)');
  if (images.some((i) => !i.rights_confirmed)) throw badRequest('Every dataset image must be confirmed as authorized for training');
  const defaultCaption = ds.default_caption || (spec.triggerWord ? `${spec.triggerWord} pixel art` : 'pixel art');
  const req: TaskRequest = { task: 'train', zip: Buffer.alloc(0), steps: spec.steps, learningRate: spec.learningRate, defaultCaption, triggerWord: spec.triggerWord, trainingType: spec.trainingType, isStyle: true };
  const calls = [{ model, req }];
  return {
    task: 'train', projectId: spec.projectId ?? ds.project_id, kind: null, model, prompt: `Train LoRA "${spec.name}"`, finalPrompt: defaultCaption, warnings, calls,
    estimate: await sumEstimates(userId, calls),
    async execute(ctx) {
      ctx.progress(`Packaging ${images.length} images…`);
      const zip = await buildTrainingZip(images, { defaultCaption, triggerWord: spec.triggerWord });
      const res = await ctx.call(model, { ...req, zip } as TaskRequest);
      if (!res.lora?.url) throw new Error('Training finished without a LoRA file');
      const id = newId('lora_');
      getDb().run(
        'INSERT INTO loras (id,user_id,project_id,name,family,path,trigger_word,default_scale,source,training_generation_id,description,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        id, userId, spec.projectId ?? ds.project_id, spec.name, model.loraFamily ?? 'z-image', res.lora.url, spec.triggerWord ?? null, 1, 'trained', ctx.genId,
        `Trained on dataset "${ds.name}" (${images.length} images, ${spec.steps} steps)`, Date.now(),
      );
      return { assets: [], extra: { loraId: id, loraUrl: res.lora.url } };
    },
  };
}

// ───────────────────────────── Lifecycle ─────────────────────────────

export interface GenerationRow {
  id: string; user_id: string; project_id: string | null; batch_id: string | null; task: string; kind: string | null; model_id: string; provider: string; endpoint: string | null;
  prompt: string; final_prompt: string | null; params_json: string; status: string; progress: string | null; provider_request_id: string | null;
  provider_status_url: string | null; provider_response_url: string | null; provider_handle_json?: string | null; estimated_cost: number | null; actual_cost: number | null; cost_source: string | null;
  error: string | null; output_asset_ids: string; result_json: string | null; created_at: number; started_at: number | null; finished_at: number | null;
}

export function generationDto(r: GenerationRow) {
  const result = parseJson<Record<string, unknown>>(r.result_json, {});
  return {
    id: r.id,
    projectId: r.project_id,
    task: r.task,
    kind: r.kind,
    modelId: r.model_id,
    provider: r.provider,
    endpoint: r.endpoint,
    prompt: r.prompt,
    finalPrompt: r.final_prompt,
    params: parseJson<Record<string, unknown>>(r.params_json, {}),
    status: r.status as 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled',
    progress: r.progress,
    estimatedCost: r.estimated_cost,
    actualCost: r.actual_cost,
    costSource: r.cost_source,
    error: r.error,
    warnings: (result.warnings as string[] | undefined) ?? [],
    extra: result.extra ?? null,
    outputAssetIds: parseJson<string[]>(r.output_asset_ids, []),
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

export function getGeneration(userId: string, id: string) {
  const r = getDb().get<GenerationRow>('SELECT * FROM generations WHERE id = ? AND user_id = ?', id, userId);
  if (!r) throw new HttpError(404, 'NOT_FOUND', 'Generation not found');
  return generationDto(r);
}

export async function estimateJob(userId: string, spec: JobSpec) {
  const plan = await planJob(userId, spec);
  return {
    task: plan.task,
    model: { id: plan.model.id, name: plan.model.name, provider: plan.model.provider },
    calls: plan.calls.length,
    estimate: plan.estimate,
    /** The price is unknown: the job only runs with a maxCostUsd, which counts against the budgets. */
    needsCostCap: plan.estimate.source === 'unknown',
    finalPrompt: plan.finalPrompt,
    warnings: plan.warnings,
  };
}

/**
 * What a job reserves against the budgets. A known estimate is reserved as is (and refused if above maxCostUsd). An
 * unknown price needs maxCostUsd: that ceiling is reserved, and recorded as the cost if the provider reports none.
 */
export function costToReserve(estimate: CostEstimate, maxCostUsd: number | undefined): { usd: number; source: string } {
  if (estimate.source === 'unknown') {
    if (maxCostUsd === undefined) {
      throw new HttpError(409, 'COST_UNKNOWN', `The price of this job is unknown (${estimate.breakdown}). Pass maxCostUsd — the most you accept to pay — to run it; it counts against your budgets.`, { estimate });
    }
    return { usd: Math.max(maxCostUsd, estimate.usd ?? 0), source: 'ceiling' };
  }
  const usd = estimate.usd ?? 0;
  if (maxCostUsd !== undefined && usd > maxCostUsd) {
    throw new HttpError(402, 'BUDGET_EXCEEDED', `Estimated cost $${usd.toFixed(4)} is above your maxCostUsd of $${maxCostUsd}`);
  }
  return { usd, source: estimate.source };
}

/** Validate, budget-check, persist and start a job. Returns immediately (poll the generation). */
export async function createJob(userId: string, spec: JobSpec, opts: { webhookUrl?: string } = {}) {
  const plan = await planJob(userId, spec);
  for (const c of plan.calls) getSecret(userId, c.model.provider); // fail fast if a key is missing
  const reserved = costToReserve(plan.estimate, spec.maxCostUsd);
  assertWithinBudget(userId, reserved.usd);
  const id = insertJob(userId, spec, plan, reserved, opts);
  void execute(id, userId, plan);
  return getGeneration(userId, id);
}

/** Persist a planned job (queued). Used by createJob and by animation series, which check the budget once for all items. */
export function insertJob(userId: string, spec: JobSpec, plan: Plan, reserved: { usd: number; source: string }, opts: { webhookUrl?: string; batchId?: string } = {}): string {
  const id = newId('gen_');
  getDb().run(
    `INSERT INTO generations (id,user_id,project_id,batch_id,task,kind,model_id,provider,endpoint,prompt,final_prompt,params_json,status,estimated_cost,cost_source,result_json,created_at,webhook_url)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, userId, plan.projectId, opts.batchId ?? null, plan.task, plan.kind, plan.model.id, plan.model.provider, plan.model.endpoint, plan.prompt, plan.finalPrompt,
    JSON.stringify(spec), 'queued', reserved.usd, reserved.source, JSON.stringify({ warnings: plan.warnings }), Date.now(), opts.webhookUrl ?? null,
  );
  return id;
}

/** Start a persisted job. `group` lets several jobs share one provider call (e.g. a Pixel Engine batch). */
export function startJob(id: string, userId: string, plan: Plan, group?: BatchGroup): void {
  void execute(id, userId, plan, undefined, group);
}

/** Called when a generation reaches a final state (animation series use it to finish their canvas). */
const finishHooks: ((g: { id: string; userId: string; batchId: string | null; status: string }) => void)[] = [];
export function onGenerationFinished(cb: (g: { id: string; userId: string; batchId: string | null; status: string }) => void): void {
  finishHooks.push(cb);
}

/**
 * Jobs whose first provider call is submitted together (a batch). Each job registers its call; once every expected job
 * has registered (or given up), the adapter's batch runner sends them in one request and resolves each job's call.
 */
export class BatchGroup {
  private pending: { req: TaskRequest; rctx: RunContext; resolve: (r: TaskResult) => void; reject: (e: unknown) => void }[] = [];
  private flushed = false;
  constructor(private model: ModelDef, private expected: number) {}

  register(model: ModelDef, req: TaskRequest, rctx: RunContext): Promise<TaskResult> {
    if (this.flushed || model.id !== this.model.id) return getProvider(model.provider).run(model, req, rctx);
    return new Promise<TaskResult>((resolve, reject) => {
      this.pending.push({ req, rctx, resolve, reject });
      this.maybeFlush();
    });
  }

  /** A job of the group failed or was cancelled before reaching its provider call. */
  withdraw(): void {
    this.expected--;
    this.maybeFlush();
  }

  private maybeFlush() {
    if (this.flushed || this.pending.length < this.expected) return;
    this.flushed = true;
    const items = this.pending;
    const adapter = getProvider(this.model.provider);
    if (!adapter.batch || items.length < 2) {
      for (const it of items) adapter.run(this.model, it.req, it.rctx).then(it.resolve, it.reject);
      return;
    }
    const results = adapter.batch.run(this.model, items.map((i) => i.req), items.map((i) => i.rctx));
    results.forEach((p, i) => p.then(items[i].resolve, items[i].reject));
  }
}

async function execute(id: string, userId: string, plan: Plan, resume?: ProviderHandle, group?: BatchGroup) {
  const db = getDb();
  let registered = false;
  const ac = new AbortController();
  running.set(id, ac);
  const timeout = setTimeout(() => ac.abort(), config.jobTimeoutMs);
  let reported = 0, reportedAny = false, callIndex = 0;
  db.run(`UPDATE generations SET status='running', started_at=COALESCE(started_at, ?) WHERE id=?`, Date.now(), id);
  const ctx: Ctx = {
    genId: id,
    userId,
    signal: ac.signal,
    progress: (msg) => { db.run('UPDATE generations SET progress=? WHERE id=?', msg, id); },
    async call(model, req) {
      const adapter = getProvider(model.provider);
      const apiKey = getSecret(userId, model.provider);
      const idx = callIndex++;
      const rctx = {
        apiKey,
        signal: ac.signal,
        onProgress: ctx.progress,
        onSubmitted: (h: ProviderHandle) => {
          const stored: StoredHandle = { provider: model.provider, call: idx, handle: h };
          db.run(
            'UPDATE generations SET provider_request_id=?, provider_status_url=?, provider_response_url=?, endpoint=?, provider_handle_json=? WHERE id=?',
            `${idx}:${h.requestId}`, h.statusUrl ?? null, h.responseUrl ?? null, h.endpoint, JSON.stringify(stored), id,
          );
        },
      };
      if (idx === 0 && group) registered = true;
      const res = idx === 0 && resume && adapter.resume ? await adapter.resume(model, resume, req, rctx)
        : idx === 0 && group ? await group.register(model, req, rctx)
          : await adapter.run(model, req, rctx);
      const rate = res.credits !== undefined ? usdPerCredit(userId, model.provider) : null;
      const cost = rate !== null ? res.credits! * rate : res.cost;
      if (typeof cost === 'number') { reported += cost; reportedAny = true; }
      return res;
    },
  };
  try {
    const out = await plan.execute(ctx);
    const stored = db.get<{ result_json: string; estimated_cost: number | null }>('SELECT result_json, estimated_cost FROM generations WHERE id=?', id);
    // An unknown price was run under a ceiling (maxCostUsd): without a reported cost, the ceiling is what we record.
    const unknownPrice = plan.estimate.source === 'unknown';
    const actual = reportedAny ? reported : unknownPrice ? stored?.estimated_cost ?? null : plan.estimate.usd;
    const prev = parseJson<Record<string, unknown>>(stored?.result_json, {});
    db.run(
      `UPDATE generations SET status='succeeded', progress=NULL, actual_cost=?, cost_source=?, output_asset_ids=?, result_json=?, finished_at=? WHERE id=?`,
      actual, reportedAny ? 'provider' : unknownPrice ? 'ceiling' : `estimate:${plan.estimate.source}`, JSON.stringify(out.assets.map((a) => a.id)),
      JSON.stringify({ ...prev, extra: out.extra ?? null }), Date.now(), id,
    );
  } catch (e) {
    const canceled = ac.signal.aborted && db.get<{ status: string }>('SELECT status FROM generations WHERE id=?', id)?.status === 'canceled';
    const msg = (e as Error).message ?? String(e);
    // Charged calls before failure still count; otherwise nothing is charged (provider failures are not billed).
    db.run(
      `UPDATE generations SET status=?, progress=NULL, error=?, actual_cost=?, cost_source=?, finished_at=? WHERE id=?`,
      canceled ? 'canceled' : 'failed', canceled ? 'Canceled by user' : ac.signal.aborted ? 'Timed out' : msg, reportedAny ? reported : 0, reportedAny ? 'provider' : 'none', Date.now(), id,
    );
  } finally {
    if (group && !registered) group.withdraw();
    clearTimeout(timeout);
    running.delete(id);
    const fin = db.get<{ batch_id: string | null; status: string }>('SELECT batch_id, status FROM generations WHERE id = ?', id);
    for (const cb of finishHooks) { try { cb({ id, userId, batchId: fin?.batch_id ?? null, status: fin?.status ?? 'failed' }); } catch { /* hooks never break a job */ } }
    const hook = db.get<{ webhook_url: string | null }>('SELECT webhook_url FROM generations WHERE id = ?', id)?.webhook_url;
    invalidateBalances(userId);
    if (hook) void deliverWebhook(userId, id, hook, getGeneration(userId, id)).catch(() => undefined);
  }
}

/** The last upstream request of a generation, as its adapter stored it (older rows: rebuilt from the legacy columns). */
interface StoredHandle { provider: string; call: number; handle: ProviderHandle }

function storedHandle(row: GenerationRow): StoredHandle | null {
  const h = parseJson<StoredHandle | null>(row.provider_handle_json, null);
  if (h && typeof h.provider === 'string' && h.handle && typeof h.handle.endpoint === 'string') return h;
  const [idx, ...rest] = (row.provider_request_id ?? '').split(':');
  if (!rest.length || !row.endpoint) return null;
  return { provider: row.provider, call: Number(idx), handle: { requestId: rest.join(':'), statusUrl: row.provider_status_url, responseUrl: row.provider_response_url, endpoint: row.endpoint } };
}

export async function cancelJob(userId: string, id: string) {
  const g = getGeneration(userId, id);
  if (g.status !== 'queued' && g.status !== 'running') return g;
  getDb().run(`UPDATE generations SET status='canceled' WHERE id=?`, id);
  const row = getDb().get<GenerationRow>('SELECT * FROM generations WHERE id = ?', id)!;
  const stored = storedHandle(row);
  if (stored) {
    try {
      const adapter = getProvider(stored.provider);
      if (adapter.cancel) await adapter.cancel(stored.handle, getSecret(userId, stored.provider));
    } catch { /* best effort: the local job is canceled anyway */ }
  }
  running.get(id)?.abort();
  return getGeneration(userId, id);
}

/** On boot: resume single-call jobs whose adapter can resume them, mark everything else as interrupted. */
export async function recoverJobs(log: (m: string) => void) {
  const db = getDb();
  const rows = db.all<GenerationRow>(`SELECT * FROM generations WHERE status IN ('queued','running')`);
  for (const r of rows) {
    const stored = storedHandle(r);
    let adapterResumes = false;
    try { adapterResumes = !!stored && !!getProvider(stored.provider).resume; } catch { adapterResumes = false; }
    if (!stored || stored.call !== 0 || !adapterResumes) {
      db.run(`UPDATE generations SET status='failed', error='Interrupted by a server restart', finished_at=? WHERE id=?`, Date.now(), r.id);
      continue;
    }
    try {
      const spec = jobSpecSchema.parse(JSON.parse(r.params_json));
      const plan = await planJob(r.user_id, spec);
      if (plan.calls.length !== 1) throw new Error('multi-call job');
      if (plan.calls[0].model.provider !== stored.provider) throw new Error('provider changed');
      log(`Resuming generation ${r.id}`);
      void execute(r.id, r.user_id, plan, stored.handle);
    } catch (e) {
      db.run(`UPDATE generations SET status='failed', error=?, finished_at=? WHERE id=?`, `Interrupted by a server restart (${(e as Error).message})`, Date.now(), r.id);
    }
  }
}

export function listGenerations(userId: string, f: { projectId?: string; status?: string; task?: string; limit?: number; offset?: number }) {
  const where = ['user_id = ?'];
  const params: (string | number)[] = [userId];
  if (f.projectId) { where.push('project_id = ?'); params.push(f.projectId); }
  if (f.status === 'active') where.push(`status IN ('queued','running')`);
  else if (f.status) { where.push('status = ?'); params.push(f.status); }
  if (f.task) { where.push('task = ?'); params.push(f.task); }
  const db = getDb();
  const total = db.get<{ n: number }>(`SELECT COUNT(*) n FROM generations WHERE ${where.join(' AND ')}`, ...params)?.n ?? 0;
  const items = db.all<GenerationRow>(`SELECT * FROM generations WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`, ...params, Math.min(200, f.limit ?? 50), f.offset ?? 0);
  return { total, items: items.map(generationDto) };
}

export type { Frame };
