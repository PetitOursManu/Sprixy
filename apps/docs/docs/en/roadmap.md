---
title: Roadmap
description: What is done, phase by phase, and what comes next.
---

Sprixy is organised in functional phases. Each phase ships working features (no mock buttons, no simulated
generations), tests and documentation.

## Phase 1 — Deterministic engine ✅
`@sprixy/core`: RGBA image model, OKLab color science, median-cut + k-means palette extraction, palette mapping with
Floyd–Steinberg / Atkinson / Bayer dithering, true-grid pixelization with automatic grid detection, nearest-neighbour
resize, flood-fill / chroma-key background removal, alpha hardening, orphan / pinhole / speckle cleanup, outlines,
spritesheet slicing (grid & automatic), frame alignment, packing, recoloring, seamless tiles, declarative pipeline,
9 palette presets. Unit tests.

## Phase 2 — Server, BYOK & providers ✅
Fastify + SQLite, accounts, sessions, API tokens, encrypted provider keys, fal.ai & OpenRouter adapters, curated model
catalogue with live pricing, art direction & prompt builder, asynchronous jobs (generate, variant, directions,
animate, AI cutout, LoRA training) with resumable fal jobs, budgets and usage analytics, admin-managed accounts with spending allowances and shared provider keys.

## Phase 3 — Library, processing & exports ✅
Assets, variants, tags, favorites, collections, batch actions, import with conversion, processing endpoints,
slicing, animation builder, exports (PNG, GIF, WebP, spritesheet + JSON, ZIP, Godot, Unity, Phaser), OpenAPI docs.

## Phase 4 — Integrations ✅
`@sprixy/client`, official MCP server (remote `/mcp` + stdio CLI), integration docs for Mocky / Muse / any client.

## Phase 5 — Web app & editor ✅
Studio UI (light theme from the Mocky redesign: navy rail, white cards on a pixel grid, orange accents, official logo), generation with live estimates, art-direction editor (palette extraction, .hex/.gpl import),
asset detail with animation player, layered pixel editor with frames & onion skin, LoRAs & datasets, usage & budgets,
settings.

## Phase 6 — Deployment ✅
Dockerfile (Node 24 + ffmpeg, non-root, health check), docker compose, Coolify guide, CI.

## Phase 7 — Real-world validation & competitive features ✅
All AI jobs tested against real fal.ai calls (generation, variants, directions, video & sheet animations, AI cutout,
region edit) and fixed accordingly (key-color shadows, cutout masks, animation facing). Added from the competitive
study ([competitive analysis](competitive-analysis.md)): selection-based AI edit, Wang autotile terrain sets with
Godot terrains and Tiled wangsets, native `.aseprite` export, job webhooks, dataset export for external LoRA training,
mobile layout fixes.

Also validated on real runs: larger models (FLUX.2 dev 32B, FLUX.2 pro, Qwen Image 2512, Qwen Image Edit 2511) with
comparisons in [Providers](providers.md), new LoRA families and presets, and the one-call **character sheet**
animation method (4 directions × walk / attack / hurt) through a community sprite-sheet LoRA.

## Phase 8 — Any model, SpriteCook parity and the Claude plugin ✅
Providers behind one adapter (cancel and resume of running jobs): any fal.ai model added by its id with its parameters
mapped from its OpenAPI schema, Pixel Engine (pixel-art animation, batched), Replicate and self-hosted ComfyUI
workflows; unknown prices need a cost ceiling counted in budgets. Animation series (actions × directions on one canvas,
retry of failures), guided characters and generation presets, new looks on existing animations (alpha mask and palette
kept), blob-47, platformer, dual-grid and isometric tilesets, UI kits (brief → mockups → sheet → editable parts with
9-slice → Godot, Unity, GameMaker), GameMaker exports, upload links for local files from remote agents, and a Claude
Code plugin with workflow skills. See the [competitive analysis](competitive-analysis.md).

## Next
- Publish `@sprixy/mcp`, `@sprixy/client` and `@sprixy/core` to npm.
- Real-run validation of LoRA training on fal.ai.
- Skeleton / keypoint-driven animation; hex tiles; normal maps.
- Real-run validation of Pixel Engine, Replicate and ComfyUI models, and of new looks on real animations.
- GameMaker project files (`.yy`) if their format gets a public specification; a Unity package with ready tiles.
- Team workspaces and shared projects.
- Aseprite `.aseprite` import.
- Palette-aware AI upscaling and "pixel cleanup" model option.
