import { z } from 'zod';
import { crop, packSheet, unifyAnimations, type RGBAImage } from '@sprixy/core';
import { getDb, parseJson } from '../db/index.js';
import { newId } from '../lib/crypto.js';
import { HttpError, badRequest, notFound } from '../lib/errors.js';
import { getProvider } from '../providers/registry.js';
import type { CostEstimate, ModelDef } from '../providers/types.js';
import { assertProject, getAssetRow, loadAssetImage, replaceAssetImage } from './assets.js';
import { getBudget, jobsSince, startOfDay, assertWithinBudget } from './budget.js';
import { getSecret } from './keys.js';
import { usdPerCredit } from './providerSettings.js';
import { BatchGroup, cancelJob, getGeneration, insertJob, jobSpecSchema, onGenerationFinished, planJob, startJob, type JobSpec } from './jobs.js';

/**
 * Animation series: one call animates a character for several actions (idle, walk, attack…) and several directions.
 * Every item is a normal generation tied to the series (`generations.batch_id`), so it is tracked, cancelled and resumed
 * on its own and only failed items are retried. Items for the same batchable model (Pixel Engine v1.1) go out in
 * batches. Once every item is done, all animations are put on one canvas with one ground line.
 */

export const DIRECTIONS = ['south', 'south-east', 'east', 'north-east', 'north', 'north-west', 'west', 'south-west'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export interface AnimationPreset { id: string; name: string; action: string; frames: number; fps: number; loop: boolean; builtin: boolean; customized?: boolean; projectId?: string | null }

/** Built-in presets (editable: an edit is stored as the user's override). */
export const BUILTIN_ANIMATIONS: AnimationPreset[] = [
  { id: 'idle', name: 'Idle', action: 'idle breathing, small up and down motion of the body, seamless loop', frames: 4, fps: 6, loop: true, builtin: true },
  { id: 'walk', name: 'Walk', action: 'walk cycle in place, legs and arms swinging, seamless loop', frames: 8, fps: 10, loop: true, builtin: true },
  { id: 'run', name: 'Run', action: 'run cycle in place, long fast strides, seamless loop', frames: 8, fps: 12, loop: true, builtin: true },
  { id: 'attack', name: 'Attack', action: 'attack with the weapon: wind-up, strike, then back to the guard stance', frames: 6, fps: 12, loop: false, builtin: true },
  { id: 'jump', name: 'Jump', action: 'jump straight up in place and land back in the same spot', frames: 8, fps: 12, loop: false, builtin: true },
  { id: 'hurt', name: 'Hurt', action: 'gets hit and recoils backwards briefly, then recovers', frames: 4, fps: 10, loop: false, builtin: true },
  { id: 'death', name: 'Death', action: 'collapses to the ground and stays lying down', frames: 8, fps: 10, loop: false, builtin: true },
];

interface PresetRow { id: string; user_id: string; project_id: string | null; builtin_id: string | null; name: string; action: string; frames: number; fps: number; loop: number }

const presetDto = (r: PresetRow): AnimationPreset => ({
  id: r.builtin_id ?? r.id, name: r.name, action: r.action, frames: r.frames, fps: r.fps, loop: !!r.loop, builtin: !!r.builtin_id, customized: !!r.builtin_id, projectId: r.project_id,
});

/** Built-in presets (with the user's overrides, the project's first) and the user's own presets. */
export function listAnimationPresets(userId: string, projectId?: string): AnimationPreset[] {
  const rows = getDb().all<PresetRow>(
    `SELECT * FROM animation_presets WHERE user_id = ? AND (project_id IS NULL ${projectId ? 'OR project_id = ?' : ''}) ORDER BY (project_id IS NULL), created_at`,
    ...(projectId ? [userId, projectId] : [userId]),
  );
  const builtins = BUILTIN_ANIMATIONS.map((b) => {
    const o = rows.find((r) => r.builtin_id === b.id);
    return o ? presetDto(o) : b;
  });
  return [...builtins, ...rows.filter((r) => !r.builtin_id).map(presetDto)];
}

export const presetBody = z.object({
  name: z.string().min(1).max(60),
  action: z.string().min(1).max(500),
  frames: z.number().int().min(2).max(24),
  fps: z.number().int().min(2).max(30),
  loop: z.boolean().default(true),
  projectId: z.string().nullable().optional(),
});

/** Create a preset, or save an edit: editing a built-in stores an override, editing your own updates it. */
export function saveAnimationPreset(userId: string, body: z.infer<typeof presetBody>, id?: string): AnimationPreset {
  if (body.projectId) assertProject(userId, body.projectId);
  const db = getDb();
  const now = Date.now();
  const builtin = id ? BUILTIN_ANIMATIONS.find((b) => b.id === id) : undefined;
  if (id && !builtin) {
    const row = db.get<PresetRow>('SELECT * FROM animation_presets WHERE id = ? AND user_id = ?', id, userId);
    if (!row) throw notFound('Animation preset');
    db.run('UPDATE animation_presets SET name=?, action=?, frames=?, fps=?, loop=?, project_id=?, updated_at=? WHERE id=?', body.name, body.action, body.frames, body.fps, body.loop ? 1 : 0, body.projectId ?? null, now, id);
    return presetDto(db.get<PresetRow>('SELECT * FROM animation_presets WHERE id = ?', id)!);
  }
  if (builtin) db.run('DELETE FROM animation_presets WHERE user_id = ? AND builtin_id = ? AND project_id IS ?', userId, builtin.id, body.projectId ?? null);
  const newIdValue = newId('anp_');
  db.run(
    'INSERT INTO animation_presets (id,user_id,project_id,builtin_id,name,action,frames,fps,loop,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    newIdValue, userId, body.projectId ?? null, builtin?.id ?? null, body.name, body.action, body.frames, body.fps, body.loop ? 1 : 0, now, now,
  );
  return presetDto(db.get<PresetRow>('SELECT * FROM animation_presets WHERE id = ?', newIdValue)!);
}

/** Delete your preset, or revert a built-in to its default. */
export function deleteAnimationPreset(userId: string, id: string): void {
  if (BUILTIN_ANIMATIONS.some((b) => b.id === id)) getDb().run('DELETE FROM animation_presets WHERE user_id = ? AND builtin_id = ?', userId, id);
  else if (!getDb().run('DELETE FROM animation_presets WHERE id = ? AND user_id = ?', id, userId).changes) throw notFound('Animation preset');
}

// ───────────────────────────── Series ─────────────────────────────

export const seriesSpecSchema = z.object({
  /** The character, facing the default direction. */
  assetId: z.string(),
  /** One sprite per direction (e.g. from a Directions job). Default: the character alone, in its own direction. */
  directions: z.partialRecord(z.enum(DIRECTIONS), z.string()).optional(),
  actions: z.array(z.object({
    presetId: z.string().optional(),
    action: z.string().max(500).optional(),
    name: z.string().max(60).optional(),
    frames: z.number().int().min(2).max(24).optional(),
    fps: z.number().int().min(2).max(30).optional(),
    loop: z.boolean().optional(),
  })).min(1).max(12),
  method: z.enum(['frames', 'video', 'sheet']).default('frames'),
  modelId: z.string().optional(),
  lockPalette: z.boolean().default(true),
  /** Put every animation on one canvas with one ground line when the series is done. */
  sharedCanvas: z.boolean().default(true),
  name: z.string().max(120).optional(),
  /** Most you accept to pay for the whole series. Required when a price is unknown. */
  maxCostUsd: z.number().positive().max(10_000).optional(),
});
export type SeriesSpec = z.infer<typeof seriesSpecSchema>;

const MAX_ITEMS = 64;
/** Units (single jobs or batches) running at the same time per series, to stay below providers' rate limits. */
const CONCURRENCY = 3;

interface SeriesItem {
  key: string;
  name: string;
  action: string;
  presetId: string | null;
  direction: Direction;
  assetId: string;
  frames: number;
  fps: number;
  loop: boolean;
  generationIds: string[];
}

interface SeriesRow {
  id: string; user_id: string; project_id: string; base_asset_id: string; name: string; spec_json: string; items_json: string;
  canvas_json: string | null; status: string; created_at: number; updated_at: number;
}

interface PlannedItem { item: Omit<SeriesItem, 'generationIds'>; spec: JobSpec; plan: Awaited<ReturnType<typeof planJob>>; estimate: CostEstimate }

function directionOf(meta: Record<string, unknown>): Direction {
  const d = meta.direction;
  return typeof d === 'string' && (DIRECTIONS as readonly string[]).includes(d) ? (d as Direction) : 'south';
}

async function planItems(userId: string, spec: SeriesSpec, only?: Omit<SeriesItem, 'generationIds'>[]): Promise<{ projectId: string; items: PlannedItem[]; batches: number[][]; warnings: string[] }> {
  const base = getAssetRow(userId, spec.assetId);
  const warnings: string[] = [];
  let items: Omit<SeriesItem, 'generationIds'>[];
  if (only) items = only;
  else {
    const dirs = spec.directions && Object.keys(spec.directions).length ? spec.directions : { [directionOf(parseJson(base.meta_json, {}))]: base.id };
    const presets = listAnimationPresets(userId, base.project_id);
    items = [];
    spec.actions.forEach((a, ai) => {
      const preset = a.presetId ? presets.find((p) => p.id === a.presetId) : undefined;
      if (a.presetId && !preset) throw badRequest(`Unknown animation preset "${a.presetId}"`);
      const action = a.action?.trim() || preset?.action;
      if (!action) throw badRequest('Each action needs a presetId or an action text');
      const name = a.name ?? preset?.name ?? action.slice(0, 40);
      const key = (preset?.id ?? `custom${ai + 1}`).replace(/[^a-z0-9-]/gi, '').toLowerCase() || `action${ai + 1}`;
      for (const [direction, assetId] of Object.entries(dirs) as [Direction, string][]) {
        const row = getAssetRow(userId, assetId);
        if (row.project_id !== base.project_id) throw badRequest('Every direction sprite must belong to the character’s project');
        items.push({ key: `${key}:${direction}`, name, action, presetId: preset?.id ?? null, direction, assetId, frames: a.frames ?? preset?.frames ?? 8, fps: a.fps ?? preset?.fps ?? 10, loop: a.loop ?? preset?.loop ?? true });
      }
    });
    if (new Set(items.map((i) => i.key)).size !== items.length) throw badRequest('Two actions have the same preset: give each action its own preset or text');
  }
  if (items.length > MAX_ITEMS) throw badRequest(`A series is limited to ${MAX_ITEMS} animations (actions × directions)`);

  const planned: PlannedItem[] = [];
  for (const it of items) {
    const jobSpec = jobSpecSchema.parse({ task: 'animate', assetId: it.assetId, action: it.action, method: spec.method, frames: it.frames, fps: it.fps, modelId: spec.modelId, lockPalette: spec.lockPalette });
    const plan = await planJob(userId, jobSpec);
    for (const w of plan.warnings) if (!warnings.includes(w)) warnings.push(w);
    planned.push({ item: it, spec: jobSpec, plan, estimate: plan.estimate });
  }

  // Batches: consecutive chunks of items using the same batchable model.
  const batches: number[][] = [];
  const byModel = new Map<string, number[]>();
  planned.forEach((p, i) => {
    const lim = p.plan.calls.length === 1 ? getProvider(p.plan.model.provider).batch?.limits(p.plan.model) : null;
    if (!lim) return;
    byModel.set(p.plan.model.id, [...(byModel.get(p.plan.model.id) ?? []), i]);
  });
  for (const idxs of byModel.values()) {
    const model = planned[idxs[0]].plan.model;
    const lim = getProvider(model.provider).batch!.limits(model)!;
    for (let s = 0; s < idxs.length; s += lim.max) {
      const chunk = idxs.slice(s, s + lim.max);
      if (chunk.length < lim.min) continue;
      batches.push(chunk);
      const ests = getProvider(model.provider).batch!.estimate(model, chunk.map((i) => planned[i].plan.calls[0].req));
      const rate = usdPerCredit(userId, model.provider);
      chunk.forEach((i, k) => {
        const e = ests[k];
        planned[i].estimate = e.credits !== undefined && rate !== null ? { ...e, usd: e.credits * rate, breakdown: `${e.breakdown} × $${rate}/credit` } : e;
      });
    }
  }
  return { projectId: base.project_id, items: planned, batches, warnings };
}

function totals(items: PlannedItem[]) {
  const unknown = items.some((p) => p.estimate.source === 'unknown' || p.estimate.usd === null);
  const usd = items.reduce((s, p) => s + (p.estimate.usd ?? 0), 0);
  return { usd, unknown };
}

export async function estimateSeries(userId: string, spec: SeriesSpec) {
  const { items, batches, warnings } = await planItems(userId, spec);
  const t = totals(items);
  return {
    items: items.map((p) => ({ key: p.item.key, name: p.item.name, direction: p.item.direction, model: { id: p.plan.model.id, name: p.plan.model.name }, estimate: p.estimate })),
    batches: batches.map((b) => b.map((i) => items[i].item.key)),
    total: { usd: t.unknown ? null : t.usd, knownUsd: t.usd, source: t.unknown ? 'unknown' : 'catalog' },
    needsCostCap: t.unknown,
    warnings,
  };
}

// In-memory scheduler: units waiting to start, per series.
const schedulers = new Map<string, { queue: (() => void)[]; active: number; unitOf: Map<string, number>; remaining: Map<number, number> }>();

function schedule(seriesId: string, units: { genIds: string[]; start: () => void }[]) {
  let s = schedulers.get(seriesId);
  if (!s) { s = { queue: [], active: 0, unitOf: new Map(), remaining: new Map() }; schedulers.set(seriesId, s); }
  const sched = s;
  units.forEach((u) => {
    const unitId = sched.remaining.size + sched.queue.length + Math.random();
    sched.remaining.set(unitId, u.genIds.length);
    for (const g of u.genIds) sched.unitOf.set(g, unitId);
    sched.queue.push(() => { sched.active++; u.start(); });
  });
  while (sched.active < CONCURRENCY && sched.queue.length) sched.queue.shift()!();
}

function unitFinished(seriesId: string, genId: string) {
  const s = schedulers.get(seriesId);
  if (!s) return;
  const unit = s.unitOf.get(genId);
  if (unit === undefined) return;
  s.unitOf.delete(genId);
  const left = (s.remaining.get(unit) ?? 1) - 1;
  s.remaining.set(unit, left);
  if (left > 0) return;
  s.remaining.delete(unit);
  s.active--;
  while (s.active < CONCURRENCY && s.queue.length) s.queue.shift()!();
  if (!s.queue.length && s.active <= 0) schedulers.delete(seriesId);
}

/** Check the budget for all the items at once, then persist and schedule them. */
async function launch(userId: string, seriesId: string, planned: Awaited<ReturnType<typeof planItems>>, maxCostUsd: number | undefined): Promise<string[]> {
  for (const p of planned.items) for (const c of p.plan.calls) getSecret(userId, c.model.provider);
  const t = totals(planned.items);
  if (t.unknown && maxCostUsd === undefined) {
    throw new HttpError(409, 'COST_UNKNOWN', 'The price of at least one animation is unknown: pass maxCostUsd, the most you accept to pay for the whole series.', { knownUsd: t.usd });
  }
  if (!t.unknown && maxCostUsd !== undefined && t.usd > maxCostUsd) throw new HttpError(402, 'BUDGET_EXCEEDED', `Estimated cost $${t.usd.toFixed(4)} is above your maxCostUsd of $${maxCostUsd}`);
  // Unknown prices: the ceiling is shared by the items whose price is unknown.
  const unknownCount = planned.items.filter((p) => p.estimate.source === 'unknown' || p.estimate.usd === null).length;
  const ceilingEach = t.unknown ? Math.max(0, (maxCostUsd! - t.usd)) / unknownCount : 0;
  const reserved = planned.items.map((p) => (p.estimate.source === 'unknown' || p.estimate.usd === null ? { usd: ceilingEach, source: 'ceiling' } : { usd: p.estimate.usd ?? 0, source: p.estimate.source }));
  const total = reserved.reduce((s, r) => s + r.usd, 0);
  const b = getBudget(userId);
  if (b.dailyJobLimit !== null && jobsSince(userId, startOfDay()) + planned.items.length > b.dailyJobLimit) {
    throw new HttpError(402, 'BUDGET_EXCEEDED', `This series needs ${planned.items.length} jobs: your daily limit of ${b.dailyJobLimit} would be exceeded`);
  }
  assertWithinBudget(userId, total);
  const ids = planned.items.map((p, i) => insertJob(userId, p.spec, p.plan, reserved[i], { batchId: seriesId }));
  const inBatch = new Set(planned.batches.flat());
  const units: { genIds: string[]; start: () => void }[] = planned.batches.map((chunk) => ({
    genIds: chunk.map((i) => ids[i]),
    start: () => {
      const group = new BatchGroup(planned.items[chunk[0]].plan.model, chunk.length);
      for (const i of chunk) startJob(ids[i], userId, planned.items[i].plan, group);
    },
  }));
  planned.items.forEach((p, i) => { if (!inBatch.has(i)) units.push({ genIds: [ids[i]], start: () => startJob(ids[i], userId, p.plan) }); });
  schedule(seriesId, units);
  return ids;
}

export async function createSeries(userId: string, spec: SeriesSpec) {
  const planned = await planItems(userId, spec);
  const base = getAssetRow(userId, spec.assetId);
  const id = newId('ser_');
  const items: SeriesItem[] = planned.items.map((p) => ({ ...p.item, generationIds: [] }));
  const now = Date.now();
  const db = getDb();
  db.run(
    `INSERT INTO animation_series (id,user_id,project_id,base_asset_id,name,spec_json,items_json,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id, userId, planned.projectId, base.id, spec.name ?? `${base.name} · animations`, JSON.stringify(spec), JSON.stringify(items), 'running', now, now,
  );
  try {
    const ids = await launch(userId, id, planned, spec.maxCostUsd);
    ids.forEach((g, i) => items[i].generationIds.push(g));
    db.run('UPDATE animation_series SET items_json = ?, updated_at = ? WHERE id = ?', JSON.stringify(items), Date.now(), id);
  } catch (e) {
    db.run('DELETE FROM animation_series WHERE id = ?', id);
    throw e;
  }
  return getSeries(userId, id);
}

function getRow(userId: string, id: string): SeriesRow {
  const r = getDb().get<SeriesRow>('SELECT * FROM animation_series WHERE id = ? AND user_id = ?', id, userId);
  if (!r) throw notFound('Animation series');
  return r;
}

function seriesDto(userId: string, r: SeriesRow) {
  const items = parseJson<SeriesItem[]>(r.items_json, []);
  let estimated = 0, actual = 0;
  const out = items.map((it) => {
    const genId = it.generationIds.at(-1) ?? null;
    let g: ReturnType<typeof getGeneration> | null = null;
    try { g = genId ? getGeneration(userId, genId) : null; } catch { g = null; }
    for (const id of it.generationIds) {
      try {
        const x = getGeneration(userId, id);
        estimated += x.estimatedCost ?? 0;
        actual += x.actualCost ?? (x.status === 'queued' || x.status === 'running' ? 0 : 0);
      } catch { /* deleted */ }
    }
    return {
      key: it.key, name: it.name, action: it.action, presetId: it.presetId, direction: it.direction, assetId: it.assetId, frames: it.frames, fps: it.fps, loop: it.loop,
      generationId: genId, attempts: it.generationIds.length, status: g?.status ?? 'queued', progress: g?.progress ?? null, error: g?.error ?? null,
      outputAssetId: g?.outputAssetIds[0] ?? null, estimatedCost: g?.estimatedCost ?? null, actualCost: g?.actualCost ?? null,
    };
  });
  const active = out.some((i) => i.status === 'queued' || i.status === 'running');
  const ok = out.filter((i) => i.status === 'succeeded').length;
  const spec = parseJson<SeriesSpec>(r.spec_json, {} as SeriesSpec);
  const canvas = parseJson<{ width: number; height: number; groundY: number; error?: string } | null>(r.canvas_json, null);
  // Done, but the shared canvas is still being computed.
  const finishing = !active && ok > 0 && spec.sharedCanvas !== false && !canvas;
  const status = active ? 'running' : finishing ? 'finishing' : ok === out.length ? 'succeeded' : ok ? 'partial' : 'failed';
  return {
    id: r.id, projectId: r.project_id, baseAssetId: r.base_asset_id, name: r.name, status,
    spec, canvas,
    items: out, cost: { estimated, actual }, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export function getSeries(userId: string, id: string) {
  return seriesDto(userId, getRow(userId, id));
}

export function listSeries(userId: string, f: { projectId?: string; assetId?: string }) {
  const where = ['user_id = ?'];
  const params: string[] = [userId];
  if (f.projectId) { where.push('project_id = ?'); params.push(f.projectId); }
  if (f.assetId) { where.push('base_asset_id = ?'); params.push(f.assetId); }
  return getDb().all<SeriesRow>(`SELECT * FROM animation_series WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 100`, ...params).map((r) => seriesDto(userId, r));
}

/** Run again only the items whose last attempt failed or was canceled. */
export async function retrySeries(userId: string, id: string, maxCostUsd?: number) {
  const r = getRow(userId, id);
  const dto = seriesDto(userId, r);
  if (dto.status === 'running') throw new HttpError(409, 'SERIES_RUNNING', 'Wait for the running animations to finish before retrying');
  const items = parseJson<SeriesItem[]>(r.items_json, []);
  const failed = items.filter((_, i) => dto.items[i].status === 'failed' || dto.items[i].status === 'canceled');
  if (!failed.length) return dto;
  const spec = parseJson<SeriesSpec>(r.spec_json, {} as SeriesSpec);
  const planned = await planItems(userId, spec, failed.map(({ generationIds: _g, ...it }) => it));
  const ids = await launch(userId, id, planned, maxCostUsd ?? spec.maxCostUsd);
  failed.forEach((it, i) => it.generationIds.push(ids[i]));
  getDb().run('UPDATE animation_series SET items_json = ?, status = ?, canvas_json = NULL, updated_at = ? WHERE id = ?', JSON.stringify(items), 'running', Date.now(), id);
  return getSeries(userId, id);
}

export async function cancelSeries(userId: string, id: string) {
  const dto = getSeries(userId, id);
  for (const it of dto.items) if (it.generationId && (it.status === 'queued' || it.status === 'running')) await cancelJob(userId, it.generationId);
  schedulers.delete(id);
  return getSeries(userId, id);
}

/** Frames of an animation asset, cut out of its sheet. */
async function assetFrames(userId: string, assetId: string): Promise<{ frames: RGBAImage[]; durations: number[] }> {
  const row = getAssetRow(userId, assetId);
  const img = await loadAssetImage(row);
  const rects = parseJson<{ rect: { x: number; y: number; w: number; h: number }; duration?: number }[] | null>(row.frames_json, null) ?? [{ rect: { x: 0, y: 0, w: img.width, h: img.height } }];
  return { frames: rects.map((f) => crop(img, f.rect)), durations: rects.map((f) => f.duration ?? 100) };
}

/** Put every finished animation of the series on one canvas with one ground line. */
export async function unifySeriesCanvas(userId: string, id: string) {
  const dto = getSeries(userId, id);
  const done = dto.items.filter((i) => i.status === 'succeeded' && i.outputAssetId);
  if (!done.length) return null;
  const anims = await Promise.all(done.map((i) => assetFrames(userId, i.outputAssetId!)));
  const u = unifyAnimations(anims.map((a) => a.frames));
  for (let k = 0; k < done.length; k++) {
    const sheet = packSheet(u.animations[k], { columns: Math.min(u.animations[k].length, 8), durations: anims[k].durations });
    await replaceAssetImage(userId, done[k].outputAssetId!, sheet.image, {
      frames: sheet.frames,
      meta: { series: { id, key: done[k].key, direction: done[k].direction, loop: done[k].loop }, canvas: { width: u.width, height: u.height, groundY: u.groundY } },
    });
  }
  const canvas = { width: u.width, height: u.height, groundY: u.groundY };
  getDb().run('UPDATE animation_series SET canvas_json = ?, updated_at = ? WHERE id = ?', JSON.stringify(canvas), Date.now(), id);
  return canvas;
}

/** Completion: next units start, and the shared canvas is computed once nothing is left running. */
onGenerationFinished((g) => {
  if (!g.batchId?.startsWith('ser_')) return;
  unitFinished(g.batchId, g.id);
  const row = getDb().get<SeriesRow>('SELECT * FROM animation_series WHERE id = ?', g.batchId);
  if (!row) return;
  const dto = seriesDto(row.user_id, row);
  if (dto.status === 'running') return;
  getDb().run('UPDATE animation_series SET status = ?, updated_at = ? WHERE id = ?', dto.status, Date.now(), row.id);
  if (dto.status === 'finishing') {
    void unifySeriesCanvas(row.user_id, row.id).catch((e: Error) => {
      getDb().run('UPDATE animation_series SET canvas_json = ? WHERE id = ?', JSON.stringify({ error: e.message }), row.id);
    });
  }
});
