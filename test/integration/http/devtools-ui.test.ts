import { createTestApp } from '@test/helpers/app.js';
import { describe, expect, it } from 'vitest';

describe('GET /devtools/ui', () => {
  it('returns 404 when devtools are off', async () => {
    // Arrange
    const { client } = createTestApp({ devtools: false });

    // Act
    const res = await client.get('/devtools/ui');

    // Assert
    expect(res.status).toBe(404);
  });

  it.each([
    ['/devtools/ui', 'text/html', 'painel de simulação'],
    ['/devtools/ui/pico.min.css', 'text/css', 'Pico CSS'],
  ])('serves %s without caching', async (path, contentType, content) => {
    // Arrange
    const { client } = createTestApp();

    // Act
    const res = await client.get<string>(path);

    // Assert
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain(contentType);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body).toContain(content);
  });
});
