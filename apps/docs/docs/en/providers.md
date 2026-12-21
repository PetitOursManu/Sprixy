---
title: Providers, models & pricing
description: fal.ai, OpenRouter, Pixel Engine, Replicate and self-hosted ComfyUI, the model catalogue, real-run comparisons, LoRAs and the balance in the top bar.
audience: [admin]
---

Sprixy is **BYOK**: each user stores their own provider keys (Settings → Provider keys). Keys are validated against
the provider, encrypted with AES-256-GCM and never returned to the browser. Generation is billed by the provider on
the user’s own account; Sprixy records estimated and actual costs per job and enforces budgets.

## fal.ai

Queue REST API (`https://queue.fal.run/{endpoint}`), `Authorization: Key …`. Input images are uploaded to fal storage
(fallback: data URIs). Status and result URLs returned by the submit call are stored so jobs can resume after a restart.
Unit prices are refreshed from fal’s Platform API (`GET https://api.fal.ai/v1/models/pricing`) when a key is
available; otherwise the list prices below are used (marked “list price” in the UI).

| Sprixy id | Endpoint(s) | Capabilities | List price |
| --- | --- | --- | --- |
| `fal:z-image-turbo` | `fal-ai/z-image/turbo`, `…/lora` | txt2img, up to 3 LoRAs | $0.005/MP, LoRA $0.0085/MP |
| `fal:z-image-turbo-i2i` | `fal-ai/z-image/turbo/image-to-image`, `…/lora` | img2img (variants) | $0.005/MP, LoRA $0.0085/MP |
| `fal:flux2-klein-4b` | `fal-ai/flux-2/klein/4b`, `/lora`, `/edit`, `/edit/lora` | txt2img, multi-reference edit | $0.005/MP (edit $0.01/MP) |
| `fal:flux2-klein-9b` | `fal-ai/flux-2/klein/9b`, `/lora`, `/edit`, `/edit/lora` | txt2img, edit, directions | $0.006/MP (edit $0.011/MP in+out) |
| `fal:flux2-dev` | `fal-ai/flux-2`, `/lora`, `/edit`, `/lora/edit` | 32B: txt2img, edit, FLUX.2 dev LoRAs | $0.012/MP, LoRA $0.021/MP |
| `fal:flux2-pro` | `fal-ai/flux-2-pro`, `/edit` | txt2img, edit (no LoRA, one image per call) | $0.03/MP processed |
| `fal:qwen-image-2512` | `fal-ai/qwen-image-2512`, `/lora` | 20B txt2img, Qwen-Image LoRAs | $0.02/MP, LoRA $0.035/MP |
| `fal:qwen-image-edit-2511` | `fal-ai/qwen-image-edit-2511`, `/lora` | 20B edit, character sheets | $0.03/MP, LoRA $0.035/MP |
| `fal:flux1-dev-lora` | `fal-ai/flux-lora` | txt2img with FLUX.1 LoRAs | ≈ $0.035/MP |
| `fal:wan-2.2-i2v` | `fal-ai/wan/v2.2-a14b/image-to-video` | animation (frames & fps control) | $0.04–0.08/s (16 fps billing) |
| `fal:wan-2.6-i2v` | `wan/v2.6/image-to-video` | animation (5 s clips) | $0.10–0.15/s |
| `fal:birefnet-v2` | `fal-ai/birefnet/v2` | AI background removal | from pricing API |
| `fal:z-image-trainer` | `fal-ai/z-image-trainer` | LoRA training (z-image family) | $2.26 / 1000 steps |
| `fal:flux2-klein-9b-trainer` | `fal-ai/flux-2-klein-9b-base-trainer` | LoRA training (flux2-klein-9b) | $4.30 / 1000 steps |
| `fal:flux1-fast-trainer` | `fal-ai/flux-lora-fast-training` | LoRA training (flux1) | ≈ $2 / run |

Prices change: always rely on the in-app estimate (which shows whether it comes from the live pricing API) and on your
fal dashboard.

### Any fal.ai model, added by its id {#any-fal-ai-model}

