import { zipSync } from 'fflate';
import { randomBytes } from 'node:crypto';
import { BLOB, blit, createImage, crop, packSheet, sliceGrid, upscaleInteger, type RGBAImage, type Frame } from '@sprixy/core';
import { encodePng, encodeGif, encodeWebp, encodeAnimatedWebp } from '../lib/images.js';
import { badRequest } from '../lib/errors.js';
import { getAssetRow, loadAssetImage, assetDto, loadEditorDoc, type AssetRow } from './assets.js';
import { encodeAseprite, decodeEditorDoc, flattenDoc, type AseFrame, type AseLayer } from '../lib/aseprite.js';

export const EXPORT_FORMATS = ['png', 'gif', 'webp', 'spritesheet', 'json', 'zip', 'godot', 'unity', 'phaser', 'aseprite', 'gamemaker'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export interface ExportOptions {
  scale?: number;
  fps?: number;
  /** For tilesets exported to Godot/Unity. */
  tileSize?: number;
  columns?: number;
}

export interface ExportResult {
  filename: string;
  mime: string;
  data: Buffer;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || 'asset';

interface Loaded {
  row: AssetRow;
  name: string;
  image: RGBAImage;
  frames: Frame[] | null;
  fps: number;
  tileSize?: number;
  /** Tile size of tilesets (width and height differ for isometric sets). */
  tile: { w: number; h: number };
  terrain?: TerrainMeta;
}

async function load(userId: string, id: string, opts: ExportOptions): Promise<Loaded> {
  const row = getAssetRow(userId, id);
  const dto = assetDto(row);
  return {
    row,
    name: slug(row.name),
    image: await loadAssetImage(row),
    frames: dto.frames,
    fps: opts.fps ?? (typeof dto.meta.fps === 'number' ? dto.meta.fps : 10),
    tileSize: opts.tileSize ?? (typeof dto.meta.tileSize === 'number' ? dto.meta.tileSize : undefined),
    ...(() => {
      const size = opts.tileSize ?? (typeof dto.meta.tileSize === 'number' ? dto.meta.tileSize : 16);
      const terrain = terrainOf(dto.meta, size);
      return { terrain, tile: { w: terrain?.tileWidth ?? size, h: terrain?.tileHeight ?? size } };
    })(),
  };
}

function frameImages(a: Loaded): RGBAImage[] {
  if (a.frames?.length) return a.frames.map((f) => crop(a.image, f.rect));
  return [a.image];
}

function durations(a: Loaded): number[] {
  return (a.frames ?? [{ duration: undefined }]).map((f) => f.duration ?? Math.round(1000 / a.fps));
}

function scaledFrames(a: Loaded, scale: number): Frame[] {
  const frames = a.frames?.length ? a.frames : [{ name: 'frame_0', rect: { x: 0, y: 0, w: a.image.width, h: a.image.height } }];
  return frames.map((f) => ({ ...f, rect: { x: f.rect.x * scale, y: f.rect.y * scale, w: f.rect.w * scale, h: f.rect.h * scale } }));
}

/** TexturePacker "JSON Hash" — read natively by Phaser, PixiJS, Aseprite-compatible tooling. */
export function atlasJson(a: Loaded, imageFile: string, scale: number) {
  const frames: Record<string, unknown> = {};
  const fr = scaledFrames(a, scale);
  const ds = durations(a);
  fr.forEach((f, i) => {
    frames[f.name] = {
      frame: { x: f.rect.x, y: f.rect.y, w: f.rect.w, h: f.rect.h },
      rotated: false,
      trimmed: false,
      spriteSourceSize: { x: 0, y: 0, w: f.rect.w, h: f.rect.h },
      sourceSize: { w: f.rect.w, h: f.rect.h },
      duration: ds[i] ?? Math.round(1000 / a.fps),
    };
  });
  return {
    frames,
    meta: {
      app: 'https://github.com/PetitOursManu/Sprixy',
      version: '1.0',
      image: imageFile,
      format: 'RGBA8888',
      size: { w: a.image.width * scale, h: a.image.height * scale },
      scale: String(scale),
      frameTags: a.frames?.length ? [{ name: a.name, from: 0, to: fr.length - 1, direction: 'forward' }] : [],
    },
  };
}

function godotSpriteFrames(a: Loaded, texPath: string, scale: number): string {
  const fr = scaledFrames(a, scale);
  const ds = durations(a);
  const subs = fr.map((f, i) => `[sub_resource type="AtlasTexture" id="AtlasTexture_${i}"]\natlas = ExtResource("1_tex")\nregion = Rect2(${f.rect.x}, ${f.rect.y}, ${f.rect.w}, ${f.rect.h})\n`).join('\n');
  const base = 1000 / a.fps;
  const framesBlock = fr.map((_, i) => `{\n"duration": ${(ds[i] / base).toFixed(3)},\n"texture": SubResource("AtlasTexture_${i}")\n}`).join(', ');
  return `[gd_resource type="SpriteFrames" load_steps=${fr.length + 2} format=3]

[ext_resource type="Texture2D" path="${texPath}" id="1_tex"]

${subs}
[resource]
animations = [{
"frames": [${framesBlock}],
"loop": true,
"name": &"${a.name}",
"speed": ${a.fps.toFixed(1)}
}]
`;
}

export interface WangMeta {
  type: 'corner';
  terrains: [string, string];
  tiles: { index: number; col: number; row: number; corners: { nw: 0 | 1; ne: 0 | 1; sw: 0 | 1; se: 0 | 1 } }[];
  columns: number;
}

function avgColor(img: RGBAImage, x0: number, y0: number, w: number, h: number): [number, number, number] {
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
    const i = (y * img.width + x) * 4;
    if (img.data[i + 3] < 128) continue;
    r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n++;
  }
  return n ? [r / n, g / n, b / n] : [128, 128, 128];
}

/** Terrain layout of a tileset: which terrain each tile's corners (and sides) touch, for engine autotiling. */
export interface TerrainMeta {
  /** corner: 4 corners (Wang 16, dual-grid, isometric). blob: corners and sides (blob-47, platformer). */
  type: 'corner' | 'blob';
  layout: 'wang16' | 'dualgrid' | 'isometric' | 'blob47' | 'platform';
  shape: 'square' | 'isometric';
  /** [lower, upper]; a platformer set has one terrain (the ground; empty cells are air). */
  terrains: string[];
  tiles: { index: number; col: number; row: number; corners?: { nw: 0 | 1; ne: 0 | 1; sw: 0 | 1; se: 0 | 1 }; mask?: number; center: 0 | 1 }[];
  columns: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
}

/** Terrain metadata of an asset: the new `terrain` field, or the older corner `wang` field converted. */
export function terrainOf(meta: Record<string, unknown>, tile: number): TerrainMeta | undefined {
  if (meta.terrain && typeof meta.terrain === 'object') return meta.terrain as TerrainMeta;
  const w = meta.wang as WangMeta | undefined;
  if (!w) return undefined;
  return {
    type: 'corner', layout: 'wang16', shape: 'square', terrains: w.terrains, columns: w.columns, rows: Math.ceil(w.tiles.length / w.columns), tileWidth: tile, tileHeight: tile,
    tiles: w.tiles.map((t) => ({ ...t, center: (t.corners.nw + t.corners.ne + t.corners.sw + t.corners.se >= 2 ? 1 : 0) as 0 | 1 })),
  };
}

const BIT = { N: 1, NE: 2, E: 4, SE: 8, S: 16, SW: 32, W: 64, NW: 128 };

/** Peering bits of a tile, as Godot names them, with the terrain on each (null = empty / no terrain). */
function peering(t: TerrainMeta['tiles'][number], terrain: TerrainMeta): [string, number | null][] {
  if (terrain.type === 'corner' && t.corners) {
    const c = t.corners;
    return terrain.shape === 'isometric'
      ? [['top_corner', c.nw], ['right_corner', c.ne], ['bottom_corner', c.se], ['left_corner', c.sw]]
      : [['top_left_corner', c.nw], ['top_right_corner', c.ne], ['bottom_left_corner', c.sw], ['bottom_right_corner', c.se]];
  }
  const m = t.mask ?? -1;
  const on = (bit: number) => m !== -1 && (m & bit) !== 0;
  const platform = terrain.layout === 'platform';
  // Blob terrain: a present neighbour is upper (1), an absent one lower (0). Platformer: present = ground (0), absent = empty.
  const v = (bit: number): number | null => (platform ? (on(bit) ? 0 : null) : on(bit) ? 1 : 0);
  return [
    ['top_side', v(BIT.N)], ['right_side', v(BIT.E)], ['bottom_side', v(BIT.S)], ['left_side', v(BIT.W)],
    ['top_left_corner', v(BIT.NW)], ['top_right_corner', v(BIT.NE)], ['bottom_left_corner', v(BIT.SW)], ['bottom_right_corner', v(BIT.SE)],
  ];
}

/**
 * Godot 4 TileSet. With terrain metadata, adds a terrain set (Match Corners for corner sets, Match Corners and Sides for
 * blob and platformer sets) so TileMapLayer terrain painting works; isometric sets use the isometric tile shape.
 */
function godotTileSet(texPath: string, img: RGBAImage, tileW: number, tileH: number, terrain?: TerrainMeta): string {
  const cols = Math.floor(img.width / tileW), rows = Math.floor(img.height / tileH);
  const tiles: string[] = [];
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    const t = crop(img, { x: x * tileW, y: y * tileH, w: tileW, h: tileH });
    let any = false;
    for (let i = 3; i < t.data.length; i += 4) if (t.data[i]) { any = true; break; }
    if (!any) continue;
    tiles.push(`${x}:${y}/0 = 0`);
    const tt = terrain?.tiles.find((w) => w.col === x && w.row === y);
    if (tt && terrain) {
      const platform = terrain.layout === 'platform';
      tiles.push(`${x}:${y}/0/terrain_set = 0`, `${x}:${y}/0/terrain = ${platform ? 0 : tt.center}`);
      for (const [name, value] of peering(tt, terrain)) if (value !== null) tiles.push(`${x}:${y}/0/terrains_peering_bit/${name} = ${value}`);
    }
  }
  let terrainSet = '';
  if (terrain) {
    const full = (v: 0 | 1) => terrain.tiles.find((t) => (terrain.type === 'corner' ? t.corners && t.corners.nw === v && t.corners.ne === v && t.corners.sw === v && t.corners.se === v : v === 1 ? t.mask === 255 : t.mask === -1));
    const color = (v: 0 | 1) => {
      const t = full(v);
      const [r, g, b] = t ? avgColor(img, t.col * tileW, t.row * tileH, tileW, tileH) : [128, 128, 128];
      return `Color(${(r / 255).toFixed(3)}, ${(g / 255).toFixed(3)}, ${(b / 255).toFixed(3)}, 1)`;
    };
    // Godot terrain modes: 0 = match corners and sides, 1 = match corners.
    terrainSet = `terrain_set_0/mode = ${terrain.type === 'corner' ? 1 : 0}\n`;
    if (terrain.layout === 'platform') terrainSet += `terrain_set_0/terrain_0/name = "${terrain.terrains[0]}"\nterrain_set_0/terrain_0/color = ${color(1)}\n`;
    else terrainSet += `terrain_set_0/terrain_0/name = "${terrain.terrains[0]}"\nterrain_set_0/terrain_0/color = ${color(0)}\nterrain_set_0/terrain_1/name = "${terrain.terrains[1]}"\nterrain_set_0/terrain_1/color = ${color(1)}\n`;
  }
  const shape = terrain?.shape === 'isometric' ? 'tile_shape = 1\n' : '';
  return `[gd_resource type="TileSet" load_steps=3 format=3]

[ext_resource type="Texture2D" path="${texPath}" id="1_tex"]

[sub_resource type="TileSetAtlasSource" id="TileSetAtlasSource_1"]
texture = ExtResource("1_tex")
texture_region_size = Vector2i(${tileW}, ${tileH})
${tiles.join('\n')}

[resource]
${shape}tile_size = Vector2i(${tileW}, ${tileH})
${terrainSet}sources/0 = SubResource("TileSetAtlasSource_1")
`;
}

