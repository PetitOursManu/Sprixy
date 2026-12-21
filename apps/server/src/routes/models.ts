import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import { PROVIDER_IDS } from '../providers/types.js';
import { addCustomModel, deleteCustomModel, listCustomModels, searchProviderModels, updateCustomModel } from '../services/customModels.js';

const choices = z.object({
  image: z.string().max(120).optional().describe('Input field that receives the sprite / references, when several are possible'),
  capability: z.enum(['removeBg']).optional().describe('Confirm the task of an image-only model'),
}).strict();

/** Models added by their provider id (any fal.ai endpoint…): search, analyse, confirm, remove. */
export async function modelRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get('/api/v1/providers/:provider/models/search', {
    schema: {
      tags: ['models'], summary: 'Search the provider’s own model catalog (to add a model by id)',
      params: z.object({ provider: z.enum(PROVIDER_IDS) }),
      querystring: z.object({ q: z.string().max(200).optional(), category: z.string().max(60).optional(), cursor: z.string().max(200).optional() }),
    },
  }, async (req) => searchProviderModels(requireUser(req).id, req.params.provider, req.query));

  r.get('/api/v1/models/custom', {
    schema: { tags: ['models'], summary: 'Models you added by id, with their analysed mapping and status', querystring: z.object({ provider: z.enum(PROVIDER_IDS).optional() }) },
  }, async (req) => ({ items: listCustomModels(requireUser(req).id, req.query.provider) }));

  r.post('/api/v1/models/custom', {
    schema: {
      tags: ['models'],
      summary: 'Add a model by its provider id. Sprixy reads its schema and maps its parameters; ambiguous points wait for your confirmation (status needs_confirmation), incompatible models are refused with HTTP 422',
      body: z.object({ provider: z.enum(PROVIDER_IDS), endpoint: z.string().min(3).max(200), choices: choices.optional() }),
    },
  }, async (req, reply) => {
    const m = await addCustomModel(requireUser(req).id, req.body.provider, req.body.endpoint, req.body.choices);
    reply.code(201);
    return m;
  });

  r.patch('/api/v1/models/custom/:id', {
    schema: {
      tags: ['models'], summary: 'Rename an added model, confirm its pending choices, or refresh its schema and price from the provider',
      params: z.object({ id: z.string() }),
      body: z.object({ name: z.string().min(1).max(120).optional(), choices: choices.optional(), refresh: z.boolean().optional() }),
    },
  }, async (req) => updateCustomModel(requireUser(req).id, req.params.id, req.body));

  r.delete('/api/v1/models/custom/:id', { schema: { tags: ['models'], summary: 'Remove an added model', params: z.object({ id: z.string() }) } }, async (req) => {
    deleteCustomModel(requireUser(req).id, req.params.id);
    return { ok: true };
  });
}
