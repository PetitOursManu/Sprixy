import { z } from 'zod';
import { getDb, parseJson } from '../db/index.js';
import { newId } from '../lib/crypto.js';
import { HttpError, notFound } from '../lib/errors.js';
import { assertProject } from './assets.js';
import { createJob, estimateJob, jobSpecSchema, type JobSpec } from './jobs.js';

/**
 * Generation presets: named job settings saved in a project (kind, model, size, LoRAs, post-processing, guided
 * character settings…) and reused from the web app, the API and MCP. Running a preset merges the request on top of
 * the saved settings; ids that only make sense once (the asset to animate…) are never stored.
 */

export const PRESET_TASKS = ['generate', 'variant', 'directions', 'animate'] as const;
export type PresetTask = (typeof PRESET_TASKS)[number];

/** Fields that point at one asset or one run: never saved in a preset. */
const TRANSIENT = ['task', 'projectId', 'assetId', 'endAssetId', 'image', 'rect', 'maxCostUsd', 'seed'] as const;

export const presetSaveSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(500).default(''),
  task: z.enum(PRESET_TASKS),
  /** Saved job settings (same fields as POST /generations for this task). */
  spec: z.record(z.string(), z.unknown()),
});

interface PresetRow { id: string; user_id: string; project_id: string; name: string; description: string; task: PresetTask; spec_json: string; created_at: number; updated_at: number }

const dto = (r: PresetRow) => ({ id: r.id, projectId: r.project_id, name: r.name, description: r.description, task: r.task, spec: parseJson<Record<string, unknown>>(r.spec_json, {}), createdAt: r.created_at, updatedAt: r.updated_at });
export type PresetDto = ReturnType<typeof dto>;

function clean(spec: Record<string, unknown>): Record<string, unknown> {
  const out = { ...spec };
  for (const k of TRANSIENT) delete out[k];
  return out;
}

/** Placeholders for required per-run fields, to validate the saved settings with the job schema. */
const PLACEHOLDERS: Record<PresetTask, Record<string, unknown>> = {
  generate: { prompt: 'x', kind: 'sprite' },
  variant: { assetId: 'x', prompt: 'x' },
  directions: { assetId: 'x' },
  animate: { assetId: 'x' },
};

function validate(projectId: string, task: PresetTask, spec: Record<string, unknown>): void {
  const probe = { ...PLACEHOLDERS[task], ...spec, task, ...(task === 'generate' ? { projectId } : {}) };
  const r = jobSpecSchema.safeParse(probe);
  if (!r.success) throw new HttpError(400, 'INVALID_PRESET', `Invalid settings for a ${task} preset: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
}

export function listPresets(userId: string, projectId: string) {
  assertProject(userId, projectId);
  return getDb().all<PresetRow>('SELECT * FROM generation_presets WHERE user_id = ? AND project_id = ? ORDER BY name', userId, projectId).map(dto);
}

function getRow(userId: string, id: string): PresetRow {
  const r = getDb().get<PresetRow>('SELECT * FROM generation_presets WHERE id = ? AND user_id = ?', id, userId);
  if (!r) throw notFound('Preset');
  return r;
}

export function getPreset(userId: string, id: string) {
  return dto(getRow(userId, id));
}

export function savePreset(userId: string, projectId: string, body: z.infer<typeof presetSaveSchema>, id?: string) {
  assertProject(userId, projectId);
  const spec = clean(body.spec);
  validate(projectId, body.task, spec);
  const db = getDb();
  const now = Date.now();
  if (id) {
    const row = getRow(userId, id);
    db.run('UPDATE generation_presets SET name=?, description=?, task=?, spec_json=?, updated_at=? WHERE id=?', body.name, body.description, body.task, JSON.stringify(spec), now, row.id);
    return getPreset(userId, row.id);
  }
  const pid = newId('pre_');
  db.run('INSERT INTO generation_presets (id,user_id,project_id,name,description,task,spec_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', pid, userId, projectId, body.name, body.description, body.task, JSON.stringify(spec), now, now);
  return getPreset(userId, pid);
}

export function deletePreset(userId: string, id: string) {
  getRow(userId, id);
  getDb().run('DELETE FROM generation_presets WHERE id = ? AND user_id = ?', id, userId);
}

/** The job a preset makes with these per-run fields (the request wins over the saved settings). */
export function presetJob(userId: string, id: string, overrides: Record<string, unknown>): JobSpec {
  const p = getRow(userId, id);
  const merged = { ...parseJson<Record<string, unknown>>(p.spec_json, {}), ...overrides, task: p.task, ...(p.task === 'generate' ? { projectId: p.project_id } : {}) };
  const r = jobSpecSchema.safeParse(merged);
  if (!r.success) throw new HttpError(400, 'VALIDATION_ERROR', r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
}

export async function estimatePreset(userId: string, id: string, overrides: Record<string, unknown>) {
  return estimateJob(userId, presetJob(userId, id, overrides));
}

export async function runPreset(userId: string, id: string, overrides: Record<string, unknown>, opts: { webhookUrl?: string } = {}) {
  return createJob(userId, presetJob(userId, id, overrides), opts);
}