Beyond this list, **Models** (sidebar) adds any fal.ai endpoint: search fal’s catalog (free, `GET https://api.fal.ai/v1/models`)
or paste an id such as `fal-ai/nano-banana/edit`. Sprixy then reads the model’s OpenAPI schema
(`expand=openapi-3.0`) and works out:

- **what it can do**: `txt2img` (prompt, no image input), `edit` (a list of reference images, or one image without a
  `strength`), `img2img` (one image and a `strength`), `animate` (image in, video out) or `removeBg` (image in, image
  out, no prompt);
- **where each parameter goes**: `image_url` or `image_urls`, `image_size` (object or preset), `width`/`height` or
  `aspect_ratio`, `num_images`, `num_frames`, `frames_per_second`, `resolution`, `seed`, `strength`, `negative_prompt`,
  `output_format` (PNG requested when offered). Fields Sprixy does not fill keep the model’s defaults.

When something is ambiguous — several inputs accept an image, or an image-only model may not be a background
remover — the model waits in **needs confirmation** until you choose. A model Sprixy cannot use is refused with the
reason and is not stored: text-to-video, audio or 3D outputs, a required input Sprixy cannot provide (a mask, a
video…), training endpoints. LoRAs are not sent to added models (Sprixy cannot tell which LoRA family they belong to).

Added models are stored per account, appear in every model picker (marked *added*) and in `sprixy_list_models`, and
their id is `fal:custom/<endpoint>`.

**Price.** Sprixy reads the unit price from `GET /v1/models/pricing` (with your key). Per image, per megapixel, per
video and per second of video are computed directly; other units (GPU seconds…) are priced per run with fal’s
estimate API (`POST /v1/models/pricing/estimate`, never billed). When no price can be computed, the price is shown as
**unknown** and a job only starts with a maximum you accept to pay (`maxCostUsd`): that ceiling counts against your
budgets and is recorded as the cost (fal does not report the real cost of a run).

**Security.** Ids are checked against a strict format before any request, base URLs are fixed, and the status, result
and cancel URLs fal returns are only followed on fal’s queue hosts. You never give Sprixy a URL to call.

### Balance in the top bar

Sprixy shows the remaining fal.ai credit in its top bar (orange under $1). fal.ai only exposes billing to **ADMIN**-scope
keys, so a regular API key shows “add a billing key”: create an ADMIN key in the fal.ai dashboard and paste it under
**Settings → Provider keys → Balance**. It is stored encrypted and used only to read the balance, never to run jobs.

## OpenRouter

Image-capable models are discovered dynamically (`GET /api/v1/models?output_modalities=image`, cached 1 h) and appear
in model pickers once an OpenRouter key is configured: Google Gemini image models, OpenAI GPT-image, FLUX.2,
Seedream, Qwen-Image, Recraft, Grok… Models accepting image input get the `edit` capability (variants, directions,
references, sprite-sheet animations).

Calls use the Images API (`POST /api/v1/images`) with a fallback to chat completions with `modalities: ["image","text"]`.
The **exact cost** returned by OpenRouter (`usage.cost`) is recorded; pre-run estimates are approximations
(≈ 1290 output tokens per image).
A model without a published price asks for a maximum before it runs (see *Price* above), then records the exact cost
OpenRouter reports.

## Pixel Engine {#pixel-engine}

