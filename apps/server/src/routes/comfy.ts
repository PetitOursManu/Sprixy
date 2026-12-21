import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAdmin, requireUser } from '../auth.js';
import { getDb, parseJson } from '../db/index.js';
import { encryptSecret, newId } from '../lib/crypto.js';
import { HttpError, notFound } from '../lib/errors.js';
import { COMFY_CAPABILITIES, comfyFetch, getComfyConfig, listWorkflows, normalizeComfyUrl, validateWorkflow, type ComfyIo, type ComfyWorkflowRow } from '../providers/comfyui.js';

const nodeField = z.object({ node: z.string().min(1).max(20), field: z.string().min(1).max(80) });
const ioSchema = z.object({
  prompt: nodeField.optional(), negativePrompt: nodeField.optional(), seed: nodeField.optional(), width: nodeField.optional(), height: nodeField.optional(),
  image: nodeField.optional(), strength: nodeField.optional(), batch: nodeField.optional(),
  output: z.string().min(1).max(20).describe('Node id whose images are the result (SaveImage)'),
});

function workflowDto(w: ComfyWorkflowRow, withWorkflow = false) {
  return {
    id: w.id, modelId: `comfyui:${w.id}`, name: w.name, description: w.description, capability: w.capability,
    io: parseJson<ComfyIo>(w.io_json, { output: '' }), nodes: Object.keys(parseJson<Record<string, unknown>>(w.workflow_json, {})).length,
    ...(withWorkflow ? { workflow: parseJson<unknown>(w.workflow_json, {}) } : {}),
    createdAt: w.created_at, updatedAt: w.updated_at,
  };
}

async function systemStats(): Promise<{ ok: boolean; version: string | null; message: string }> {
  const c = getComfyConfig();
  if (!c) return { ok: false, version: null, message: 'Not configured' };
  try {
    const res = await comfyFetch(c, '/system_stats', {}, 8000);
    if (!res.ok) return { ok: false, version: null, message: `ComfyUI answered HTTP ${res.status}` };
    const b = (await res.json()) as { system?: { comfyui_version?: string } };
    return { ok: true, version: b.system?.comfyui_version ?? null, message: 'Connected' };
  } catch (e) {
    return { ok: false, version: null, message: (e as Error).message };
  }
}

