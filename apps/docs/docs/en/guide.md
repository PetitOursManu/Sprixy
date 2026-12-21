---
title: User guide
description: Projects, art direction, generation, the library, editing, animation, autotiles and exports.
audience: [user]
---

## Projects and art direction

A project groups the assets of one game and carries its **[[art direction]]**, edited under **Art direction**:

- **Palette** — a preset (Endesga 32, PICO-8, Sweetie 16…), colours extracted from an image, or a `.hex` / `.gpl` file.
  With *enforce*, every result is mapped onto it.
- **Sizes** — native sprite, icon, tile and scene sizes. Results are snapped to these grids.
- **Perspective, lighting, shading, detail, outline** — written into every prompt.
- **References** — up to four library images the edit models imitate.
- **Preferred models and [[LoRAs|lora]]** — used unless a job says otherwise.

:::why Why describe only the subject?
Sprixy builds the full prompt from the art direction: "pixel art game character sprite of …, 32x32, top-down view,
cel shading, 1-pixel outline, limited palette (Endesga 32), plain flat magenta background…". You write
"a goblin archer"; consistency comes for free. The exact prompt is shown under the results.
:::

## Generate

**Generate** takes a kind (Character, Sprite, Object, Environment, Tileset, Texture, UI, Icon), a prompt, a count
(1–4), the native size, a model, LoRAs, style references, a seed and the free post-processing options. The estimate
updates as you type; **Ctrl/⌘ + Enter** starts the job. Results appear on the right as they finish. When the price
of a model is unknown, Sprixy asks for the most you accept to pay before it starts; that amount counts against your
budgets.

**Characters** get guided settings: a height in pixels (32, 48, 64 or custom: the character is drawn exactly that
tall and the canvas grows to hold it), the camera angle in top-down and 3/4 views (overhead 90°, high 60°, 3/4 45°,
low 30°), the proportions (chibi, stylized, realistic) and the perspective. Their defaults live in the project's art
direction, so every character of a game matches.

**Presets** save the current settings (kind, model, count, size, LoRAs, references, post-processing, character
settings) under a name in the project: load one from the top of the form, update it or delete it. The same presets run
from the API (`POST /api/v1/presets/:id/run`) and MCP (`sprixy_run_preset`, or `presetId` on `sprixy_generate_asset`).

