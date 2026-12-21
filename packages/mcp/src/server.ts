import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SprixyClient, SprixyError, type Asset, type Generation, type AnimationSeries, type UiKit } from '@sprixy/client';

export interface SprixyMcpOptions {
  /** Allow tools to write exported files to the local disk (stdio mode only). */
  allowFileWrite?: boolean;
  writeFile?: (path: string, data: Uint8Array) => Promise<string>;
  /** Read a local file (stdio mode only): lets tools take `path` for images on the user's disk. */
  readFile?: (path: string) => Promise<Uint8Array>;
  version?: string;
}

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string } | { type: 'resource'; resource: { uri: string; blob: string; mimeType: string } };

const text = (t: string): Content => ({ type: 'text', text: t });
const json = (v: unknown): Content => text(JSON.stringify(v, null, 2));

function b64(data: Uint8Array): string {
  return Buffer.from(data).toString('base64');
}

const KINDS = ['sprite', 'character', 'object', 'environment', 'tileset', 'texture', 'ui', 'icon'] as const;
const DITHER = ['none', 'floyd-steinberg', 'atkinson', 'bayer2', 'bayer4', 'bayer8'] as const;

const postprocess = z.object({
  removeBackground: z.enum(['flood', 'ai', 'none']).optional().describe("'flood' = free deterministic removal (default), 'ai' = BiRefNet (paid), 'none'"),
  pixelize: z.boolean().optional().describe('Snap to a true pixel grid at the native resolution (default true)'),
  palette: z.enum(['project', 'auto', 'none']).optional().describe("'project' = enforce the project palette (default)"),
  maxColors: z.number().int().min(2).max(256).optional(),
  outline: z.boolean().optional(),
  dither: z.enum(DITHER).optional(),
}).optional();

/** Paid tools accept a cost ceiling: required for unknown prices, and refuses a job estimated above it. */
const maxCostUsd = z.number().positive().optional().describe('Most you accept to pay for this job (USD). Required when sprixy_estimate_cost returns needsCostCap: true (unknown price); the job is refused if its estimate is higher.');

const stepSchema = z.record(z.string(), z.unknown()).describe('A processing step: { "op": "<op>", ...params }. Call sprixy_get_capabilities for the list of ops.');

