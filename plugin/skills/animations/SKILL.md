---
name: animations
description: Animate Sprixy sprites - single animations, a series of actions x directions on a shared canvas, retrying failures, and new looks (outfit, colors, material) on existing animations. Use when the user wants walk/idle/attack cycles, a full move set or a recolored animation.
---

# Animations

Start from a finished sprite id (see the `sprites` skill). Get its directions first if the game needs them.

## One animation

`sprixy_animate_asset` with an `action` ("walk cycle", "idle breathing", "sword slash"):
- `method: "frames"` — pixel-art animation model (Pixel Engine); add `endAssetId` for an end pose (in-betweens).
- `method: "video"` — image-to-video model, frames extracted and pixelized.
- `method: "sheet"` — an edit model draws the sheet.
- `method: "charsheet"` — one call: 4 directions with walk, attack and hurt frames.

## A move set (preferred for several actions)

1. `sprixy_list_animation_presets` (idle, walk, run, attack, jump, hurt, death, plus the user's own).
2. `sprixy_estimate_series` with the character, its `directions` map and the `actions`; tell the user the total.
3. `sprixy_animate_series`. Every animation shares one canvas and one ground line, so they swap in game without jitter.
4. `sprixy_get_series` for progress; `sprixy_retry_series` runs only the failed ones again.

## New look on existing animations

`sprixy_reskin_asset` ("red plate armor", "made of ice"): poses, frames and timing stay; `consistency: "strict"` gives the same colors on every frame. Silhouette changes (wings, tail, bigger weapon) are refused: generate a new character instead. The result is a draft to accept or discard.

Fix a single frame by hand: export it, retouch, re-import with `sprixy_create_upload_link` + `assetId` (frames are kept).