/** Dual-grid helper for Godot 4 (TileMapLayer): paints display tiles, offset by half a tile, from a world layer. */
function godotDualGridScript(terrain: TerrainMeta): string {
  const atlas = terrain.tiles.filter((t) => t.corners).map((t) => `\t${t.index}: Vector2i(${t.col}, ${t.row}),`).join('\n');
  return `# Dual-grid autotiling for a Sprixy tileset (16 corner tiles: index = NW + NE*2 + SW*4 + SE*8).
# Paint the terrain on \`world\` (any TileMapLayer: a cell holding a tile = "${terrain.terrains[1]}", empty = "${terrain.terrains[0]}").
# Attach this script to a second TileMapLayer that uses the Sprixy TileSet, then call refresh() after painting.
@tool
extends TileMapLayer

@export var world: TileMapLayer
@export var source_id := 0
## Skip the all-"${terrain.terrains[0]}" piece when another layer draws that ground.
@export var skip_empty := false

const ATLAS := {
${atlas}
}

func _ready() -> void:
\t# Each display tile sits on the corners of four world cells.
\tposition = Vector2(-tile_set.tile_size) / 2.0
\trefresh()

func refresh() -> void:
\tclear()
\tif world == null:
\t\treturn
\tvar used := world.get_used_rect()
\tfor y in range(used.position.y, used.end.y + 1):
\t\tfor x in range(used.position.x, used.end.x + 1):
\t\t\tvar index := _filled(x - 1, y - 1) + _filled(x, y - 1) * 2 + _filled(x - 1, y) * 4 + _filled(x, y) * 8
\t\t\tif index == 0 and skip_empty:
\t\t\t\tcontinue
\t\t\tset_cell(Vector2i(x, y), source_id, ATLAS[index])

func _filled(x: int, y: int) -> int:
\treturn 1 if world.get_cell_source_id(Vector2i(x, y)) != -1 else 0
`;
}

