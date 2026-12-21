---
title: Competitive analysis
description: PixelLab, Retro Diffusion, SpriteKiln and SpriteCook compared with Sprixy, and what Sprixy took from them.
---

Study done on 2026-11-23 from the tools' public sites, documentation, API references and repositories
(sources at the end). The goal was to identify relevant features, **not** to copy any proprietary code: Sprixy
contains no code from these products. **SpriteCook** was added on 2026-12-21 from its official site, with the same rule:
ideas only, no code and no text.

## Positioning at a glance

| | PixelLab | Retro Diffusion | SpriteKiln (brunocpf) | SpriteCook | **Sprixy** |
| --- | --- | --- | --- | --- | --- |
| Hosting | SaaS | SaaS (+ paid local Aseprite extension) | Local only (ComfyUI) | SaaS (web app, REST API, hosted MCP); no self-hosted option found | **Self-hosted, no GPU** |
| Pricing | Subscription + per-call API | Prepaid balance, per-call | Free, needs ~24 GB VRAM | Credits: free 40 every 30 days; $12 / $30 / $100 a month for 1,000 / 3,000 / 12,000 | **BYOK** (your fal.ai, OpenRouter, Pixel Engine, Replicate keys, or your ComfyUI) |
| Models | Proprietary | Proprietary (custom styles trainable) | Z-Image Turbo, FLUX.2 klein, Qwen-Image-Edit, Wan 2.2 | Not listed; the FAQ names Nano Banana 2 Lite, the privacy policy OpenAI, Google Gemini and xAI | **Any**: curated catalogue, any fal.ai model by id, OpenRouter, Pixel Engine, Replicate, ComfyUI workflows |
| API / MCP | REST v2 + hosted MCP | REST v2 + hosted MCP | CLI / local UI | REST + OpenAPI 3.1, hosted MCP, Claude plugin with skills | **REST + OpenAPI + MCP (remote & stdio) + TS client + webhooks + Claude Code plugin with skills** |

“SpriteKiln” has no official product site; the closest project is the open-source ComfyUI pack
`brunocpf/spritekiln`. Another unrelated `spritekiln` (procedural 3D-to-sprite renderer, MCP, engine exports) also exists.
The SpriteCook column reflects its pages on 2026-12-21; the other columns the 2026-11-23 study.

## Feature matrix

| Feature | PixelLab | Retro Diffusion | SpriteKiln | Sprixy |
| --- | --- | --- | --- | --- |
| Text → sprite, style presets | ✓ | ✓ (80–100 styles) | ✓ (37 presets) | ✓ kinds + per-project art direction |
| True pixel grid / palette lock | ✓ | ✓ (“true grid”) | ✓ | ✓ deterministic engine (free) |
| Style references | ✓ | ✓ (up to 9) | ✓ | ✓ (up to 4, edit models) |
| 4 / 8 directions | ✓ | ✓ (8) | ✓ | ✓ (west views mirrored for free) |
| Animation from one image | ✓ (text, skeleton) | ✓ (presets 4–16 frames) | ✓ (Wan 2.2) | ✓ video (Wan) or sprite-sheet method, palette-locked |
| Skeleton / keypoint animation | ✓ | — | rig parts | — (roadmap) |
| Wang autotile tilesets | ✓ (16-tile corner, lower/upper) | ✓ (inside/outside) | ✓ (wang16, blob47) | ✓ 16-tile corner and dual-grid sets from 2 textures (free) + Godot terrains + Tiled wangsets |
| Blob-47 / hex / isometric tiles | ✓ (Tiles Pro) | ✓ | blob47 | ✓ blob-47, platformer and isometric (free); hex: roadmap |
| Inpainting / region edit | ✓ | ✓ | ✓ | ✓ selection-based AI edit (pixels outside untouched) |
| Background removal | ✓ | ✓ | — | ✓ free flood/key-color + BiRefNet |
| Palette tools (reduce, convert, Lospec) | ✓ | ✓ | ✓ | ✓ 9 presets, extraction, .hex/.gpl import, dithering |
| Custom style training | — | ✓ “My Styles” | — | ✓ LoRA training (fal.ai) + export for external training |
| In-app pixel editor | ✓ (Pixelorama) | — | — | ✓ layered editor with frames & onion skin |
| Aseprite integration | extension | extension | Aseprite JSON | ✓ native `.aseprite` export (layers kept) |
| Engine exports | Godot tileset layout | — | Godot / Unity / Unreal normal maps | ✓ Godot (SpriteFrames, TileSet + terrains), Unity (.meta), Phaser, Tiled, GameMaker (strip images) |
| Normal maps | ✓ | — | ✓ | — (roadmap) |
| Cost before each call | per-call price list | `check_cost` | n/a | ✓ live estimates + budgets / limits (HTTP 402) |

