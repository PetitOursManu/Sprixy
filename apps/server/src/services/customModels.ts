import { getDb, parseJson } from '../db/index.js';
import { newId } from '../lib/crypto.js';
import { HttpError, notFound } from '../lib/errors.js';
import { getProvider } from '../providers/registry.js';
import { analyzeSchemas, isValidEndpointId, type AnalysisChoices, type ParamMapping, type SchemaAnalysis, type SchemaSet } from '../providers/schemaMapping.js';
import { customModelId, customRowToModel, type CustomModelRow } from '../providers/customDefs.js';
import type { Capability, CustomModelSpec, ProviderId, RemoteModelDetail } from '../providers/types.js';
import { getSecret } from './keys.js';

/**
 * Models a user adds by their provider id (any fal.ai endpoint…). Sprixy reads the provider's schema, works out the
 * tasks it can do and where each parameter goes, and stores that per user. When something is ambiguous the model
 * waits for the user's confirmation; a model Sprixy cannot use is refused with the reason, and never stored.
 */

/** Schemas stored for later re-analysis are capped (descriptions and examples are dropped first). */
const MAX_SCHEMA_BYTES = 400_000;

function slimSchemas(set: SchemaSet): string {
  const full = JSON.stringify(set);
  if (full.length <= MAX_SCHEMA_BYTES) return full;
  const strip = (o: unknown): unknown => {
    if (Array.isArray(o)) return o.map(strip);
    if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).filter(([k]) => !['description', 'examples', 'example', 'title'].includes(k)).map(([k, v]) => [k, strip(v)]));
    return o;
  };
  const slim = JSON.stringify(strip(set));
  if (slim.length > MAX_SCHEMA_BYTES) throw new HttpError(422, 'MODEL_INCOMPATIBLE', 'The model schema is too large to analyse.');
  return slim;
}

function keyFor(userId: string, provider: string): string | undefined {
  try { return getSecret(userId, provider); } catch { return undefined; }
}