const xmlEsc = (s: string) => s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!);

/**
 * Tiled tileset (.tsx). Corner sets get a corner wangset, blob and platformer sets a mixed wangset (sides and corners).
 * Isometric sets declare the isometric grid; their wangset is left out (Sprixy cannot check Tiled's isometric corners).
 */
function tiledTileset(name: string, png: string, img: RGBAImage, tileW: number, tileH: number, terrain?: TerrainMeta): string {
  const cols = Math.floor(img.width / tileW), rows = Math.floor(img.height / tileH);
  const hex = (c: [number, number, number]) => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  const id = (t: { col: number; row: number }) => t.row * cols + t.col;
  let wangsets = '';
  if (terrain && terrain.shape === 'square') {
    const avg = (t?: { col: number; row: number }) => hex(t ? avgColor(img, t.col * tileW, t.row * tileH, tileW, tileH) : [128, 128, 128]);
    let colors: string, tilesXml: string, type: string;
    if (terrain.type === 'corner') {
      type = 'corner';
      const full = (v: 0 | 1) => terrain.tiles.find((t) => t.corners && t.corners.nw === v && t.corners.ne === v && t.corners.sw === v && t.corners.se === v);
      colors = [0, 1].map((v) => `   <wangcolor name="${xmlEsc(terrain.terrains[v])}" color="${avg(full(v as 0 | 1))}" tile="${full(v as 0 | 1) ? id(full(v as 0 | 1)!) : -1}" probability="1"/>`).join('\n');
      // wangid order: top, top-right, right, bottom-right, bottom, bottom-left, left, top-left (colors are 1-based).
      tilesXml = terrain.tiles.filter((t) => t.corners).map((t) => `   <wangtile tileid="${id(t)}" wangid="0,${t.corners!.ne + 1},0,${t.corners!.se + 1},0,${t.corners!.sw + 1},0,${t.corners!.nw + 1}"/>`).join('\n');
    } else {
      type = 'mixed';
      const platform = terrain.layout === 'platform';
      const fullUpper = terrain.tiles.find((t) => t.mask === 255);
      const lowerFill = terrain.tiles.find((t) => t.mask === -1);
      colors = platform
        ? `   <wangcolor name="${xmlEsc(terrain.terrains[0])}" color="${avg(fullUpper)}" tile="${fullUpper ? id(fullUpper) : -1}" probability="1"/>`
        : `   <wangcolor name="${xmlEsc(terrain.terrains[0])}" color="${avg(lowerFill)}" tile="${lowerFill ? id(lowerFill) : -1}" probability="1"/>\n   <wangcolor name="${xmlEsc(terrain.terrains[1])}" color="${avg(fullUpper)}" tile="${fullUpper ? id(fullUpper) : -1}" probability="1"/>`;
      tilesXml = terrain.tiles.map((t) => {
        const m = t.mask ?? -1;
        const v = (bit: number) => (m === -1 ? (platform ? 0 : 1) : (m & bit) !== 0 ? (platform ? 1 : 2) : platform ? 0 : 1);
        return `   <wangtile tileid="${id(t)}" wangid="${v(BIT.N)},${v(BIT.NE)},${v(BIT.E)},${v(BIT.SE)},${v(BIT.S)},${v(BIT.SW)},${v(BIT.W)},${v(BIT.NW)}"/>`;
      }).join('\n');
    }
    wangsets = `
 <wangsets>
  <wangset name="${xmlEsc(name)}" type="${type}" tile="-1">
${colors}
${tilesXml}
  </wangset>
 </wangsets>`;
  }
  const grid = terrain?.shape === 'isometric' ? `\n <grid orientation="isometric" width="${tileW}" height="${tileH}"/>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<tileset version="1.10" tiledversion="1.11.0" name="${xmlEsc(name)}" tilewidth="${tileW}" tileheight="${tileH}" tilecount="${cols * rows}" columns="${cols}">${grid}
 <image source="${xmlEsc(png)}" width="${img.width}" height="${img.height}"/>${wangsets}
</tileset>
`;
}

