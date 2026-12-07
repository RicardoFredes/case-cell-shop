import type { OpenAPIHono } from '@hono/zod-openapi';
import type { DiscardDeadLetterUseCase } from '@/modules/operations/use-cases/discard-dead-letter.use-case.js';
import type { ListDeadLettersUseCase } from '@/modules/operations/use-cases/list-dead-letters.use-case.js';
import type { ReprocessDeadLetterUseCase } from '@/modules/operations/use-cases/reprocess-dead-letter.use-case.js';
import type { ReprocessDeadLettersUseCase } from '@/modules/operations/use-cases/reprocess-dead-letters.use-case.js';
import { HttpResponse } from '@/shared/http/helpers/response.helper.js';
import {
  discardDeadLetterRoute,
  listDeadLettersRoute,
  reprocessDeadLetterRoute,
  reprocessDeadLettersRoute,
} from './operations.openapi.js';

export type OperationsRoutesDeps = {
  listDeadLetters: Pick<ListDeadLettersUseCase, 'execute'>;
  reprocessDeadLetter: Pick<ReprocessDeadLetterUseCase, 'execute'>;
  reprocessDeadLetters: Pick<ReprocessDeadLettersUseCase, 'execute'>;
  discardDeadLetter: Pick<DiscardDeadLetterUseCase, 'execute'>;
};

/** Operator actions on the DLQ; the app registers them only with devtools on. */
export function registerOperationsRoutes(app: OpenAPIHono, deps: OperationsRoutesDeps): void {
  app.openapi(listDeadLettersRoute, async (c) => {
    const query = c.req.valid('query');
    const { items, totalItems } = await deps.listDeadLetters.execute(query);
    return HttpResponse.paginated(c, { items, page: query.page, limit: query.limit, totalItems });
  });

  app.openapi(reprocessDeadLetterRoute, async (c) => {
    const { id } = c.req.valid('param');
    await deps.reprocessDeadLetter.execute({ id });
    return HttpResponse.ok(c, { id, resolution: 'reprocessed' as const });
  });

  app.openapi(reprocessDeadLettersRoute, async (c) =>
    HttpResponse.ok(c, await deps.reprocessDeadLetters.execute(c.req.valid('json'))),
  );

  app.openapi(discardDeadLetterRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { note } = c.req.valid('json');
    await deps.discardDeadLetter.execute({ id, note });
    return HttpResponse.ok(c, { id, resolution: 'discarded' as const });
  });
}
