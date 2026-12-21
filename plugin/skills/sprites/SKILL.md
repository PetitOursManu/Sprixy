---
name: sprites
description: Create pixel-art sprites, items, props and guided characters with Sprixy (size, camera angle, perspective, proportions), then directions, variants and cleanup. Use when the user asks for a character, enemy, item, prop, icon or sprite.
---

# Sprites and characters

1. Read the project (`sprixy_get_project`): size, palette and perspective come from its art direction.
2. Describe the subject only: "a goblin archer with a green hood". Style words fight the art direction.
3. Characters: `sprixy_generate_asset` with `kind: "character"` and `character` settings:
   - `height` in pixels (32, 48, 64…): the canvas grows to fit;
   - `perspective` (side, top-down, three-quarter, isometric, front) and `cameraAngle` (overhead, high, three-quarter, low) for top-down views;
   - `proportions` (chibi, stylized, realistic).
4. `count: 2-4` gives choices for one estimate; let the user pick before going further.
5. A recurring recipe: save it with `sprixy_save_preset`, reuse with `presetId`.

## From one good sprite

- Facing directions: `sprixy_generate_directions` (4 or 8; west views are mirrored for free).
- Variations (colors, gear): `sprixy_create_variant` keeps the palette by default.
- Same style for a new subject: `referenceAssetIds: [<good sprite>]` (edit-capable model).
- Fix one zone: `sprixy_edit_region`.

## Cleanup (free)

`sprixy_process_asset` with steps such as `removeOrphans`, `outline`, `reduceColors`, `applyPalette`, `trim`. Use `mode: "preview"` first when unsure.

Show the previews the tools return and give the asset ids in your answer.