const GODOT_IMPORT = (png: string) => `[remap]

importer="texture"
type="CompressedTexture2D"

[deps]

source_file="res://${png}"

[params]

compress/mode=0
mipmaps/generate=false
process/fix_alpha_border=false
detect_3d/compress_to=0
`;

/** Unity .meta with Point filtering, no compression, Multiple sprite mode and sprite rects (Y-up). */
/** A sprite of a Unity "Multiple" texture: rect in image pixels (top-left origin), optional 9-slice border. */
export interface UnitySprite { name: string; x: number; y: number; w: number; h: number; border?: { left: number; bottom: number; right: number; top: number }; pivotBottom?: boolean }

/** Unity TextureImporter .meta: Point filtering, no compression, Sprite Mode Multiple with these sprites. */
export function unitySpriteSheetMeta(sprites: UnitySprite[], imageHeight: number, ppu: number): string {
  const guid = randomBytes(16).toString('hex');
  const list = sprites.map((f, i) => `    - serializedVersion: 2
      name: ${f.name}
      rect:
        serializedVersion: 2
        x: ${f.x}
        y: ${imageHeight - f.y - f.h}
        width: ${f.w}
        height: ${f.h}
      alignment: ${f.pivotBottom === false ? 0 : 7}
      pivot: {x: 0.5, y: ${f.pivotBottom === false ? 0.5 : 0}}
      border: {x: ${f.border?.left ?? 0}, y: ${f.border?.bottom ?? 0}, z: ${f.border?.right ?? 0}, w: ${f.border?.top ?? 0}}
      outline: []
      physicsShape: []
      tessellationDetail: 0
      bones: []
      spriteID: ${randomBytes(16).toString('hex')}
      internalID: ${21300000 + i * 2}
      vertices: []
      indices:
      edges: []
      weights: []`).join('\n');
  return `fileFormatVersion: 2
guid: ${guid}
TextureImporter:
  internalIDToNameTable: []
  externalObjects: {}
  serializedVersion: 12
  mipmaps:
    mipMapMode: 0
    enableMipMap: 0
    sRGBTexture: 1
  isReadable: 0
  textureFormat: 1
  maxTextureSize: 2048
  textureSettings:
    serializedVersion: 2
    filterMode: 0
    aniso: 1
    mipBias: 0
    wrapU: 1
    wrapV: 1
    wrapW: 1
  nPOTScale: 0
  lightmap: 0
  compressionQuality: 50
  spriteMode: 2
  spriteExtrude: 1
  spriteMeshType: 0
  alignment: 7
  spritePivot: {x: 0.5, y: 0}
  spritePixelsToUnits: ${ppu}
  alphaUsage: 1
  alphaIsTransparency: 1
  textureType: 8
  textureShape: 1
  platformSettings:
  - serializedVersion: 3
    buildTarget: DefaultTexturePlatform
    maxTextureSize: 2048
    resizeAlgorithm: 0
    textureFormat: -1
    textureCompression: 0
    compressionQuality: 50
    crunchedCompression: 0
  spriteSheet:
    serializedVersion: 2
    sprites:
${list}
  userData:
  assetBundleName:
  assetBundleVariant:
`;
}


