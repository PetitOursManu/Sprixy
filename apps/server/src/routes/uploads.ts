import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { runPipeline } from '@sprixy/core';
import { requireUser } from '../auth.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { newId, randomToken, sha256 } from '../lib/crypto.js';
import { badRequest, HttpError } from '../lib/errors.js';
import { decodeImage, encodePng } from '../lib/images.js';
import { ASSET_KINDS } from '../services/artDirection.js';
import { assertProject, assetDto, createAsset, getAssetRow, imagePalette, replaceAssetImage } from '../services/assets.js';
import { pipelineSchema } from './assets.js';

/**
 * Upload links: a one-time URL that takes the raw bytes of an image, so an agent connected to a remote Sprixy (MCP over
 * HTTP, which cannot read the user's disk) can send a local file with a plain `curl`, without the API token.
 * A link either creates an asset in a project or replaces the pixels of an asset (re-importing a retouch).
 */
const TTL_MS = 15 * 60 * 1000;
const MAX_BYTES = 30 * 1024 * 1024;
const MAX_PIXELS = 4096 * 4096;

const targetSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('new'), projectId: z.string(), name: z.string().max(200).optional(), kind: z.enum(ASSET_KINDS).optional(), pipeline: pipelineSchema.optional() }),
  z.object({ mode: z.literal('replace'), assetId: z.string(), asNew: z.boolean().optional(), name: z.string().max(200).optional() }),
]);
type Target = z.infer<typeof targetSchema>;

interface TicketRow { id: string; user_id: string; target_json: string; expires_at: number; used_at: number | null }

function publicBase(req: FastifyRequest): string {
  return (config.publicUrl ?? `${req.protocol}://${req.host}`).replace(/\/+$/, '');
}

export async function applyUpload(userId: string, target: Target, bytes: Buffer) {
  if (!bytes.length) throw badRequest('Empty body: send the image file bytes');
  const src = await decodeImage(bytes).catch(() => { throw badRequest('Not a readable image (PNG, WebP, JPEG or GIF)'); });
  if (src.width * src.height > MAX_PIXELS) throw badRequest('Image too large (max 16 MP)');
  if (target.mode === 'new') {
    assertProject(userId, target.projectId);
    const img = target.pipeline ? runPipeline(src, target.pipeline) : src;
    return createAsset({
      userId, projectId: target.projectId, kind: target.kind ?? 'import', name: target.name ?? 'Uploaded image', image: img,
      source: target.pipeline ? await encodePng(src) : undefined, meta: { palette: imagePalette(img), imported: true, pipeline: target.pipeline }, tags: ['import'],
    });
  }
  const row = getAssetRow(userId, target.assetId);
  const dto = assetDto(row);
  // A retouch keeps the frame rectangles of the asset: they only stay right at the same size.
  if (dto.frames?.length && (src.width !== row.width || src.height !== row.height)) {
    throw badRequest(`The image is ${src.width}×${src.height} but the asset is ${row.width}×${row.height}: its frames would no longer match. Retouch it at the same size.`);
  }
  if (target.asNew) {
    return createAsset({
      userId, projectId: row.project_id, kind: row.kind, name: target.name ?? `${row.name} · retouch`, image: src, parentId: row.id,
      frames: dto.frames, meta: { palette: imagePalette(src), fps: dto.meta.fps }, tags: ['edited'],
    });
  }
  return replaceAssetImage(userId, row.id, src, { meta: { palette: imagePalette(src) } });
}

export async function uploadRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  // Raw image bytes, only for the routes of this plugin.
  app.addContentTypeParser(['application/octet-stream', 'image/png', 'image/webp', 'image/jpeg', 'image/gif'], { parseAs: 'buffer', bodyLimit: MAX_BYTES }, (_req, body, done) => done(null, body));

  r.post('/api/v1/uploads', {
    schema: {
      tags: ['assets'],
      summary: 'Create a one-time upload link (15 min): { projectId, name?, kind?, pipeline? } creates an asset, { assetId, asNew? } replaces its pixels (retouch)',
      body: z.object({
        projectId: z.string().optional(), assetId: z.string().optional(), name: z.string().max(200).optional(),
        kind: z.enum(ASSET_KINDS).optional(), pipeline: pipelineSchema.optional(), asNew: z.boolean().optional(),
      }).refine((b) => !!b.projectId !== !!b.assetId, { message: 'Give either projectId (new asset) or assetId (replace its pixels)' }),
    },
  }, async (req) => {
    const u = requireUser(req);
    const b = req.body;
    const target: Target = b.assetId
      ? { mode: 'replace', assetId: b.assetId, asNew: b.asNew, name: b.name }
      : { mode: 'new', projectId: b.projectId!, name: b.name, kind: b.kind, pipeline: b.pipeline };
    if (target.mode === 'replace') getAssetRow(u.id, target.assetId);
    else assertProject(u.id, target.projectId);
    const token = `upl_${randomToken(24)}`;
    const now = Date.now();
    const id = newId('upl_');
    getDb().run('INSERT INTO upload_tickets (id, user_id, token_hash, target_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)', id, u.id, sha256(token), JSON.stringify(target), now, now + TTL_MS);
    getDb().run('DELETE FROM upload_tickets WHERE expires_at < ?', now - 24 * 3600 * 1000);
    const path = `/api/v1/uploads/${token}`;
    const url = publicBase(req) + path;
    return {
      id, token, path, url, method: 'PUT', expiresAt: now + TTL_MS, maxBytes: MAX_BYTES,
      curl: `curl -sS -X PUT -H "Content-Type: application/octet-stream" --data-binary @"<file>" "${url}"`,
      powershell: `Invoke-RestMethod -Method Put -ContentType 'application/octet-stream' -InFile '<file>' -Uri '${url}'`,
    };
  });

  r.put('/api/v1/uploads/:token', {
    schema: { tags: ['assets'], summary: 'Send the image bytes to an upload link (no other authentication: the link is the credential, one use)', params: z.object({ token: z.string().regex(/^upl_[A-Za-z0-9_-]{20,64}$/) }) },
    bodyLimit: MAX_BYTES,
  }, async (req) => {
    const db = getDb();
    const row = db.get<TicketRow>('SELECT id, user_id, target_json, expires_at, used_at FROM upload_tickets WHERE token_hash = ?', sha256(req.params.token));
    if (!row) throw new HttpError(404, 'UPLOAD_NOT_FOUND', 'Unknown upload link');
    if (row.expires_at < Date.now()) throw new HttpError(410, 'UPLOAD_EXPIRED', 'This upload link has expired: create a new one');
    // Claim the link first so two requests cannot both use it; give it back if the image is refused.
    if (db.run('UPDATE upload_tickets SET used_at = ? WHERE id = ? AND used_at IS NULL', Date.now(), row.id).changes === 0) {
      throw new HttpError(409, 'UPLOAD_USED', 'This upload link was already used: create a new one');
    }
    try {
      const body = req.body;
      if (!Buffer.isBuffer(body)) throw badRequest('Send the file as the raw body with Content-Type: application/octet-stream');
      return await applyUpload(row.user_id, targetSchema.parse(JSON.parse(row.target_json)), body);
    } catch (e) {
      db.run('UPDATE upload_tickets SET used_at = NULL WHERE id = ?', row.id);
      throw e;
    }
  });
}