[Pixel Engine](https://pixelengine.ai/docs/api-reference) animates pixel art and draws native pixel-art images. Paste
an API key (`pe_sk_…`) under **Settings → Provider keys**; it is checked with `GET /balance`.

| Sprixy id | Pixel Engine | Use | Credits |
| --- | --- | --- | --- |
| `pixelengine:pixel-engine-v1.1` | `/animate`, `pixel-engine-v1.1` | animation at the sprite's own size, 2–16 frames (even), PNG up to 256 px | 20 |
| `pixelengine:pixel-engine-v1.5` | `/animate`, `pixel-engine-v1.5`, `render_mode: pixel` | newest animation model, 3–16 frames, up to 320 px | 26 |
| `pixelengine:frame-engine-v1.1` | `/animate`, `frame-engine-v1.1` | general animation (frames 640 px, re-pixelized by Sprixy), 2–24 frames (even), input 256–2048 px | 20 |
| `pixelengine:keyframes` | `/keyframes`, pixel mode | in-between frames from a start pose to an end pose, 3–20 frames | 24 |
| `pixelengine:pe-image-v1` | `/generate-image`, `pe_image_v1` | native pixel-art image, 16–128 px, background removed | 6 |
| `pixelengine:remove-background` | `/remove-background` | background removal | 2 |

**How Sprixy calls it.** Animations use the **Frames** method (`method: "frames"`): the sprite is sent at its own pixel
size on a canvas 1.5× larger (room to move, aspect ratio kept between 1:2 and 2:1), Pixel Engine returns a sprite
sheet with its background removed, and Sprixy slices it, locks every frame to the sprite's palette and crops the
frames to a common box. Frame Engine gets an integer upscale instead and its frames are pixelized back. With an end
pose (`endAssetId`), the keyframes model draws the frames in between. `pe_image_v1` is asked for the target size
itself instead of a large picture.

- **Training opt-out**: every request sends `training_opt_out: true`.
- **No double billing**: each request carries an `Idempotency-Key` that Sprixy saves before sending it. A retry, or a
  resume after a restart, replays the same job; Pixel Engine does not charge twice.
- **Results** are signed URLs valid one hour: Sprixy downloads them as soon as the job succeeds. Jobs are polled every
  3 s and can be cancelled (`POST /cancel`).
- **Credits**: Pixel Engine bills in credits (about 100 purchased credits or 200 monthly credits per dollar). Sprixy
  converts them with a rate you set under **Settings → Provider keys → Pixel Engine** (default **0.01 $ per credit**,
  the price of purchased credits, a cautious value). Estimates, budgets, recorded costs and the balance in the top bar
  use it; the credits charged by Pixel Engine are recorded after each job. `GET`/`PUT /api/v1/providers/pixelengine/settings`
  `{ "usdPerCredit": 0.005 }` reads and changes it.

[Animation series](guide.md#animation-series) send Pixel Engine v1.1 and Frame Engine animations in batches of 2 to 10
with `/animate-batch` (20 credits for the first job, charged even if it fails, then 12 per job, instead of 20 each);
batched frames come on a magenta matte that Sprixy removes. Not used: `/pixelate` (Sprixy's own engine does it for
free) and `/enhance-prompt`.

## Replicate {#replicate}

Paste a Replicate API token under **Settings → Provider keys** (checked with `GET /v1/hardware`). Then add any public
model by its `owner/name` on the **Models** page (search uses Replicate's `GET /v1/search`). Sprixy reads the latest
version's schema (`openapi_schema.components.schemas.Input` and `Output`) and maps the parameters exactly like an added
fal.ai model (see [above](#any-fal-ai-model)); added Replicate models get the id `replicate:custom/<owner>/<name>`.

- Community models run with `POST /v1/predictions` and their version (`owner/name:<version id>`, captured when you add
  or refresh the model); official models with `POST /v1/models/{owner}/{name}/predictions`.
- Every prediction is sent with `Cancel-After: 15m`, polled, and its files are downloaded as soon as it succeeds
  (Replicate deletes API outputs after an hour). Input images are sent as data URLs (1 MB max).
- **Price**: Replicate bills compute time and its API publishes no price, so every run needs a maximum you accept to
  pay (`maxCostUsd`), recorded as its cost. Check your Replicate dashboard for the real amount.

## ComfyUI (self-hosted) {#comfyui}

An administrator connects a ComfyUI server under **Settings → ComfyUI** (the address is checked with
`GET /system_stats`; an optional `Authorization` header for a protected reverse proxy is stored encrypted). Only
administrators can set the address; redirects are never followed.

Each workflow is imported in ComfyUI's **API format** (Workflow → Export (API)) with its task (text to image, edit,
image to image, background removal) and a declaration of which node fields receive the prompt, negative prompt, input
image (a `LoadImage` node), seed, width, height, strength and images per run, and which node saves the result
(`SaveImage`). Sprixy checks that every declared node and field exists. Each workflow then appears as a model
(`comfyui:<id>`) for every account; runs cost nothing at a provider.

A run uploads the input image (`POST /upload/image`), queues the workflow (`POST /prompt`), polls
`GET /history/{prompt_id}` and downloads the images of the result node (`GET /view`). Canceling removes the prompt from
the queue and interrupts it (`POST /queue`, `POST /interrupt`).

## Together AI {#together-ai}

Not supported: Together's documentation states that its serverless inference no longer offers image generation models
(image models are only available in dedicated containers sold separately). Sprixy will add it if a documented
serverless image API comes back.

## LoRA families

A LoRA only works with the base model it was trained for. Sprixy tags every LoRA with a family and silently skips
(with a visible warning) LoRAs that don’t match the selected model.

| Family | Models | Trainer |
| --- | --- | --- |
| `z-image` | Z-Image Turbo (txt2img, img2img) | `fal:z-image-trainer` |
| `flux2-klein-4b` | FLUX.2 klein 4B | — (import) |
| `flux2-klein-9b` | FLUX.2 klein 9B | `fal:flux2-klein-9b-trainer` |
| `flux2-dev` | FLUX.2 dev (32B) | — (import) |
| `qwen-image` | Qwen Image 2512 (20B) | — (import) |
| `qwen-image-edit-2511` | Qwen Image Edit 2511 (20B) | — (import) |
| `flux1` | FLUX.1 dev | `fal:flux1-fast-trainer` |

Preset community LoRAs (Hugging Face): `tarn59/pixel_art_style_lora_z_image_turbo`,
`reverentelusarca/elusarca-pixel-art-style-lora-zimage-turbo`, `limbicnation/pixel-art-lora`,
`artificialguybr/PIXELART-REDMOND-ZIMAGETURBO`, `artificialguybr/PIXELART-REDMOND-FLUXKLEIN9B` and the
`svntax-dev/pixel_spritesheet_4walk_combat_32x48_v1` sprite-sheet LoRA (see *Character sheet method*). Check each license.

Real-run observation (Z-Image + `tarn59`, same seed): the LoRA adds detail to the raw image, which makes 32×32
sprites *less* readable than without it. Community pixel-art LoRAs pay off at 64 px and above, or at a lower scale
(≈ 0.6).

Training requires a dataset whose images are all confirmed as owned/authorized. Pixel art is upscaled with
nearest-neighbour before upload so trainers see crisp pixels. The cost estimate must be accepted before training starts.

### Training outside Sprixy (free / own GPU)

LoRA training needs a GPU with roughly 16–24 GB of VRAM for current base models, so Sprixy (which requires no GPU)
does not train locally. Instead, **Datasets → Export for external training** (`GET /api/v1/datasets/:id/export`)
downloads the dataset in the universal layout (nearest-neighbour upscaled images + same-name `.txt` captions +
`metadata.jsonl` + README). Train it with ai-toolkit, kohya-ss, OneTrainer, Civitai or any trainer — on your own
GPU or free notebook GPU time — then use **LoRAs → Import LoRA** with the matching family.

## Model comparison (real runs, 2026-11-23)

Same prompts and seeds, Sprixy art direction (32×32, top-down, Endesga 32), default post-processing. The 64×64 row
is a free re-conversion of the same AI image.

![Model comparison](../assets/model-comparison.jpg)

| Model | Cost / image | Result |
| --- | --- | --- |
| Z-Image Turbo | ~$0.005 | Cleanest sprites: flat shading, chibi proportions, respects the flat key background. Best at 16–32 px. **Default.** |
| FLUX.2 klein 9B | ~$0.006 | More detail and more natural proportions, still clean and isolated. Best at 48–64 px, and for edits / references. |
| FLUX.1 dev | ~$0.037 | Painterly, not pixel art; ignores “no shadow / flat background” (cast shadows, extra props, tinted background); poor after downscaling. |
| FLUX.1 dev + pixel LoRA (`UmeAiRT/FLUX.1-dev-LoRA-Modern_Pixel_art`, MIT) | ~$0.037 | Pixel-art look in the raw image, but the same composition issues; the weakest sprites. |

Conclusion: FLUX.1 dev (2024) is ~7× more expensive and worse for game sprites than the newer models. It is mainly
useful for reusing an existing FLUX.1 LoRA from Civitai / Hugging Face.

### Larger models

![Larger models](../assets/model-comparison-large.jpg)

| Model | Size | Cost / image | Result |
| --- | --- | --- | --- |
| FLUX.2 dev | 32B | ~$0.013 | Clean and well isolated, very close to klein 9B; tends to draw the subject small (Sprixy crops it). Takes FLUX.2 dev LoRAs. |
| Qwen Image 2512 | 20B | ~$0.021 | The most detailed pixel art, but 3/4 perspective and fine detail get muddy at 32 px — good at 64 px+. Takes Qwen-Image LoRAs. |
| FLUX.2 pro | — | ~$0.032 | Realistic proportions, tinted background and drop shadow; no LoRAs. Not worth 6× the price for sprites. |

Bigger is not better for small sprites: the extra detail is thrown away when the image is reduced to 32×32. Keep
Z-Image Turbo / klein 9B for 16–32 px, and try Qwen Image 2512 or FLUX.2 dev for 64 px+, busy scenes, or prompts
that cheaper models misread.

## Character sheet method (Qwen Image Edit 2511 + LoRA)

`POST /api/v1/generations` with `{ "task": "animate", "assetId": "…", "method": "charsheet" }` sends the character to
Qwen Image Edit 2511 with the [`svntax-dev/pixel_spritesheet_4walk_combat_32x48_v1`](https://huggingface.co/svntax-dev/pixel_spritesheet_4walk_combat_32x48_v1)
LoRA (Apache-2.0), using the prompt wording it was trained on. One call (~$0.021) returns a 6×4 sheet of 32×48 frames:
for each direction (south, west, east, north) 3 walk frames, 2 attack frames and 1 hurt frame. Sprixy removes the
background, snaps it to the 32×48 grid, applies the palette and creates:

- a `spritesheet` asset with 24 named frames (`walk_south_0`…, `attack_east_1`, `hurt_north`), exportable to
  Godot / Unity / Phaser / Aseprite like any sheet;
- one looping `walk <direction>` animation per direction.

![Character sheet](../assets/character-sheet.jpg)

The frame size is fixed by the LoRA (32×48). The character keeps its look and colors, but small props (like the
hammer above) are often only drawn in the attack frames.

## Adding a provider

1. Add its id to `PROVIDER_IDS` in `apps/server/src/providers/types.ts`. This list is the only one: the API enums
   derive from it and the web app reads the providers from `GET /api/v1/providers`.
2. Create `apps/server/src/providers/<name>.ts` implementing `ProviderAdapter`: `validateKey`, `listModels`,
   `estimate`, `run`, the texts shown in Settings (`description`, optional `keyHint` and `billingKeyHelp`), and
   optionally `resume` (continue a submitted request after a restart without paying twice), `cancel` (stop it
   upstream) and `getBalance`.
3. Map Sprixy tasks (`txt2img`, `edit`, `img2img`, `animate`, `removeBg`, `train`) to the provider’s API and return
   `TaskResult` (`images[]` as URLs or buffers, `video`, `lora`, optional real `cost`). Call `ctx.onSubmitted(handle)`
   as soon as the provider accepts a request: the handle (request id, URLs, and any adapter data in `extra`, such as
   an idempotency key) is stored with the generation and given back to `resume` and `cancel`.
4. Register it in `providers/registry.ts` (the compiler refuses a provider id without an adapter).
5. Test it against a simulated provider over HTTP: `apps/server/test/helpers/providerHttp.ts` sends the adapter’s
   requests for the provider’s fixed hosts to a local server during tests, so base URLs stay constants in production.

Everything else — jobs, budgets, cost display, UI pickers, REST and MCP — works unchanged.
