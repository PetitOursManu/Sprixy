import { z } from 'zod';
import { zipSync } from 'fflate';
import { crop, packSheet, sliceUiSheet, type UiPart } from '@sprixy/core';
import { getDb, parseJson } from '../db/index.js';
import { newId } from '../lib/crypto.js';
import { HttpError, badRequest } from '../lib/errors.js';
import { encodePng } from '../lib/images.js';
import { assertProject, createAsset, getAssetRow, loadAssetImage, imagePalette } from './assets.js';
import { createJob, estimateJob, getGeneration } from './jobs.js';
import { gmStrip, unitySpriteSheetMeta } from './exports.js';
import { getKitRow, updateKit, type UiKitRow } from './uikitStore.js';

/**
 * UI kits, step by step: a brief → whole-screen mockups → the chosen mockup's components on one sheet → parts cut out
 * deterministically (connected opaque zones), reviewed (rectangles, names, groups, states, 9-slice) → a final kit with
 * exports for engines.
 */

export const UI_STATES = ['normal', 'hover', 'pressed', 'disabled'] as const;

export const partSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().min(1).max(80),
  group: z.string().min(1).max(40),
  state: z.enum(UI_STATES).nullable(),
  rect: z.object({ x: z.number().int().min(0), y: z.number().int().min(0), w: z.number().int().min(1), h: z.number().int().min(1) }),
  slice9: z.object({ left: z.number().int().min(0), top: z.number().int().min(0), right: z.number().int().min(0), bottom: z.number().int().min(0) }).nullable(),
});

