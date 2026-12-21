import type { Capability } from './types.js';

/**
 * Reads a provider's JSON schemas (OpenAPI 3) for one model and works out what Sprixy can do with it: which tasks
 * (capabilities) and which input field carries each Sprixy parameter. Pure functions, shared by every provider that
 * publishes model schemas (fal.ai, Replicate…).
 */

// JSON schema fragments are untyped data from the provider.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type JsonSchema = Record<string, any>;

export interface SchemaSet {
  /** Document the `$ref`s point into (an OpenAPI document). */
  root: JsonSchema;
  input: JsonSchema;
  output: JsonSchema;
}

export interface ModelMeta {
  endpoint: string;
  name?: string;
  category?: string;
  description?: string;
  tags?: string[];
}

export type SizeMapping =
  | { kind: 'object'; field: string }
  | { kind: 'enum'; field: string; values: string[] }
  | { kind: 'aspect'; field: string; values: string[] }
  | { kind: 'wh'; width: string; height: string; min?: number; max?: number };

export interface OutputMapping {
  /** images: array of {url}; image: one {url}; video: one {url}; uris / uri: Replicate-style bare URL strings. */
  kind: 'images' | 'image' | 'video' | 'uris' | 'uri';
  field: string;
  media: 'image' | 'video';
}

/** Where each Sprixy parameter goes in the provider's input. */
export interface ParamMapping {
  prompt?: string;
  negativePrompt?: string;
  image?: { field: string; list: boolean; required: boolean; max?: number };
  size?: SizeMapping;
  numImages?: { field: string; max: number };
  seed?: string;
  strength?: string;
  numFrames?: { field: string; min: number; max: number };
  fps?: { field: string; min: number; max: number };
  resolution?: { field: string; values: string[] };
  aspectAuto?: { field: string; value: string };
  outputFormat?: { field: string; value: string };
  output: OutputMapping;
}

export interface MappingChoice {
  key: 'image' | 'capability';
  options: string[];
  selected: string | null;
  reason: string;
}

export interface SchemaAnalysis {
  capabilities: Capability[];
  mapping: ParamMapping | null;
  /** Points the user must confirm before the model can be used. */
  choices: MappingChoice[];
  /** Set when Sprixy cannot use the model at all. */
  incompatible: string | null;
  warnings: string[];
  /** Input fields Sprixy fills, for display. */
  usedFields: string[];
}

export interface AnalysisChoices {
  image?: string;
  capability?: Capability;
}

// ───────────────────────── schema helpers ─────────────────────────

