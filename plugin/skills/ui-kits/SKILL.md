---
name: ui-kits
description: Make a game UI kit with Sprixy - brief, screen mockups, component sheet, sliced parts with names, groups, button states and 9-slice borders, then Godot, Unity, GameMaker or JSON exports. Use when the user wants buttons, panels, bars, frames or a HUD for a game.
---

# UI kits

## From a brief (paid)

1. `sprixy_ui_kit_create` with `name`, `brief` (what the screens are for and the look: "fantasy RPG inventory, carved wood and gold") and `mockups: 2`. Estimate first; the project's palette applies.
2. Show the mockups; the user picks one. `sprixy_ui_kit_choose` with its `assetId`: an edit model draws its components on one sheet, which Sprixy cuts into parts.

## From the user's own sheet (free)

Import the sheet (transparent background) with `sprixy_import_image` or an upload link, start a kit with `mockups: 0`, then `sprixy_ui_kit_use_sheet`.

## Review

`sprixy_ui_kit_get` lists the parts with a rectangle, a guessed `group` (button, panel, bar, icon…), a `state` (normal, hover, pressed, disabled) and 9-slice borders. Rename them clearly ("play button", "inventory panel"), fix groups and states, and send the whole list with `sprixy_ui_kit_update_parts`. Borders must leave a centre. The web wizard has a visual editor for rectangles and borders, with a stretched preview: suggest it for fine work.

## Finish

`sprixy_ui_kit_finalize`, then `sprixy_ui_kit_export`:
- `godot` — a StyleBoxTexture per part and a Theme for button states and panels;
- `unity` — sprite borders for Image Type Sliced;
- `gamemaker` — one sprite per part, button states as frames, Nine Slice guides in the README;
- `json` — sheet, one PNG per part and a manifest.
