---
name: basics
description: Ground rules for any Sprixy work through the sprixy MCP tools - costs and budgets, cost estimates before paid calls, reusing project/asset ids, free tools first, sending local files to the server. Use before generating, animating or exporting game assets with Sprixy.
---

# Working with Sprixy

Sprixy is the user's own server. AI calls run on **their** provider keys (fal, OpenRouter, Pixel Engine, Replicate, ComfyUI) and cost real money; everything else is free.

## Money

- Before a paid job, call `sprixy_estimate_cost` (or `sprixy_estimate_series` for a series) and tell the user the amount. For several jobs, give the total and wait for a yes.
- `needsCostCap: true` means the price is unknown: ask the user for a ceiling and pass it as `maxCostUsd`. Never invent one.
- A `402` means a budget or limit would be exceeded: report it, do not retry with another model to get around it. `sprixy_get_usage` shows spending and budgets.
- Prefer free tools when they do the job: `sprixy_process_asset` (background removal, pixelize, palette, outline, trim, recolor…), `sprixy_slice_spritesheet`, `sprixy_build_tileset`, UI kit slicing.

## Ids

- Start from `sprixy_list_projects` / `sprixy_get_project`: the project's art direction (size, palette, perspective) keeps assets coherent. Do not restate it in prompts.
- Reuse ids instead of regenerating: a good character is the reference (`referenceAssetIds`) or the input (`assetId`) for variants, directions, animations and new looks. Keep the ids you get and mention them in your summary.
- Saved presets (`sprixy_list_presets`, `sprixy_run_preset`) repeat a validated recipe with new subjects.
- Long jobs return a generation id: `sprixy_get_generation` polls it, `sprixy_cancel_generation` stops it.

## Local files

- Local stdio server: tools take `path` (`sprixy_import_image`, `sprixy_replace_asset_image`).
- Remote server (this plugin's default): it cannot read the disk. Call `sprixy_create_upload_link`, then run the returned `curl` (or PowerShell) command with the file. One use, 15 minutes.
- Re-importing a retouch: `sprixy_create_upload_link` with `assetId` replaces the pixels and keeps the frames (same size required); `asNew: true` keeps the original.

## Drafts

Some results (new looks) are drafts: show them, then `sprixy_accept_draft` or `sprixy_discard_draft` as the user decides.