export function customModelDto(r: CustomModelRow) {
  const analysis = parseJson<Partial<SchemaAnalysis>>(r.analysis_json, {});
  return {
    id: r.id,
    modelId: customModelId(r.provider, r.endpoint),
    provider: r.provider,
    endpoint: r.endpoint,
    name: r.name,
    description: r.description,
    category: r.category,
    status: r.status,
    capabilities: parseJson<Capability[]>(r.capabilities_json, []),
    mapping: parseJson<ParamMapping | null>(r.mapping_json, null),
    choices: analysis.choices ?? [],
    warnings: analysis.warnings ?? [],
    usedFields: analysis.usedFields ?? [],
    selected: parseJson<AnalysisChoices>(r.choices_json, {}),
    price: parseJson<CustomModelSpec['price']>(r.price_json, null),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export type CustomModelDto = ReturnType<typeof customModelDto>;

function getRow(userId: string, id: string): CustomModelRow {
  const r = getDb().get<CustomModelRow>('SELECT * FROM custom_models WHERE id = ? AND user_id = ?', id, userId);
  if (!r) throw notFound('Added model');
  return r;
}

export function listCustomModels(userId: string, provider?: string): CustomModelDto[] {
  return getDb()
    .all<CustomModelRow>(`SELECT * FROM custom_models WHERE user_id = ? ${provider ? 'AND provider = ?' : ''} ORDER BY created_at DESC`, ...(provider ? [userId, provider] : [userId]))
    .map(customModelDto);
}

export async function searchProviderModels(userId: string, provider: ProviderId, q: { q?: string; category?: string; cursor?: string }) {
  const adapter = getProvider(provider);
  if (!adapter.searchModels) throw new HttpError(400, 'NOT_SUPPORTED', `${adapter.name} does not let Sprixy search its models.`);
  const res = await adapter.searchModels(q, keyFor(userId, provider));
  const added = new Set(listCustomModels(userId, provider).map((m) => m.endpoint));
  return { items: res.items.map((m) => ({ ...m, added: added.has(m.endpoint) })), nextCursor: res.nextCursor };
}

function analyse(detail: RemoteModelDetail, schemas: SchemaSet, choices: AnalysisChoices): SchemaAnalysis {
  if (detail.kind === 'training') return { capabilities: [], mapping: null, choices: [], incompatible: 'Training endpoint: Sprixy only adds models that generate images or videos.', warnings: [], usedFields: [] };
  return analyzeSchemas(schemas, { endpoint: detail.endpoint, name: detail.name, category: detail.category ?? undefined, description: detail.description, tags: detail.tags }, choices);
}

function persist(userId: string, provider: string, detail: Pick<RemoteModelDetail, 'endpoint' | 'name' | 'description' | 'category' | 'price' | 'extra'>, schemaJson: string, a: SchemaAnalysis, choices: AnalysisChoices, existing?: CustomModelRow): CustomModelDto {
  const db = getDb();
  const status = a.choices.length ? 'needs_confirmation' : 'ready';
  const analysis = JSON.stringify({ choices: a.choices, warnings: a.warnings, usedFields: a.usedFields });
  const now = Date.now();
  const id = existing?.id ?? newId('mdl_');
  if (existing) {
    db.run(
      `UPDATE custom_models SET name=?, description=?, category=?, status=?, capabilities_json=?, mapping_json=?, analysis_json=?, choices_json=?, schema_json=?, price_json=?, extra_json=COALESCE(?, extra_json), updated_at=? WHERE id=?`,
      detail.name, detail.description, detail.category, status, JSON.stringify(a.capabilities), JSON.stringify(a.mapping), analysis, JSON.stringify(choices), schemaJson, JSON.stringify(detail.price),
      detail.extra ? JSON.stringify(detail.extra) : null, now, id,
    );
  } else {
    db.run(
      `INSERT INTO custom_models (id,user_id,provider,endpoint,name,description,category,status,capabilities_json,mapping_json,analysis_json,choices_json,schema_json,price_json,extra_json,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, userId, provider, detail.endpoint, detail.name, detail.description, detail.category, status, JSON.stringify(a.capabilities), JSON.stringify(a.mapping), analysis,
      JSON.stringify(choices), schemaJson, JSON.stringify(detail.price), detail.extra ? JSON.stringify(detail.extra) : null, now, now,
    );
  }
  return customModelDto(getRow(userId, id));
}

/** Look the model up at the provider, analyse it and store it (or refresh it when it was already added). */
export async function addCustomModel(userId: string, provider: ProviderId, endpoint: string, choices: AnalysisChoices = {}): Promise<CustomModelDto> {
  const adapter = getProvider(provider);
  if (!adapter.describeModel) throw new HttpError(400, 'NOT_SUPPORTED', `${adapter.name} models cannot be added by id.`);
  const id = endpoint.trim();
  if (!isValidEndpointId(id)) throw new HttpError(400, 'INVALID_MODEL_ID', `Invalid ${adapter.name} model id "${id.slice(0, 80)}"`);
  const detail = await adapter.describeModel(id, keyFor(userId, provider));
  if (!detail.schemas) throw new HttpError(422, 'MODEL_INCOMPATIBLE', `${adapter.name} publishes no input/output schema for "${id}": Sprixy cannot tell how to call it.`);
  const a = analyse(detail, detail.schemas, choices);
  if (a.incompatible) throw new HttpError(422, 'MODEL_INCOMPATIBLE', a.incompatible, { endpoint: id, warnings: a.warnings });
  const existing = getDb().get<CustomModelRow>('SELECT * FROM custom_models WHERE user_id = ? AND provider = ? AND endpoint = ?', userId, provider, id);
  return persist(userId, provider, detail, slimSchemas(detail.schemas), a, choices, existing);
}

/** Rename, answer the pending choices, or refresh schema and price from the provider. */
export async function updateCustomModel(userId: string, id: string, patch: { name?: string; choices?: AnalysisChoices; refresh?: boolean }): Promise<CustomModelDto> {
  const row = getRow(userId, id);
  const choices = { ...parseJson<AnalysisChoices>(row.choices_json, {}), ...(patch.choices ?? {}) };
  if (patch.refresh) {
    const updated = await addCustomModel(userId, row.provider as ProviderId, row.endpoint, choices);
    if (patch.name) getDb().run('UPDATE custom_models SET name = ? WHERE id = ?', patch.name, id);
    return patch.name ? customModelDto(getRow(userId, id)) : updated;
  }
  const schemas = parseJson<SchemaSet | null>(row.schema_json, null);
  if (!schemas) throw new HttpError(422, 'MODEL_INCOMPATIBLE', 'Stored schema unreadable: refresh the model.');
  const detail = { endpoint: row.endpoint, name: patch.name ?? row.name, description: row.description, category: row.category, price: parseJson<CustomModelSpec['price']>(row.price_json, null), kind: null, tags: [] };
  const a = analyse({ ...detail, thumbnailUrl: null, status: null, schemas }, schemas, choices);
  if (a.incompatible) throw new HttpError(422, 'MODEL_INCOMPATIBLE', a.incompatible, { warnings: a.warnings });
  return persist(userId, row.provider, detail, row.schema_json, a, choices, row);
}

export function deleteCustomModel(userId: string, id: string): void {
  getRow(userId, id);
  getDb().run('DELETE FROM custom_models WHERE id = ? AND user_id = ?', id, userId);
}

/** Model definition of an added model (for tests and diagnostics). */
export function customModelDef(userId: string, id: string) {
  return customRowToModel(getRow(userId, id));
}
