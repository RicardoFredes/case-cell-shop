import type { createApp } from '@/app.js';

type App = ReturnType<typeof createApp>;

export type TestResponse<TBody = unknown> = { status: number; headers: Headers; body: TBody };

type RequestOptions = { headers?: Record<string, string> };

/**
 * HTTP client for integration tests: returns status, headers and the already-read body (JSON when the
 * `content-type` contains "json", including `application/problem+json`; text otherwise). It is the only
 * place in route tests that knows how the framework receives a request (currently Hono's `app.request`).
 */
export function createTestClient(app: App) {
  async function send<TBody>(
    method: string,
    path: string,
    { headers, body }: RequestOptions & { body?: unknown } = {},
  ): Promise<TestResponse<TBody>> {
    const hasBody = body !== undefined;
    const res = await app.request(path, {
      method,
      headers: hasBody ? { 'content-type': 'application/json', ...headers } : headers,
      body: hasBody ? JSON.stringify(body) : undefined,
    });
    const isJson = res.headers.get('content-type')?.includes('json') ?? false;
    const parsed: unknown = isJson ? await res.json() : await res.text();
    return { status: res.status, headers: res.headers, body: parsed as TBody };
  }

  return {
    get: <TBody = unknown>(path: string, options?: RequestOptions) => send<TBody>('GET', path, options),
    post: <TBody = unknown>(path: string, body: unknown, options?: RequestOptions) =>
      send<TBody>('POST', path, { ...options, body }),
    put: <TBody = unknown>(path: string, body: unknown, options?: RequestOptions) =>
      send<TBody>('PUT', path, { ...options, body }),
    patch: <TBody = unknown>(path: string, body: unknown, options?: RequestOptions) =>
      send<TBody>('PATCH', path, { ...options, body }),
    delete: <TBody = unknown>(path: string, options?: RequestOptions) => send<TBody>('DELETE', path, options),
    /** CORS preflight. */
    options: <TBody = unknown>(path: string, options?: RequestOptions) =>
      send<TBody>('OPTIONS', path, options),
  };
}

export type TestClient = ReturnType<typeof createTestClient>;