function unityMeta(a: Loaded, scale: number, ppu: number): string {
  const fr = scaledFrames(a, scale);
  return unitySpriteSheetMeta(fr.map((f, i) => ({ name: `${a.name}_${i}`, x: f.rect.x, y: f.rect.y, w: f.rect.w, h: f.rect.h })), a.image.height * scale, ppu);
}

function phaserAnims(a: Loaded, atlasKey: string) {
  const fr = scaledFrames(a, 1);
  return {
    anims: [
      {
        key: a.name,
        type: 'frame',
        frames: fr.map((f, i) => ({ key: atlasKey, frame: f.name, duration: durations(a)[i] ?? 0 })),
        frameRate: a.fps,
        repeat: -1,
      },
    ],
  };
}

function phaserSnippet(a: Loaded): string {
  return `// Phaser 3/4 — load the atlas and animation exported by Sprixy
// preload():
this.load.atlas('${a.name}', 'assets/${a.name}.png', 'assets/${a.name}.json');
this.load.animation('${a.name}_anims', 'assets/${a.name}_anims.json');
// create():
// Pixel art: set { pixelArt: true } in your game config to keep nearest-neighbour filtering.
const sprite = this.add.sprite(100, 100, '${a.name}');
sprite.play('${a.name}');
`;
}

const enc = (s: string) => new TextEncoder().encode(s);

/**
 * GameMaker strip image: frames side by side from the left, in a file named `<name>_stripN.png` that the IDE splits into
 * N frames on import (manual, "Strip Images"). Frames of different sizes are padded to the largest, bottom-centred.
 */
export function gmStrip(frames: RGBAImage[]): RGBAImage {
  const W = Math.max(...frames.map((f) => f.width));
  const H = Math.max(...frames.map((f) => f.height));
  const out = createImage(W * frames.length, H);
  frames.forEach((f, i) => blit(out, f, i * W + Math.floor((W - f.width) / 2), H - f.height));
  return out;
}

