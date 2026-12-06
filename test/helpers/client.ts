import type { createApp } from '../../src/app.js';

type App = ReturnType<typeof createApp>;

export type TestResponse<TBody = unknown> = { status: number; headers: Headers; body: TBody };

type RequestOptions = { headers?: Record<string, string> };

/**
 * Cliente HTTP dos testes de integração: devolve status, headers e o corpo já lido (JSON quando o
 * `content-type` tem "json", inclusive `application/problem+json`; texto nos outros casos). É o único
 * ponto dos testes de rota que conhece como o framework recebe a requisição (hoje, `app.request` do Hono).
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
  };
}

export type TestClient = ReturnType<typeof createTestClient>;