export function createSprixyMcpServer(client: SprixyClient, opts: SprixyMcpOptions = {}): McpServer {
  const server = new McpServer(
    { name: 'sprixy', version: opts.version ?? '0.1.0' },
    {
      instructions:
        'Sprixy generates and processes 2D game assets (pixel art sprites, characters, tilesets, animations). ' +
        'Typical flow: sprixy_list_projects → sprixy_get_project (art direction keeps assets coherent) → sprixy_estimate_cost → sprixy_generate_asset → ' +
        'sprixy_create_variant / sprixy_generate_directions / sprixy_animate_asset → sprixy_export_asset. ' +
        'AI tools cost money on the user\'s own provider keys: estimate first when generating many assets. Processing tools (sprixy_process_asset, sprixy_slice_spritesheet) are free.',
    },
  );

  async function previews(assets: Asset[], max = 4): Promise<Content[]> {
    const out: Content[] = [];
    for (const a of assets.slice(0, max)) {
      const scale = Math.max(1, Math.min(16, Math.floor(256 / Math.max(a.width, a.height))));
      try {
        const f = await client.download(`/api/v1/assets/${a.id}/export?format=png&scale=${scale}`);
        out.push({ type: 'image', data: b64(f.data), mimeType: 'image/png' });
      } catch { /* preview is best effort */ }
    }
    return out;
  }

  async function finish(g: Generation, wait: boolean): Promise<{ content: Content[]; isError?: boolean }> {
    if (!wait) return { content: [json({ generation: g, note: 'Job started. Poll with sprixy_get_generation.' })] };
    let cur = g;
    const deadline = Date.now() + 20 * 60_000;
    while ((cur.status === 'queued' || cur.status === 'running') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      cur = await client.getGeneration(cur.id);
    }
    if (cur.status !== 'succeeded') return { content: [json({ generation: cur })], isError: cur.status === 'failed' };
    const assets = await Promise.all(cur.outputAssetIds.map((id) => client.getAsset(id)));
    const summary = assets.map((a) => ({ id: a.id, name: a.name, kind: a.kind, size: `${a.width}x${a.height}`, frames: a.frames?.length ?? 0, tags: a.tags }));
    return {
      content: [json({ status: cur.status, generationId: cur.id, cost: cur.actualCost, costSource: cur.costSource, warnings: cur.warnings, extra: cur.extra, assets: summary }), ...(await previews(assets))],
    };
  }

  const guard = <A,>(fn: (args: A) => Promise<{ content: Content[]; isError?: boolean }>) => async (args: A) => {
    try {
      return await fn(args);
    } catch (e) {
      const msg = e instanceof SprixyError ? `${e.code}: ${e.message}${e.details ? `\n${JSON.stringify(e.details)}` : ''}` : (e as Error).message;
      return { content: [text(`Error — ${msg}`)], isError: true };
    }
  };

  // ── Projects & art direction ──
  server.registerTool('sprixy_list_projects', {
    title: 'List projects',
    description: 'List Sprixy projects with their asset counts and effective palette.',
    inputSchema: {},
  }, guard(async () => {
    const { items } = await client.listProjects();
    return { content: [json(items.map((p) => ({ id: p.id, name: p.name, description: p.description, assets: p.assetCount, palette: p.effectivePalette })))] };
  }));

  server.registerTool('sprixy_get_project', {
    title: 'Get project & art direction',
    description: 'Get a project with its full art direction (palette, native resolution, perspective, lighting, shading, outline, preferred models and LoRAs).',
    inputSchema: { projectId: z.string() },
  }, guard(async ({ projectId }) => ({ content: [json(await client.request('GET', `/api/v1/projects/${projectId}/art-direction`))] })));

  server.registerTool('sprixy_create_project', {
    title: 'Create project',
    description: 'Create a project. artDirection is optional: { palette: { presetId?: "pico-8"|"db32"|"endesga-32"|..., colors?: string[], enforce?: boolean, maxColors?: number }, spriteSize: {width,height}, iconSize, tileSize, sceneSize, perspective: side|top-down|three-quarter|isometric|front, lighting, shading: flat|cel|soft|dithered, detail: minimal|low|medium|high, outline: none|black|dark-colored|selective, styleNotes, models: {image?, edit?, animate?, removeBg?}, loras: [{loraId, scale}] }',
    inputSchema: { name: z.string(), description: z.string().optional(), artDirection: z.record(z.string(), z.unknown()).optional() },
  }, guard(async (a) => ({ content: [json(await client.createProject(a))] })));

  server.registerTool('sprixy_update_art_direction', {
    title: 'Update art direction',
    description: 'Merge changes into a project art direction (same fields as sprixy_create_project.artDirection). New assets automatically follow it.',
    inputSchema: { projectId: z.string(), patch: z.record(z.string(), z.unknown()) },
  }, guard(async ({ projectId, patch }) => ({ content: [json(await client.updateArtDirection(projectId, patch))] })));

  // ── Models, cost, usage ──
  server.registerTool('sprixy_list_models', {
    title: 'List AI models',
    description: 'List available models with capabilities (txt2img, img2img, edit, animate, removeBg, train), list price, quality/speed ratings and whether the user has a key for the provider. Includes the models the user added by id (custom: true); add more with sprixy_add_model.',
    inputSchema: { capability: z.enum(['txt2img', 'img2img', 'edit', 'animate', 'removeBg', 'train']).optional() },
  }, guard(async ({ capability }) => {
    const r = await client.listModels(capability);
    const items = (r.items as { id: string; name: string; provider: string; capabilities: string[]; pricing: unknown; quality: number; speed: number; available: boolean; dynamic?: boolean; custom?: boolean }[])
      .filter((m) => !m.dynamic || m.available)
      .map((m) => ({ id: m.id, name: m.name, provider: m.provider, capabilities: m.capabilities, pricing: m.pricing, quality: m.quality, speed: m.speed, available: m.available, ...(m.custom ? { custom: true } : {}) }));
    return { content: [json({ defaults: r.defaults, items })] };
  }));

  server.registerTool('sprixy_search_provider_models', {
    title: 'Search a provider catalog',
    description: "Search a provider's own model catalog (fal.ai: every endpoint) to find a model to add with sprixy_add_model. Free. `added` tells whether you already added it.",
    inputSchema: { provider: z.string().describe('Provider id, e.g. fal'), query: z.string().optional().describe('Free text, e.g. "pixel art", "edit", "image to video"'), category: z.string().optional().describe('e.g. text-to-image, image-to-image, image-to-video'), cursor: z.string().optional() },
  }, guard(async ({ provider, query, category, cursor }) => ({ content: [json(await client.searchProviderModels(provider, { q: query, category, cursor }))] })));

  server.registerTool('sprixy_add_model', {
    title: 'Add a model by id',
    description: "Add any model of a provider by its id (fal.ai endpoint id such as fal-ai/nano-banana/edit). Sprixy reads its schema, deduces what it can do (txt2img, edit, img2img, animate, removeBg) and maps the parameters. status 'ready' = usable now with modelId; 'needs_confirmation' = answer `choices` with sprixy_configure_model; incompatible models are refused with the reason. Free (no generation).",
    inputSchema: { provider: z.string().describe('Provider id, e.g. fal'), endpoint: z.string().describe('The model id at the provider'), image: z.string().optional().describe('Input field for the image, if you already know the choice'), capability: z.enum(['removeBg']).optional() },
  }, guard(async ({ provider, endpoint, image, capability }) => ({ content: [json(await client.addCustomModel({ provider, endpoint, choices: image || capability ? { image, capability } : undefined }))] })));

  server.registerTool('sprixy_configure_model', {
    title: 'Configure an added model',
    description: 'Answer the pending choices of an added model (which input field receives the image; confirm an image-only model removes backgrounds), rename it, or refresh its schema and price from the provider. `id` is the added model id (mdl_…), from sprixy_add_model or sprixy_list_added_models.',
    inputSchema: { id: z.string(), name: z.string().optional(), image: z.string().optional(), capability: z.enum(['removeBg']).optional(), refresh: z.boolean().optional() },
  }, guard(async ({ id, name, image, capability, refresh }) => ({ content: [json(await client.updateCustomModel(id, { name, refresh, choices: image || capability ? { image, capability } : undefined }))] })));

  server.registerTool('sprixy_list_added_models', {
    title: 'List added models',
    description: 'Models you added by id, with their status, capabilities, parameter mapping, pending choices and price.',
    inputSchema: { provider: z.string().optional() },
  }, guard(async ({ provider }) => ({ content: [json(await client.listCustomModels(provider))] })));

  server.registerTool('sprixy_remove_model', {
    title: 'Remove an added model',
    description: 'Remove a model you added by id (mdl_…). Assets made with it are kept.',
    inputSchema: { id: z.string() },
  }, guard(async ({ id }) => ({ content: [json(await client.deleteCustomModel(id))] })));

  server.registerTool('sprixy_estimate_cost', {
    title: 'Estimate job cost',
    description: 'Estimate the cost of a job WITHOUT running it. `job` uses the same shape as the generation tools, with a `task` field: generate | variant | directions | animate | removeBg | train. needsCostCap: true means the price is unknown: pass maxCostUsd (the most you accept to pay) to the generation tool.',
    inputSchema: { job: z.record(z.string(), z.unknown()) },
  }, guard(async ({ job }) => ({ content: [json(await client.estimate(job))] })));

  server.registerTool('sprixy_get_usage', {
    title: 'Usage & budgets',
    description: 'Spending today / this month, per provider and model, configured budgets & limits, and the remaining prepaid balance of each provider (when the provider exposes it).',
    inputSchema: { days: z.number().int().min(1).max(365).optional() },
  }, guard(async ({ days }) => {
    const [usage, balances] = await Promise.all([client.usage(days ?? 30), client.request<{ items: unknown[] }>('GET', '/api/v1/providers/balance').catch(() => ({ items: [] }))]);
    return { content: [json({ ...(usage as object), balances: balances.items })] };
  }));

  server.registerTool('sprixy_get_capabilities', {
    title: 'Processing ops, palettes & formats',
    description: 'List deterministic processing operations (with parameters), palette presets, asset kinds and export formats.',
    inputSchema: {},
  }, guard(async () => ({ content: [json(await client.request('GET', '/api/v1/meta'))] })));

  server.registerTool('sprixy_list_loras', {
    title: 'List LoRAs',
    description: 'List preset, imported and trained LoRAs with their compatibility family (z-image, flux2-klein-4b, flux2-klein-9b, flux1).',
    inputSchema: { projectId: z.string().optional() },
  }, guard(async ({ projectId }) => ({ content: [json(await client.request('GET', `/api/v1/loras${projectId ? `?projectId=${projectId}` : ''}`))] })));

  // ── Generation ──
  server.registerTool('sprixy_generate_asset', {
    title: 'Generate asset',
    description: 'Generate pixel-art asset(s) with AI following the project art direction, then convert them deterministically to true pixel art (background removal, grid snapping, palette). Costs money on the user\'s provider key. Returns previews.',
    inputSchema: {
      projectId: z.string(),
      kind: z.enum(KINDS),
      prompt: z.string().describe('What to draw, e.g. "a knight with a blue cape holding a sword"'),
      name: z.string().optional(),
      count: z.number().int().min(1).max(4).optional(),
      modelId: z.string().optional().describe('e.g. fal:z-image-turbo, fal:flux2-klein-9b, openrouter:google/gemini-2.5-flash-image'),
      width: z.number().int().optional().describe('Native pixel width (defaults to the art direction)'),
      height: z.number().int().optional(),
      referenceAssetIds: z.array(z.string()).max(4).optional().describe('Style references (requires an edit-capable model)'),
      loras: z.array(z.object({ loraId: z.string(), scale: z.number().optional() })).optional(),
      seed: z.number().int().optional(),
      tags: z.array(z.string()).optional(),
      postprocess,
      character: z.object({
        height: z.number().int().min(8).max(256).nullable().optional().describe('Character height in pixels (e.g. 32, 48, 64); the canvas grows to fit'),
        cameraAngle: z.enum(['overhead', 'high', 'three-quarter', 'low']).optional().describe('Camera angle in top-down and 3/4 views'),
        proportions: z.enum(['chibi', 'stylized', 'realistic']).optional(),
        perspective: z.enum(['side', 'top-down', 'three-quarter', 'isometric', 'front']).optional(),
      }).optional().describe('Guided character settings (kind "character"); default: the project art direction'),
      presetId: z.string().optional().describe('Start from a saved preset (sprixy_list_presets): the fields you pass win over it'),
      maxCostUsd,
      wait: z.boolean().optional().describe('Wait for completion (default true)'),
    },
  }, guard(async ({ wait, presetId, ...spec }) => finish(presetId ? await client.runPreset(presetId, spec) : await client.startJob({ task: 'generate', ...spec }), wait !== false)));

  server.registerTool('sprixy_list_presets', {
    title: 'List generation presets',
    description: 'Named job settings saved in a project (kind, model, size, LoRAs, post-processing, character settings…), to reuse with sprixy_run_preset or presetId.',
    inputSchema: { projectId: z.string() },
  }, guard(async ({ projectId }) => ({ content: [json(await client.listPresets(projectId))] })));

  server.registerTool('sprixy_save_preset', {
    title: 'Save a generation preset',
    description: 'Save job settings as a named preset of a project. task: generate | variant | directions | animate; spec uses the same fields as that job (per-run ids such as assetId are not stored). Pass id to replace one.',
    inputSchema: { projectId: z.string(), id: z.string().optional(), name: z.string(), description: z.string().optional(), task: z.enum(['generate', 'variant', 'directions', 'animate']), spec: z.record(z.string(), z.unknown()) },
  }, guard(async ({ projectId, id, ...body }) => ({ content: [json(await client.savePreset(projectId, body, id))] })));

  server.registerTool('sprixy_run_preset', {
    title: 'Run a preset',
    description: 'Start a job from a saved preset; overrides holds the per-run fields (prompt, assetId, count, maxCostUsd…). Paid: estimate first with sprixy_estimate_cost or estimateOnly: true.',
    inputSchema: { presetId: z.string(), overrides: z.record(z.string(), z.unknown()).optional(), estimateOnly: z.boolean().optional(), wait: z.boolean().optional() },
  }, guard(async ({ presetId, overrides, estimateOnly, wait }) => (estimateOnly
    ? { content: [json(await client.estimatePreset(presetId, overrides ?? {}))] }
    : finish(await client.runPreset(presetId, overrides ?? {}), wait !== false))));

  server.registerTool('sprixy_create_variant', {
    title: 'Create variant',
    description: 'Create AI variant(s) of an existing asset (edit with the asset as reference), keeping its palette by default.',
    inputSchema: { assetId: z.string(), prompt: z.string(), count: z.number().int().min(1).max(4).optional(), modelId: z.string().optional(), lockPalette: z.boolean().optional(), strength: z.number().min(0.05).max(1).optional(), maxCostUsd, wait: z.boolean().optional() },
  }, guard(async ({ wait, ...spec }) => finish(await client.startJob({ task: 'variant', ...spec }), wait !== false)));

  server.registerTool('sprixy_generate_directions', {
    title: 'Multi-direction character',
    description: 'Generate 4 or 8 facing directions of a character (west-facing views are mirrored for free) plus a direction spritesheet.',
    inputSchema: { assetId: z.string(), directions: z.union([z.literal(4), z.literal(8)]).optional(), baseDirection: z.enum(['south', 'east']).optional(), modelId: z.string().optional(), maxCostUsd, wait: z.boolean().optional() },
  }, guard(async ({ wait, ...spec }) => finish(await client.startJob({ task: 'directions', ...spec }), wait !== false)));

  server.registerTool('sprixy_animate_asset', {
    title: 'Animate asset',
    description: "Animate a sprite: method 'video' (image-to-video model such as Wan, frames extracted and pixelized), 'sheet' (edit model draws a sprite sheet), 'charsheet' (Qwen Image Edit 2511 + sprite-sheet LoRA: one call returns a 4-direction sheet of 32x48 frames with walk x3, attack x2 and hurt x1 per direction, plus a looping walk animation per direction; no action needed) or 'frames' (a pixel-art animation model returns the frames at the sprite's own size: Pixel Engine; with endAssetId it draws the in-between frames from this pose to the end pose). Produces animation assets with frames.",
    inputSchema: { assetId: z.string(), action: z.string().optional().describe('e.g. "walk cycle", "idle breathing", "sword attack" (required for video, sheet and frames)'), method: z.enum(['video', 'sheet', 'charsheet', 'frames']).optional(), endAssetId: z.string().optional().describe("frames method: end pose (keyframes); the model draws the frames in between"), frames: z.number().int().min(2).max(24).optional(), fps: z.number().int().min(2).max(30).optional(), modelId: z.string().optional(), maxCostUsd, wait: z.boolean().optional() },
  }, guard(async ({ wait, ...spec }) => finish(await client.startJob({ task: 'animate', ...spec }), wait !== false)));

  const seriesInput = {
    assetId: z.string().describe('The character (facing its default direction)'),
    directions: z.record(z.string(), z.string()).optional().describe('One sprite per direction, e.g. {"south":"ast_…","east":"ast_…"} (from sprixy_generate_directions). Default: the character alone'),
    actions: z.array(z.object({
      presetId: z.string().optional().describe('idle | walk | run | attack | jump | hurt | death, or your own preset id'),
      action: z.string().optional().describe('Free text instead of (or to refine) a preset'),
      name: z.string().optional(), frames: z.number().int().min(2).max(24).optional(), fps: z.number().int().min(2).max(30).optional(), loop: z.boolean().optional(),
    })).min(1).max(12),
    method: z.enum(['frames', 'video', 'sheet']).optional().describe("'frames' (default): pixel-art animation model (Pixel Engine, batched); 'video' or 'sheet' as in sprixy_animate_asset"),
    modelId: z.string().optional(),
    lockPalette: z.boolean().optional(),
    sharedCanvas: z.boolean().optional().describe('Put every animation on one canvas with one ground line (default true)'),
    name: z.string().optional(),
  };

  async function finishSeries(s: AnimationSeries, wait: boolean) {
    if (!wait) return { content: [json({ series: s, note: 'Series started. Poll with sprixy_get_series.' })] };
    let cur = s;
    const deadline = Date.now() + 30 * 60_000;
    while ((cur.status === 'running' || cur.status === 'finishing') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      cur = await client.getSeries(cur.id);
    }
    const summary = { id: cur.id, status: cur.status, canvas: cur.canvas, cost: cur.cost, items: cur.items.map((i) => ({ key: i.key, status: i.status, error: i.error, assetId: i.outputAssetId, attempts: i.attempts })) };
    const done = cur.items.filter((i) => i.outputAssetId).slice(0, 4);
    const assets = await Promise.all(done.map((i) => client.getAsset(i.outputAssetId!)));
    return { content: [json(summary), ...(await previews(assets))], isError: cur.status === 'failed' };
  }

  server.registerTool('sprixy_list_animation_presets', {
    title: 'Animation presets',
    description: 'Animation presets for series: built-in idle, walk, run, attack, jump, hurt, death (with the user\'s edits) and the user\'s own presets (action text, frames, fps, loop).',
    inputSchema: { projectId: z.string().optional() },
  }, guard(async ({ projectId }) => ({ content: [json(await client.listAnimationPresets(projectId))] })));

  server.registerTool('sprixy_save_animation_preset', {
    title: 'Save animation preset',
    description: 'Create an animation preset, or edit one (id): editing a built-in preset stores the user\'s version.',
    inputSchema: { id: z.string().optional(), name: z.string(), action: z.string(), frames: z.number().int().min(2).max(24), fps: z.number().int().min(2).max(30), loop: z.boolean().optional(), projectId: z.string().optional() },
  }, guard(async ({ id, ...body }) => ({ content: [json(await client.saveAnimationPreset(body, id))] })));

  server.registerTool('sprixy_estimate_series', {
    title: 'Estimate an animation series',
    description: 'Cost of an animation series (actions × directions) per animation and in total, before running it, and which animations go out in one batch. Free.',
    inputSchema: seriesInput,
  }, guard(async (spec) => ({ content: [json(await client.estimateSeries(spec))] })));

  server.registerTool('sprixy_animate_series', {
    title: 'Animate a series',
    description: 'Animate a character for several actions and directions in one call (e.g. idle + walk + attack × 4 directions). Every animation is its own job; failed ones can be retried alone with sprixy_retry_series. When done, all animations share one canvas and one ground line. Paid: estimate first with sprixy_estimate_series.',
    inputSchema: { ...seriesInput, maxCostUsd: z.number().positive().optional().describe('Most you accept to pay for the whole series (required when a price is unknown)'), wait: z.boolean().optional() },
  }, guard(async ({ wait, ...spec }) => finishSeries(await client.startSeries(spec), wait !== false)));

  server.registerTool('sprixy_get_series', {
    title: 'Get an animation series',
    description: 'Status, cost, canvas and output asset of each animation of a series.',
    inputSchema: { seriesId: z.string() },
  }, guard(async ({ seriesId }) => ({ content: [json(await client.getSeries(seriesId))] })));

  server.registerTool('sprixy_retry_series', {
    title: 'Retry failed animations',
    description: 'Run again only the animations of a series that failed or were canceled.',
    inputSchema: { seriesId: z.string(), maxCostUsd: z.number().positive().optional(), wait: z.boolean().optional() },
  }, guard(async ({ seriesId, maxCostUsd, wait }) => finishSeries(await client.retrySeries(seriesId, maxCostUsd), wait !== false)));

  server.registerTool('sprixy_edit_region', {
    title: 'AI edit of a region',
    description: 'Repaint a rectangle of an asset with an edit model (e.g. "replace the sword with a staff"). The result is re-pixelized and palette-locked, and pixels outside the rectangle are guaranteed unchanged. Creates a variant asset.',
    inputSchema: {
      assetId: z.string(), prompt: z.string(),
      x: z.number().int().min(0), y: z.number().int().min(0), width: z.number().int().min(1), height: z.number().int().min(1),
      modelId: z.string().optional(), lockPalette: z.boolean().optional(), maxCostUsd, wait: z.boolean().optional(),
    },
  }, guard(async ({ wait, x, y, width, height, ...rest }) => finish(await client.startJob({ task: 'inpaint', rect: { x, y, w: width, h: height }, ...rest }), wait !== false)));

  server.registerTool('sprixy_reskin_asset', {
    title: 'New look (reskin)',
    description: "Change the outfit, colors or material of a sprite or an animation while keeping every pose, frame and timing: an edit model repaints the whole sheet, the original alpha mask is reapplied and, in strict mode, each original color gets one new color on every frame. Requests that change the silhouette (wings, tail, bigger weapon, new objects…) are refused. The result is a DRAFT shown in the previews: keep it with sprixy_accept_draft or drop it with sprixy_discard_draft.",
    inputSchema: {
      assetId: z.string(), prompt: z.string().describe('e.g. "red plate armor", "made of ice", "winter clothes"'),
      consistency: z.enum(['strict', 'free']).optional().describe("strict (default): identical new look on every frame; free: keep the model's details inside the silhouette"),
      palette: z.enum(['project', 'auto']).optional(), modelId: z.string().optional(), seed: z.number().int().optional(), maxCostUsd, wait: z.boolean().optional(),
    },
  }, guard(async ({ wait, ...spec }) => finish(await client.startJob({ task: 'reskin', ...spec }), wait !== false)));

  server.registerTool('sprixy_accept_draft', {
    title: 'Keep a draft',
    description: 'Keep a draft asset (a reskin preview): it joins the library and the catalog.',
    inputSchema: { assetId: z.string() },
  }, guard(async ({ assetId }) => ({ content: [json(await client.acceptDraft(assetId))] })));

  server.registerTool('sprixy_discard_draft', {
    title: 'Discard a draft',
    description: 'Delete a draft asset (a reskin preview you do not keep).',
    inputSchema: { assetId: z.string() },
  }, guard(async ({ assetId }) => {
    const a = await client.getAsset(assetId) as Asset & { draft?: boolean };
    if (!a.draft) return { content: [text('Not a draft: nothing deleted. Use the web app to delete a kept asset.')], isError: true };
    await client.deleteAsset(assetId);
    return { content: [text(`Draft ${assetId} discarded`)] };
  }));

  server.registerTool('sprixy_remove_background_ai', {
    title: 'AI background removal',
    description: 'Remove a complex background with an AI model (BiRefNet). For flat backgrounds prefer the free sprixy_process_asset with { op: "removeBackground" }.',
    inputSchema: { assetId: z.string(), modelId: z.string().optional(), maxCostUsd, wait: z.boolean().optional() },
  }, guard(async ({ wait, ...spec }) => finish(await client.startJob({ task: 'removeBg', ...spec }), wait !== false)));

  server.registerTool('sprixy_get_generation', {
    title: 'Get generation',
    description: 'Status, progress, cost and output assets of a generation job.',
    inputSchema: { generationId: z.string() },
  }, guard(async ({ generationId }) => ({ content: [json(await client.getGeneration(generationId))] })));

  server.registerTool('sprixy_list_generations', {
    title: 'Generation history',
    description: 'Recent generation jobs (optionally filtered by project or status: active|succeeded|failed).',
    inputSchema: { projectId: z.string().optional(), status: z.string().optional(), limit: z.number().int().max(100).optional() },
  }, guard(async (q) => ({ content: [json(await client.listGenerations(q))] })));

  server.registerTool('sprixy_cancel_generation', {
    title: 'Cancel generation',
    description: 'Cancel a queued or running job.',
    inputSchema: { generationId: z.string() },
  }, guard(async ({ generationId }) => ({ content: [json(await client.cancelGeneration(generationId))] })));

  // ── Library ──
  server.registerTool('sprixy_search_assets', {
    title: 'Search assets',
    description: 'Search the asset library by text, kind, tag, favorite or project.',
    inputSchema: { q: z.string().optional(), projectId: z.string().optional(), kind: z.string().optional(), tag: z.string().optional(), favorite: z.boolean().optional(), limit: z.number().int().max(200).optional() },
  }, guard(async (q) => {
    const r = await client.searchAssets({ ...q, limit: q.limit ?? 50 });
    return { content: [json({ total: r.total, items: r.items.map((a) => ({ id: a.id, name: a.name, kind: a.kind, size: `${a.width}x${a.height}`, frames: a.frames?.length ?? 0, tags: a.tags, favorite: a.favorite, projectId: a.projectId })) })] };
  }));

  server.registerTool('sprixy_get_asset', {
    title: 'Get asset',
    description: 'Asset metadata (frames, palette, variants) with an upscaled preview image.',
    inputSchema: { assetId: z.string(), preview: z.boolean().optional() },
  }, guard(async ({ assetId, preview }) => {
    const a = await client.getAsset(assetId);
    return { content: [json({ ...a, variants: a.variants.map((v) => ({ id: v.id, name: v.name, kind: v.kind })) }), ...(preview === false ? [] : await previews([a], 1))] };
  }));

  server.registerTool('sprixy_update_asset', {
    title: 'Update asset',
    description: 'Rename an asset, set tags or favorite.',
    inputSchema: { assetId: z.string(), name: z.string().optional(), tags: z.array(z.string()).optional(), favorite: z.boolean().optional() },
  }, guard(async ({ assetId, ...patch }) => ({ content: [json(await client.updateAsset(assetId, patch))] })));

  const NO_LOCAL_FILES = 'This Sprixy MCP server runs remotely and cannot read your disk. Call sprixy_create_upload_link, then run the curl (or PowerShell) command it returns with the local file.';

  server.registerTool('sprixy_import_image', {
    title: 'Import image',
    description: 'Import an image from an https URL, a data URI or (local stdio server only) a file path, optionally converting it to pixel art with a pipeline, e.g. [{"op":"pixelize","width":64,"height":64},{"op":"applyPalette","presetId":"db32"}]. With a remote server, use sprixy_create_upload_link for local files.',
    inputSchema: {
      projectId: z.string(), image: z.string().optional().describe('https URL or data:image/... URI'), path: z.string().optional().describe('Local file (stdio server only)'),
      name: z.string().optional(), kind: z.string().optional(), pipeline: z.array(stepSchema).optional(),
    },
  }, guard(async ({ path, image, ...a }) => {
    let asset: Asset;
    if (path) {
      if (!opts.readFile) return { isError: true, content: [text(NO_LOCAL_FILES)] };
      const data = await opts.readFile(path);
      const link = await client.createUpload({ projectId: a.projectId, name: a.name ?? path.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, ''), kind: a.kind, pipeline: a.pipeline });
      asset = await client.sendUpload(link.path, data);
    } else if (image) {
      asset = await client.importImage({ ...a, image });
    } else {
      return { isError: true, content: [text('Give image (https URL or data URI) or path (local file).')] };
    }
    return { content: [json(asset), ...(await previews([asset], 1))] };
  }));

  server.registerTool('sprixy_create_upload_link', {
    title: 'Create an upload link (local files to a remote Sprixy)',
    description: 'One-time link (15 minutes) to send a local image to Sprixy with curl, without the API token: { projectId } creates an asset; { assetId } replaces its pixels (re-import a retouch made in Aseprite, LibreSprite…; same size when it has frames, which are kept), or adds it as a variant with asNew. Run the returned command from a shell on the machine that has the file; it prints the asset JSON.',
    inputSchema: {
      projectId: z.string().optional(), assetId: z.string().optional(), name: z.string().optional(), kind: z.string().optional(),
      pipeline: z.array(stepSchema).optional(), asNew: z.boolean().optional().describe('With assetId: keep the original and save the retouch as a variant'),
    },
  }, guard(async (a) => {
    const link = await client.createUpload(a);
    return { content: [json({ url: link.url, method: 'PUT', expiresAt: new Date(link.expiresAt).toISOString(), curl: link.curl, powershell: link.powershell, note: 'Replace <file> with the local path. One use; create a new link if it fails or expires.' })] };
  }));

  server.registerTool('sprixy_replace_asset_image', {
    title: 'Replace asset pixels (re-import a retouch)',
    description: 'Replace the pixels of an asset with a retouched image: path (local stdio server only) or a PNG data URI. Frames are kept, so the image must have the same size when the asset has frames. asNew keeps the original and saves a variant. With a remote server, use sprixy_create_upload_link with assetId.',
    inputSchema: { assetId: z.string(), path: z.string().optional(), image: z.string().optional().describe('data:image/png;base64,...'), asNew: z.boolean().optional(), name: z.string().optional() },
  }, guard(async ({ assetId, path, image, asNew, name }) => {
    let asset: Asset;
    if (path) {
      if (!opts.readFile) return { isError: true, content: [text(NO_LOCAL_FILES.replace('sprixy_create_upload_link', 'sprixy_create_upload_link with assetId'))] };
      const link = await client.createUpload({ assetId, asNew, name });
      asset = await client.sendUpload(link.path, await opts.readFile(path));
    } else if (image) {
      asset = await client.replaceAssetImage(assetId, image, { saveAsNew: asNew, name });
    } else {
      return { isError: true, content: [text('Give path (local file) or image (PNG data URI).')] };
    }
    return { content: [json({ id: asset.id, name: asset.name, width: asset.width, height: asset.height, frames: asset.frames?.length ?? 0 }), ...(await previews([asset], 1))] };
  }));

  // ── Free processing ──
  server.registerTool('sprixy_process_asset', {
    title: 'Process asset (free)',
    description: 'Run deterministic pixel-art processing (no AI cost): removeBackground, pixelize, reduceColors, applyPalette (presets), dithering, outline, removeOrphans, trim, resize/scale (nearest), flip, hsl, paletteSwap (recolor), seamless… mode: preview | replace | new (variant).',
    inputSchema: { assetId: z.string(), steps: z.array(stepSchema).min(1), mode: z.enum(['preview', 'replace', 'new']).optional() },
  }, guard(async ({ assetId, steps, mode }) => {
    const r = (await client.processAsset(assetId, steps, mode ?? 'new')) as Asset & { preview?: string };
    if (r.preview) return { content: [text(`Preview ${(r as unknown as { width: number }).width}x${(r as unknown as { height: number }).height}`), { type: 'image', data: r.preview.split(',')[1], mimeType: 'image/png' }] };
    return { content: [json(r), ...(await previews([r], 1))] };
  }));

  server.registerTool('sprixy_slice_spritesheet', {
    title: 'Slice spritesheet (free)',
    description: 'Slice a sheet into frames (automatic detection or grid), align frames (bottom/center) and save as an animation or separate assets.',
    inputSchema: {
      assetId: z.string(), mode: z.enum(['grid', 'auto']).optional(), frameWidth: z.number().int().optional(), frameHeight: z.number().int().optional(),
      columns: z.number().int().optional(), rows: z.number().int().optional(), align: z.enum(['bottom', 'center', 'none']).optional(), fps: z.number().int().optional(),
      output: z.enum(['animation', 'assets']).optional(), removeBackground: z.boolean().optional(),
    },
  }, guard(async ({ assetId, ...body }) => ({ content: [json(await client.request('POST', `/api/v1/assets/${assetId}/slice`, body))] })));

  server.registerTool('sprixy_build_autotile', {
    title: 'Autotile terrain set (free)',
    description: 'Build a 16-tile Wang corner autotile set (2 terrains, e.g. dirt + grass) from two texture assets of a project. Free and deterministic; exports as a Godot terrain set or a Tiled wangset.',
    inputSchema: {
      projectId: z.string(), lowerAssetId: z.string(), upperAssetId: z.string(),
      lowerName: z.string().optional(), upperName: z.string().optional(), tileSize: z.number().int().optional(),
      seed: z.number().int().optional(), roughness: z.number().min(0).max(1).optional(), edge: z.boolean().optional(),
    },
  }, guard(async (body) => {
    const a = (await client.request('POST', '/api/v1/tilesets/wang', body)) as Asset;
    return { content: [json({ id: a.id, name: a.name, size: `${a.width}x${a.height}` }), ...(await previews([a], 1))] };
  }));

  server.registerTool('sprixy_build_tileset', {
    title: 'Build a tileset (free)',
    description: 'Build a tileset from two texture assets of a project, free and deterministic. type: wang16 (16 corner tiles), dualgrid (the same 16 pieces for a dual grid, with a Godot helper script), blob47 (47 corner+side tiles, top-down), platform (47 side-view tiles: ground on air with a surface on top; lower = ground, upper = surface), isometric (16 corner tiles on 2:1 diamonds). Exports as Godot terrain sets and Tiled wangsets with sprixy_export_asset.',
    inputSchema: {
      projectId: z.string(), type: z.enum(['wang16', 'dualgrid', 'blob47', 'platform', 'isometric']), lowerAssetId: z.string(), upperAssetId: z.string(),
      lowerName: z.string().optional(), upperName: z.string().optional(), tileSize: z.number().int().optional(),
      seed: z.number().int().optional(), roughness: z.number().min(0).max(1).optional(), edge: z.boolean().optional(),
    },
  }, guard(async (body) => {
    const a = (await client.request('POST', '/api/v1/tilesets', body)) as Asset;
    const terrain = (a.meta as { terrain?: { tiles: unknown[]; tileWidth: number; tileHeight: number } }).terrain;
    return { content: [json({ id: a.id, name: a.name, type: body.type, size: `${a.width}x${a.height}`, tiles: terrain?.tiles.length, tile: terrain ? `${terrain.tileWidth}x${terrain.tileHeight}` : undefined }), ...(await previews([a], 1))] };
  }));

  // ── UI kits ──
  const kitSummary = (k: UiKit) => ({
    id: k.id, name: k.name, step: k.step, mockups: k.mockups.map((m) => m.assetId), chosenMockupId: k.chosenMockupId,
    sheet: k.sheet ? { assetId: k.sheet.assetId, size: `${k.sheet.width}x${k.sheet.height}` } : null, jobs: k.jobs, finalAssetId: k.finalAssetId,
    parts: k.parts.map((p) => ({ id: p.id, name: p.name, group: p.group, state: p.state, rect: p.rect, slice9: p.slice9 })),
  });
  async function waitKit(k: UiKit, stage: 'mockups' | 'sheet', wait: boolean) {
    let cur = k;
    const deadline = Date.now() + 20 * 60_000;
    while (wait && cur.jobs[stage] && (cur.jobs[stage]!.status === 'queued' || cur.jobs[stage]!.status === 'running') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      cur = await client.getUiKit(cur.id);
    }
    const ids = stage === 'mockups' ? cur.mockups.map((m) => m.assetId) : cur.sheet ? [cur.sheet.assetId] : [];
    const assets = await Promise.all(ids.slice(-4).map((id) => client.getAsset(id)));
    return { content: [json(kitSummary(cur)), ...(await previews(assets))], isError: cur.jobs[stage]?.status === 'failed' };
  }

  server.registerTool('sprixy_ui_kit_create', {
    title: 'Start a UI kit',
    description: 'Start a game UI kit from a brief ("fantasy RPG inventory and main menu, carved wood and gold"): generates whole-screen mockups to choose from (paid; mockups: 0 to start from your own component sheet with sprixy_ui_kit_use_sheet). Next: sprixy_ui_kit_choose.',
    inputSchema: { projectId: z.string(), name: z.string(), brief: z.string(), mockups: z.number().int().min(0).max(4).optional(), modelId: z.string().optional(), maxCostUsd, wait: z.boolean().optional() },
  }, guard(async ({ wait, ...body }) => waitKit(await client.createUiKit(body), 'mockups', wait !== false)));

  server.registerTool('sprixy_ui_kit_choose', {
    title: 'Choose a UI mockup',
    description: 'Choose the mockup to keep (asset id from sprixy_ui_kit_create): an edit model draws its components (buttons with states, panels, bars, icons…) isolated on one sheet, which Sprixy cuts into parts (paid). Next: review the parts, then sprixy_ui_kit_finalize.',
    inputSchema: { kitId: z.string(), assetId: z.string(), modelId: z.string().optional(), maxCostUsd, wait: z.boolean().optional() },
  }, guard(async ({ kitId, wait, ...body }) => waitKit(await client.chooseUiKitMockup(kitId, body), 'sheet', wait !== false)));

  server.registerTool('sprixy_ui_kit_use_sheet', {
    title: 'Use your own UI sheet',
    description: 'Use a component sheet you made (an asset with a transparent background, e.g. imported with sprixy_import_image): it is cut into parts (connected opaque zones) for free.',
    inputSchema: { kitId: z.string(), assetId: z.string() },
  }, guard(async ({ kitId, assetId }) => ({ content: [json(kitSummary(await client.useUiKitSheet(kitId, assetId)))] })));

  server.registerTool('sprixy_ui_kit_get', {
    title: 'Get a UI kit',
    description: 'Step, mockups, sheet, jobs and parts (rectangles, names, groups, states, 9-slice borders) of a UI kit.',
    inputSchema: { kitId: z.string() },
  }, guard(async ({ kitId }) => ({ content: [json(kitSummary(await client.getUiKit(kitId)))] })));

  server.registerTool('sprixy_ui_kit_update_parts', {
    title: 'Edit UI kit parts',
    description: 'Replace the parts of a UI kit after review: fix rectangles (x, y, w, h on the sheet), names, groups, states (normal | hover | pressed | disabled | null) and 9-slice borders ({left, top, right, bottom} or null). Send the whole list.',
    inputSchema: {
      kitId: z.string(),
      parts: z.array(z.object({
        id: z.string(), name: z.string(), group: z.string(), state: z.enum(['normal', 'hover', 'pressed', 'disabled']).nullable(),
        rect: z.object({ x: z.number().int(), y: z.number().int(), w: z.number().int(), h: z.number().int() }),
        slice9: z.object({ left: z.number().int(), top: z.number().int(), right: z.number().int(), bottom: z.number().int() }).nullable(),
      })),
    },
  }, guard(async ({ kitId, parts }) => ({ content: [json(kitSummary(await client.saveUiKitParts(kitId, { parts })))] })));

  server.registerTool('sprixy_ui_kit_finalize', {
    title: 'Finalize a UI kit',
    description: 'Create the final kit asset (one frame per named part). Then export it with sprixy_ui_kit_export.',
    inputSchema: { kitId: z.string() },
  }, guard(async ({ kitId }) => ({ content: [json(kitSummary(await client.finalizeUiKit(kitId)))] })));

  server.registerTool('sprixy_ui_kit_export', {
    title: 'Export a UI kit',
    description: 'Export a UI kit as json (sheet PNG + manifest + one PNG per part), godot (a StyleBoxTexture per part with its 9-slice margins + a Theme for button states and panels) unity (sheet .meta with sprite borders) or gamemaker (one sprite per part, button states as frames, Nine Slice guides). In local (stdio) mode pass outputDir to write the ZIP to disk.',
    inputSchema: { kitId: z.string(), format: z.enum(['json', 'godot', 'unity', 'gamemaker']), outputDir: z.string().optional() },
  }, guard(async ({ kitId, format, outputDir }) => {
    const f = await client.download(`/api/v1/ui-kits/${encodeURIComponent(kitId)}/export?format=${format}`);
    const filename = f.filename ?? `${kitId}_${format}.zip`;
    if (outputDir && opts.allowFileWrite && opts.writeFile) {
      const p = await opts.writeFile(`${outputDir.replace(/[\\/]+$/, '')}/${filename}`, f.data);
      return { content: [text(`Exported ${filename} (${f.data.length} bytes) to ${p}`)] };
    }
    return { content: [text(`Exported ${filename} (${f.data.length} bytes)`), { type: 'resource', resource: { uri: `sprixy://exports/${filename}`, blob: b64(f.data), mimeType: 'application/zip' } }] };
  }));

  // ── Export ──
  server.registerTool('sprixy_export_asset', {
    title: 'Export asset',
    description: 'Export an asset as png | gif | webp | spritesheet | json | zip | godot | unity | phaser | aseprite (layers kept when edited in Sprixy) | gamemaker (strip image _stripN.png, tile set with an empty first cell). In local (stdio) mode, pass outputDir to write the file to disk; otherwise the file is returned as an embedded resource.',
    inputSchema: {
      assetId: z.string(), format: z.enum(['png', 'gif', 'webp', 'spritesheet', 'json', 'zip', 'godot', 'unity', 'phaser', 'aseprite', 'gamemaker']),
      scale: z.number().int().min(1).max(32).optional(), fps: z.number().int().optional(), outputDir: z.string().optional(),
    },
  }, guard(async ({ assetId, format, scale, fps, outputDir }) => {
    const q = new URLSearchParams({ format, ...(scale ? { scale: String(scale) } : {}), ...(fps ? { fps: String(fps) } : {}) });
    const f = await client.download(`/api/v1/assets/${assetId}/export?${q}`);
    const filename = f.filename ?? `${assetId}.${format}`;
    if (outputDir && opts.allowFileWrite && opts.writeFile) {
      const p = await opts.writeFile(`${outputDir.replace(/[\\/]+$/, '')}/${filename}`, f.data);
      return { content: [text(`Exported ${filename} (${f.data.length} bytes) to ${p}`)] };
    }
    if (f.data.length > 8 * 1024 * 1024) return { content: [text(`Export is ${f.data.length} bytes — too large to embed. Download it from ${client.baseUrl}/api/v1/assets/${assetId}/export?${q} with your API token.`)] };
    return { content: [text(`Exported ${filename} (${f.data.length} bytes)`), { type: 'resource', resource: { uri: `sprixy://exports/${filename}`, blob: b64(f.data), mimeType: f.contentType } }] };
  }));

  return server;
}
