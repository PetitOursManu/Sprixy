import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prepareEnv, startApp, type TestApp } from './helpers/app.js';

prepareEnv('uploads');

let t: TestApp;
let projectId = '';
let animId = '';

/** A 2-frame 8×8 animation sheet (16×8) with distinct pixels. */
async function sheet(): Promise<Buffer> {
  const { createImage, setPixel } = await import('@sprixy/core');
  const { encodePng } = await import('../src/lib/images.js');
  const img = createImage(16, 8, [0, 0, 0, 0]);
  for (let x = 2; x < 6; x++) for (let y = 2; y < 7; y++) { setPixel(img, x, y, [200, 40, 40, 255]); setPixel(img, x + 8, y, [40, 40, 200, 255]); }
  return encodePng(img);
}

async function pixels(assetId: string) {
  const { decodeImage } = await import('../src/lib/images.js');
  const res = await t.call('GET', `/api/v1/assets/${assetId}/export?format=png`);
  return decodeImage(res.rawPayload);
}

const put = (path: string, body: Buffer, type = 'application/octet-stream') => t.app.inject({ method: 'PUT', url: path, payload: body, headers: { 'content-type': type } });

beforeAll(async () => {
  t = await startApp();
  projectId = (await t.call('POST', '/api/v1/projects', { name: 'Uploads' })).json().id;
  const imported = (await t.call('POST', '/api/v1/assets/import', { projectId, image: `data:image/png;base64,${(await sheet()).toString('base64')}`, name: 'Walk', kind: 'sprite' })).json();
  animId = imported.id;
  const frames = [{ name: 'f0', rect: { x: 0, y: 0, w: 8, h: 8 } }, { name: 'f1', rect: { x: 8, y: 0, w: 8, h: 8 } }];
  expect((await t.call('PATCH', `/api/v1/assets/${animId}`, { kind: 'animation', frames })).statusCode).toBe(200);
});
afterAll(async () => t.close());

