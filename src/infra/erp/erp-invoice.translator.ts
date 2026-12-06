import { z } from 'zod';
import type { ErpInvoice } from './erp.service.js';
import { ErpInvalidResponseError, ErpInvoiceRejectedError } from './errors.js';

/**
 * Raw `createInvoice` answer as the ERP sends it. We do not control its implementation, so this shape is
 * validated here and goes no further than the ERP adapter.
 */
const ErpInvoiceResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('issued'), invoiceId: z.string().min(1) }),
  z.object({ status: z.literal('rejected'), message: z.string() }),
]);

export type ErpInvoiceResponse = z.infer<typeof ErpInvoiceResponseSchema>;

/**
 * Turns the ERP answer into our types: `ErpInvoice` on success, `ErpInvoiceRejectedError` on rejection and
 * `ErpInvalidResponseError` for anything else.
 */
export function translateInvoiceResponse(raw: unknown): ErpInvoice {
  const parsed = ErpInvoiceResponseSchema.safeParse(raw);
  if (!parsed.success) throw new ErpInvalidResponseError('createInvoice', parsed.error);
  if (parsed.data.status === 'rejected') throw new ErpInvoiceRejectedError(parsed.data.message);
  return { invoiceId: parsed.data.invoiceId };
}
