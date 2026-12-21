import http from 'node:http';
import { vi } from 'vitest';

/**
 * Simulated AI providers over real HTTP.
 *
 * Adapters keep their fixed base URLs (https://queue.fal.run, https://api.pixelengine.ai…). In tests only, `fetch`
 * calls to the listed hosts are sent to a local HTTP server instead, which answers with the routes a test registers.
 * Requests go through real sockets, headers and bodies, so the adapters' HTTP code is exercised as in production.
 */

export interface MockRequest {
  method: string;
  host: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  json<T = Record<string, unknown>>(): T;
}

export interface MockResponse {
  status?: number;
  json?: unknown;
  body?: Buffer | Uint8Array | string;
  headers?: Record<string, string>;
}

type Handler = (req: MockRequest) => MockResponse | Promise<MockResponse>;

interface Route { method: string; host: string; path: string | RegExp; handler: Handler; times: number }

export interface ProviderMock {
  /** Register a route; a string path matches exactly (query excluded), a RegExp is tested against the path. */
  on(method: string, host: string, path: string | RegExp, handler: Handler): ProviderMock;
  /** Every request received, in order. */
  calls: MockRequest[];
  /** Requests that matched no route (answered 404). */
  unmatched: MockRequest[];
  callsTo(host: string, path?: string | RegExp, method?: string): MockRequest[];
  reset(): void;
  close(): Promise<void>;
}

export async function startProviderMock(hosts: string[]): Promise<ProviderMock> {
  const routes: Route[] = [];
  const calls: MockRequest[] = [];
  const unmatched: MockRequest[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const url = new URL(req.url ?? '/', 'http://mock');
      const [, host = '', ...rest] = url.pathname.split('/');
      const body = Buffer.concat(chunks);
      const mreq: MockRequest = {
        method: req.method ?? 'GET',
        host,
        path: `/${rest.join('/')}`,
        query: url.searchParams,
        headers: req.headers,
        body,
        json: <T,>() => JSON.parse(body.toString('utf8') || 'null') as T,
      };
      calls.push(mreq);
      const route = [...routes].reverse().find((r) => r.method === mreq.method && r.host === host && (typeof r.path === 'string' ? r.path === mreq.path : r.path.test(mreq.path)));
      if (!route) {
        unmatched.push(mreq);
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `no mock for ${mreq.method} ${host}${mreq.path}` } }));
        return;
      }
      route.times++;
      try {
        const out = await route.handler(mreq);
        const headers: Record<string, string> = { ...(out.headers ?? {}) };
        let payload: Buffer | Uint8Array | string = '';
        if (out.json !== undefined) { payload = JSON.stringify(out.json); headers['content-type'] ??= 'application/json'; }
        else if (out.body !== undefined) payload = out.body;
        res.writeHead(out.status ?? 200, headers).end(payload);
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: (e as Error).message } }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;

  const realFetch = globalThis.fetch;
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const original = input instanceof Request ? input.url : String(input);
    let url: URL;
    try { url = new URL(original); } catch { return realFetch(input, init); }
    if (!hosts.includes(url.hostname)) return realFetch(input, init);
    const target = `http://127.0.0.1:${port}/${url.hostname}${url.pathname}${url.search}`;
    if (input instanceof Request) {
      return realFetch(target, { method: input.method, headers: input.headers, body: input.body ? await input.arrayBuffer() : undefined, ...init });
    }
    return realFetch(target, init);
  });

  const mock: ProviderMock = {
    on(method, host, path, handler) {
      routes.push({ method, host, path, handler, times: 0 });
      return mock;
    },
    calls,
    unmatched,
    callsTo(host, path, method) {
      return calls.filter((c) => c.host === host && (!method || c.method === method) && (!path || (typeof path === 'string' ? c.path === path : path.test(c.path))));
    },
    reset() {
      routes.length = 0;
      calls.length = 0;
      unmatched.length = 0;
    },
    async close() {
      spy.mockRestore();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  return mock;
}
