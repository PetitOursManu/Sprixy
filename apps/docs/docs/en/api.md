---
title: REST API
description: Every endpoint, authentication, job specs, webhooks and the free processing tools — for Mocky, Muse or any client.
audience: [dev]
---

The full, always up-to-date reference is generated from the server’s schemas: **`/api/docs`** (Swagger UI) and
**`/api/docs/json`** (OpenAPI 3.1).

## Authentication

Create a token in **Settings → API tokens** and send it as a bearer token:

```
Authorization: Bearer spx_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Errors always look like `{ "error": { "code": "…", "message": "…", "details"?: … } }`. Notable codes:
`MISSING_API_KEY` (no provider key configured), `BUDGET_EXCEEDED` (HTTP 402), `PROVIDER_ERROR`, `VALIDATION_ERROR`.

## Typical flow for an external tool (Mocky, Muse…)

```bash
H='Authorization: Bearer spx_…'

# 1. A project carries the art direction
curl -s -X POST $SPRIXY/api/v1/projects -H "$H" -H 'Content-Type: application/json' -d '{
  "name": "Mocky demo",
  "artDirection": { "palette": { "presetId": "endesga-32" }, "spriteSize": { "width": 32, "height": 32 }, "perspective": "side" }
}'

# 2. Estimate (no cost) then start a job
curl -s -X POST $SPRIXY/api/v1/generations/estimate -H "$H" -H 'Content-Type: application/json' \
  -d '{"task":"generate","projectId":"prj_…","kind":"icon","prompt":"a golden key","count":2}'
curl -s -X POST $SPRIXY/api/v1/generations -H "$H" -H 'Content-Type: application/json' \
  -d '{"task":"generate","projectId":"prj_…","kind":"icon","prompt":"a golden key","count":2}'
# → 202 { "id": "gen_…", "status": "queued", "estimatedCost": 0.0105, … }

# 3. Poll until succeeded / failed
curl -s $SPRIXY/api/v1/generations/gen_… -H "$H"
# → { "status": "succeeded", "outputAssetIds": ["ast_…", "ast_…"], "actualCost": 0.0105, … }

# 4. Download in the format you need
curl -s -o key.png      "$SPRIXY/api/v1/assets/ast_…/export?format=png&scale=4" -H "$H"
curl -s -o key_godot.zip "$SPRIXY/api/v1/assets/ast_…/export?format=godot" -H "$H"
```

With the TypeScript client:

```ts
import { SprixyClient } from '@sprixy/client';

const sprixy = new SprixyClient({ baseUrl: process.env.SPRIXY_URL!, token: process.env.SPRIXY_TOKEN! });
const job = await sprixy.run({ task: 'generate', projectId, kind: 'character', prompt: 'a goblin archer', count: 1 });
if (job.status === 'succeeded') {
  const png = await sprixy.download(`/api/v1/assets/${job.outputAssetIds[0]}/export?format=png&scale=4`);
}
```

## Job specs (`POST /api/v1/generations`)

| task | Required | Main options |
| --- | --- | --- |
| `generate` | `projectId`, `kind` (`sprite` `character` `object` `environment` `tileset` `texture` `ui` `icon`), `prompt` | `count` 1–4, `modelId`, `width`/`height` (native px), `referenceAssetIds`, `loras` `[{loraId, scale}]`, `seed`, `postprocess` `{removeBackground: flood\|ai\|none, pixelize, palette: project\|auto\|none, maxColors, dither, outline, cleanup}`, `tags`, `name` |
| `variant` | `assetId`, `prompt` | `count`, `modelId`, `strength` (img2img models), `lockPalette` (default true), `loras`, `seed` |
| `directions` | `assetId` | `directions` 4\|8, `baseDirection` south\|east, `modelId`, `lockPalette` |
| `animate` | `assetId`, `action` (not needed for `charsheet`) | `method` video\|sheet\|charsheet\|frames (`charsheet`: one-call 4-direction walk / attack / hurt sheet, see [Providers](providers.md#character-sheet-method-qwen-image-edit-2511-lora); `frames`: a pixel-art animation model returns the frames, see [Pixel Engine](providers.md#pixel-engine)), `endAssetId` (frames: end pose, in-betweens drawn by a keyframes model), `frames` 2–24, `fps`, `modelId`, `resolution`, `lockPalette` |
| `removeBg` | `assetId` | `modelId` |
| `inpaint` | `assetId`, `prompt`, `rect` `{x,y,w,h}` | `image` (PNG data URI of unsaved pixels), `modelId`, `lockPalette`, `seed` — pixels outside `rect` are never modified |
| `reskin` | `assetId`, `prompt` (new outfit, colors or material) | `consistency` strict\|free, `palette` auto\|project, `modelId`, `seed`. Shape changes are refused (`400 SILHOUETTE_CHANGE`); the result is a **draft** (`draft: true`), hidden from the library and the catalog until `POST /api/v1/assets/:id/accept` (or `DELETE` to discard). `extra` reports `leak`, `holes`, `colorConsistency` |
| `train` | `name`, `datasetId` | `modelId` (trainer), `steps`, `learningRate`, `triggerWord`, `trainingType`, `projectId` |

`generate` also takes **`character`** for `kind: "character"`: `{ height?: 8–256 px or null, cameraAngle?: overhead|high|three-quarter|low, proportions?: chibi|stylized|realistic, perspective? }`, on top of the project's `artDirection.character` defaults. The character is drawn exactly `height` pixels tall; without an explicit `width`/`height` the canvas grows to the next multiple of 8 above `height + 2`.

Every task also accepts **`maxCostUsd`**, the most you accept to pay for the job. A job estimated above it is refused
(`402 BUDGET_EXCEEDED`). When the price is unknown — `POST /api/v1/generations/estimate` then answers
`needsCostCap: true` — the job is refused with `409 COST_UNKNOWN` unless you pass `maxCostUsd`: that ceiling counts
against your budgets and becomes the recorded cost if the provider reports none (`costSource: "ceiling"`).

## Models added by id {#models-added-by-id}

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/providers/:provider/models/search?q=&category=&cursor=` | Search the provider's own catalog (fal.ai: every endpoint); `added` marks yours |
| `POST /api/v1/models/custom` | `{ provider, endpoint, choices? }`: read the model's schema, map its parameters and store it (`201`). `status`: `ready`, or `needs_confirmation` with `choices` to answer. `422 MODEL_INCOMPATIBLE` with the reason when Sprixy cannot use it |
| `GET /api/v1/models/custom?provider=` | Your added models: capabilities, mapping (`usedFields`), pending `choices`, `warnings`, `price` |
| `PATCH /api/v1/models/custom/:id` | `{ name?, choices?: { image?, capability? }, refresh? }`: rename, answer the choices, or read schema and price again |
| `DELETE /api/v1/models/custom/:id` | Remove it (assets made with it are kept) |

