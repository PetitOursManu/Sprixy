import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import {
  cancelSeries, createSeries, deleteAnimationPreset, estimateSeries, getSeries, listAnimationPresets, listSeries, presetBody, retrySeries,
  saveAnimationPreset, seriesSpecSchema,
} from '../services/series.js';

const idParam = z.object({ id: z.string() });

/** Animation series (several actions × directions in one call) and animation presets. */
export async function seriesRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get('/api/v1/animation-presets', {
    schema: { tags: ['animation'], summary: 'Animation presets: built-in ones (idle, walk, run, attack, jump, hurt, death, with your edits) and yours', querystring: z.object({ projectId: z.string().optional() }) },
  }, async (req) => ({ items: listAnimationPresets(requireUser(req).id, req.query.projectId) }));

  r.post('/api/v1/animation-presets', { schema: { tags: ['animation'], summary: 'Create an animation preset (optionally for one project)', body: presetBody } }, async (req, reply) => {
    reply.code(201);
    return saveAnimationPreset(requireUser(req).id, req.body);
  });

  r.put('/api/v1/animation-presets/:id', {
    schema: { tags: ['animation'], summary: 'Edit a preset. Editing a built-in one stores your version (DELETE reverts it)', params: idParam, body: presetBody },
  }, async (req) => saveAnimationPreset(requireUser(req).id, req.body, req.params.id));

  r.delete('/api/v1/animation-presets/:id', { schema: { tags: ['animation'], summary: 'Delete your preset, or revert a built-in one', params: idParam } }, async (req) => {
    deleteAnimationPreset(requireUser(req).id, req.params.id);
    return { ok: true };
  });

  r.post('/api/v1/series/estimate', {
    schema: { tags: ['animation'], summary: 'Estimate a series (per animation and total) without running it; shows which animations go out in a batch', body: seriesSpecSchema },
  }, async (req) => estimateSeries(requireUser(req).id, req.body));

  r.post('/api/v1/series', {
    schema: {
      tags: ['animation'],
      summary: 'Animate a character for several actions × directions. The budget is checked for the whole series; each animation is its own generation. Returns 202; poll GET /series/:id',
      body: seriesSpecSchema,
    },
  }, async (req, reply) => {
    const s = await createSeries(requireUser(req).id, req.body);
    reply.code(202);
    return s;
  });

  r.get('/api/v1/series', { schema: { tags: ['animation'], summary: 'Your animation series', querystring: z.object({ projectId: z.string().optional(), assetId: z.string().optional() }) } }, async (req) => ({ items: listSeries(requireUser(req).id, req.query) }));

  r.get('/api/v1/series/:id', { schema: { tags: ['animation'], summary: 'A series with the status, cost and output of each animation', params: idParam } }, async (req) => getSeries(requireUser(req).id, req.params.id));

  r.post('/api/v1/series/:id/retry', {
    schema: { tags: ['animation'], summary: 'Run again only the animations that failed or were canceled. Optional body: { maxCostUsd }', params: idParam },
  }, async (req) => {
    const body = z.object({ maxCostUsd: z.number().positive().max(10_000).optional() }).safeParse(req.body ?? {});
    return retrySeries(requireUser(req).id, req.params.id, body.success ? body.data.maxCostUsd : undefined);
  });

  r.post('/api/v1/series/:id/cancel', { schema: { tags: ['animation'], summary: 'Cancel the animations still running', params: idParam } }, async (req) => cancelSeries(requireUser(req).id, req.params.id));
}