**Models** (sidebar) adds any model of fal.ai’s or Replicate’s catalog: search it or paste its id, and Sprixy reads its
schema to know what it can do. See [Providers](providers.md#any-fal-ai-model). Workflows of a self-hosted ComfyUI,
imported by an administrator, appear as models too.

![The Generate screen](../assets/generate.jpg)

## The library

The library lists the project's assets with their kind, size, frames, tags and date; click one to see it in the
inspector (preview, prompt, model, palette, tags) and double-click to open it. Filter by kind, collection, tag or
favourites, switch between list and grid, and tick several assets for batch actions: tag, favourite, move to a
collection, apply a palette or a processing pipeline, make an animation, export as a ZIP, delete.

**Import** brings in existing images, optionally converted to true pixel art for free. **Draw** opens the editor on a
blank sprite.

## An asset

The asset page shows the sprite at any zoom on a checkerboard, dark or light background, its AI source, its variants
and everything derived from it. The panel on the right has five tabs:

| Tab | What it does |
| --- | --- |
| **Info** | Name, tags, kind, model, seed, cost, palette and the exact prompt |
| **AI** | Variant, Directions (4 or 8, west views mirrored for free), Animate, Cutout |
| **Process** | The free pipeline, previewed live, saved in place or as a variant |
| **Slice** | Cut a sprite sheet into frames (grid or automatic) and align them |
| **Export** | Every format, at any integer scale |

![An asset with its character sheet](../assets/asset.jpg)

## Animate

Four methods, under **AI → Animate**:

- **Video** — Wan 2.2 animates the sprite; frames are extracted, pixelized and locked to its palette. Any action:
  "idle breathing", "sword attack"…
- **Sprite sheet** — an edit model draws N frames at once.
- **[[Character sheet|character-sheet]]** — one call returns 24 frames of 32×48: walk, attack and hurt in four
  directions, plus a looping walk animation per direction.
- **Frames (Pixel Engine)** — a pixel-art animation model returns the frames at the sprite's own pixel size. Choose an
  end pose to get the frames in between (keyframes). See [Providers](providers.md#pixel-engine).

### Animation series {#animation-series}

**AI → Series** animates a character for several actions and directions at once: pick presets (idle, walk, run,
attack, jump, hurt, death, or your own), add a custom action if you like, and the directions to animate (the views made
by **Directions**). The total cost is shown before you start, with the animations that go out in one Pixel Engine
batch (cheaper). Each animation is its own job, followed on the series page; **Retry failed** runs again only the ones
that failed. When everything is done, all animations are put on one canvas with one ground line, so they can be swapped
in a game without the sprite jumping.

Presets are editable: change a built-in one (your version is kept, delete it to go back to the default) or create
yours, for every project or one project.

### New look on existing animations {#new-look}

**AI → New look** changes the outfit, colors or material of a sprite or an animation ("red plate armor", "made of
ice") and keeps every pose, frame and timing. The edit model repaints the whole sheet in one call, so every frame sees
the same instruction; Sprixy then puts the original alpha mask back (the silhouette cannot change) and, with **Same on
every frame**, gives each original color one new color everywhere. The result is a **preview**: compare before and
after, see how much the model strayed (paint outside the silhouette, holes, color consistency), then **Keep** it as a
variant or **Discard** it. Requests that change the shape (wings, a tail, a bigger weapon, a new object) are refused
before anything is paid.

## Edit pixels

The editor has pencil, eraser, fill, line, rectangle, selection, move, eyedropper and mirror tools, layers with
opacity, frames with onion skin and timing, the project palette, and undo history. Select a region and use
**AI edit** to repaint it from a prompt: pixels outside the selection never change.

![The pixel editor](../assets/editor.jpg)

## Tilesets {#tilesets}

In the library, **Tileset** builds a tileset from two textures (for example grass and dirt), for free and
deterministically. Five types:

| Type | Tiles | Use |
| --- | --- | --- |
| Wang 16 | 16 corner tiles | The standard terrain set (Godot *Match Corners*, Tiled corner wangset) |
| Dual grid | the same 16 pieces | Paint world cells, display tiles sit on their corners; the Godot export adds `dual_grid.gd` |
| Blob 47 | 47 tiles (corners and sides) | Top-down maps with every outline (Godot *Match Corners and Sides*, Tiled mixed wangset) |
| Platformer | 47 tiles | Side view: ground (lower texture) on transparent air with a surface (upper texture) on open tops |
| Isometric | 16 corner tiles on 2:1 diamonds | Isometric maps (Godot isometric tile shape) |

Borders always line up: the transition noise vanishes on tile edges. The **paintable preview** under the sheet lets
you paint terrain on a grid (click: upper, right click: lower) and shows the tiles placed by the same neighbour rules
as the engines, so seams or a wrong corner show up before you export. The Godot export includes a TileSet with
terrains; the Phaser and ZIP exports a Tiled tileset (`.tsx`) with a wangset (not for isometric sets, whose Tiled
corners Sprixy cannot check: the tileset declares the isometric grid and you set the terrains in Tiled).

## UI kits {#ui-kits}

The **UI kits** tab of a project turns a brief into an interface kit for a game, in five steps:

1. **Brief** — what the interface is for and its look ("fantasy RPG main menu and inventory, carved wood").
2. **Mockups** — whole game screens to choose from (as many as you want). Already have a sheet of components? Start
   from it instead, for free.
3. **Components** — an edit model draws the chosen mockup's components (buttons in their normal, hover, pressed and
   disabled states, panels, bars, icons…) isolated on one sheet, locked to the mockup's colors.
4. **Review** — Sprixy cuts the sheet into parts (every connected opaque zone), guesses each part's group, button
   states and 9-slice borders. Click a part to edit its name, group, state, rectangle and borders (with a stretched
   preview), drag to move it, draw new parts, delete wrong ones.
5. **Export** — **PNG + JSON** (sheet, one PNG per part, manifest), **Godot** (a `StyleBoxTexture` per part with its
   9-slice margins and a `Theme` for the button states and the panel), **Unity** (sprites with their borders, for an
   Image of type *Sliced*) or **GameMaker** (one sprite per part, a button's states as the frames of one sprite, and the
   Nine Slice guides to set in the README).

## Export

| Format | Contents |
| --- | --- |
| PNG, GIF, WebP | One image (animated when the asset has frames) |
| Sprite sheet | Packed PNG + JSON atlas |
| Godot 4 | PNG, `.import`, SpriteFrames or TileSet `.tres` with terrains |
| Unity | PNG + `.meta` with Point filtering and sprite rects |
| Phaser | Atlas, animations JSON, loader snippet, Tiled `.tsx` for tiles |
| Aseprite | `.aseprite` with layers and frames |
| GameMaker | Strip image `spr_<name>_stripN.png` (GameMaker splits it into N frames when you drag it into the IDE), or a tile set PNG with an empty first cell; a README gives the frame speed, origin and auto tile neighbours |
| ZIP | Everything, with individual frames |

Several assets can be exported at once from the library.

Retouched an exported PNG in another editor? Re-import it over the asset (same size keeps the frames) from Claude
Code with the [MCP tools](mcp.md#local-files-with-a-remote-server), or through an [upload link](api.md#upload-links).