/** A tile's neighbours, to fill GameMaker's auto tile templates by hand. */
function gmTileLine(t: TerrainMeta['tiles'][number], terrain: TerrainMeta): string {
  const at = `column ${t.col}, row ${t.row + 1}`;
  if (t.corners) {
    const c = t.corners;
    return `- ${at}: corners NW ${c.nw} · NE ${c.ne} · SW ${c.sw} · SE ${c.se} (1 = ${terrain.terrains[1] ?? terrain.terrains[0]})`;
  }
  const m = t.mask ?? 0;
  const sides = (Object.keys(BLOB) as (keyof typeof BLOB)[]).filter((k) => m & BLOB[k]);
  return `- ${at}: ${t.center ? `same terrain at ${sides.length ? sides.join(', ') : 'no neighbour'}` : 'empty'}`;
}

const GM_CRISP = 'Game Options → your target platform: turn off "Interpolate colours between pixels" to keep the pixels crisp.';

function readme(a: Loaded, target: string, files: string[]): string {
  return `# ${a.row.name} — exported by Sprixy for ${target}

Files:
${files.map((f) => `- ${f}`).join('\n')}

Native size: ${a.image.width}×${a.image.height}px${a.frames?.length ? `, ${a.frames.length} frames @ ${a.fps} fps` : ''}.
Pixel art tip: always use nearest-neighbour / point filtering and integer scaling.
`;
}