Added models are used like any other with `modelId: "fal:custom/<endpoint>"` (URL-encode it in a path), or
`replicate:custom/<owner>/<name>` for Replicate.

## Self-hosted ComfyUI {#comfyui}

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/comfyui/workflows` | Workflows available as models (`comfyui:<id>`), for every account |
| `GET` / `PUT /api/v1/admin/comfyui` | Admin: server URL (`baseUrl`, `null` to disconnect) and optional `authHeader`; checked with `GET /system_stats` before saving |
| `POST /api/v1/admin/comfyui/workflows` | Admin: import `{ name, description, capability: txt2img\|edit\|img2img\|removeBg, workflow (API format), io: { prompt?, negativePrompt?, image?, seed?, width?, height?, strength?, batch?: {node, field}, output: "<node id>" } }`; `422 INVALID_WORKFLOW` lists the problems |
| `GET` / `PUT` / `DELETE /api/v1/admin/comfyui/workflows/:id` | Admin: read (with the JSON), replace, delete |

## Generation presets {#generation-presets}

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/projects/:id/presets` | Presets of a project |
| `POST /api/v1/projects/:id/presets` | `{ name, description?, task: generate\|variant\|directions\|animate, spec }`: the settings are validated against the job schema; per-run fields (`assetId`, `seed`, `maxCostUsd`…) are not stored |
| `GET` / `PUT` / `DELETE /api/v1/presets/:id` | Read, replace, delete |
| `POST /api/v1/presets/:id/estimate` · `POST /api/v1/presets/:id/run` | Estimate or start the job; the body holds the per-run fields (`prompt`, `assetId`, `count`, `maxCostUsd`…), which win over the preset |

