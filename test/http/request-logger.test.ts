import { describe, expect, it } from 'vitest';
import { createTestApp } from '../helpers/app.js';

/** App com uma rota parametrizada e uma que falha, para observar o log de cada requisição. */
function makeSut() {
  const { app, client, lines } = createTestApp();
  app.get('/items/:id', (c) => c.json({ id: c.req.param('id') }));
  app.get('/boom', () => {
    throw new Error('falha');
  });
  const levelOf = (path: string) => lines.find((l) => l.event === 'http.request' && l.path === path)?.level;
  return { client, lines, levelOf };
}

describe('structured logger', () => {
  it('uses warn for 4xx, error for 5xx and debug for the health check', async () => {
    // Arrange
    const { client, levelOf } = makeSut();

    // Act
    await client.get('/nao-existe');
    await client.get('/boom');
    await client.get('/health');

    // Assert
    expect(levelOf('/nao-existe')).toBe('warn');
    expect(levelOf('/boom')).toBe('error');
    expect(levelOf('/health')).toBe('debug');
  });

  it('logs the request with event, route, status, duration and correlation ids', async () => {
    // Arrange
    const { client, lines } = makeSut();

    // Act
    const res = await client.get('/items/7', { headers: { 'x-correlation-id': 'jornada-1' } });

    // Assert
    const log = lines.find((l) => l.event === 'http.request');
    expect(log).toMatchObject({
      level: 'info',
      service: 'test',
      method: 'GET',
      path: '/items/7',
      route: '/items/:id',
      status: 200,
      requestId: res.headers.get('x-request-id'),
      correlationId: 'jornada-1',
    });
    expect(log?.durationMs).toBeTypeOf('number');
    expect(log?.time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