export async function exportAsset(userId: string, id: string, format: ExportFormat, opts: ExportOptions = {}): Promise<ExportResult> {
  const scale = Math.max(1, Math.min(32, Math.floor(opts.scale ?? 1)));
  const a = await load(userId, id, opts);
  const base = scale > 1 ? `${a.name}@${scale}x` : a.name;

  switch (format) {
    case 'png':
      return { filename: `${base}.png`, mime: 'image/png', data: await encodePng(a.image, scale) };
    case 'webp': {
      const frames = frameImages(a);
      if (frames.length > 1) return { filename: `${base}.webp`, mime: 'image/webp', data: await encodeAnimatedWebp(frames, durations(a), scale) };
      return { filename: `${base}.webp`, mime: 'image/webp', data: await encodeWebp(a.image, scale) };
    }
    case 'gif':
      return { filename: `${base}.gif`, mime: 'image/gif', data: encodeGif(frameImages(a), durations(a), scale) };
    case 'json':
      return { filename: `${base}.json`, mime: 'application/json', data: Buffer.from(JSON.stringify(atlasJson(a, `${base}.png`, scale), null, 2)) };
    case 'spritesheet': {
      // Re-pack frames (or the whole image) into a clean sheet + JSON, zipped together.
      const frames = frameImages(a);
      const sheet = packSheet(frames, { columns: opts.columns ?? Math.min(frames.length, 8), names: (a.frames ?? []).map((f) => f.name), durations: durations(a) });
      const packed: Loaded = { ...a, image: sheet.image, frames: sheet.frames };
      const zip = zipSync({
        [`${base}.png`]: new Uint8Array(await encodePng(sheet.image, scale)),
        [`${base}.json`]: enc(JSON.stringify(atlasJson(packed, `${base}.png`, scale), null, 2)),
      });
      return { filename: `${base}_spritesheet.zip`, mime: 'application/zip', data: Buffer.from(zip) };
    }
    case 'zip': {
      const frames = frameImages(a);
      const files: Record<string, Uint8Array> = {
        [`${base}.png`]: new Uint8Array(await encodePng(a.image, scale)),
        [`${base}.webp`]: new Uint8Array(frames.length > 1 ? await encodeAnimatedWebp(frames, durations(a), scale) : await encodeWebp(a.image, scale)),
        [`${base}.json`]: enc(JSON.stringify({ ...atlasJson(a, `${base}.png`, scale), sprixy: assetDto(a.row) }, null, 2)),
      };
      if (frames.length > 1) {
        files[`${base}.gif`] = new Uint8Array(encodeGif(frames, durations(a), scale));
        for (const [i, f] of frames.entries()) files[`frames/${a.name}_${String(i).padStart(3, '0')}.png`] = new Uint8Array(await encodePng(f, scale));
      }
      if (a.row.kind === 'tileset' || a.row.kind === 'texture') {
        files[`${base}.tsx`] = enc(tiledTileset(a.name, `${base}.png`, scale > 1 ? upscaleInteger(a.image, scale) : a.image, a.tile.w * scale, a.tile.h * scale, a.terrain));
      }
      return { filename: `${base}.zip`, mime: 'application/zip', data: Buffer.from(zipSync(files)) };
    }
    case 'godot': {
      const png = `${a.name}.png`;
      const files: Record<string, Uint8Array> = { [png]: new Uint8Array(await encodePng(a.image, scale)), [`${png}.import`]: enc(GODOT_IMPORT(`sprites/${png}`)) };
      const names = [png, `${png}.import`];
      if (a.row.kind === 'tileset' || a.row.kind === 'texture') {
        files[`${a.name}_tileset.tres`] = enc(godotTileSet(`res://sprites/${png}`, scale > 1 ? upscaleInteger(a.image, scale) : a.image, a.tile.w * scale, a.tile.h * scale, a.terrain));
        names.push(`${a.name}_tileset.tres`);
        if (a.terrain?.layout === 'dualgrid') {
          files['dual_grid.gd'] = enc(godotDualGridScript(a.terrain));
          names.push('dual_grid.gd');
        }
      } else {
        files[`${a.name}_frames.tres`] = enc(godotSpriteFrames(a, `res://sprites/${png}`, scale));
        names.push(`${a.name}_frames.tres`);
      }
      files['README.md'] = enc(readme(a, 'Godot 4', names) + `\nCopy the files into \`res://sprites/\` (paths in the .tres files assume this folder).\nUse an AnimatedSprite2D with the SpriteFrames resource, or a TileMapLayer with the TileSet.\nProject Settings → Rendering → Textures → Default Texture Filter = Nearest.\n`);
      return { filename: `${a.name}_godot.zip`, mime: 'application/zip', data: Buffer.from(zipSync(files)) };
    }
    case 'unity': {
      const png = `${a.name}.png`;
      let ua = a;
      if ((a.row.kind === 'tileset' || a.row.kind === 'texture') && !a.frames?.length) {
        const sl = sliceGrid(a.image, { frameWidth: a.tile.w, frameHeight: a.tile.h });
        ua = { ...a, frames: sl.frames };
      }
      const ppu = (a.tileSize ?? Math.min(a.image.width, a.image.height, 32)) * scale;
      const files: Record<string, Uint8Array> = {
        [png]: new Uint8Array(await encodePng(a.image, scale)),
        [`${png}.meta`]: enc(unityMeta(ua, scale, ppu)),
      };
      files['README.md'] = enc(readme(ua, 'Unity', [png, `${png}.meta`]) + `\nCopy both files together into your Assets folder: the .meta configures Point filtering, no compression and slices the sprites (Sprite Mode: Multiple, ${ppu} pixels per unit).\nFor animations, select the sliced sprites and drag them into the scene to create an Animation Clip.\n`);
      return { filename: `${a.name}_unity.zip`, mime: 'application/zip', data: Buffer.from(zipSync(files)) };
    }
    case 'aseprite': {
      // Prefer the layered editor document when it still matches the asset pixels.
      const frames = frameImages(a);
      const ds = durations(a);
      const doc = decodeEditorDoc(await loadEditorDoc(userId, id).catch(() => null));
      let width = frames[0].width, height = frames[0].height;
      let layers: AseLayer[] = [{ name: 'Sprite', visible: true, opacity: 1 }];
      let aseFrames: AseFrame[] = frames.map((f, i) => ({ durationMs: ds[i] ?? 100, cels: [f.data] }));
      if (doc && doc.width === width && doc.height === height && doc.frames.length === frames.length) {
        const same = frames.every((f, i) => {
          const flat = flattenDoc(doc, i);
          for (let k = 0; k < flat.length; k += 4) {
            if (flat[k + 3] < 8 && f.data[k + 3] < 8) continue;
            if (Math.abs(flat[k] - f.data[k]) > 3 || Math.abs(flat[k + 1] - f.data[k + 1]) > 3 || Math.abs(flat[k + 2] - f.data[k + 2]) > 3 || Math.abs(flat[k + 3] - f.data[k + 3]) > 3) return false;
          }
          return true;
        });
        if (same) { layers = doc.layers; aseFrames = doc.frames; width = doc.width; height = doc.height; }
      }
      if (scale > 1) {
        const up = (c: Uint8ClampedArray | null) => (c ? upscaleInteger({ width, height, data: c }, scale).data : null);
        aseFrames = aseFrames.map((f) => ({ durationMs: f.durationMs, cels: f.cels.map(up) }));
        width *= scale; height *= scale;
      }
      return { filename: `${base}.aseprite`, mime: 'application/octet-stream', data: encodeAseprite(width, height, layers, aseFrames, a.frames?.length ? a.name : undefined) };
    }
    case 'phaser': {
      const png = `${a.name}.png`;
      const files: Record<string, Uint8Array> = {
        [png]: new Uint8Array(await encodePng(a.image, scale)),
        [`${a.name}.json`]: enc(JSON.stringify(atlasJson(a, png, scale), null, 2)),
        [`${a.name}_anims.json`]: enc(JSON.stringify(phaserAnims(a, a.name), null, 2)),
        ['load-example.js']: enc(phaserSnippet(a)),
      };
      if (a.row.kind === 'tileset' || a.row.kind === 'texture') {
        // Tiled tileset (with a corner wangset for autotiles) — build maps in Tiled, load them in Phaser.
        files[`${a.name}.tsx`] = enc(tiledTileset(a.name, png, scale > 1 ? upscaleInteger(a.image, scale) : a.image, a.tile.w * scale, a.tile.h * scale, a.terrain));
      }
      files['README.md'] = enc(readme(a, 'Phaser', Object.keys(files)));
      return { filename: `${a.name}_phaser.zip`, mime: 'application/zip', data: Buffer.from(zipSync(files)) };
    }
    case 'gamemaker': {
      const files: Record<string, Uint8Array> = {};
      let notes: string;
      if (a.row.kind === 'tileset' || a.row.kind === 'texture') {
        // GameMaker keeps the top-left cell of a tile set as the empty tile: an empty first row keeps every tile.
        const img = scale > 1 ? upscaleInteger(a.image, scale) : a.image;
        const tw = a.tile.w * scale, th = a.tile.h * scale;
        const out = createImage(img.width, img.height + th);
        blit(out, img, 0, th);
        const file = `ts_${a.name}.png`;
        files[file] = new Uint8Array(await encodePng(out));
        const t = a.terrain;
        notes = `## Import

1. Drag \`${file}\` into the GameMaker IDE: it becomes a sprite.
2. Create a Tile Set from that sprite, with Tile Width ${tw}, Tile Height ${th}, offset 0 and separation 0.

GameMaker uses the top-left cell of a tile set as its empty tile, so Sprixy added an empty first row: the tile at column c,
row r of the Sprixy tileset is at column c, row r + 1 here.
${t ? `
## Auto tiles

This is a ${t.layout} set${t.layout === 'blob47' ? ' (47 tiles, like GameMaker\'s 47-tile template)' : t.layout === 'wang16' ? ' (16 tiles, like GameMaker\'s 16-tile template)' : ''}. In the Tile Set Editor, open Auto Tiles, pick a
template and click the matching tile for each template cell. Each tile's neighbours, to match the template:

${t.tiles.map((x) => gmTileLine(x, t)).join('\n')}
${t.layout === 'dualgrid' ? '\nA dual-grid set is drawn on a grid offset by half a tile from the logic grid: GameMaker auto tiles do not do this by\nthemselves; place the tiles from code (corner values of the four cells around each tile).\n' : ''}` : ''}
${GM_CRISP}
`;
      } else {
        const frames = frameImages(a).map((f) => (scale > 1 ? upscaleInteger(f, scale) : f));
        const strip = frames.length > 1;
        const file = strip ? `spr_${a.name}_strip${frames.length}.png` : `spr_${a.name}.png`;
        const img = strip ? gmStrip(frames) : frames[0];
        files[file] = new Uint8Array(await encodePng(img));
        notes = `## Import

Drag \`${file}\` into the GameMaker IDE (or Sprite Editor → Import).${strip ? ` The \`_strip${frames.length}\` suffix makes GameMaker split it into
${frames.length} frames of ${img.width / frames.length}×${img.height}px; the suffix is removed from the sprite name.

In the Sprite Editor:
- Frame Speed: ${a.fps}, "Frames per second".` : '\n\nIn the Sprite Editor:'}
- Origin: Bottom Centre for a character standing on the ground, Middle Centre otherwise.

${GM_CRISP}
`;
      }
      files['README.md'] = enc(readme(a, 'GameMaker', Object.keys(files)) + '\n' + notes + '\nSprixy does not write GameMaker project files (.yy): it exports images in the form the GameMaker manual documents for import.\n');
      return { filename: `${a.name}_gamemaker.zip`, mime: 'application/zip', data: Buffer.from(zipSync(files)) };
    }
    default:
      throw badRequest(`Unknown export format ${format}`);
  }
}

/** Export several assets into one archive (one sub-folder per asset). */
export async function exportBatch(userId: string, ids: string[], format: ExportFormat, opts: ExportOptions = {}): Promise<ExportResult> {
  if (!ids.length) throw badRequest('No assets selected');
  const files: Record<string, Uint8Array> = {};
  const used = new Set<string>();
  for (const id of ids.slice(0, 500)) {
    const r = await exportAsset(userId, id, format, opts);
    let name = r.filename;
    let n = 1;
    while (used.has(name)) name = r.filename.replace(/(\.[^.]+)$/, `_${n++}$1`);
    used.add(name);
    files[name] = new Uint8Array(r.data);
  }
  return { filename: `sprixy_export_${format}_${Date.now()}.zip`, mime: 'application/zip', data: Buffer.from(zipSync(files, { level: 0 })) };
}