## Animation series {#animation-series}

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/animation-presets?projectId=` | Built-in presets (`idle`, `walk`, `run`, `attack`, `jump`, `hurt`, `death`, with your edits) and yours |
| `POST /api/v1/animation-presets` | Create `{ name, action, frames, fps, loop, projectId? }` |
| `PUT` / `DELETE /api/v1/animation-presets/:id` | Edit (a built-in id stores your version) / delete (reverts a built-in) |
| `POST /api/v1/series/estimate` | Cost per animation and total, and which animations are batched |
| `POST /api/v1/series` | `{ assetId, directions?: { south: "ast_…", east: "ast_…" }, actions: [{ presetId? , action?, name?, frames?, fps?, loop? }], method: frames\|video\|sheet, modelId?, lockPalette, sharedCanvas, maxCostUsd? }` → `202` |
| `GET /api/v1/series?projectId=&assetId=` · `GET /api/v1/series/:id` | Status (`running`, `finishing`, `succeeded`, `partial`, `failed`), shared `canvas`, and per animation: status, attempts, cost, output asset |
| `POST /api/v1/series/:id/retry` | Run again only the failed or canceled animations (`{ maxCostUsd? }`) |
| `POST /api/v1/series/:id/cancel` | Cancel the animations still running |

The budget and the daily job limit are checked for the whole series before anything starts (`402`), and an unknown
price needs `maxCostUsd` for the whole series (`409 COST_UNKNOWN`). Each animation is a generation with
`batch_id` = the series id. Pixel Engine v1.1 / Frame Engine animations go out in batches of 2 to 10
(`/animate-batch`: 20 credits for the first job, charged even if it fails, 12 for the others).

## UI kits {#ui-kits}

| Endpoint | Purpose |
| --- | --- |
| `POST /api/v1/ui-kits` | `{ projectId, name, brief, mockups: 0–4, modelId?, maxCostUsd? }`: start a kit and generate mockups (0: start from your own sheet) |
| `GET /api/v1/projects/:id/ui-kits` · `GET /api/v1/ui-kits/:id` | Kits; a kit's `step` (`mockups`, `sheet`, `review`, `final`), mockups, sheet, `parts`, `jobs` |
| `POST /api/v1/ui-kits/:id/mockups` | More mockups `{ count }` |
| `POST /api/v1/ui-kits/:id/choose` | `{ assetId }`: draw the components of this mockup on a sheet (paid), then cut it into parts |
| `POST /api/v1/ui-kits/:id/sheet` | `{ assetId }`: use your own component sheet (free) |
| `POST /api/v1/ui-kits/:id/slice` | Cut the sheet again (`mergeDistance`, `minArea`; discards edits) |
| `PUT /api/v1/ui-kits/:id/parts` | `{ parts: [{ id, name, group, state: normal\|hover\|pressed\|disabled\|null, rect: {x,y,w,h}, slice9: {left,top,right,bottom}\|null }] }`; rectangles must stay in the sheet and borders leave a centre |
| `POST /api/v1/ui-kits/:id/finalize` | Final kit asset (one frame per named part) |
| `GET /api/v1/ui-kits/:id/export?format=json\|godot\|unity\|gamemaker` | ZIP: PNG + manifest + one PNG per part / `StyleBoxTexture` per part + `Theme` / sprite borders in the `.meta` / one sprite per part, button states as `_stripN` frames, Nine Slice guides in the README |
| `POST /api/v1/ui-kits/:id/estimate` | `{ stage: mockups\|sheet, count }` |

## Webhooks

Add `"webhookUrl": "https://…"` to `POST /api/v1/generations` to be called when the job finishes instead of polling.
Sprixy POSTs `{ "event": "generation.finished", "data": <generation> }` with headers `X-Sprixy-Event`,
`X-Sprixy-Timestamp` and `X-Sprixy-Signature: sha256=<hex>` where the signature is
`HMAC_SHA256(secret, timestamp + "." + rawBody)`. Get (or rotate) your secret with `GET /api/v1/webhooks/secret`.
Delivery is retried 4 times with backoff; the outcome is stored on the generation.

```js
// Node verification example
const expected = crypto.createHmac('sha256', SECRET).update(`${req.headers['x-sprixy-timestamp']}.${rawBody}`).digest('hex');
const ok = req.headers['x-sprixy-signature'] === `sha256=${expected}`;
```

## Provider balance

`GET /api/v1/providers/balance` returns the remaining prepaid balance of each provider (`status`: `ok`, `needs_billing_key`,
`unavailable`, `not_configured`, `shared` when the account uses an administrator's key), cached 60 s (`?fresh=true` to refresh) and refreshed after every job. fal.ai only
shows billing to ADMIN-scope keys: store one with `PUT /api/v1/keys/fal/billing {"key": "…"}` — it is checked, encrypted,
and used only to read the balance (`DELETE` removes it). OpenRouter reports account credits or the key's remaining limit.

Providers that bill in credits (Pixel Engine) convert them with your rate: `GET /api/v1/providers/:provider/settings`
and `PUT` with `{ "usdPerCredit": 0.005 }` (`null` = default, 0.01 $). `GET /api/v1/providers` shows it under `credits`.

## Administration {#administration}

Administrator only (`403` otherwise). See [Users and allowances](users.md).

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/admin/users` | Accounts with role, allowance, own keys, spend today and this month, plus totals |
| `POST /api/v1/admin/users` | Create an account: `email`, `name`, `password`, `role`, `monthlyCapUsd`, `dailyCapUsd`, `sharedKeys` |
| `PATCH /api/v1/admin/users/:id` | Change `name`, `role`, `password`, `disabled`, `monthlyCapUsd`, `dailyCapUsd`, `sharedKeys` |
| `DELETE /api/v1/admin/users/:id` | Delete the account and everything it owns (`409` while it has a job running) |

