import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { buildBlobTileset, buildDualGridTileset, buildIsoCornerTileset, buildWangTileset, resizeNearest, type RGBAImage } from '@sprixy/core';
import { requireUser } from '../auth.js';
import { badRequest } from '../lib/errors.js';
import { toDataUri, encodePng } from '../lib/images.js';
import { parseJson } from '../db/index.js';
import { assertProject, createAsset, getAssetRow, loadAssetImage, imagePalette } from '../services/assets.js';
import { normalizeArtDirection } from '../services/artDirection.js';
import type { TerrainMeta } from '../services/exports.js';

export const TILESET_TYPES = ['wang16', 'dualgrid', 'blob47', 'platform', 'isometric'] as const;
export type TilesetType = (typeof TILESET_TYPES)[number];

const LABEL: Record<TilesetType, string> = {
  wang16: 'autotile', dualgrid: 'dual-grid', blob47: 'blob-47', platform: 'platformer', isometric: 'isometric',
};

const bodySchema = z.object({
  projectId: z.string(),
  type: z.enum(TILESET_TYPES).default('wang16').describe('wang16: 16 corner tiles · dualgrid: the same 16 pieces for a dual grid · blob47: 47 corner+side tiles (top-down) · platform: 47 side-view platform tiles (ground on air, surface on top) · isometric: 16 corner tiles on 2:1 diamonds'),
  lowerAssetId: z.string().describe('Lower / base terrain texture (e.g. dirt, water). For platform: the ground fill'),
  upperAssetId: z.string().describe('Upper terrain texture (e.g. grass). For platform: the surface on top'),
  lowerName: z.string().max(40).default('lower'),
  upperName: z.string().max(40).default('upper'),
  tileSize: z.number().int().min(4).max(128).optional(),
  seed: z.number().int().min(0).max(1_000_000).default(1),
  roughness: z.number().min(0).max(1).default(0.55),
  edge: z.boolean().default(true),
  name: z.string().max(200).optional(),
  preview: z.boolean().default(false),
});

/** Build a tileset of any supported type from two texture assets. Deterministic and free. */
async function buildTileset(userId: string, b: z.infer<typeof bodySchema>) {
  const p = assertProject(userId, b.projectId);
  const ad = normalizeArtDirection(parseJson(p.art_direction, {}));
  const T = b.tileSize ?? ad.tileSize;
  if (b.type !== 'wang16' && b.type !== 'dualgrid' && b.type !== 'isometric' && T < 6) throw badRequest('Blob and platform tiles need at least 6 px');
  const load = async (id: string) => {
    const row = getAssetRow(userId, id);
    if (row.project_id !== b.projectId) throw badRequest('Both textures must belong to the project');
    let img = await loadAssetImage(row);
    // Textures larger than 4 tiles are reduced (nearest) so the pattern keeps a pixel-art scale.
    if (img.width > T * 4 || img.height > T * 4) img = resizeNearest(img, Math.min(img.width, T * 4), Math.min(img.height, T * 4));
    return img;
  };
  const [lower, upper] = await Promise.all([load(b.lowerAssetId), load(b.upperAssetId)]);
  const opts = { tileSize: T, seed: b.seed, roughness: b.roughness, edge: b.edge };
  let image: RGBAImage;
  let terrain: TerrainMeta;
  let wang: unknown;
  if (b.type === 'wang16' || b.type === 'dualgrid') {
    const set = b.type === 'wang16' ? buildWangTileset(lower, upper, opts) : buildDualGridTileset(lower, upper, opts);
    image = set.image;
    wang = { type: 'corner', terrains: [b.lowerName, b.upperName], tiles: set.tiles, columns: set.columns };
    terrain = {
      type: 'corner', layout: b.type, shape: 'square', terrains: [b.lowerName, b.upperName], columns: set.columns, rows: set.rows, tileWidth: T, tileHeight: T,
      tiles: set.tiles.map((t) => ({ index: t.index, col: t.col, row: t.row, corners: t.corners, center: (t.corners.nw + t.corners.ne + t.corners.sw + t.corners.se >= 2 ? 1 : 0) as 0 | 1 })),
    };
  } else if (b.type === 'isometric') {
    const set = buildIsoCornerTileset(lower, upper, opts);
    image = set.image;
    terrain = {
      type: 'corner', layout: 'isometric', shape: 'isometric', terrains: [b.lowerName, b.upperName], columns: set.columns, rows: set.rows, tileWidth: set.tileWidth, tileHeight: set.tileHeight,
      tiles: set.tiles.map((t) => ({ index: t.index, col: t.col, row: t.row, corners: t.corners, center: (t.corners.nw + t.corners.ne + t.corners.sw + t.corners.se >= 2 ? 1 : 0) as 0 | 1 })),
    };
  } else {
    const mode = b.type === 'platform' ? 'platform' : 'terrain';
    const set = buildBlobTileset(lower, upper, { ...opts, mode });
    image = set.image;
    terrain = {
      type: 'blob', layout: b.type, shape: 'square', terrains: mode === 'platform' ? [b.lowerName] : [b.lowerName, b.upperName], columns: set.columns, rows: set.rows, tileWidth: T, tileHeight: T,
      tiles: set.tiles.map((t) => ({ index: t.index, col: t.col, row: t.row, mask: t.mask, center: t.center })),
    };
  }
  return { image, terrain, wang, T };
}

export async function tilesetRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  const handler = async (userId: string, b: z.infer<typeof bodySchema>) => {
    const { image, terrain, wang, T } = await buildTileset(userId, b);
    if (b.preview) return { preview: toDataUri(await encodePng(image)), width: image.width, height: image.height, terrain };
    return createAsset({
      userId, projectId: b.projectId, kind: 'tileset', name: b.name ?? `${b.upperName} over ${b.lowerName} · ${LABEL[b.type]}`, image,
      meta: { tileSize: T, palette: imagePalette(image), terrain, ...(wang ? { wang } : {}), sourceAssets: [b.lowerAssetId, b.upperAssetId] },
      tags: ['tileset', 'autotile', LABEL[b.type]],
    });
  };

  r.post('/api/v1/tilesets', {
    schema: {
      tags: ['processing'],
      summary: 'Build a tileset from two texture assets — free, deterministic: Wang 16, dual-grid, blob-47, platformer or isometric. Exports to Godot terrains and Tiled wangsets. preview: true returns a data URI and the tile mapping',
      body: bodySchema,
    },
  }, async (req) => handler(requireUser(req).id, req.body));

  r.post('/api/v1/tilesets/wang', {
    schema: {
      tags: ['processing'],
      summary: 'Build a 16-tile Wang corner autotile set (2 terrains) from two texture assets — same as POST /tilesets with type wang16',
      body: bodySchema.omit({ type: true }),
    },
  }, async (req) => handler(requireUser(req).id, { ...req.body, type: 'wang16' }));
}
