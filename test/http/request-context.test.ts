import { describe, expect, it } from 'vitest';
import { getRequestContext } from '../../src/shared/http/context/request-context.js';
import { createTestApp } from '../helpers/app.js';

/** App com uma rota que devolve o contexto da requisição. */
function makeSut() {
  const { app } = createTestApp();
  app.get('/probe', async (c) => {
    // Atravessa um await para garantir que o contexto sobrevive a código assíncrono.
    await new Promise((resolve) => setTimeout(resolve, 1));
    return c.json(getRequestContext() ?? null);
  });
  return { app };
}

describe('request context', () => {
  it('discards invalid ids to prevent log injection', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const res = await app.request('/probe', { headers: { 'x-correlation-id': 'a b\tc'.repeat(50) } });

    // Assert
    expect(res.headers.get('x-correlation-id')).toBe(res.headers.get('x-request-id'));
  });

  it('has no context outside a request', () => {
    // Act
    const context = getRequestContext();

    // Assert
    expect(context).toBeUndefined();
  });

  it('isolates the context across concurrent requests', async () => {
    // Arrange
    const { app } = makeSut();
    const ids = Array.from({ length: 50 }, (_, i) => `corr-${i}`);

    // Act
    const bodies = await Promise.all(
      ids.map(async (id) => {
        const res = await app.request('/probe', { headers: { 'x-correlation-id': id } });
        return (await res.json()) as { correlationId: string };
      }),
    );

    // Assert
    expect(bodies.map((b) => b.correlationId)).toEqual(ids);
  });

  it('propagates valid x-request-id and x-correlation-id from the client', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const res = await app.request('/probe', {
      headers: { 'x-request-id': 'req-1', 'x-correlation-id': 'jornada-42' },
    });

    // Assert
    expect(res.headers.get('x-request-id')).toBe('req-1');
    expect(res.headers.get('x-correlation-id')).toBe('jornada-42');
    expect(await res.json()).toEqual({ requestId: 'req-1', correlationId: 'jornada-42' });
  });

  it('generates a requestId and reuses it as correlationId when the client sends none', async () => {
    // Arrange
    const { app } = makeSut();

    // Act
    const res = await app.request('/probe');

    // Assert
    const requestId = res.headers.get('x-request-id');
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.get('x-correlation-id')).toBe(requestId);
    expect(await res.json()).toEqual({ requestId, correlationId: requestId });
  });
});
