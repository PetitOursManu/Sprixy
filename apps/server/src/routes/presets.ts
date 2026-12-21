import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import { deletePreset, estimatePreset, getPreset, listPresets, presetSaveSchema, runPreset, savePreset } from '../services/presets.js';

const overrides = z.record(z.string(), z.unknown()).default({}).describe('Per-run fields (prompt, assetId, count, maxCostUsd…); they win over the saved settings');

/** Generation presets saved in a project. */
export async function presetRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get('/api/v1/projects/:id/presets', { schema: { tags: ['presets'], summary: 'Generation presets of a project', params: z.object({ id: z.string() }) } }, async (req) => ({ items: listPresets(requireUser(req).id, req.params.id) }));

  r.post('/api/v1/projects/:id/presets', {
    schema: { tags: ['presets'], summary: 'Save job settings as a preset (task: generate | variant | directions | animate; per-run ids are not stored)', params: z.object({ id: z.string() }), body: presetSaveSchema },
  }, async (req, reply) => {
    reply.code(201);
    return savePreset(requireUser(req).id, req.params.id, req.body);
  });

  r.get('/api/v1/presets/:id', { schema: { tags: ['presets'], summary: 'A preset', params: z.object({ id: z.string() }) } }, async (req) => getPreset(requireUser(req).id, req.params.id));

  r.put('/api/v1/presets/:id', { schema: { tags: ['presets'], summary: 'Replace a preset', params: z.object({ id: z.string() }), body: presetSaveSchema } }, async (req) => {
    const u = requireUser(req);
    return savePreset(u.id, getPreset(u.id, req.params.id).projectId, req.body, req.params.id);
  });

  r.delete('/api/v1/presets/:id', { schema: { tags: ['presets'], summary: 'Delete a preset', params: z.object({ id: z.string() }) } }, async (req) => {
    deletePreset(requireUser(req).id, req.params.id);
    return { ok: true };
  });

  r.post('/api/v1/presets/:id/estimate', { schema: { tags: ['presets'], summary: 'Estimate a job from a preset', params: z.object({ id: z.string() }), body: overrides } }, async (req) => estimatePreset(requireUser(req).id, req.params.id, req.body));

  r.post('/api/v1/presets/:id/run', {
    schema: { tags: ['presets'], summary: 'Start a job from a preset (202). Same budget rules as POST /generations', params: z.object({ id: z.string() }), body: overrides },
  }, async (req, reply) => {
    const { webhookUrl, ...rest } = req.body as Record<string, unknown> & { webhookUrl?: string };
    const g = await runPreset(requireUser(req).id, req.params.id, rest, { webhookUrl: typeof webhookUrl === 'string' && /^https?:\/\//.test(webhookUrl) ? webhookUrl : undefined });
    reply.code(202);
    return g;
  });
}
