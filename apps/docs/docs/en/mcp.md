---
title: MCP server
description: Let Claude Code or any MCP client create, generate, edit, animate and export assets.
audience: [dev]
---

Sprixy ships an official [Model Context Protocol](https://modelcontextprotocol.io) server so AI agents (Claude Code,
Claude Desktop, any MCP client) can create projects, generate, edit, animate, search and export game assets.

Create an API token first: **Settings → API tokens**.

## Claude Code plugin (recommended)

The repository is also a Claude Code plugin marketplace. The plugin connects to your server's `/mcp` and adds six short
workflow skills (`basics`, `sprites`, `animations`, `tilesets`, `ui-kits`, `godot-export`). Set two environment
variables where Claude Code runs, then install:

```bash
export SPRIXY_URL=https://sprixy.example.com   # default http://localhost:3210
export SPRIXY_TOKEN=spx_YOUR_TOKEN
```

```
/plugin marketplace add PetitOursManu/Sprixy
/plugin install sprixy@sprixy
```

The plugin's `.mcp.json` reads both variables (`${SPRIXY_URL:-http://localhost:3210}/mcp` and
`Bearer ${SPRIXY_TOKEN}`): no secret is stored in the repository. Restart Claude Code after changing them; `/mcp`
shows whether `sprixy` is connected. The plugin lives in [`plugin/`](https://github.com/PetitOursManu/Sprixy/tree/main/plugin).

## Option A — remote (hosted by your Sprixy instance)

Every Sprixy server exposes a stateless Streamable HTTP endpoint at `/mcp`:

```bash
claude mcp add --transport http sprixy https://sprixy.example.com/mcp \
  --header "Authorization: Bearer spx_YOUR_TOKEN"
```

## Option B — local stdio

From a clone of this repository:

```bash
pnpm install && pnpm --filter @sprixy/mcp build
claude mcp add sprixy \
  --env SPRIXY_URL=https://sprixy.example.com \
  --env SPRIXY_TOKEN=spx_YOUR_TOKEN \
  -- node /path/to/Sprixy/packages/mcp/dist/cli.js
```

Once `@sprixy/mcp` is published on npm (see the roadmap), the last line becomes `-- npx -y @sprixy/mcp`. In stdio mode, `sprixy_export_asset` can write files
directly to disk (`outputDir`); set `SPRIXY_MCP_ALLOW_WRITE=false` to disable that. Tools that take an image also
accept a local `path` (`SPRIXY_MCP_ALLOW_READ=false` disables reading files).

## Local files with a remote server

A remote server cannot read your disk. `sprixy_create_upload_link` returns a one-time link (15 minutes) and the `curl`
and PowerShell commands that send a file with it; the agent runs the command in its shell and gets the asset back. With
`assetId`, the link re-imports a retouch made in Aseprite, LibreSprite or any editor: the pixels are replaced and the
frames kept (same size required), or saved as a variant with `asNew`. See [Upload links](api.md#upload-links).

## Tools

| Tool | Cost | Description |
| --- | --- | --- |
| `sprixy_list_projects` | free | Projects with asset counts and palettes |
| `sprixy_get_project` | free | Full art direction of a project |
| `sprixy_create_project` | free | Create a project with an art direction |
| `sprixy_update_art_direction` | free | Merge art-direction changes |
| `sprixy_list_models` | free | Models with capabilities, prices, quality, speed, key availability |
| `sprixy_estimate_cost` | free | Estimate any job before running it |
| `sprixy_get_usage` | free | Spending and budgets |
| `sprixy_get_capabilities` | free | Processing ops, palettes, kinds, export formats |
| `sprixy_list_loras` | free | Presets, imported and trained LoRAs |
| `sprixy_search_provider_models` | free | Search a provider's catalog (fal.ai: every endpoint; Replicate: public models) |
| `sprixy_add_model` / `sprixy_configure_model` / `sprixy_list_added_models` / `sprixy_remove_model` | free | Add any model by its id; Sprixy maps its parameters, you confirm ambiguous points |
| `sprixy_generate_asset` | paid | Generate assets following the art direction (returns previews); `character` settings (height, camera angle, proportions) and `presetId` |
| `sprixy_list_presets` / `sprixy_save_preset` | free | Generation presets of a project |
| `sprixy_run_preset` | paid | Start a job from a preset (`estimateOnly: true` to price it) |
| `sprixy_create_variant` | paid | AI variants of an asset (palette locked) |
| `sprixy_generate_directions` | paid | 4/8-direction character views + sheet |
| `sprixy_animate_asset` | paid | Animation via video model, sprite-sheet method, full 4-direction character sheet (walk / attack / hurt), or frames from a pixel-art animation model (Pixel Engine; `endAssetId` for in-betweens) |
| `sprixy_animate_series` / `sprixy_retry_series` | paid | Several actions × directions in one call, one canvas and ground line; retry only failed animations |
| `sprixy_estimate_series` / `sprixy_get_series` / `sprixy_list_animation_presets` / `sprixy_save_animation_preset` | free | Series cost and progress, animation presets |
| `sprixy_reskin_asset` | paid | New outfit, colors or material on a sprite or animation, same poses and timing; returns a draft preview |
| `sprixy_accept_draft` / `sprixy_discard_draft` | free | Keep or drop a draft |
| `sprixy_ui_kit_create` / `sprixy_ui_kit_choose` | paid | UI kit: mockups from a brief, then the chosen mockup's components on a sheet |
| `sprixy_ui_kit_use_sheet` / `sprixy_ui_kit_get` / `sprixy_ui_kit_update_parts` / `sprixy_ui_kit_finalize` / `sprixy_ui_kit_export` | free | Your own sheet, review of the parts, final kit, exports (JSON, Godot, Unity) |
| `sprixy_remove_background_ai` | paid | BiRefNet cutout |
| `sprixy_edit_region` | paid | Repaint a rectangle (inpainting), palette-locked |
| `sprixy_get_generation` / `sprixy_list_generations` / `sprixy_cancel_generation` | free | Job tracking |
| `sprixy_search_assets` / `sprixy_get_asset` / `sprixy_update_asset` | free | Library |
| `sprixy_import_image` | free | Import (URL, data URI or local `path` in stdio) + optional pixel-art conversion |
| `sprixy_create_upload_link` | free | One-time link + `curl` command to send a local file to a remote server (new asset or retouch) |
| `sprixy_replace_asset_image` | free | Replace an asset's pixels with a retouch (local `path` or PNG data URI), frames kept |
| `sprixy_process_asset` | free | Deterministic processing pipeline |
| `sprixy_slice_spritesheet` | free | Slice & align frames |
| `sprixy_build_tileset` | free | Wang 16, dual-grid, blob-47, platformer or isometric tileset from two textures |
| `sprixy_build_autotile` | free | 16-tile Wang terrain set from two textures |
| `sprixy_export_asset` | free | PNG / GIF / WebP / spritesheet / ZIP / Godot / Unity / Phaser / Aseprite / GameMaker |

Paid tools run on the user’s own provider keys and respect the budgets configured in Sprixy (a job that would exceed
them fails with `BUDGET_EXCEEDED`). Generation tools wait for completion by default (`wait: false` to return
immediately) and return upscaled PNG previews as image content. They all accept `maxCostUsd`, the most you accept to
pay: it is required when `sprixy_estimate_cost` answers `needsCostCap: true` (unknown price) and refuses a job
estimated above it.

## Example prompts for Claude Code

- “Create a Sprixy project *Neon Runner* with the Sweetie 16 palette, 32×32 side-view sprites, then generate a hooded
  courier character and export it for Godot into `./assets/sprites`.”
- “Estimate the cost of a walk cycle for asset ast_… with the video method, then run it if it’s under $0.50.”
- “Find all my `enemy` assets, apply the project palette and a black outline, and export them as a Phaser atlas.”
