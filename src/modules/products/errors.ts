import { AppError } from '../../shared/errors/index.js';

/** Segundos sugeridos ao cliente antes de tentar de novo (header `Retry-After`). */
const CATALOG_RETRY_AFTER_SECONDS = 5;

/** O ERP (fonte do catálogo e do preço) falhou ou não respondeu no prazo; a vitrine não tem o que mostrar. */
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