export function deref(root: JsonSchema, s: JsonSchema | undefined, depth = 0): JsonSchema {
  if (!s || typeof s !== 'object') return {};
  if (typeof s.$ref === 'string' && depth < 8) {
    const m = /^#\/(.+)$/.exec(s.$ref);
    if (!m) return {};
    let cur: unknown = root;
    for (const part of m[1].split('/')) cur = cur && typeof cur === 'object' ? (cur as JsonSchema)[part.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined;
    return deref(root, cur as JsonSchema, depth + 1);
  }
  return s;
}

/** The concrete alternatives of a schema (anyOf / oneOf flattened, `null` dropped, single allOf merged). */
export function variants(root: JsonSchema, s: JsonSchema | undefined): JsonSchema[] {
  const d = deref(root, s);
  const alts = d.anyOf ?? d.oneOf;
  if (Array.isArray(alts)) return alts.flatMap((a: JsonSchema) => variants(root, a)).filter((v) => v.type !== 'null');
  if (Array.isArray(d.allOf) && d.allOf.length === 1) return variants(root, { ...d, allOf: undefined, ...deref(root, d.allOf[0]) });
  return d.type === 'null' ? [] : [d];
}

const isType = (root: JsonSchema, s: JsonSchema | undefined, t: string) => variants(root, s).some((v) => v.type === t || (Array.isArray(v.type) && v.type.includes(t)));
const isString = (root: JsonSchema, s: JsonSchema | undefined) => isType(root, s, 'string');
const isStringArray = (root: JsonSchema, s: JsonSchema | undefined) => variants(root, s).some((v) => v.type === 'array' && isString(root, v.items));
const isNumber = (root: JsonSchema, s: JsonSchema | undefined) => isType(root, s, 'integer') || isType(root, s, 'number');

export function enumValues(root: JsonSchema, s: JsonSchema | undefined): string[] {
  return [...new Set(variants(root, s).flatMap((v) => (Array.isArray(v.enum) ? v.enum.filter((x: unknown): x is string => typeof x === 'string') : [])))];
}

function numRange(root: JsonSchema, s: JsonSchema | undefined): { min?: number; max?: number } {
  const v = variants(root, s).find((x) => x.type === 'integer' || x.type === 'number') ?? {};
  const min = typeof v.minimum === 'number' ? v.minimum : typeof v.exclusiveMinimum === 'number' ? v.exclusiveMinimum + 1 : undefined;
  const max = typeof v.maximum === 'number' ? v.maximum : typeof v.exclusiveMaximum === 'number' ? v.exclusiveMaximum - 1 : undefined;
  return { min, max };
}

function hasWidthHeightObject(root: JsonSchema, s: JsonSchema | undefined): boolean {
  return variants(root, s).some((v) => v.type === 'object' || v.properties ? !!(deref(root, v).properties?.width && deref(root, v).properties?.height) : false);
}

function properties(root: JsonSchema, s: JsonSchema): Record<string, JsonSchema> {
  const d = deref(root, s);
  if (d.properties) return d.properties as Record<string, JsonSchema>;
  if (Array.isArray(d.allOf)) return Object.assign({}, ...d.allOf.map((x: JsonSchema) => properties(root, x)));
  return {};
}

function requiredOf(root: JsonSchema, s: JsonSchema): string[] {
  const d = deref(root, s);
  const own = Array.isArray(d.required) ? d.required : [];
  return Array.isArray(d.allOf) ? [...own, ...d.allOf.flatMap((x: JsonSchema) => requiredOf(root, x))] : own;
}

function hasDefault(root: JsonSchema, s: JsonSchema | undefined): boolean {
  const d = deref(root, s);
  return 'default' in d || variants(root, s).some((v) => 'default' in v);
}

function isUrlish(root: JsonSchema, s: JsonSchema | undefined): boolean {
  return variants(root, s).some((v) => v.format === 'uri' || v.format === 'url');
}

// ───────────────────────── output ─────────────────────────

const VIDEO_HINT = /video|animat|i2v|image-to-video/i;

export function detectOutput(set: SchemaSet, meta: ModelMeta): OutputMapping | null {
  const { root } = set;
  const out = deref(root, set.output);
  const props = properties(root, out);
  const hasUrl = (s: JsonSchema | undefined) => {
    const d = deref(root, s);
    return variants(root, d).some((v) => !!properties(root, v).url) || isUrlish(root, d) || isString(root, d);
  };
  if (props.images && variants(root, props.images).some((v) => v.type === 'array' && hasUrl(v.items))) return { kind: 'images', field: 'images', media: 'image' };
  if (props.image && hasUrl(props.image)) return { kind: 'image', field: 'image', media: 'image' };
  if (props.video && hasUrl(props.video)) return { kind: 'video', field: 'video', media: 'video' };
  // Replicate-style outputs: the output itself is a URL or a list of URLs.
  const hint = `${meta.endpoint} ${meta.name ?? ''} ${meta.category ?? ''} ${meta.description ?? ''}`;
  const media: 'image' | 'video' = VIDEO_HINT.test(hint) ? 'video' : 'image';
  if (variants(root, out).some((v) => v.type === 'array' && isString(root, v.items))) return { kind: 'uris', field: '', media };
  if (variants(root, out).some((v) => v.type === 'string')) return { kind: 'uri', field: '', media };
  return null;
}

// ───────────────────────── input ─────────────────────────

const IMAGE_EXCLUDE = /(mask|end_|_end|last|tail|control|depth|pose|canny|normal|lineart|segmentation|video|audio|face)/i;
const IMAGE_PREFERRED = ['image_urls', 'image_url', 'image', 'input_image', 'input_images', 'image_input', 'reference_image_urls'];
const BACKGROUND_HINT = /background|bg[-_ ]?remov|rembg|birefnet|matting|cutout|remove[-_ ]?bg/i;

interface ImageCandidate { field: string; list: boolean; required: boolean; max?: number }

function imageCandidates(set: SchemaSet, props: Record<string, JsonSchema>, required: string[]): ImageCandidate[] {
  const { root } = set;
  const out: ImageCandidate[] = [];
  for (const [name, s] of Object.entries(props)) {
    if (!/image/i.test(name) || IMAGE_EXCLUDE.test(name)) continue;
    const list = isStringArray(root, s);
    const single = isString(root, s) && (/(_url|^image|^input_image|_image)$/i.test(name) || isUrlish(root, s));
    if (!list && !single) continue;
    if (single && enumValues(root, s).length) continue; // e.g. an `image_size` enum
    if (/size|format|count|num|strength|prompt|guidance|resolution|ratio/i.test(name)) continue;
    const arr = variants(root, s).find((v) => v.type === 'array');
    out.push({ field: name, list, required: required.includes(name), max: list && typeof arr?.maxItems === 'number' ? arr.maxItems : list ? undefined : 1 });
  }
  return out.sort((a, b) => Number(b.required) - Number(a.required) || rank(a.field) - rank(b.field));
}

const rank = (f: string) => { const i = IMAGE_PREFERRED.indexOf(f); return i < 0 ? 99 : i; };

function firstField(props: Record<string, JsonSchema>, names: string[]): string | undefined {
  return names.find((n) => n in props);
}

/**
 * Analyse one model. `choices` resolves the points that need the user (which image field, which task).
 * Never throws on odd schemas: anything Sprixy cannot use ends up in `incompatible`.
 */
export function analyzeSchemas(set: SchemaSet, meta: ModelMeta, choices: AnalysisChoices = {}): SchemaAnalysis {
  const { root } = set;
  const warnings: string[] = [];
  const result = (partial: Partial<SchemaAnalysis>): SchemaAnalysis => ({
    capabilities: [], mapping: null, choices: [], incompatible: null, warnings, usedFields: [], ...partial,
  });

  const output = detectOutput(set, meta);
  if (!output) return result({ incompatible: 'The model returns neither an image nor a video.' });

  const input = deref(root, set.input);
  const props = properties(root, input);
  if (!Object.keys(props).length) return result({ incompatible: 'The model publishes no input schema.' });
  const required = requiredOf(root, input);

  const mapping: ParamMapping = { output };
  const pick = (names: string[], test: (s: JsonSchema) => boolean = () => true) => {
    const f = names.find((n) => n in props && test(props[n]));
    return f;
  };

  mapping.prompt = pick(['prompt', 'text', 'text_prompt'], (s) => isString(root, s));
  mapping.negativePrompt = pick(['negative_prompt'], (s) => isString(root, s));
  mapping.seed = pick(['seed'], (s) => isNumber(root, s));
  mapping.strength = pick(['strength', 'prompt_strength', 'image_strength'], (s) => isNumber(root, s));

  const nImg = pick(['num_images', 'num_outputs', 'number_of_images', 'n'], (s) => isNumber(root, s));
  if (nImg) mapping.numImages = { field: nImg, max: numRange(root, props[nImg]).max ?? 4 };

  const nFrames = pick(['num_frames', 'frames', 'num_output_frames'], (s) => isNumber(root, s));
  if (nFrames) { const r = numRange(root, props[nFrames]); mapping.numFrames = { field: nFrames, min: r.min ?? 1, max: r.max ?? 1000 }; }
  const fps = pick(['frames_per_second', 'fps'], (s) => isNumber(root, s));
  if (fps) { const r = numRange(root, props[fps]); mapping.fps = { field: fps, min: r.min ?? 1, max: r.max ?? 60 }; }

  const fmt = pick(['output_format', 'format']);
  if (fmt && enumValues(root, props[fmt]).includes('png')) mapping.outputFormat = { field: fmt, value: 'png' };

  // Size
  if ('image_size' in props && hasWidthHeightObject(root, props.image_size)) mapping.size = { kind: 'object', field: 'image_size' };
  else if ('image_size' in props && enumValues(root, props.image_size).length) mapping.size = { kind: 'enum', field: 'image_size', values: enumValues(root, props.image_size) };
  else if ('width' in props && 'height' in props && isNumber(root, props.width) && isNumber(root, props.height)) {
    const r = numRange(root, props.width);
    mapping.size = { kind: 'wh', width: 'width', height: 'height', min: r.min, max: r.max };
  } else if ('aspect_ratio' in props && enumValues(root, props.aspect_ratio).length && output.media === 'image') {
    mapping.size = { kind: 'aspect', field: 'aspect_ratio', values: enumValues(root, props.aspect_ratio) };
  }
  if (output.media === 'video') {
    if ('resolution' in props && enumValues(root, props.resolution).length) mapping.resolution = { field: 'resolution', values: enumValues(root, props.resolution) };
    if ('aspect_ratio' in props) {
      const v = enumValues(root, props.aspect_ratio);
      if (v.includes('auto')) mapping.aspectAuto = { field: 'aspect_ratio', value: 'auto' };
      else if (v.includes('1:1')) mapping.aspectAuto = { field: 'aspect_ratio', value: '1:1' };
    }
  }

  // Image input
  const outChoices: MappingChoice[] = [];
  const cands = imageCandidates(set, props, required);
  let image: ImageCandidate | undefined;
  if (choices.image) {
    image = cands.find((c) => c.field === choices.image);
    if (!image) warnings.push(`"${choices.image}" is not an image field of this model — ignored.`);
  }
  if (!image && cands.length === 1) image = cands[0];
  if (!image && cands.length > 1) {
    const requiredCands = cands.filter((c) => c.required);
    const known = cands.filter((c) => IMAGE_PREFERRED.includes(c.field));
    if (requiredCands.length === 1) image = requiredCands[0];
    else if (!requiredCands.length && known.length === 1) image = known[0];
    else outChoices.push({ key: 'image', options: cands.map((c) => c.field), selected: null, reason: 'Several inputs accept an image: choose the one that receives your sprite or references.' });
  }
  if (image) mapping.image = image;

  // Required fields Sprixy cannot fill
  const filled = new Set<string>([
    mapping.prompt, mapping.negativePrompt, mapping.seed, mapping.strength, mapping.numImages?.field, mapping.numFrames?.field,
    mapping.fps?.field, mapping.outputFormat?.field, image?.field, mapping.resolution?.field, mapping.aspectAuto?.field,
    ...(mapping.size?.kind === 'wh' ? [mapping.size.width, mapping.size.height] : mapping.size ? [mapping.size.field] : []),
  ].filter((x): x is string => !!x));
  const pendingImage = outChoices.some((c) => c.key === 'image');
  const missing = required.filter((r) => !filled.has(r) && !hasDefault(root, props[r]) && !(pendingImage && cands.some((c) => c.field === r)));
  if (missing.length) return result({ incompatible: `The model requires ${missing.map((m) => `"${m}"`).join(', ')}, which Sprixy cannot provide.`, choices: outChoices });

  // Capabilities
  const hint = `${meta.endpoint} ${meta.name ?? ''} ${meta.category ?? ''} ${(meta.tags ?? []).join(' ')} ${meta.description ?? ''}`;
  const caps: Capability[] = [];
  const imageOptional = !!image && !image.required;
  if (output.media === 'video') {
    if (!image && !pendingImage) return result({ incompatible: 'Text-to-video model: Sprixy animates an existing sprite, so it needs an image input.' });
    if (!mapping.prompt) return result({ incompatible: 'Video model without a prompt: Sprixy cannot describe the motion.' });
    caps.push('animate');
  } else if (!image && !pendingImage) {
    if (!mapping.prompt) return result({ incompatible: 'The model takes neither a prompt nor an image.' });
    caps.push('txt2img');
  } else if (!mapping.prompt) {
    if (BACKGROUND_HINT.test(hint) || choices.capability === 'removeBg') caps.push('removeBg');
    else outChoices.push({ key: 'capability', options: ['removeBg'], selected: null, reason: 'The model takes an image without a prompt. Sprixy can only use such a model to remove backgrounds: confirm that is what it does.' });
  } else if (image && !image.list && mapping.strength) {
    caps.push('img2img');
    if (imageOptional) caps.push('txt2img');
  } else {
    caps.push('edit');
    if (imageOptional) caps.push('txt2img');
  }

  if (!mapping.numImages && output.media === 'image') warnings.push('One image per call: Sprixy makes one call per requested image.');
  if ('loras' in props) warnings.push('This model accepts LoRAs, but Sprixy cannot tell which LoRA family it belongs to: LoRAs are not sent to added models.');
  for (const c of outChoices) if (c.key === 'image' && choices.image && c.options.includes(choices.image)) c.selected = choices.image;

  return result({ capabilities: caps, mapping, choices: outChoices.filter((c) => !c.selected), usedFields: [...filled].sort() });
}

// ───────────────────────── fal OpenAPI documents ─────────────────────────

/** Input and output schemas of a fal model's OpenAPI document (the submit POST and the result GET). */
export function falSchemaSet(doc: JsonSchema): SchemaSet | null {
  const paths = (doc?.paths ?? {}) as Record<string, JsonSchema>;
  const submit = Object.entries(paths).find(([p, v]) => !p.includes('/requests/') && v.post);
  const result = Object.entries(paths).find(([p, v]) => /\/requests\/\{request_id\}$/.test(p) && v.get);
  const input = submit?.[1].post?.requestBody?.content?.['application/json']?.schema;
  const output = result?.[1].get?.responses?.['200']?.content?.['application/json']?.schema;
  if (!input || !output) return null;
  return { root: doc, input, output };
}

// ───────────────────────── building inputs ─────────────────────────

const FAL_SIZE_ENUM: Record<string, number> = { square_hd: 1, square: 1, portrait_4_3: 3 / 4, portrait_16_9: 9 / 16, landscape_4_3: 4 / 3, landscape_16_9: 16 / 9 };

function closestRatio(values: string[], w: number, h: number): string | undefined {
  const target = Math.log(w / h);
  let best: string | undefined, bd = Infinity;
  for (const v of values) {
    const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(v);
    const r = m ? Number(m[1]) / Number(m[2]) : FAL_SIZE_ENUM[v];
    if (!r) continue;
    const d = Math.abs(Math.log(r) - target);
    if (d < bd - 1e-9 || (Math.abs(d - bd) < 1e-9 && v === 'square_hd')) { bd = d; best = v; }
  }
  return best;
}

export interface MappedRequest {
  prompt?: string;
  negativePrompt?: string;
  imageUrls?: string[];
  width?: number;
  height?: number;
  numImages?: number;
  seed?: number;
  strength?: number;
  numFrames?: number;
  fps?: number;
  resolution?: string;
}

/** Build the provider input from a mapping. Fields the mapping lacks are left to the model's defaults. */
export function buildMappedInput(m: ParamMapping, r: MappedRequest): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  if (m.prompt && r.prompt !== undefined) input[m.prompt] = r.prompt;
  if (m.negativePrompt && r.negativePrompt) input[m.negativePrompt] = r.negativePrompt;
  if (m.image && r.imageUrls?.length) input[m.image.field] = m.image.list ? r.imageUrls.slice(0, m.image.max ?? r.imageUrls.length) : r.imageUrls[0];
  if (m.seed && r.seed !== undefined) input[m.seed] = r.seed;
  if (m.strength && r.strength !== undefined) input[m.strength] = r.strength;
  if (m.numImages && r.numImages) input[m.numImages.field] = Math.max(1, Math.min(m.numImages.max, r.numImages));
  if (m.outputFormat) input[m.outputFormat.field] = m.outputFormat.value;
  if (m.size && r.width && r.height) {
    const s = m.size;
    if (s.kind === 'object') input[s.field] = { width: Math.round(r.width / 16) * 16 || 16, height: Math.round(r.height / 16) * 16 || 16 };
    else if (s.kind === 'wh') {
      const clamp = (v: number) => Math.max(s.min ?? 1, Math.min(s.max ?? 4096, Math.round(v / 16) * 16 || 16));
      input[s.width] = clamp(r.width);
      input[s.height] = clamp(r.height);
    } else {
      const v = closestRatio(s.values, r.width, r.height);
      if (v) input[s.field] = v;
    }
  }
  if (m.numFrames && r.numFrames) input[m.numFrames.field] = Math.max(m.numFrames.min, Math.min(m.numFrames.max, r.numFrames));
  if (m.fps && r.fps) input[m.fps.field] = Math.max(m.fps.min, Math.min(m.fps.max, r.fps));
  if (m.resolution) {
    const vals = m.resolution.values;
    input[m.resolution.field] = r.resolution && vals.includes(r.resolution) ? r.resolution : vals.find((v) => /480|lowest|low|512/i.test(v)) ?? vals[0];
  }
  if (m.aspectAuto) input[m.aspectAuto.field] = m.aspectAuto.value;
  return input;
}

/** Media URLs in a provider output, following the mapping. */
export function mappedOutputUrls(m: OutputMapping, body: unknown): string[] {
  const urlOf = (v: unknown): string | null => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as { url?: unknown }).url === 'string' ? (v as { url: string }).url : null);
  const val = m.field ? (body as Record<string, unknown> | null)?.[m.field] : body;
  const list = Array.isArray(val) ? val : [val];
  return list.map(urlOf).filter((u): u is string => !!u && /^(https:\/\/|data:)/.test(u));
}

/** Provider model ids are validated before any request: no free-form URLs ever reach the HTTP layer. */
export const ENDPOINT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){1,7}$/;
export function isValidEndpointId(id: string): boolean {
  return id.length <= 200 && ENDPOINT_ID_RE.test(id) && !id.split('/').some((p) => p === '.' || p === '..' || p.endsWith('.'));
}
