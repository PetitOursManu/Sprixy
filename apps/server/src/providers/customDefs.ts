import { getDb, parseJson } from '../db/index.js';
import type { Capability, CustomModelSpec, ModelDef, ModelPricing, PriceUnit, ProviderId } from './types.js';
import type { ParamMapping } from './schemaMapping.js';

/** Stored row of a model added by its provider id. */
export interface CustomModelRow {
  id: string;
  user_id: string;
  provider: string;
  endpoint: string;
  name: string;
  description: string;
  category: string | null;
  status: 'ready' | 'needs_confirmation';
  capabilities_json: string;
  mapping_json: string | null;
  analysis_json: string;
  choices_json: string;
  schema_json: string;
  price_json: string | null;
  extra_json?: string | null;
  created_at: number;
  updated_at: number;
}

/** Sprixy model id of an added model: `<provider>:custom/<provider model id>`. */
export const customModelId = (provider: string, endpoint: string) => `${provider}:custom/${endpoint}`;
export const isCustomModelId = (id: string) => /^[a-z0-9-]+:custom\//.test(id);

function pricingOf(price: CustomModelSpec['price']): ModelPricing {
  if (!price) return { unit: 'unknown', usd: 0, note: 'Price unknown: you confirm a maximum before each run' };
  const u = price.unit.toLowerCase();
  const unit: PriceUnit = /megapixel|\bmp\b/.test(u) ? 'megapixel' : /image/.test(u) ? 'image' : /video/.test(u) ? 'video' : /second/.test(u) && !/gpu|compute/.test(u) ? 'second' : /request|call|run/.test(u) ? 'request' : 'unknown';
  return { unit, usd: price.usd, note: unit === 'unknown' ? `$${price.usd} per ${price.unit} (estimated per run by the provider)` : `$${price.usd} per ${price.unit}` };
}

export function customRowToModel(r: CustomModelRow): ModelDef | null {
  const mapping = parseJson<ParamMapping | null>(r.mapping_json, null);
  if (!mapping || r.status !== 'ready') return null;
  const price = parseJson<CustomModelSpec['price']>(r.price_json, null);
  const caps = parseJson<Capability[]>(r.capabilities_json, []);
  return {
    id: customModelId(r.provider, r.endpoint),
    provider: r.provider as ProviderId,
    name: r.name,
    description: r.description.slice(0, 280),
    capabilities: caps,
    endpoint: r.endpoint,
    maxRefs: mapping.image ? (mapping.image.list ? mapping.image.max ?? 4 : 1) : 0,
    pricing: pricingOf(price),
    quality: 3,
    speed: 3,
    tags: ['custom', ...(r.category ? [r.category] : [])],
    singleImage: mapping.output.media === 'image' && !mapping.numImages,
    custom: { rowId: r.id, mapping, price, extra: parseJson<Record<string, unknown> | undefined>(r.extra_json, undefined) },
  };
}

/** Usable (confirmed) models a user added. */
export function customModelDefs(userId: string | undefined, provider?: string): ModelDef[] {
  if (!userId) return [];
  const rows = getDb().all<CustomModelRow>(
    `SELECT * FROM custom_models WHERE user_id = ? AND status = 'ready' ${provider ? 'AND provider = ?' : ''} ORDER BY name`,
    ...(provider ? [userId, provider] : [userId]),
  );
  return rows.map(customRowToModel).filter((m): m is ModelDef => !!m);
}