export function kitDto(userId: string, r: UiKitRow) {
  const gens = parseJson<Record<string, string>>(r.generation_ids, {});
  const job = (id?: string) => {
    if (!id) return null;
    try { const g = getGeneration(userId, id); return { id: g.id, status: g.status, progress: g.progress, error: g.error, cost: g.actualCost ?? g.estimatedCost }; } catch { return null; }
  };
  const url = (id: string | null) => {
    if (!id) return null;
    try { const a = getAssetRow(userId, id); return `/api/v1/assets/${a.id}/file?v=${a.updated_at}`; } catch { return null; }
  };
  const sheet = r.sheet_asset_id ? (() => { try { return getAssetRow(userId, r.sheet_asset_id!); } catch { return null; } })() : null;
  return {
    id: r.id, projectId: r.project_id, name: r.name, brief: r.brief, step: r.step,
    mockups: parseJson<string[]>(r.mockup_asset_ids, []).map((id) => ({ assetId: id, url: url(id) })).filter((m) => m.url),
    chosenMockupId: r.chosen_mockup_id,
    sheet: sheet ? { assetId: sheet.id, url: url(sheet.id), width: sheet.width, height: sheet.height } : null,
    parts: parseJson<UiPart[]>(r.parts_json, []),
    jobs: { mockups: job(gens.mockups), sheet: job(gens.sheet) },
    finalAssetId: r.final_asset_id,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export function getKit(userId: string, id: string) {
  return kitDto(userId, getKitRow(userId, id));
}

export function listKits(userId: string, projectId: string) {
  assertProject(userId, projectId);
  return getDb().all<UiKitRow>('SELECT * FROM ui_kits WHERE user_id = ? AND project_id = ? ORDER BY created_at DESC', userId, projectId).map((r) => kitDto(userId, r));
}

export const createKitSchema = z.object({
  projectId: z.string(),
  name: z.string().min(1).max(120),
  brief: z.string().min(3).max(2000).describe('What the interface is for and its style, e.g. "fantasy RPG inventory and main menu, carved wood and gold"'),
  /** Generate mockups now (count 1–4). 0 = start from your own sheet (POST /ui-kits/:id/sheet). */
  mockups: z.number().int().min(0).max(4).default(2),
  modelId: z.string().optional(),
  maxCostUsd: z.number().positive().max(10_000).optional(),
});

export async function createKit(userId: string, body: z.infer<typeof createKitSchema>) {
  assertProject(userId, body.projectId);
  const id = newId('uik_');
  const now = Date.now();
  getDb().run('INSERT INTO ui_kits (id,user_id,project_id,name,brief,step,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)', id, userId, body.projectId, body.name, body.brief, 'mockups', now, now);
  if (body.mockups > 0) {
    try {
      const g = await createJob(userId, { task: 'uikit', kitId: id, stage: 'mockups', count: body.mockups, modelId: body.modelId, maxCostUsd: body.maxCostUsd });
      updateKit(id, { generations: { mockups: g.id } });
    } catch (e) {
      getDb().run('DELETE FROM ui_kits WHERE id = ?', id);
      throw e;
    }
  }
  return getKit(userId, id);
}

export async function estimateKitStage(userId: string, id: string, stage: 'mockups' | 'sheet', count = 2, modelId?: string) {
  getKitRow(userId, id);
  return estimateJob(userId, { task: 'uikit', kitId: id, stage, count, modelId });
}

/** More mockups for the same brief. */
export async function moreMockups(userId: string, id: string, body: { count: number; modelId?: string; maxCostUsd?: number }) {
  getKitRow(userId, id);
  const g = await createJob(userId, { task: 'uikit', kitId: id, stage: 'mockups', count: body.count, modelId: body.modelId, maxCostUsd: body.maxCostUsd });
  updateKit(id, { generations: { mockups: g.id }, step: 'mockups' });
  return getKit(userId, id);
}

/** Choose a mockup and draw its components on a sheet. */
export async function chooseMockup(userId: string, id: string, body: { assetId: string; modelId?: string; maxCostUsd?: number }) {
  const kit = getKitRow(userId, id);
  const mockups = parseJson<string[]>(kit.mockup_asset_ids, []);
  const a = getAssetRow(userId, body.assetId);
  if (a.project_id !== kit.project_id) throw badRequest('The mockup must belong to the kit’s project');
  if (!mockups.includes(a.id)) updateKit(id, { mockups: [...mockups, a.id] });
  updateKit(id, { chosen: a.id });
  const g = await createJob(userId, { task: 'uikit', kitId: id, stage: 'sheet', count: 1, modelId: body.modelId, maxCostUsd: body.maxCostUsd });
  updateKit(id, { generations: { sheet: g.id }, step: 'sheet' });
  return getKit(userId, id);
}

/** Use your own component sheet (drawn or imported): it is cut into parts right away, for free. */
export async function useSheet(userId: string, id: string, assetId: string) {
  const kit = getKitRow(userId, id);
  const row = getAssetRow(userId, assetId);
  if (row.project_id !== kit.project_id) throw badRequest('The sheet must belong to the kit’s project');
  const img = await loadAssetImage(row);
  updateKit(id, { sheet: row.id, parts: sliceUiSheet(img), step: 'review' });
  return getKit(userId, id);
}

/** Cut the sheet again (discards the edits). */
export async function resliceKit(userId: string, id: string, opts: { mergeDistance?: number; minArea?: number }) {
  const kit = getKitRow(userId, id);
  if (!kit.sheet_asset_id) throw badRequest('The kit has no component sheet yet');
  const img = await loadAssetImage(getAssetRow(userId, kit.sheet_asset_id));
  updateKit(id, { parts: sliceUiSheet(img, opts), step: 'review' });
  return getKit(userId, id);
}

/** Save the reviewed parts: rectangles inside the sheet, 9-slice borders inside their rectangle, unique ids. */
export async function updateParts(userId: string, id: string, body: { parts?: UiPart[]; name?: string }) {
  const kit = getKitRow(userId, id);
  if (body.parts) {
    if (!kit.sheet_asset_id) throw badRequest('The kit has no component sheet yet');
    const sheet = getAssetRow(userId, kit.sheet_asset_id);
    const ids = new Set<string>();
    for (const p of body.parts) {
      if (ids.has(p.id)) throw badRequest(`Duplicate part id "${p.id}"`);
      ids.add(p.id);
      const r = p.rect;
      if (r.x + r.w > sheet.width || r.y + r.h > sheet.height) throw badRequest(`Part "${p.name}" goes outside the sheet (${sheet.width}×${sheet.height})`);
      if (p.slice9 && (p.slice9.left + p.slice9.right >= r.w || p.slice9.top + p.slice9.bottom >= r.h)) throw badRequest(`The 9-slice borders of "${p.name}" leave no centre to stretch`);
    }
  }
  updateKit(id, { parts: body.parts, name: body.name });
  return getKit(userId, id);
}

/** The final kit: one asset whose frames are the named parts (usable by every export), plus the kit metadata. */
export async function finalizeKit(userId: string, id: string) {
  const kit = getKitRow(userId, id);
  const parts = parseJson<UiPart[]>(kit.parts_json, []);
  if (!kit.sheet_asset_id || !parts.length) throw badRequest('Cut the component sheet into parts first');
  const sheet = await loadAssetImage(getAssetRow(userId, kit.sheet_asset_id));
  const packed = packSheet(parts.map((p) => crop(sheet, p.rect)), { columns: Math.min(parts.length, 8) });
  const frames = packed.frames.map((f, i) => ({ ...f, name: parts[i].name }));
  const finalParts = parts.map((p, i) => ({ ...p, rect: frames[i].rect }));
  const asset = await createAsset({
    userId, projectId: kit.project_id, kind: 'ui', name: `${kit.name} · UI kit`, image: packed.image, frames, parentId: kit.sheet_asset_id,
    meta: { uiKit: kit.id, role: 'kit', parts: finalParts, palette: imagePalette(packed.image) }, tags: ['ui-kit'],
  });
  updateKit(id, { final: asset.id, step: 'final' });
  return getKit(userId, id);
}

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 50) || 'part';
const enc = (s: string) => new TextEncoder().encode(s);

/**
 * Exports of a kit: json (sheet + one PNG per part + manifest), godot (StyleBoxTexture per stretchable part, a Theme
 * for buttons with states and panels), unity (sheet .meta with sprite borders).
 */
export async function exportKit(userId: string, id: string, format: 'json' | 'godot' | 'unity' | 'gamemaker'): Promise<{ filename: string; data: Buffer }> {
  const kit = getKitRow(userId, id);
  const parts = parseJson<UiPart[]>(kit.parts_json, []);
  if (!kit.sheet_asset_id || !parts.length) throw new HttpError(409, 'KIT_NOT_READY', 'Cut the component sheet into parts first');
  const sheet = await loadAssetImage(getAssetRow(userId, kit.sheet_asset_id));
  const base = slugify(kit.name);
  const names = new Map<string, string>();
  for (const p of parts) {
    let n = slugify(p.name), k = 2;
    while ([...names.values()].includes(n)) n = `${slugify(p.name)}_${k++}`;
    names.set(p.id, n);
  }
  const files: Record<string, Uint8Array> = { [`${base}.png`]: new Uint8Array(await encodePng(sheet)) };
  const manifest = {
    name: kit.name, image: `${base}.png`, width: sheet.width, height: sheet.height, generator: 'Sprixy',
    parts: parts.map((p) => ({ name: names.get(p.id), label: p.name, group: p.group, state: p.state, x: p.rect.x, y: p.rect.y, w: p.rect.w, h: p.rect.h, slice9: p.slice9 })),
  };
  if (format === 'json') {
    files[`${base}.json`] = enc(JSON.stringify(manifest, null, 2));
    for (const p of parts) files[`parts/${names.get(p.id)}.png`] = new Uint8Array(await encodePng(crop(sheet, p.rect)));
  } else if (format === 'godot') {
    const tex = `res://ui/${base}.png`;
    for (const p of parts) {
      const s = p.slice9 ?? { left: 0, top: 0, right: 0, bottom: 0 };
      files[`styles/${names.get(p.id)}.tres`] = enc(`[gd_resource type="StyleBoxTexture" load_steps=2 format=3]

[ext_resource type="Texture2D" path="${tex}" id="1_tex"]

[resource]
texture = ExtResource("1_tex")
region_rect = Rect2(${p.rect.x}, ${p.rect.y}, ${p.rect.w}, ${p.rect.h})
texture_margin_left = ${s.left}.0
texture_margin_top = ${s.top}.0
texture_margin_right = ${s.right}.0
texture_margin_bottom = ${s.bottom}.0
`);
    }
    // Theme: the first button with states, and the first panel.
    const button = parts.filter((p) => p.state && p.group === 'button');
    const firstGroup = button.length ? button.filter((p) => p.name.replace(/ (normal|hover|pressed|disabled)$/, '') === button[0].name.replace(/ (normal|hover|pressed|disabled)$/, '')) : [];
    const panel = parts.find((p) => p.group === 'panel');
    const entries: [string, string][] = [
      ...firstGroup.map((p) => [`Button/styles/${p.state}`, names.get(p.id)!] as [string, string]),
      ...(panel ? [['Panel/styles/panel', names.get(panel.id)!], ['PanelContainer/styles/panel', names.get(panel.id)!]] as [string, string][] : []),
    ];
    if (entries.length) {
      const used = [...new Set(entries.map(([, n]) => n))];
      files[`${base}_theme.tres`] = enc(`[gd_resource type="Theme" load_steps=${used.length + 1} format=3]

${used.map((n, i) => `[ext_resource type="StyleBox" path="res://ui/styles/${n}.tres" id="${i + 1}"]`).join('\n')}

[resource]
${entries.map(([k, n]) => `${k} = ExtResource("${used.indexOf(n) + 1}")`).join('\n')}
`);
    }
    files['README.md'] = enc(`# ${kit.name} — UI kit exported by Sprixy for Godot 4

Copy everything into \`res://ui/\`. Each part is a \`StyleBoxTexture\` (\`styles/*.tres\`) cut from \`${base}.png\` with its 9-slice margins;
${entries.length ? `\`${base}_theme.tres\` applies the button states and the panel to Button, Panel and PanelContainer.` : 'no button states or panel were marked, so no Theme was written.'}
Project Settings → Rendering → Textures → Default Texture Filter = Nearest keeps the pixels crisp.
`);
  } else if (format === 'gamemaker') {
    // Buttons with states become one sprite whose frames are the states (image_index), the other parts one sprite each.
    const ORDER = ['normal', 'hover', 'pressed', 'disabled'];
    const stem = (p: UiPart) => p.name.replace(/ (normal|hover|pressed|disabled)$/, '');
    const groups = new Map<string, UiPart[]>();
    for (const p of parts) {
      const key = p.state ? `state:${p.group}:${stem(p)}` : `part:${p.id}`;
      groups.set(key, [...(groups.get(key) ?? []), p]);
    }
    const lines: string[] = [];
    const used = new Set<string>();
    for (const [key, ps] of groups) {
      const sorted = key.startsWith('state:') ? [...ps].sort((x, y) => ORDER.indexOf(x.state ?? '') - ORDER.indexOf(y.state ?? '')) : ps;
      let n = `spr_${slugify(key.startsWith('state:') ? stem(sorted[0]) : sorted[0].name)}`, k = 2;
      while (used.has(n)) n = `spr_${slugify(sorted[0].name)}_${k++}`;
      used.add(n);
      const imgs = sorted.map((p) => crop(sheet, p.rect));
      const file = imgs.length > 1 ? `${n}_strip${imgs.length}.png` : `${n}.png`;
      files[file] = new Uint8Array(await encodePng(imgs.length > 1 ? gmStrip(imgs) : imgs[0]));
      const s = sorted[0].slice9;
      lines.push(`- \`${file}\`${imgs.length > 1 ? ` — frames: ${sorted.map((p, i) => `${i} = ${p.state}`).join(', ')}` : ''}${s ? ` — Nine Slice: Left ${s.left}, Top ${s.top}, Right ${s.right}, Bottom ${s.bottom}` : ''}`);
    }
    files['README.md'] = enc(`# ${kit.name} — UI kit exported by Sprixy for GameMaker

Drag the PNG files into the GameMaker IDE: each becomes a sprite. A \`_stripN\` file is split into N frames (the suffix is
removed from the name): for a button, the frames are its states, so set its Frame Speed to 0 and pick the state with
\`image_index\`. For a part with borders, enable Nine Slice in the Sprite Editor and set the four guides as listed.

${lines.join('\n')}

Game Options → your target platform: turn off "Interpolate colours between pixels" to keep the pixels crisp.
\`${base}.json\` describes every part (rectangle on the original sheet, group, state, 9-slice).
`);
  } else {
    files[`${base}.png.meta`] = enc(unitySpriteSheetMeta(parts.map((p) => ({
      name: names.get(p.id)!, x: p.rect.x, y: p.rect.y, w: p.rect.w, h: p.rect.h, pivotBottom: false,
      border: p.slice9 ? { left: p.slice9.left, bottom: p.slice9.bottom, right: p.slice9.right, top: p.slice9.top } : undefined,
    })), sheet.height, 32));
    files['README.md'] = enc(`# ${kit.name} — UI kit exported by Sprixy for Unity

Copy \`${base}.png\` and its \`.meta\` together into Assets: the sprites are sliced and keep their 9-slice borders (Sprite Editor → Border).
Use them in an Image with Image Type = Sliced.
`);
  }
  if (format !== 'json') files[`${base}.json`] = enc(JSON.stringify(manifest, null, 2));
  return { filename: `${base}_ui_${format}.zip`, data: Buffer.from(zipSync(files)) };
}

export function deleteKit(userId: string, id: string) {
  getKitRow(userId, id);
  getDb().run('DELETE FROM ui_kits WHERE id = ? AND user_id = ?', id, userId);
}
