---
name: godot-export
description: Put Sprixy assets into a Godot 4 project - sprites, animations (SpriteFrames), tilesets with terrains, dual-grid helper and UI kit themes, with the pixel-art import settings. Use when the user works in Godot and wants Sprixy assets in their project.
---

# Sprixy assets in Godot 4

Exports are ZIPs; with a local stdio server pass `outputDir` to write them to disk, otherwise save the returned file. Unzip into the folder the README names (`res://sprites/` for assets, `res://ui/` for UI kits): the `.tres` paths point there.

## What each export gives

- Sprite or animation — `sprixy_export_asset` `format: "godot"`: PNG, its `.import` (lossless, no mipmaps) and a `SpriteFrames` `.tres` with one animation at the asset's fps. Use an `AnimatedSprite2D`.
- Series of animations — export each animation; name them after the action and direction (`walk_south`) so code can build the animation name.
- Tileset — `format: "godot"`: a `TileSet` `.tres` with the terrain set (corners, or corners and sides for blob-47/platform). Add a `TileMapLayer`, pick the terrain and paint. Dual-grid sets also get `dual_grid.gd`: paint the terrain on one `TileMapLayer`, attach the script to a second one that uses the TileSet, and call `refresh()` (see the script's comments).
- UI kit — `sprixy_ui_kit_export` `format: "godot"`: a `StyleBoxTexture` per part (9-slice margins set) and a `Theme` for Button states and panels. Set it as the project's custom theme or on a Control.

## Pixel-art settings to check

- Project Settings → Rendering → Textures → Default Texture Filter = Nearest.
- Integer scaling for the window (Display → Window → Stretch, scale mode `integer`) keeps pixels square.
- Keep the PNG next to its `.import` file when copying.

After copying, ask the user to reopen the project if Godot does not pick the files up.