## SpriteCook (checked 2026-12-21)

SpriteCook is a hosted service that generates and animates 2D game art, in pixel art or detailed 2D, from a web app, a
REST API and a hosted MCP server. Credits are shown before each generation (about 8–12 for an image, 20–26 for an
animation). Free-plan generations are public; engine files (Unity, Godot, Phaser, Roblox packages and atlases) need a
paid plan. Its privacy policy (effective 2026-11-17) names OpenAI, Google Gemini and xAI as model providers; we found no
training opt-out in it.

| Feature | SpriteCook | Sprixy |
| --- | --- | --- |
| Characters | ✓ side, top-down with 4 directions, isometric | ✓ height, camera angle, perspective and proportions; 4 or 8 directions |
| Move set in one workflow | ✓ idle, walk, run, attack + custom moves | ✓ animation series (actions × directions, editable presets, shared canvas, retry of failures) |
| New look on existing animations | not found | ✓ repaint with alpha mask reapplied, palette lock, preview, silhouette changes refused |
| Tilesets | ✓ 15-piece dual-grid, 47-piece blob from a 17-piece base (paid), platformer, isometric 2:1 | ✓ wang16, dual-grid, blob-47, platformer, isometric, free and deterministic from 2 textures |
| Tileset exports | Godot `.tres` (terrains; isometric atlas-only), Unity `.unitypackage`, Tiled `.tsx` | Godot `.tres` + terrains (+ dual-grid script), Tiled `.tsx`, Unity, GameMaker |
| UI kits | ✓ buttons, panels, icons, frames, bars | ✓ brief → mockups → component sheet → editable parts with states and 9-slice → Godot, Unity, GameMaker, JSON |
| Presets / consistency | ✓ private presets, saved theme (palette, mood), reference asset | ✓ per-project art direction, generation presets, references |
| Agents | ✓ hosted MCP, Claude plugin with skills (browser sign-in), Codex and other agents | ✓ MCP (remote or local), Claude Code plugin with skills (your server, your token) |
| Local files from an agent | upload through MCP (skill) | ✓ path (local server) or one-time upload link + `curl` (remote server), retouch re-import keeps frames |
| Self-hosting, own keys | — | ✓ |

## What Sprixy took from the study

- **Lower/upper terrain wording and the 16-tile corner set** — the de-facto standard (PixelLab, Godot “Match Corners”,
  Tiled corner wangsets). Implemented as a free deterministic generator.
- **Region edit / inpainting** — every competitor has it; implemented with a strict “nothing outside the selection
  changes” guarantee and palette lock.
- **Aseprite** — the common artist tool; covered with a native file export instead of a plugin.
- **Cost transparency** — Retro Diffusion’s free cost check validated Sprixy’s estimate endpoint, extended with budgets.
- **From SpriteCook (ideas only)** — a whole move set in one request (Sprixy's animation series), UI kits as a product
  feature, the dual-grid and blob-47 layouts, and a Claude plugin that pairs the MCP server with short workflow skills.
  Sprixy wrote its own versions: free deterministic tilesets, 9-slice editing, and skills that run against your server.

## Gaps worth closing next (see roadmap)

1. Skeleton / keypoint-driven animation (PixelLab’s differentiator).
2. Hex tiles (blob-47, platformer and isometric sets are done).
3. Normal maps for 2D lighting (Godot, Unity URP 2D).
4. Engine packages beyond files: a Unity package with ready tiles, GameMaker project files.

## Sources

- PixelLab: https://www.pixellab.ai/ · https://www.pixellab.ai/docs · https://www.pixellab.ai/docs/tools/create-tileset · https://www.pixellab.ai/pixellab-api · https://www.pixellab.ai/mcp
- Retro Diffusion: https://www.retrodiffusion.ai/ · https://www.retrodiffusion.ai/pricing · https://www.retrodiffusion.ai/styles/ · https://retrodiffusion.ai/app/guide/api · https://github.com/Retro-Diffusion/retro-diffusion-mcp
- SpriteKiln: https://github.com/brunocpf/spritekiln · https://github.com/LucasJRamos/spritekiln
- SpriteCook (read 2026-12-21): https://www.spritecook.ai/ · https://www.spritecook.ai/pricing · https://www.spritecook.ai/ai-tileset-generator · https://www.spritecook.ai/pixel-art-api · https://www.spritecook.ai/claude · https://www.spritecook.ai/works-with · https://www.spritecook.ai/privacy
