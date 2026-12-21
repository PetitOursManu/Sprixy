import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';

/**
 * Isolated Sprixy instance for an integration test file: its own data directory and master key, a fast poll interval,
 * an admin session. Must be called before anything imports `src/config.ts`.
 */
export function prepareEnv(name: string): string {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), `sprixy-${name}-`));
  process.env.SPRIXY_DATA_DIR = dataDir;
  process.env.SPRIXY_MASTER_KEY = Buffer.alloc(32, 3).toString('base64');
  process.env.SPRIXY_POLL_INTERVAL_MS = '5';
  return dataDir;
}

/** The parts of a Fastify inject response the tests use. */
export interface InjectResult {
  statusCode: number;
  headers: Record<string, string | string[] | number | undefined>;
  rawPayload: Buffer;
  json(): any;
}

export interface TestApp {
  app: FastifyInstance;
  cookie: string;
  userId: string;
  call(method: string, url: string, payload?: unknown): Promise<InjectResult>;
  /** Poll a generation until it leaves queued/running. */
  waitJob(id: string, timeoutMs?: number): Promise<Record<string, unknown> & { status: string }>;
  /** Call an MCP tool through the remote /mcp endpoint (with an API token); returns the parsed JSON of its first text block. */
  mcp(tool: string, args?: Record<string, unknown>): Promise<{ isError?: boolean; data: any; content: { type: string; text?: string }[] }>;
  close(): Promise<void>;
}

export async function startApp(): Promise<TestApp> {
  const { buildApp } = await import('../../src/app.js');
  const app = await buildApp({ logger: false });
  await app.ready();
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { email: 'dev@example.test', name: 'Dev', password: 'correct horse battery' } });
  const cookie = String(res.headers['set-cookie']).split(';')[0];
  const userId = res.json().user.id as string;
  let token: string | undefined;
  const call = async (method: string, url: string, payload?: unknown): Promise<InjectResult> =>
    app.inject({ method: method as 'GET', url, payload: payload as object, headers: { cookie } });
  return {
    app, cookie, userId, call,
    async waitJob(id, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const g = (await call('GET', `/api/v1/generations/${id}`)).json();
        if (g.status !== 'queued' && g.status !== 'running') return g;
        if (Date.now() > deadline) throw new Error(`job ${id} still ${g.status}: ${g.progress}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    async mcp(tool, args = {}) {
      token ??= (await call('POST', '/api/v1/tokens', { name: 'mcp-test' })).json().token as string;
      const headers = { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
      const res = await app.inject({ method: 'POST', url: '/mcp', headers, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } } });
      const result = res.json().result as { isError?: boolean; content: { type: string; text?: string }[] };
      const first = result.content.find((c) => c.type === 'text')?.text ?? 'null';
      let data: unknown = first;
      try { data = JSON.parse(first); } catch { /* plain text */ }
      return { isError: result.isError, data, content: result.content };
    },
    async close() {
      await app.close();
      const { getDb } = await import('../../src/db/index.js');
      getDb().close();
    },
  };
}

/** 16x16 sprite upscaled 8x on a magenta background — like an AI output. */
export async function fakeAiPng(): Promise<Buffer> {
  const { encodePng } = await import('../../src/lib/images.js');
  const { createImage, setPixel, upscaleInteger } = await import('@sprixy/core');
  const img = createImage(16, 16, [255, 0, 255, 255]);
  for (let y = 3; y < 15; y++) for (let x = 5; x < 11; x++) setPixel(img, x, y, [40, 90, 200, 255]);
  for (let x = 6; x < 10; x++) setPixel(img, x, 4, [240, 200, 160, 255]);
  return encodePng(upscaleInteger(img, 8));
}
