import { AppError } from '../../shared/errors/index.js';

/** Seconds suggested to the client before retrying (`Retry-After` header). */
const CATALOG_RETRY_AFTER_SECONDS = 5;

/** The ERP (source of catalog and price) failed or timed out; the storefront has nothing to show. */
export class CatalogUnavailableError extends AppError {
  constructor(cause: unknown) {
    super('Catálogo temporariamente indisponível. Tente novamente em instantes.', {
      code: 'CATALOG_UNAVAILABLE',
      status: 503,
      title: 'Catalog Unavailable',
      retryAfterSeconds: CATALOG_RETRY_AFTER_SECONDS,
      cause,
    });
  }
}
