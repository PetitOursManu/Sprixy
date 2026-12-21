import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import {
  chooseMockup, createKit, createKitSchema, deleteKit, estimateKitStage, exportKit, finalizeKit, getKit, listKits, moreMockups, partSchema, resliceKit,
  updateParts, useSheet,
} from '../services/uikits.js';

const idParam = z.object({ id: z.string() });
const cost = { modelId: z.string().optional(), maxCostUsd: z.number().positive().max(10_000).optional() };

/** UI kits: brief → mockups → component sheet → parts → final kit and exports. */
export async function uikitRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get('/api/v1/projects/:id/ui-kits', { schema: { tags: ['ui-kits'], summary: 'UI kits of a project', params: idParam } }, async (req) => ({ items: listKits(requireUser(req).id, req.params.id) }));

  r.post('/api/v1/ui-kits', {
    schema: { tags: ['ui-kits'], summary: 'Start a UI kit from a brief: generates whole-screen mockups to choose from (mockups: 0 to start from your own sheet)', body: createKitSchema },
  }, async (req, reply) => {
    reply.code(201);
    return createKit(requireUser(req).id, req.body);
  });

  r.get('/api/v1/ui-kits/:id', { schema: { tags: ['ui-kits'], summary: 'A UI kit: step, mockups, component sheet, parts, jobs', params: idParam } }, async (req) => getKit(requireUser(req).id, req.params.id));

  r.post('/api/v1/ui-kits/:id/estimate', {
    schema: { tags: ['ui-kits'], summary: 'Estimate a stage (mockups or sheet)', params: idParam, body: z.object({ stage: z.enum(['mockups', 'sheet']), count: z.number().int().min(1).max(4).default(2), modelId: z.string().optional() }) },
  }, async (req) => estimateKitStage(requireUser(req).id, req.params.id, req.body.stage, req.body.count, req.body.modelId));

  r.post('/api/v1/ui-kits/:id/mockups', {
    schema: { tags: ['ui-kits'], summary: 'Generate more mockups for the brief', params: idParam, body: z.object({ count: z.number().int().min(1).max(4).default(2), ...cost }) },
  }, async (req) => moreMockups(requireUser(req).id, req.params.id, req.body));

  r.post('/api/v1/ui-kits/:id/choose', {
    schema: { tags: ['ui-kits'], summary: 'Choose a mockup (any UI asset of the project works) and draw its components on a sheet', params: idParam, body: z.object({ assetId: z.string(), ...cost }) },
  }, async (req) => chooseMockup(requireUser(req).id, req.params.id, req.body));

  r.post('/api/v1/ui-kits/:id/sheet', {
    schema: { tags: ['ui-kits'], summary: 'Use your own component sheet (transparent background): cut into parts right away, free', params: idParam, body: z.object({ assetId: z.string() }) },
  }, async (req) => useSheet(requireUser(req).id, req.params.id, req.body.assetId));

  r.post('/api/v1/ui-kits/:id/slice', {
    schema: { tags: ['ui-kits'], summary: 'Cut the sheet into parts again (connected opaque zones; discards edits)', params: idParam, body: z.object({ mergeDistance: z.number().int().min(0).max(8).optional(), minArea: z.number().int().min(1).max(10_000).optional() }) },
  }, async (req) => resliceKit(requireUser(req).id, req.params.id, req.body));

  r.put('/api/v1/ui-kits/:id/parts', {
    schema: { tags: ['ui-kits'], summary: 'Save the reviewed parts (rectangles, names, groups, states normal|hover|pressed|disabled, 9-slice borders)', params: idParam, body: z.object({ parts: z.array(partSchema).max(500).optional(), name: z.string().min(1).max(120).optional() }) },
  }, async (req) => updateParts(requireUser(req).id, req.params.id, req.body));

  r.post('/api/v1/ui-kits/:id/finalize', { schema: { tags: ['ui-kits'], summary: 'Create the final kit asset (frames = named parts)', params: idParam } }, async (req) => finalizeKit(requireUser(req).id, req.params.id));

  r.get('/api/v1/ui-kits/:id/export', {
    schema: { tags: ['ui-kits'], summary: 'Export: json (PNG + manifest + one PNG per part), godot (StyleBoxTexture per part + Theme), unity (sprite borders), gamemaker (one sprite per part, button states as frames, Nine Slice guides)', params: idParam, querystring: z.object({ format: z.enum(['json', 'godot', 'unity', 'gamemaker']).default('json') }) },
  }, async (req, reply) => {
    const out = await exportKit(requireUser(req).id, req.params.id, req.query.format);
    reply.header('Content-Type', 'application/zip').header('Content-Disposition', `attachment; filename="${out.filename}"`);
    return out.data;
  });

  r.delete('/api/v1/ui-kits/:id', { schema: { tags: ['ui-kits'], summary: 'Delete a UI kit (its assets are kept)', params: idParam } }, async (req) => {
    deleteKit(requireUser(req).id, req.params.id);
    return { ok: true };
  });
}