`GET /api/v1/usage` returns the account's allowance under `limits`; a job over it fails with `402 BUDGET_EXCEEDED`.

## Catalog for connected apps

Read-only view of the projects shared with apps (Mocky…), for catalog tokens (`scope: "catalog"`). See
[Use your assets in Mocky](connected-apps.md#the-catalog-api).

## Free endpoints (no AI call)

| Endpoint | Purpose |
| --- | --- |
| `POST /api/v1/tools/process` | Stateless: `{ image: https URL or data URI, steps: [...] }` → PNG data URI. Ideal to convert any picture to pixel art. |
| `POST /api/v1/tools/detect-grid` | Detect the pseudo-pixel grid of an upscaled image. |
| `POST /api/v1/assets/import` | Import from URL / data URI with an optional pipeline. |
| `POST /api/v1/uploads` · `PUT /api/v1/uploads/:token` | [Upload link](#upload-links) for local files. |
| `POST /api/v1/assets/:id/process` | Pipeline on an asset: `preview`, `replace`, or `new` (variant). |
| `POST /api/v1/assets/:id/slice` | Spritesheet slicing (grid / auto) + frame alignment. |
| `POST /api/v1/animations` | Build an animation from several assets. |
| `POST /api/v1/tilesets` | Tileset from two texture assets: `type` wang16\|dualgrid\|blob47\|platform\|isometric, `lowerAssetId`, `upperAssetId`, `lowerName`, `upperName`, `tileSize`, `seed`, `roughness`, `edge`; `preview: true` returns a data URI and the tile mapping (`terrain`). The asset's `meta.terrain` drives the Godot and Tiled exports. `POST /api/v1/tilesets/wang` is the same with `type: wang16`. |
| `GET /api/v1/datasets/:id/export` | Dataset ZIP for external LoRA training (images + captions + metadata.jsonl). |
| `POST /api/v1/assets/batch` | Batch tag / favorite / move / collection / delete / process. |
| `GET /api/v1/meta` | Processing ops with parameters, palette presets, kinds, export formats. |

Pipeline steps are `{ "op": "...", ...params }`, e.g.

```json
[
  { "op": "removeBackground", "tolerance": 14 },
  { "op": "pixelize", "width": 48, "height": 48 },
  { "op": "applyPalette", "presetId": "db32", "dither": "bayer4", "ditherStrength": 0.5 },
  { "op": "removeOrphans" },
  { "op": "outline", "color": "#1a1c2c" }
]
```

## Export formats (`GET /api/v1/assets/:id/export?format=…&scale=…`)

`png`, `gif`, `webp`, `aseprite` (layers kept when edited in Sprixy), `json` (atlas), `spritesheet` (zip: PNG + JSON atlas), `zip` (everything + frames),
`godot` (PNG + `.import` + SpriteFrames or TileSet `.tres`), `unity` (PNG + `.meta` with sprite rects, Point filter),
`phaser` (PNG + atlas JSON + animations JSON + loader snippet), `gamemaker` (a horizontal strip `spr_<name>_stripN.png`
that the GameMaker IDE splits into N frames on import, or a tile set PNG with an empty first row, plus a README with the
frame speed, origin and auto tile neighbours). `POST /api/v1/exports` exports many assets at once.

## Upload links {#upload-links}

An agent connected to a remote Sprixy (MCP over HTTP) cannot read the user's disk. An upload link takes the raw bytes
of an image from a plain `curl`, without the API token:

| Endpoint | Purpose |
| --- | --- |
| `POST /api/v1/uploads` | `{ projectId, name?, kind?, pipeline? }` creates an asset; `{ assetId, asNew?, name? }` replaces its pixels (a retouch keeps the frames: same size required when the asset has frames) or, with `asNew`, saves it as a variant. Returns `url`, `expiresAt` and ready-to-run `curl` / `powershell` commands. |
| `PUT /api/v1/uploads/:token` | The image file as the raw body (`Content-Type: application/octet-stream`, PNG, WebP, JPEG or GIF, 30 MB max). Returns the asset. |

A link works once and for 15 minutes; a refused image (wrong size, not an image) leaves it usable. Errors:
`UPLOAD_USED` (409), `UPLOAD_EXPIRED` (410), `UPLOAD_NOT_FOUND` (404). Links use `SPRIXY_PUBLIC_URL` when it is set,
otherwise the address the request came to.

```bash
curl -sS -X PUT -H "Content-Type: application/octet-stream" --data-binary @hero_walk.png "https://sprixy.example.com/api/v1/uploads/upl_…"
```

## Independence

Sprixy has no dependency on Mocky or Muse. They integrate through this public API like any other client; any
software able to send HTTP requests can use Sprixy as its asset generation backend.
