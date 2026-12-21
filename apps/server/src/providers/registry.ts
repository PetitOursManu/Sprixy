import { config } from '../config.js';
import { falAdapter } from './fal.js';
import { openRouterAdapter } from './openrouter.js';
import { pixelEngineAdapter } from './pixelengine.js';
import { replicateAdapter } from './replicate.js';
import { comfyAdapter } from './comfyui.js';
import type { ProviderAdapter, ProviderId, ModelDef, Capability } from './types.js';
import { badRequest } from '../lib/errors.js';
import { customModelDefs, isCustomModelId } from './customDefs.js';

/**
 * Provider registry. To add a provider: implement `ProviderAdapter` in its own file and
 * register it here — the rest of the app (jobs, cost estimates, UI, MCP) is provider-agnostic.
 */
export const PROVIDERS: Record<ProviderId, ProviderAdapter> = {
  fal: falAdapter(config.pollIntervalMs),
  openrouter: openRouterAdapter(),
  // Pixel Engine asks clients to poll every 3–5 s (tests use a faster interval).
  pixelengine: pixelEngineAdapter(config.pollIntervalMs < 1000 ? config.pollIntervalMs : 3000),
  replicate: replicateAdapter(config.pollIntervalMs < 1000 ? config.pollIntervalMs : 2000),
  comfyui: comfyAdapter(config.pollIntervalMs),
};

export function getProvider(id: string): ProviderAdapter {
  const p = PROVIDERS[id as ProviderId];
  if (!p) throw badRequest(`Unknown provider "${id}"`);
  return p;
}

/** Built-in and discovered models of every provider, plus the models this user added by id. */
export async function listModels(filter?: { capability?: Capability; provider?: ProviderId }, userId?: string): Promise<ModelDef[]> {
  const lists = await Promise.all(Object.values(PROVIDERS).map((p) => p.listModels().catch(() => [] as ModelDef[])));
  return [...lists.flat(), ...customModelDefs(userId)]
    .filter((m) => (!filter?.capability || m.capabilities.includes(filter.capability)) && (!filter?.provider || m.provider === filter.provider));
}

export async function getModel(id: string, userId?: string): Promise<ModelDef> {
  const [provider] = id.split(':');
  const p = getProvider(provider);
  const m = isCustomModelId(id) ? customModelDefs(userId, provider).find((x) => x.id === id) : (await p.listModels()).find((x) => x.id === id);
  if (!m) throw badRequest(`Unknown model "${id}"`);
  return m;
}

/** Default model per capability (first recommended fal model). */
export const DEFAULT_MODELS: Record<Capability, string> = {
  txt2img: 'fal:z-image-turbo',
  img2img: 'fal:z-image-turbo-i2i',
  edit: 'fal:flux2-klein-9b',
  animate: 'fal:wan-2.2-i2v',
  removeBg: 'fal:birefnet-v2',
  train: 'fal:z-image-trainer',
};
