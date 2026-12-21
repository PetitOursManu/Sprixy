---
name: tilesets
description: Build seamless tilesets with Sprixy from two textures - wang16, dual-grid, blob-47, platformer, isometric - and export them for Godot, Tiled or GameMaker. Use when the user needs terrain tiles, autotiles, platform tiles or an isometric ground.
---

# Tilesets

A tileset needs two **seamless textures** in the project: a lower terrain (dirt, water, air side…) and an upper one (grass, sand…).

1. Textures: generate them with `kind: "texture"` (or import them), then make them tile with `sprixy_process_asset` step `seamless` if needed. Building the tileset itself is free.
2. Pick the type with the user:
   - `wang16` — 16 corner tiles, top-down terrain;
   - `dualgrid` — the same 16 pieces drawn on a grid offset by half a tile (Godot helper script in the export);
   - `blob47` — 47 tiles with corners and sides, top-down walls and paths;
   - `platform` — side view: ground with a surface on top (lower = ground, upper = surface);
   - `isometric` — 16 corner tiles on 2:1 diamonds.
3. `sprixy_build_tileset` with `lowerAssetId`, `upperAssetId`, names (`lowerName: "dirt"`, `upperName: "grass"`), optional `tileSize`, `roughness`, `seed`. Same inputs give the same tiles.
4. Show the preview; the web app's painter lets the user paint a test map.

## Export

`sprixy_export_asset`:
- `godot` — TileSet `.tres` with its terrain set (plus `dual_grid.gd` for dual-grid);
- `phaser` or `zip` — Tiled `.tsx` with a wangset;
- `gamemaker` — tile set PNG with an empty first row (GameMaker's empty tile) and the neighbours of each tile for its auto tile templates.
