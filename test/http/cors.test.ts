import { createTestApp } from '@test/helpers/app.js';
import { describe, expect, it } from 'vitest';

const FRONT_ORIGIN = 'https://loja.example';

const makeSut = (corsOrigins: string[] = ['*']) => createTestApp({ corsOrigins });

describe('CORS', () => {
  describe('business rules', () => {
    it('does not allow an origin outside the configured list', async () => {
      // Arrange
      const { client } = makeSut([FRONT_ORIGIN]);

      // Act
      const res = await client.get('/health', { headers: { origin: 'https://outro.example' } });

      // Assert
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
      expect(res.headers.get('timing-allow-origin')).toBeNull();
    });

    it('echoes an origin from the configured list', async () => {
      // Arrange
      const { client } = makeSut([FRONT_ORIGIN]);

      // Act
      const res = await client.get('/health', { headers: { origin: FRONT_ORIGIN } });

      // Assert
      expect(res.headers.get('access-control-allow-origin')).toBe(FRONT_ORIGIN);
      expect(res.headers.get('timing-allow-origin')).toBe(FRONT_ORIGIN);
    });
  });

  describe('edge cases', () => {
    it('keeps CORS headers on an error response, so the browser can read the Problem Details', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.get('/rota-inexistente', { headers: { origin: FRONT_ORIGIN } });

      // Assert
      expect(res.status).toBe(404);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
    });
  });

  describe('happy path', () => {
    it('answers a preflight with the allowed methods and headers, including Idempotency-Key', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.options('/checkout', {
        headers: {
          origin: FRONT_ORIGIN,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type, idempotency-key',
        },
      });

      // Assert
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('access-control-allow-methods')).toContain('POST');
      expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('idempotency-key');
      expect(res.headers.get('access-control-max-age')).toBe('600');
    });

    it('allows any origin and exposes the cache and trace headers to browser JavaScript', async () => {
      // Arrange
      const { client } = makeSut();

      // Act
      const res = await client.get('/health', { headers: { origin: FRONT_ORIGIN } });

      // Assert
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('timing-allow-origin')).toBe('*');
      expect(res.headers.get('access-control-expose-headers')?.toLowerCase().split(/,\s*/)).toEqual(
        expect.arrayContaining(['age', 'cache-status', 'server-timing', 'location', 'x-request-id']),
      );
    });
  });
});