describe('upload links', () => {
  it('creates an asset from raw bytes sent without the API token', async () => {
    const link = (await t.call('POST', '/api/v1/uploads', { projectId, name: 'From disk' })).json();
    expect(link.url).toMatch(/\/api\/v1\/uploads\/upl_/);
    expect(link.curl).toContain('--data-binary @"<file>"');
    const res = await put(link.path, await sheet(), 'image/png');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'From disk', width: 16, height: 8, projectId });
    // One use only.
    expect((await put(link.path, await sheet())).json().error.code).toBe('UPLOAD_USED');
  });

  it('re-imports a pixel-by-pixel retouch through the remote MCP server, keeping the frames', async () => {
    const r = await t.mcp('sprixy_create_upload_link', { assetId: animId });
    expect(r.isError).toBeFalsy();
    const path = new URL(r.data.url).pathname;

    // The retouch: one pixel changed in frame 2, written by an external editor.
    const { decodeImage, encodePng } = await import('../src/lib/images.js');
    const { setPixel } = await import('@sprixy/core');
    const img = await decodeImage(await sheet());
    setPixel(img, 12, 4, [255, 255, 0, 255]);

    // Wrong size first: refused, and the link stays usable.
    const { createImage } = await import('@sprixy/core');
    const bad = await put(path, await encodePng(createImage(20, 8, [0, 0, 0, 255])));
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toMatch(/frames would no longer match/);

    const ok = await put(path, await encodePng(img));
    expect(ok.statusCode).toBe(200);
    const after = await pixels(animId);
    expect(Buffer.from(after.data).equals(Buffer.from(img.data))).toBe(true);
    const asset = (await t.call('GET', `/api/v1/assets/${animId}`)).json();
    expect(asset.frames).toHaveLength(2);
    expect(asset.kind).toBe('animation');
  });

  it('can keep the original and save the retouch as a variant', async () => {
    const link = (await t.call('POST', '/api/v1/uploads', { assetId: animId, asNew: true, name: 'Walk v2' })).json();
    const res = await put(link.path, await sheet());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Walk v2', parentId: animId });
    expect(res.json().frames).toHaveLength(2);
  });

  it('refuses expired, unknown and malformed links, and bad requests', async () => {
    const link = (await t.call('POST', '/api/v1/uploads', { projectId })).json();
    const { getDb } = await import('../src/db/index.js');
    getDb().run('UPDATE upload_tickets SET expires_at = 1 WHERE id = ?', link.id);
    expect((await put(link.path, await sheet())).statusCode).toBe(410);
    expect((await put('/api/v1/uploads/upl_' + 'x'.repeat(32), await sheet())).statusCode).toBe(404);
    expect((await put('/api/v1/uploads/not-a-token', await sheet())).statusCode).toBe(400);
    expect((await t.call('POST', '/api/v1/uploads', { projectId, assetId: animId })).statusCode).toBe(400);
    const notImage = (await t.call('POST', '/api/v1/uploads', { projectId })).json();
    expect((await put(notImage.path, Buffer.from('hello'))).statusCode).toBe(400);
  });

  it('reads a local file in stdio mode (path) for an import and a retouch', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { SprixyClient } = await import('@sprixy/client');
    const { createSprixyMcpServer } = await import('@sprixy/mcp');
    const { mkdtemp, writeFile, readFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const token = (await t.call('POST', '/api/v1/tokens', { name: 'stdio' })).json().token as string;
    const client = new SprixyClient({
      baseUrl: 'http://sprixy.test',
      transport: async ({ method, path, body, headers }) => {
        const payload = body === undefined ? undefined : body instanceof Uint8Array ? Buffer.from(body) : (body as object);
        const res = await t.app.inject({ method: method as 'GET', url: path, payload, headers: { ...headers, authorization: `Bearer ${token}` } });
        const ct = String(res.headers['content-type'] ?? '');
        return { status: res.statusCode, body: ct.includes('json') ? res.json() : new Uint8Array(res.rawPayload), headers: { 'content-type': ct } };
      },
    });
    const server = createSprixyMcpServer(client, { readFile: async (p) => new Uint8Array(await readFile(p)) });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const mcp = new Client({ name: 'test', version: '1' });
    await mcp.connect(b);
    const dir = await mkdtemp(join(tmpdir(), 'sprixy-up-'));
    const file = join(dir, 'hero_idle.png');
    await writeFile(file, await sheet());
    const imp = await mcp.callTool({ name: 'sprixy_import_image', arguments: { projectId, path: file } }) as { isError?: boolean; content: { type: string; text?: string }[] };
    expect(imp.isError).toBeFalsy();
    expect(JSON.parse(imp.content[0]!.text!)).toMatchObject({ name: 'hero_idle', width: 16, height: 8 });
    const rep = await mcp.callTool({ name: 'sprixy_replace_asset_image', arguments: { assetId: animId, path: file } }) as { isError?: boolean; content: { type: string; text?: string }[] };
    expect(rep.isError).toBeFalsy();
    expect(JSON.parse(rep.content[0]!.text!)).toMatchObject({ id: animId, frames: 2 });
    await mcp.close();
  });

  it('gives upload links on the public address the MCP client used', async () => {
    const token = (await t.call('POST', '/api/v1/tokens', { name: 'host' })).json().token as string;
    const res = await t.app.inject({
      method: 'POST', url: '/mcp',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json', host: 'sprixy.example.test:8443', 'x-forwarded-proto': 'https' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sprixy_create_upload_link', arguments: { projectId } } },
    });
    const data = JSON.parse(res.json().result.content[0].text);
    expect(data.url).toMatch(/^https:\/\/sprixy\.example\.test:8443\/api\/v1\/uploads\/upl_/);
    expect(data.curl).toContain(data.url);
  });

  it('tells the agent to use an upload link when a remote server is asked for a local path', async () => {
    const r = await t.mcp('sprixy_replace_asset_image', { assetId: animId, path: 'C:/art/walk.png' });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/sprixy_create_upload_link/);
  });
});
