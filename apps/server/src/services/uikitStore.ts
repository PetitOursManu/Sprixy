import type { UiPart } from '@sprixy/core';
import { getDb, parseJson } from '../db/index.js';
import { notFound } from '../lib/errors.js';

/** Storage of UI kits (no dependency on the job engine, which uses it to record its results). */

export type UiKitStep = 'mockups' | 'sheet' | 'review' | 'final';

export interface UiKitRow {
  id: string;
  user_id: string;
  project_id: string;
  name: string;
  brief: string;
  step: UiKitStep;
  mockup_asset_ids: string;
  chosen_mockup_id: string | null;
  sheet_asset_id: string | null;
  parts_json: string;
  generation_ids: string;
  final_asset_id: string | null;
  created_at: number;
  updated_at: number;
}

export function getKitRow(userId: string, id: string): UiKitRow {
  const r = getDb().get<UiKitRow>('SELECT * FROM ui_kits WHERE id = ? AND user_id = ?', id, userId);
  if (!r) throw notFound('UI kit');
  return r;
}

export function updateKit(id: string, patch: Partial<{ step: UiKitStep; mockups: string[]; chosen: string | null; sheet: string | null; parts: UiPart[]; generations: Record<string, string>; final: string | null; name: string; brief: string }>) {
  const r = getDb().get<UiKitRow>('SELECT * FROM ui_kits WHERE id = ?', id);
  if (!r) return;
  const gens = { ...parseJson<Record<string, string>>(r.generation_ids, {}), ...(patch.generations ?? {}) };
  getDb().run(
    `UPDATE ui_kits SET step=?, mockup_asset_ids=?, chosen_mockup_id=?, sheet_asset_id=?, parts_json=?, generation_ids=?, final_asset_id=?, name=?, brief=?, updated_at=? WHERE id=?`,
    patch.step ?? r.step,
    JSON.stringify(patch.mockups ?? parseJson<string[]>(r.mockup_asset_ids, [])),
    patch.chosen !== undefined ? patch.chosen : r.chosen_mockup_id,
    patch.sheet !== undefined ? patch.sheet : r.sheet_asset_id,
    JSON.stringify(patch.parts ?? parseJson<UiPart[]>(r.parts_json, [])),
    JSON.stringify(gens),
    patch.final !== undefined ? patch.final : r.final_asset_id,
    patch.name ?? r.name,
    patch.brief ?? r.brief,
    Date.now(), id,
  );
}
