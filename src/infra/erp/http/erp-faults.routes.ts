import type { OpenAPIHono } from '@hono/zod-openapi';
import { NotFoundError } from '@/shared/errors/index.js';
import { HttpResponse } from '@/shared/http/helpers/response.helper.js';
import { ERP_FAULT_SCENARIOS, isErpFaultScenario } from '../erp-fault-scenarios.js';
import type { ErpFaultSettings } from '../unstable-erp.service.js';
import {
  deleteErpFaultsRoute,
  getErpFaultsRoute,
  putErpFaultScenarioRoute,
  putErpFaultsRoute,
} from './erp-faults.openapi.js';

export type ErpDevtoolsRoutesDeps = { faults: ErpFaultSettings };

/** Runtime control of the simulated ERP faults; the app registers it only outside production. */
export function registerErpDevtoolsRoutes(app: OpenAPIHono, { faults }: ErpDevtoolsRoutesDeps): void {
  app.openapi(getErpFaultsRoute, (c) => HttpResponse.ok(c, faults.current()));

  app.openapi(putErpFaultsRoute, (c) => HttpResponse.ok(c, faults.update(c.req.valid('json'))));

  app.openapi(putErpFaultScenarioRoute, (c) => {
    const { scenario } = c.req.valid('param');
    if (!isErpFaultScenario(scenario)) {
      throw new NotFoundError(`Cenário de falhas do ERP "${scenario}" não existe`, {
        code: 'ERP_SCENARIO_NOT_FOUND',
      });
    }
    return HttpResponse.ok(c, faults.update(ERP_FAULT_SCENARIOS[scenario]));
  });

  app.openapi(deleteErpFaultsRoute, (c) => HttpResponse.ok(c, faults.reset()));
}