/** Self-hosted ComfyUI: the server URL and the workflows are managed by administrators only. */
export async function comfyRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get('/api/v1/admin/comfyui', { schema: { tags: ['admin'], summary: 'ComfyUI server settings and connection status (admin)' } }, async (req) => {
    requireAdmin(req);
    const c = getComfyConfig();
    return { configured: !!c, baseUrl: c?.baseUrl ?? null, hasAuthHeader: !!c?.authEnc, status: await systemStats() };
  });

  r.put('/api/v1/admin/comfyui', {
    schema: {
      tags: ['admin'], summary: 'Set (or clear with baseUrl: null) the ComfyUI server URL. The connection is checked with GET /system_stats before saving',
      body: z.object({
        baseUrl: z.string().max(500).nullable(),
        authHeader: z.string().max(1000).nullable().optional().describe('Optional Authorization header value for a protected reverse proxy (stored encrypted). null removes it'),
      }),
    },
  }, async (req) => {
    const u = requireAdmin(req);
    const db = getDb();
    if (req.body.baseUrl === null) {
      db.run(`DELETE FROM instance_settings WHERE key = 'comfyui'`);
      return { configured: false, baseUrl: null, hasAuthHeader: false, status: await systemStats() };
    }
    const prev = getComfyConfig();
    const baseUrl = normalizeComfyUrl(req.body.baseUrl);
    const authEnc = req.body.authHeader === undefined ? prev?.authEnc ?? null : req.body.authHeader ? encryptSecret(req.body.authHeader.trim()) : null;
    const candidate = { baseUrl, authEnc };
    const res = await comfyFetch(candidate, '/system_stats', {}, 8000).catch((e: Error) => { throw new HttpError(400, 'COMFY_UNREACHABLE', `Cannot reach ComfyUI at ${baseUrl}: ${e.message}`); });
    if (!res.ok) throw new HttpError(400, 'COMFY_UNREACHABLE', `ComfyUI at ${baseUrl} answered HTTP ${res.status}`);
    db.run(
      `INSERT INTO instance_settings (key, value_json, updated_at, updated_by) VALUES ('comfyui', ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      JSON.stringify(candidate), Date.now(), u.id,
    );
    return { configured: true, baseUrl, hasAuthHeader: !!authEnc, status: await systemStats() };
  });

  r.get('/api/v1/comfyui/workflows', { schema: { tags: ['models'], summary: 'ComfyUI workflows available as models (comfyui:<id>)' } }, async (req) => {
    requireUser(req);
    return { configured: !!getComfyConfig(), items: listWorkflows().map((w) => workflowDto(w)) };
  });

  r.get('/api/v1/admin/comfyui/workflows/:id', { schema: { tags: ['admin'], summary: 'A ComfyUI workflow with its JSON (admin)', params: z.object({ id: z.string() }) } }, async (req) => {
    requireAdmin(req);
    const w = getDb().get<ComfyWorkflowRow>('SELECT * FROM comfy_workflows WHERE id = ?', req.params.id);
    if (!w) throw notFound('Workflow');
    return workflowDto(w, true);
  });

  const body = z.object({
    name: z.string().min(1).max(120),
    description: z.string().max(1000).default(''),
    capability: z.enum(COMFY_CAPABILITIES),
    workflow: z.record(z.string(), z.unknown()).describe('Workflow in ComfyUI API format (Workflow → Export (API))'),
    io: ioSchema,
  });

  const save = (u: { id: string }, b: z.infer<typeof body>, id?: string) => {
    const json = JSON.stringify(b.workflow);
    if (json.length > 2_000_000) throw new HttpError(413, 'TOO_LARGE', 'Workflow larger than 2 MB');
    const problems = validateWorkflow(b.workflow, b.io, b.capability);
    if (problems.length) throw new HttpError(422, 'INVALID_WORKFLOW', problems.join(' · '), { problems });
    const db = getDb();
    const now = Date.now();
    if (id) {
      db.run('UPDATE comfy_workflows SET name=?, description=?, capability=?, workflow_json=?, io_json=?, updated_at=? WHERE id=?', b.name, b.description, b.capability, json, JSON.stringify(b.io), now, id);
    } else {
      id = newId('wf_');
      db.run('INSERT INTO comfy_workflows (id,name,description,capability,workflow_json,io_json,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', id, b.name, b.description, b.capability, json, JSON.stringify(b.io), u.id, now, now);
    }
    return workflowDto(db.get<ComfyWorkflowRow>('SELECT * FROM comfy_workflows WHERE id = ?', id)!);
  };

  r.post('/api/v1/admin/comfyui/workflows', { schema: { tags: ['admin'], summary: 'Import a ComfyUI workflow with its declared inputs and output (admin)', body } }, async (req, reply) => {
    const out = save(requireAdmin(req), req.body);
    reply.code(201);
    return out;
  });

  r.put('/api/v1/admin/comfyui/workflows/:id', { schema: { tags: ['admin'], summary: 'Replace a ComfyUI workflow (admin)', params: z.object({ id: z.string() }), body } }, async (req) => {
    const u = requireAdmin(req);
    if (!getDb().get('SELECT 1 FROM comfy_workflows WHERE id = ?', req.params.id)) throw notFound('Workflow');
    return save(u, req.body, req.params.id);
  });

  r.delete('/api/v1/admin/comfyui/workflows/:id', { schema: { tags: ['admin'], summary: 'Delete a ComfyUI workflow (admin)', params: z.object({ id: z.string() }) } }, async (req) => {
    requireAdmin(req);
    getDb().run('DELETE FROM comfy_workflows WHERE id = ?', req.params.id);
    return { ok: true };
  });
}
